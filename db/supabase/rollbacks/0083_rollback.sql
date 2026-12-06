-- Rollback for 0083. OWNER-APPLIED ONLY.
-- Refuses once a batch has been committed or has failed: those rows are the import
-- history (which file, who, what each row did). Units created by an import stay either
-- way; each also has its own admin_audit_log entry.
BEGIN;
SET LOCAL lock_timeout = '5s';
DO $$ BEGIN
  IF to_regclass('public.csv_import_batches') IS NOT NULL
     AND EXISTS (SELECT 1 FROM public.csv_import_batches WHERE state <> 'previewed') THEN
    RAISE EXCEPTION '0083 rollback refused: committed or failed import batches exist';
  END IF;
END $$;
DROP TABLE IF EXISTS public.csv_import_batches;
DROP FUNCTION IF EXISTS public.guard_csv_import_batch();
DROP INDEX IF EXISTS public.jobs_property_check_in_idx;
COMMIT;
