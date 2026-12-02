-- Rollback for 0076. OWNER-APPLIED ONLY, after 0077's rollback. Refuses once any 3B
-- data exists (non-active customers/units, unit fields, groups, audit rows, or a
-- property missing a pricing fact): dropping them would lose history.
BEGIN;
SET LOCAL lock_timeout = '5s';
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM public.customers WHERE account_status <> 'active' OR invited_at IS NOT NULL OR activated_at IS NOT NULL OR suspended_at IS NOT NULL)
     OR EXISTS (SELECT 1 FROM public.properties WHERE setup_status <> 'active' OR location_group_id IS NOT NULL OR building_label IS NOT NULL
                 OR unit_label IS NOT NULL OR external_unit_id IS NOT NULL OR archived_at IS NOT NULL
                 OR bed_count IS NULL OR bath_count IS NULL OR laundry_type IS NULL)
     OR EXISTS (SELECT 1 FROM public.location_groups)
     OR EXISTS (SELECT 1 FROM public.admin_audit_log) THEN
    RAISE EXCEPTION '0076 rollback refused: 3B account/unit data exists';
  END IF;
END $$;
DROP TRIGGER IF EXISTS guard_job_property_setup ON public.jobs;
DROP TRIGGER IF EXISTS guard_property_setup_transition ON public.properties;
DROP FUNCTION IF EXISTS public.guard_property_setup_transition();
DROP FUNCTION IF EXISTS public.guard_job_property_setup();
DROP TRIGGER IF EXISTS protect_admin_audit_log ON public.admin_audit_log;
DROP FUNCTION IF EXISTS public.protect_admin_audit_log();
DROP TABLE IF EXISTS public.admin_audit_log;
DROP INDEX IF EXISTS public.properties_group_unit_label;
DROP INDEX IF EXISTS public.properties_customer_building_unit_label;
DROP INDEX IF EXISTS public.properties_customer_external_unit_id;
DROP INDEX IF EXISTS public.properties_location_group_idx;
ALTER TABLE public.properties
  DROP CONSTRAINT IF EXISTS properties_setup_status_check,
  DROP CONSTRAINT IF EXISTS properties_ready_fields_check,
  DROP CONSTRAINT IF EXISTS properties_archive_record_check,
  DROP COLUMN IF EXISTS location_group_id, DROP COLUMN IF EXISTS building_label, DROP COLUMN IF EXISTS unit_label,
  DROP COLUMN IF EXISTS external_unit_id, DROP COLUMN IF EXISTS setup_status, DROP COLUMN IF EXISTS archived_at,
  DROP COLUMN IF EXISTS archived_by, DROP COLUMN IF EXISTS archived_reason;
ALTER TABLE public.properties ALTER COLUMN bed_count SET NOT NULL;
ALTER TABLE public.properties ALTER COLUMN bath_count SET NOT NULL;
ALTER TABLE public.properties ALTER COLUMN laundry_type SET NOT NULL;
DROP TABLE IF EXISTS public.location_groups;
ALTER TABLE public.customers
  DROP CONSTRAINT IF EXISTS customers_account_status_check,
  DROP CONSTRAINT IF EXISTS customers_suspension_reason_check,
  DROP COLUMN IF EXISTS account_status, DROP COLUMN IF EXISTS invited_at, DROP COLUMN IF EXISTS invited_by,
  DROP COLUMN IF EXISTS activated_at, DROP COLUMN IF EXISTS suspended_at, DROP COLUMN IF EXISTS suspended_reason;
COMMIT;
