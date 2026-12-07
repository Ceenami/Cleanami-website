-- Rollback for 0081. OWNER-APPLIED ONLY, after 0082_rollback.
-- Refuses once any override exists (price or pay, revoked or not), any assignment froze a
-- pay override, any v2 receipt was written, or override audit rows exist: all of these
-- are money history and append-only. The receipt shape CHECKs go back to v1 only.
BEGIN;
SET LOCAL lock_timeout = '5s';
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'properties' AND column_name = 'last_drain_completed_at') THEN
    RAISE EXCEPTION '0081 rollback refused: roll back 0082 first';
  END IF;
  IF to_regclass('public.price_overrides') IS NOT NULL AND EXISTS (SELECT 1 FROM public.price_overrides) THEN
    RAISE EXCEPTION '0081 rollback refused: price overrides exist';
  END IF;
  IF to_regclass('public.pay_overrides') IS NOT NULL AND EXISTS (SELECT 1 FROM public.pay_overrides) THEN
    RAISE EXCEPTION '0081 rollback refused: pay overrides exist';
  END IF;
  IF EXISTS (SELECT 1 FROM public.jobs WHERE rental_charge->>'version' = 'rental-charge-v2')
     OR EXISTS (SELECT 1 FROM public.rental_job_finances WHERE quote->>'version' = 'rental-charge-v2') THEN
    RAISE EXCEPTION '0081 rollback refused: v2 receipts exist';
  END IF;
  IF EXISTS (SELECT 1 FROM public.admin_audit_log WHERE entity IN ('price_override', 'pay_override')) THEN
    RAISE EXCEPTION '0081 rollback refused: override audit history exists (append-only)';
  END IF;
END $$;
DROP TRIGGER IF EXISTS ops_freeze_working_rate_pay_override ON public.jobs_to_cleaners;
DROP FUNCTION IF EXISTS public.assignment_freeze_pay_override();
ALTER TABLE public.jobs_to_cleaners DROP CONSTRAINT IF EXISTS jobs_to_cleaners_pay_override;
ALTER TABLE public.jobs_to_cleaners DROP COLUMN IF EXISTS pay_override_id;
ALTER TABLE public.jobs_to_cleaners DROP COLUMN IF EXISTS frozen_pay_override_cents;
DROP TRIGGER IF EXISTS guard_job_promo_job_total ON public.jobs;
DROP FUNCTION IF EXISTS public.guard_job_promo_job_total();
DROP TABLE IF EXISTS public.pay_overrides;
DROP TABLE IF EXISTS public.price_overrides;
DROP FUNCTION IF EXISTS public.guard_pay_override();
DROP FUNCTION IF EXISTS public.guard_price_override();
DROP FUNCTION IF EXISTS public.audit_money_override();
DROP FUNCTION IF EXISTS public.job_price_is_locked(uuid);
ALTER TABLE public.admin_audit_log DROP CONSTRAINT IF EXISTS admin_audit_log_entity_check;
ALTER TABLE public.admin_audit_log ADD CONSTRAINT admin_audit_log_entity_check
  CHECK (entity IN ('customer', 'property', 'location_group', 'activation', 'calendar_feed', 'calendar_job', 'calendar_discrepancy'));
ALTER TABLE public.rental_job_finances DROP CONSTRAINT IF EXISTS rental_job_finances_quote_shape;
ALTER TABLE public.jobs DROP CONSTRAINT IF EXISTS jobs_rental_charge_shape;
ALTER TABLE public.jobs ADD CONSTRAINT jobs_rental_charge_shape CHECK (rental_charge IS NULL OR (
  jsonb_typeof(rental_charge) = 'object' AND NOT ((rental_charge->>'version') IS DISTINCT FROM 'rental-charge-v1')));
DROP FUNCTION IF EXISTS public.rental_charge_v2_reconciles(jsonb);
COMMIT;
