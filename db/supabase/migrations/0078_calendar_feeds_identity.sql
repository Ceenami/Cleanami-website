-- 0078: Calendar feeds, feed event snapshot and job calendar identity
-- (Phase 3B M2; PRD v1.2 §7, §8.4).
--
-- OWNER-APPLIED ONLY. Rehearse on TEST first (dry run, apply, verify, rollback,
-- re-apply), then production. Never `drizzle-kit push`.
-- Safe to run twice: every step is IF NOT EXISTS or ON CONFLICT DO NOTHING.
-- Rollback: db/supabase/rollbacks/0078_rollback.sql (refuses once 3B data exists).
--
-- No existing row of `jobs` is updated: ~15 row triggers (including deferred team
-- guards) fire on every jobs UPDATE, so identity lives in its own table instead of
-- new jobs columns (as-built difference from PRD §7, recorded in the PRD):
--   * calendar_job_links holds each calendar job's reservation identity (raw UID,
--     plus RECURRENCE-ID when present), its feed and the customer's "Keep" pin.
--     jobs.calendar_event_uid stays frozen (issued-job guard) and keeps the legacy
--     composite `${uid}_${startISO}`; the link's raw_key can be re-matched to a new
--     feed's UID (FR-A5.2), which the frozen column cannot.
--   * "Under review" is derived from an unresolved calendar_discrepancies row (0079);
--     there is no second copy on jobs to drift.
-- Behaviour for existing data: every property with a calendar URL gets one active
-- feed (source 'unknown', create-all, exactly today's behaviour) until the first
-- sync detects its source; every existing calendar job (job_source 'ical') gets a link
-- whose raw_key is its composite UID without the `_<ISO>` suffix.
--
-- Client sources: N-B1, N-B2, N-B5, D01.4a-c, S23 §02 (PRD App. A).
BEGIN;
SET LOCAL lock_timeout = '5s';

DO $$ BEGIN
  IF to_regclass('public.admin_audit_log') IS NULL THEN RAISE EXCEPTION 'Apply 0076 before 0078'; END IF;
END $$;

-- 1. Multi-platform listing (B-D9, M2-Q1): an admin switch that forces create-all,
-- because a listing on two platforms shows the other platform's bookings as blocks.
ALTER TABLE public.properties
  ADD COLUMN IF NOT EXISTS multi_platform_listing boolean NOT NULL DEFAULT false;

-- 2. Feeds (FR 8.4, N-B1 "One authoritative ... feed per unit"). properties.ical_url
-- stays as the mirror of the active feed's URL for existing readers.
CREATE TABLE IF NOT EXISTS public.calendar_feeds (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id uuid NOT NULL REFERENCES public.properties(id),
  url text NOT NULL CHECK (length(trim(url)) > 0),
  normalized_url text NOT NULL CHECK (length(normalized_url) > 0),
  source text NOT NULL CHECK (source IN ('airbnb', 'vrbo', 'booking', 'channel_manager', 'unknown')),
  block_handling text NOT NULL CHECK (block_handling IN ('skip_identified', 'create_all')),
  state text NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'replaced')),
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  replaced_at timestamptz,
  replaced_by text,
  last_success_at timestamptz,
  last_error text,
  last_error_at timestamptz,
  consecutive_failures integer NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0),
  failing_since timestamptz,
  failure_alerted_at timestamptz,
  -- Only sources whose blocks can be told apart from bookings may skip them.
  CONSTRAINT calendar_feeds_block_handling_source CHECK (block_handling = 'create_all' OR source IN ('airbnb', 'vrbo')),
  CONSTRAINT calendar_feeds_replaced_stamp CHECK ((state = 'replaced') = (replaced_at IS NOT NULL AND replaced_by IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS calendar_feeds_one_active ON public.calendar_feeds (property_id) WHERE state = 'active';
CREATE INDEX IF NOT EXISTS calendar_feeds_active_url ON public.calendar_feeds (normalized_url) WHERE state = 'active';
ALTER TABLE public.calendar_feeds ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.calendar_feeds FROM PUBLIC, anon, authenticated;

-- 3. Latest successful snapshot of each feed (FR 8.4.2, FR-A5.1). No SUMMARY or
-- DESCRIPTION column: Vrbo summaries carry guest names (IC-32). start_day/end_day
-- keep the nominal dates of all-day events, which the Eastern clean day needs.
CREATE TABLE IF NOT EXISTS public.calendar_feed_events (
  feed_id uuid NOT NULL REFERENCES public.calendar_feeds(id) ON DELETE CASCADE,
  raw_uid text NOT NULL CHECK (length(raw_uid) > 0),
  recurrence_id text NOT NULL DEFAULT '',
  date_type text NOT NULL CHECK (date_type IN ('date', 'date-time')),
  start_at timestamptz NOT NULL,
  end_at timestamptz NOT NULL,
  start_day date,
  end_day date,
  classification text NOT NULL CHECK (classification IN ('reservation', 'block', 'cancelled', 'unknown')),
  sequence integer NOT NULL DEFAULT 0,
  seen_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (feed_id, raw_uid, recurrence_id),
  CONSTRAINT calendar_feed_events_all_day_days CHECK (date_type <> 'date' OR (start_day IS NOT NULL AND end_day IS NOT NULL))
);
ALTER TABLE public.calendar_feed_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.calendar_feed_events FROM PUBLIC, anon, authenticated;

-- 4. Job calendar identity and pin (FR 8.4.1, FR-A5.5/A5.6).
CREATE TABLE IF NOT EXISTS public.calendar_job_links (
  job_id uuid PRIMARY KEY REFERENCES public.jobs(id) ON DELETE CASCADE,
  property_id uuid NOT NULL REFERENCES public.properties(id),
  feed_id uuid REFERENCES public.calendar_feeds(id),
  raw_key text NOT NULL CHECK (length(raw_key) > 0),
  pinned_at timestamptz,
  pinned_by text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT calendar_job_links_pin_actor CHECK ((pinned_at IS NULL) = (pinned_by IS NULL))
);
CREATE INDEX IF NOT EXISTS calendar_job_links_property_key ON public.calendar_job_links (property_id, raw_key);
ALTER TABLE public.calendar_job_links ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.calendar_job_links FROM PUBLIC, anon, authenticated;

-- Every calendar job gets its link in the same transaction as its insert, whatever
-- path created it. The raw key is the composite without its `_<ISO>` suffix and, for
-- jobs created from 3B on, without the `~<property id>` that keeps the globally unique
-- column distinct when two units' feeds share a UID (IC-16). Mirrors rawKeyFromComposite().
-- Only job_source 'ical': jobs.calendar_event_uid is NOT NULL, so manual, one-off and
-- residential jobs carry synthetic UIDs that must never be read as reservations (T-08).
CREATE OR REPLACE FUNCTION public.link_calendar_job() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  INSERT INTO public.calendar_job_links (job_id, property_id, feed_id, raw_key)
  VALUES (NEW.id, NEW.property_id,
    (SELECT f.id FROM public.calendar_feeds f WHERE f.property_id = NEW.property_id AND f.state = 'active'),
    regexp_replace(NEW.calendar_event_uid, '(~[0-9a-f-]{36})?_[^_]*$', ''))
  ON CONFLICT (job_id) DO NOTHING;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION public.link_calendar_job() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS link_calendar_job ON public.jobs;
CREATE TRIGGER link_calendar_job AFTER INSERT ON public.jobs
  FOR EACH ROW WHEN (NEW.calendar_event_uid IS NOT NULL AND NEW.property_id IS NOT NULL
    AND NEW.job_source = 'ical' AND NEW.service_type = 'vacation_rental_subscription')
  EXECUTE FUNCTION public.link_calendar_job();

-- 5. Calendar admin actions are audited in admin_audit_log (0076): feed attach and
-- replace, duplicate-URL override, multi-platform switch, unpin, discrepancy actions.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.admin_audit_log'::regclass
                 AND conname = 'admin_audit_log_entity_check' AND pg_get_constraintdef(oid) LIKE '%calendar_feed%') THEN
    ALTER TABLE public.admin_audit_log DROP CONSTRAINT IF EXISTS admin_audit_log_entity_check;
    ALTER TABLE public.admin_audit_log ADD CONSTRAINT admin_audit_log_entity_check
      CHECK (entity IN ('customer', 'property', 'location_group', 'activation', 'calendar_feed', 'calendar_job', 'calendar_discrepancy'));
  END IF;
END $$;

-- 6. Backfill feeds: one active feed per non-archived property with a URL. Source is
-- 'unknown' with create-all (today's behaviour) until the first sync detects it.
-- normalized_url mirrors lib/calendar/url.ts normalizeCalendarUrl().
INSERT INTO public.calendar_feeds (property_id, url, normalized_url, source, block_handling, created_by)
SELECT p.id, trim(p.ical_url),
  regexp_replace(regexp_replace(lower(regexp_replace(trim(p.ical_url), '#.*$', '')), '^(https?|webcal)://', ''), '/+$', ''),
  'unknown', 'create_all', 'migration:0078'
FROM public.properties p
WHERE p.ical_url IS NOT NULL AND length(trim(p.ical_url)) > 0 AND p.setup_status <> 'archived'
ON CONFLICT (property_id) WHERE state = 'active' DO NOTHING;

-- 7. Backfill links for every existing calendar (job_source 'ical') job.
INSERT INTO public.calendar_job_links (job_id, property_id, feed_id, raw_key)
SELECT j.id, j.property_id, f.id, regexp_replace(j.calendar_event_uid, '(~[0-9a-f-]{36})?_[^_]*$', '')
FROM public.jobs j
LEFT JOIN public.calendar_feeds f ON f.property_id = j.property_id AND f.state = 'active'
WHERE j.calendar_event_uid IS NOT NULL AND j.property_id IS NOT NULL
  AND j.job_source = 'ical' AND j.service_type = 'vacation_rental_subscription'
ON CONFLICT (job_id) DO NOTHING;

COMMIT;
