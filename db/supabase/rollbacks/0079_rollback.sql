-- Rollback for 0079. OWNER-APPLIED ONLY. Run before 0078_rollback.
-- Refuses once real review history exists: any feed replacement record, or any
-- discrepancy that is not an untouched 0079 backfill row (a customer or admin acted,
-- or sync opened one). Backfill rows are derived from job_operation_audit and are
-- recreated by re-applying 0079.
BEGIN;
SET LOCAL lock_timeout = '5s';
DO $$ BEGIN
  IF to_regclass('public.calendar_discrepancies') IS NOT NULL THEN
    IF EXISTS (SELECT 1 FROM public.calendar_feed_changes) THEN
      RAISE EXCEPTION '0079 rollback refused: feed replacement history exists';
    END IF;
    IF EXISTS (SELECT 1 FROM public.calendar_discrepancies
               WHERE old_snapshot->>'source' IS DISTINCT FROM '0079_backfill' OR state <> 'open') THEN
      RAISE EXCEPTION '0079 rollback refused: calendar review history exists';
    END IF;
  END IF;
END $$;
DROP TABLE IF EXISTS public.calendar_discrepancies;
DROP FUNCTION IF EXISTS public.guard_calendar_discrepancy();
DROP TABLE IF EXISTS public.calendar_feed_changes;
DROP FUNCTION IF EXISTS public.protect_calendar_feed_changes();
COMMIT;
