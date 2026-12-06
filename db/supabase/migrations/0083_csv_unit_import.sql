-- 0083: CSV unit import batches and the portfolio-calendar index
-- (Phase 3B M5; PRD v1.2 §7, §8.3 FR-A3.4, §8.6 FR-A6.5).
--
-- OWNER-APPLIED ONLY, after 0076. Rehearse on TEST first. Never `drizzle-kit push`.
-- Safe to run twice. Rollback: db/supabase/rollbacks/0083_rollback.sql.
--
-- * csv_import_batches: one row per previewed CSV file. The file itself is never stored
--   (PRD §12); `result` holds per-row outcomes without credential columns (no entry,
--   parking or special instructions, no calendar links). Commit re-sends the same file and
--   must match `file_sha256`; each row is applied under its own request id, so a retried
--   chunk is a no-op.
-- * State: previewed -> committed | failed. A committed or failed batch is frozen.
-- * jobs(property_id, check_in_time): the customer portfolio calendar reads one customer's
--   units over at most 62 days (FR-A6.5, < 1 s for 30 units).
-- * Existing rows are unchanged. Nothing reads the new table until the M5 code is deployed.
--
-- Client sources: D01.2b "30+ row CSV import with validation and safe re-import";
-- N-A4 (27 Nov) "template, validation/preview, duplicate detection, import results and safe
-- re-import"; D01.4a / N-B6 portfolio calendar (PRD App. A).
BEGIN;
SET LOCAL lock_timeout = '5s';

DO $$ BEGIN
  IF to_regclass('public.admin_audit_log') IS NULL
     OR NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'properties' AND column_name = 'external_unit_id') THEN
    RAISE EXCEPTION 'Apply 0076 before 0083';
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS public.csv_import_batches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL REFERENCES public.customers(id),
  actor text NOT NULL,
  file_sha256 text NOT NULL,
  row_count integer NOT NULL,
  created integer NOT NULL DEFAULT 0,
  updated integer NOT NULL DEFAULT 0,
  unchanged integer NOT NULL DEFAULT 0,
  errors integer NOT NULL DEFAULT 0,
  processed_rows integer NOT NULL DEFAULT 0,
  state text NOT NULL DEFAULT 'previewed',
  result jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  committed_at timestamptz,
  CONSTRAINT csv_import_batches_sha CHECK (file_sha256 ~ '^[0-9a-f]{64}$'),
  CONSTRAINT csv_import_batches_rows CHECK (row_count BETWEEN 1 AND 500 AND processed_rows BETWEEN 0 AND row_count),
  CONSTRAINT csv_import_batches_counts CHECK (created >= 0 AND updated >= 0 AND unchanged >= 0 AND errors >= 0),
  CONSTRAINT csv_import_batches_state CHECK (state IN ('previewed', 'committed', 'failed')),
  CONSTRAINT csv_import_batches_committed_at CHECK ((state = 'committed') = (committed_at IS NOT NULL)),
  CONSTRAINT csv_import_batches_result CHECK (jsonb_typeof(result) = 'object')
);
CREATE INDEX IF NOT EXISTS csv_import_batches_customer ON public.csv_import_batches (customer_id, created_at DESC);
ALTER TABLE public.csv_import_batches ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.csv_import_batches FROM PUBLIC, anon, authenticated;

-- previewed -> committed | failed; a finished batch never changes or disappears.
CREATE OR REPLACE FUNCTION public.guard_csv_import_batch() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.state <> 'previewed' THEN RAISE EXCEPTION 'csv_import_batch_is_final: % batches are kept', OLD.state; END IF;
    RETURN OLD;
  END IF;
  IF OLD.state <> 'previewed' THEN RAISE EXCEPTION 'csv_import_batch_is_final: % batches cannot change', OLD.state; END IF;
  IF NEW.id <> OLD.id OR NEW.customer_id <> OLD.customer_id OR NEW.actor <> OLD.actor
     OR NEW.file_sha256 <> OLD.file_sha256 OR NEW.row_count <> OLD.row_count OR NEW.created_at <> OLD.created_at THEN
    RAISE EXCEPTION 'csv_import_batch_identity: the file, customer and actor of a batch are fixed';
  END IF;
  IF NEW.processed_rows < OLD.processed_rows THEN RAISE EXCEPTION 'csv_import_batch_progress: progress never moves back'; END IF;
  NEW.updated_at := clock_timestamp();
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.guard_csv_import_batch() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS guard_csv_import_batch ON public.csv_import_batches;
CREATE TRIGGER guard_csv_import_batch BEFORE UPDATE OR DELETE ON public.csv_import_batches
  FOR EACH ROW EXECUTE FUNCTION public.guard_csv_import_batch();

-- FR-A6.5: one customer's units over a date range.
CREATE INDEX IF NOT EXISTS jobs_property_check_in_idx ON public.jobs (property_id, check_in_time);

COMMIT;
