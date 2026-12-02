-- 0082: Hot-tub drain cadence from the last verified completed drain
-- (Phase 3B M3; PRD v1.2 §7, §8.10).
--
-- OWNER-APPLIED ONLY, after 0081. Rehearse on TEST first. Never `drizzle-kit push`.
-- Safe to run twice. Rollback: db/supabase/rollbacks/0082_rollback.sql.
--
-- * properties.last_drain_completed_at (Eastern clean day of the last drain job whose
--   final evidence is complete), last_drain_job_id, drain_overdue_since (FR-A10.1/A10.4).
-- * A drain job's evidence reaching `complete` moves the anchor forward in the same
--   transaction (FR-A10.3) and clears the overdue flag. The anchor never moves back.
-- * Due-ness itself stays in jobs.addons_snapshot (hotTubServiceLevel = 'deep_clean'),
--   frozen at issue by the existing row guard; nothing here changes an issued job.
-- * Backfill: the latest completed drain job per property (production 2 Dec: none).
--
-- Client sources: N-D5, D01.7c, S23 §04, S23 T12 (PRD App. A).
BEGIN;
SET LOCAL lock_timeout = '5s';

DO $$ BEGIN
  IF to_regclass('public.price_overrides') IS NULL THEN RAISE EXCEPTION 'Apply 0081 before 0082'; END IF;
END $$;

ALTER TABLE public.properties
  ADD COLUMN IF NOT EXISTS last_drain_completed_at date,
  ADD COLUMN IF NOT EXISTS last_drain_job_id uuid REFERENCES public.jobs(id),
  ADD COLUMN IF NOT EXISTS drain_overdue_since date;

CREATE OR REPLACE FUNCTION public.record_completed_drain() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE j record; clean_day date;
BEGIN
  SELECT jb.id, jb.property_id, jb.check_in_time, jb.addons_snapshot->>'hotTubServiceLevel' AS level INTO j
    FROM public.jobs jb WHERE jb.id = NEW.job_id;
  IF j.id IS NULL OR j.level IS DISTINCT FROM 'deep_clean' OR j.property_id IS NULL OR j.check_in_time IS NULL THEN
    RETURN NULL;
  END IF;
  clean_day := (j.check_in_time AT TIME ZONE 'America/New_York')::date;
  UPDATE public.properties
     SET last_drain_completed_at = clean_day, last_drain_job_id = j.id, drain_overdue_since = NULL
   WHERE id = j.property_id AND (last_drain_completed_at IS NULL OR last_drain_completed_at <= clean_day);
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION public.record_completed_drain() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS record_completed_drain ON public.evidence_packets;
CREATE TRIGGER record_completed_drain AFTER INSERT OR UPDATE OF status, final_evidence_submitted_at ON public.evidence_packets
  FOR EACH ROW WHEN (NEW.status::text = 'complete' AND NEW.final_evidence_submitted_at IS NOT NULL)
  EXECUTE FUNCTION public.record_completed_drain();

-- Backfill (idempotent): the latest drain job with complete final evidence per property.
UPDATE public.properties pr
   SET last_drain_completed_at = d.clean_day, last_drain_job_id = d.job_id
  FROM (
    SELECT DISTINCT ON (jb.property_id) jb.property_id, jb.id AS job_id,
           (jb.check_in_time AT TIME ZONE 'America/New_York')::date AS clean_day
      FROM public.jobs jb
      JOIN public.evidence_packets ep ON ep.job_id = jb.id
     WHERE jb.addons_snapshot->>'hotTubServiceLevel' = 'deep_clean'
       AND ep.status::text = 'complete' AND ep.final_evidence_submitted_at IS NOT NULL
       AND jb.property_id IS NOT NULL AND jb.check_in_time IS NOT NULL
     ORDER BY jb.property_id, jb.check_in_time DESC
  ) d
 WHERE pr.id = d.property_id
   AND (pr.last_drain_completed_at IS NULL OR pr.last_drain_completed_at < d.clean_day);

COMMIT;
