-- 0079: Feed replacement records and Calendar Discrepancy review
-- (Phase 3B M2; PRD v1.2 §7, §8.5).
--
-- OWNER-APPLIED ONLY, after 0078. Rehearse on TEST first. Never `drizzle-kit push`.
-- Safe to run twice: tables/indexes IF NOT EXISTS; the backfill skips jobs that
-- already have any discrepancy, so it converts each audit exactly once (M2-DB-04).
-- Rollback: db/supabase/rollbacks/0079_rollback.sql (refuses once 3B data exists).
--
-- Backfill (FR-A5.3, D03.3c): every future, not-started job that the old detector
-- kept with a `calendar_cancellation_review` audit becomes one `missing_assigned`
-- discrepancy. From then on pre-authorize, automatic cancellation and sync leave it
-- alone until the customer or an admin resolves it. Notices for these rows are sent
-- by the next calendar sync (notified_at IS NULL), not by this migration.
--
-- Client sources: N-B3, N-B4, N-T3, D01.5a-c, D03.3b-c (PRD App. A).
BEGIN;
SET LOCAL lock_timeout = '5s';

DO $$ BEGIN
  IF to_regclass('public.calendar_feeds') IS NULL THEN RAISE EXCEPTION 'Apply 0078 before 0079'; END IF;
END $$;

-- 1. Feed replacement record (FR-A5.1 step 2): the old feed's events and linked
-- future jobs at the moment of replacement. Append-only.
CREATE TABLE IF NOT EXISTS public.calendar_feed_changes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id uuid NOT NULL REFERENCES public.properties(id),
  old_feed_id uuid REFERENCES public.calendar_feeds(id),
  new_feed_id uuid NOT NULL REFERENCES public.calendar_feeds(id),
  actor text NOT NULL,
  old_events jsonb NOT NULL DEFAULT '[]'::jsonb,
  old_jobs jsonb NOT NULL DEFAULT '[]'::jsonb,
  summary jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS calendar_feed_changes_property ON public.calendar_feed_changes (property_id, created_at);
ALTER TABLE public.calendar_feed_changes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.calendar_feed_changes FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.protect_calendar_feed_changes() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  RAISE EXCEPTION 'calendar_feed_changes is append-only';
END $$;
REVOKE ALL ON FUNCTION public.protect_calendar_feed_changes() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS protect_calendar_feed_changes ON public.calendar_feed_changes;
CREATE TRIGGER protect_calendar_feed_changes BEFORE UPDATE OR DELETE ON public.calendar_feed_changes
  FOR EACH ROW EXECUTE FUNCTION public.protect_calendar_feed_changes();

-- 2. Discrepancies (FR-A5.2-A5.5). One unresolved row per job.
CREATE TABLE IF NOT EXISTS public.calendar_discrepancies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id uuid NOT NULL REFERENCES public.properties(id),
  job_id uuid NOT NULL REFERENCES public.jobs(id) ON DELETE CASCADE,
  feed_change_id uuid REFERENCES public.calendar_feed_changes(id),
  kind text NOT NULL CHECK (kind IN ('missing_from_new_feed', 'ambiguous_match', 'missing_assigned', 'date_changed_issued')),
  old_snapshot jsonb NOT NULL,
  candidates jsonb NOT NULL DEFAULT '[]'::jsonb,
  state text NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'keep_requested', 'remove_requested',
    'resolved_kept', 'resolved_removed', 'resolved_rematched')),
  requested_by text,
  requested_at timestamptz,
  resolved_by text,
  resolved_at timestamptz,
  resolution_reason text,
  notified_at timestamptz,
  alerted_72h_at timestamptz,
  alerted_24h_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT calendar_discrepancies_resolution CHECK (
    (state IN ('resolved_kept', 'resolved_removed', 'resolved_rematched'))
    = (resolved_at IS NOT NULL AND coalesce(length(trim(resolved_by)), 0) > 0)),
  CONSTRAINT calendar_discrepancies_request CHECK (
    state NOT IN ('keep_requested', 'remove_requested')
    OR (requested_at IS NOT NULL AND coalesce(length(trim(requested_by)), 0) > 0))
);
CREATE UNIQUE INDEX IF NOT EXISTS calendar_discrepancies_one_unresolved ON public.calendar_discrepancies (job_id)
  WHERE state IN ('open', 'keep_requested', 'remove_requested');
CREATE INDEX IF NOT EXISTS calendar_discrepancies_property_state ON public.calendar_discrepancies (property_id, state);
ALTER TABLE public.calendar_discrepancies ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.calendar_discrepancies FROM PUBLIC, anon, authenticated;

-- Facts are immutable, resolutions are final and only the listed transitions exist.
-- A delete is allowed only as the cascade of its job's own delete (non-issued legacy
-- jobs); issued jobs cannot be deleted at all (job_execution_row_guard).
CREATE OR REPLACE FUNCTION public.guard_calendar_discrepancy() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF EXISTS (SELECT 1 FROM public.jobs WHERE id = OLD.job_id) THEN
      RAISE EXCEPTION 'Calendar discrepancies keep their history';
    END IF;
    RETURN OLD;
  END IF;
  IF NEW.job_id IS DISTINCT FROM OLD.job_id OR NEW.property_id IS DISTINCT FROM OLD.property_id
     OR NEW.kind IS DISTINCT FROM OLD.kind OR NEW.old_snapshot IS DISTINCT FROM OLD.old_snapshot
     OR NEW.feed_change_id IS DISTINCT FROM OLD.feed_change_id OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Calendar discrepancy facts are immutable';
  END IF;
  IF OLD.state LIKE 'resolved%' AND (NEW.state IS DISTINCT FROM OLD.state OR NEW.resolved_at IS DISTINCT FROM OLD.resolved_at
     OR NEW.resolved_by IS DISTINCT FROM OLD.resolved_by OR NEW.resolution_reason IS DISTINCT FROM OLD.resolution_reason) THEN
    RAISE EXCEPTION 'Calendar discrepancy is already resolved';
  END IF;
  IF NEW.state IS DISTINCT FROM OLD.state AND NOT (
    (OLD.state = 'open' AND NEW.state IN ('keep_requested', 'remove_requested', 'resolved_kept', 'resolved_removed', 'resolved_rematched')) OR
    (OLD.state = 'keep_requested' AND NEW.state IN ('open', 'remove_requested', 'resolved_kept')) OR
    (OLD.state = 'remove_requested' AND NEW.state IN ('open', 'keep_requested', 'resolved_kept', 'resolved_removed', 'resolved_rematched'))
  ) THEN
    RAISE EXCEPTION 'Invalid calendar discrepancy transition % -> %', OLD.state, NEW.state;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.guard_calendar_discrepancy() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS guard_calendar_discrepancy ON public.calendar_discrepancies;
CREATE TRIGGER guard_calendar_discrepancy BEFORE UPDATE OR DELETE ON public.calendar_discrepancies
  FOR EACH ROW EXECUTE FUNCTION public.guard_calendar_discrepancy();

-- 3. Backfill (FR-A5.3 v1.1, IC-29). Future, not started, still live, never reviewed,
-- and a real calendar job (the old detector also flagged synthetic-UID manual jobs).
INSERT INTO public.calendar_discrepancies (property_id, job_id, kind, old_snapshot)
SELECT DISTINCT ON (j.id) j.property_id, j.id, 'missing_assigned',
  jsonb_build_object('source', '0079_backfill', 'auditAt', a.created_at,
    'checkInTime', j.check_in_time, 'checkOutTime', j.check_out_time, 'status', j.status::text)
FROM public.job_operation_audit a
JOIN public.jobs j ON j.id = a.job_id
WHERE a.operation = 'calendar_cancellation_review'
  AND j.property_id IS NOT NULL
  AND j.job_source = 'ical'
  AND j.status::text IN ('unassigned', 'assigned')
  AND j.check_in_time > now()
  AND NOT EXISTS (SELECT 1 FROM public.evidence_packets e WHERE e.job_id = j.id AND e.gps_check_in_timestamp IS NOT NULL)
  AND NOT EXISTS (SELECT 1 FROM public.calendar_discrepancies d WHERE d.job_id = j.id)
ORDER BY j.id, a.created_at;

COMMIT;
