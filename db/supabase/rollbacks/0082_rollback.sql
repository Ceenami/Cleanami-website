-- Rollback for 0082. OWNER-APPLIED ONLY.
-- Refuses once the drain anchor holds information the backfill cannot rebuild: an
-- overdue flag, or an anchor that differs from "latest completed drain job". Those
-- would be lost by dropping the columns.
BEGIN;
SET LOCAL lock_timeout = '5s';
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'properties' AND column_name = 'drain_overdue_since')
     AND EXISTS (SELECT 1 FROM public.properties WHERE drain_overdue_since IS NOT NULL) THEN
    RAISE EXCEPTION '0082 rollback refused: overdue drain flags are set';
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'properties' AND column_name = 'last_drain_job_id')
     AND EXISTS (
       SELECT 1 FROM public.properties pr
        WHERE pr.last_drain_job_id IS NOT NULL AND pr.last_drain_job_id IS DISTINCT FROM (
          SELECT jb.id FROM public.jobs jb JOIN public.evidence_packets ep ON ep.job_id = jb.id
           WHERE jb.property_id = pr.id AND jb.addons_snapshot->>'hotTubServiceLevel' = 'deep_clean'
             AND ep.status::text = 'complete' AND ep.final_evidence_submitted_at IS NOT NULL
           ORDER BY jb.check_in_time DESC LIMIT 1)) THEN
    RAISE EXCEPTION '0082 rollback refused: drain anchors differ from the completed-drain history';
  END IF;
END $$;
DROP TRIGGER IF EXISTS record_completed_drain ON public.evidence_packets;
DROP FUNCTION IF EXISTS public.record_completed_drain();
ALTER TABLE public.properties DROP COLUMN IF EXISTS drain_overdue_since;
ALTER TABLE public.properties DROP COLUMN IF EXISTS last_drain_job_id;
ALTER TABLE public.properties DROP COLUMN IF EXISTS last_drain_completed_at;
COMMIT;
