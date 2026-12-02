-- 0081: Price and cleaner-pay overrides (Phase 3B M3; PRD v1.2 §7, §8.9).
--
-- OWNER-APPLIED ONLY, after 0076–0079. Rehearse on TEST first. Never `drizzle-kit push`.
-- Safe to run twice (IF NOT EXISTS / CREATE OR REPLACE on functions this file owns).
-- Rollback: db/supabase/rollbacks/0081_rollback.sql (refuses once overrides or v2 receipts exist).
--
-- This file creates NEW functions and triggers only. It re-creates none of the existing
-- money guards (charge_guard, guard_rental_financial_job, assignment_freeze_working_rate,
-- protect_prepaid_history, residential_v2_guard_receipt), so production keeps its own
-- bodies. The only existing object it changes is the receipt shape CHECK, widened from
-- v1 to v1│v2 with the v2 reconciliation rule inside the CHECK.
--
-- Money rules enforced here (PRD FR-A9.2–A9.7, B-D15, owner answers 2 Dec):
--   * receipt v2: whole cents, lines sum to the amount, only the term discount is
--     negative, $0 = waived with no charge, a job_total line stands alone, no promo with
--     job_total;
--   * job overrides only before the price is frozen ("price is locked");
--   * promo and job_total never combine (both orders);
--   * no unit override while a legacy price_override_cents applies, except a cutover
--     base row, which needs a Super Admin, the client's written confirmation reference
--     (Q-C2) and an effective date at least 7 days out (O-2);
--   * pay overrides: $1–$1,000, separate table from price, Super Admin above engine pay
--     (O-3; unit-scope always), re-checked and frozen at assignment;
--   * every create/revoke writes admin_audit_log (append-only, 0076).
--
-- Client sources: N-Q08, N-D2, N-D4, N-T6, S23 §04, S23 T09/T18, D01.7b (PRD App. A).
BEGIN;
SET LOCAL lock_timeout = '5s';

DO $$ BEGIN
  IF to_regclass('public.admin_audit_log') IS NULL THEN RAISE EXCEPTION 'Apply 0076 before 0081'; END IF;
  IF to_regclass('public.calendar_discrepancies') IS NULL THEN RAISE EXCEPTION 'Apply 0079 before 0081'; END IF;
END $$;

-- 1. Receipt v2 reconciliation (FR-A9.3). IMMUTABLE so it can sit inside the CHECK.
CREATE OR REPLACE FUNCTION public.rental_charge_v2_reconciles(c jsonb) RETURNS boolean
LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog AS $$
DECLARE
  l jsonb; total numeric := 0; n int := 0; has_total boolean := false;
  amount numeric; per_clean numeric; drain numeric; charge numeric; waived boolean; skipped boolean;
BEGIN
  IF jsonb_typeof(c->'amountCents') <> 'number' OR jsonb_typeof(c->'perCleanCents') <> 'number'
     OR jsonb_typeof(c->'drainCents') <> 'number' OR jsonb_typeof(c->'chargeAmountCents') <> 'number'
     OR jsonb_typeof(c->'waived') <> 'boolean' OR jsonb_typeof(c->'skippedPayment') <> 'boolean'
     OR jsonb_typeof(c->'drainDue') <> 'boolean' OR jsonb_typeof(c->'lines') <> 'array'
     OR jsonb_typeof(c->'overrideIds') <> 'array' THEN RETURN false; END IF;
  amount := (c->>'amountCents')::numeric; per_clean := (c->>'perCleanCents')::numeric;
  drain := (c->>'drainCents')::numeric; charge := (c->>'chargeAmountCents')::numeric;
  waived := (c->>'waived')::boolean; skipped := (c->>'skippedPayment')::boolean;
  IF amount <> trunc(amount) OR per_clean <> trunc(per_clean) OR drain <> trunc(drain) OR charge <> trunc(charge)
     OR amount < 0 OR per_clean < 0 OR drain < 0 OR charge < 0 OR amount <> per_clean + drain THEN RETURN false; END IF;
  FOR l IN SELECT * FROM jsonb_array_elements(c->'lines') LOOP
    n := n + 1;
    IF jsonb_typeof(l->'cents') <> 'number' OR (l->>'cents')::numeric <> trunc((l->>'cents')::numeric)
       OR l->>'component' NOT IN ('base','pet','laundry','hot_tub_service','hot_tub_drain','term_discount','job_total')
       OR l->>'source' NOT IN ('engine','unit_override','job_override')
       OR ((l->>'cents')::numeric < 0 AND l->>'component' <> 'term_discount')
       OR ((l->>'cents')::numeric > 0 AND l->>'component' = 'term_discount') THEN RETURN false; END IF;
    IF l->>'component' = 'job_total' THEN has_total := true; END IF;
    total := total + (l->>'cents')::numeric;
  END LOOP;
  IF total <> amount OR (has_total AND (n <> 1 OR drain <> 0 OR jsonb_typeof(c->'promo') = 'object')) THEN RETURN false; END IF;
  IF waived <> (amount = 0) THEN RETURN false; END IF;
  IF jsonb_array_length(c->'overrideIds') = 0 AND NOT waived THEN RETURN false; END IF;
  IF waived OR skipped THEN
    RETURN charge = 0 AND (c->'promo' IS NULL OR jsonb_typeof(c->'promo') = 'null');
  END IF;
  RETURN charge >= 50 AND amount >= 50 AND charge + COALESCE((c->'promo'->>'discountAmountCents')::numeric, 0) = amount;
END $$;
REVOKE ALL ON FUNCTION public.rental_charge_v2_reconciles(jsonb) FROM PUBLIC, anon, authenticated;

ALTER TABLE public.jobs DROP CONSTRAINT IF EXISTS jobs_rental_charge_shape;
ALTER TABLE public.jobs ADD CONSTRAINT jobs_rental_charge_shape CHECK (rental_charge IS NULL OR (
  jsonb_typeof(rental_charge) = 'object' AND (
    rental_charge->>'version' = 'rental-charge-v1'
    OR (rental_charge->>'version' = 'rental-charge-v2' AND public.rental_charge_v2_reconciles(rental_charge))))) NOT VALID;
ALTER TABLE public.jobs VALIDATE CONSTRAINT jobs_rental_charge_shape;

-- rental_job_finances.quote (3A contracts) had no shape CHECK; it gets the same rule.
-- Existing quotes are v1 (TEST: 15, production: 0), so VALIDATE passes.
ALTER TABLE public.rental_job_finances DROP CONSTRAINT IF EXISTS rental_job_finances_quote_shape;
ALTER TABLE public.rental_job_finances ADD CONSTRAINT rental_job_finances_quote_shape CHECK (
  jsonb_typeof(quote) = 'object' AND (
    quote->>'version' = 'rental-charge-v1'
    OR (quote->>'version' = 'rental-charge-v2' AND public.rental_charge_v2_reconciles(quote)))) NOT VALID;
ALTER TABLE public.rental_job_finances VALIDATE CONSTRAINT rental_job_finances_quote_shape;

-- 2. Audit entities for overrides.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.admin_audit_log'::regclass
                 AND conname = 'admin_audit_log_entity_check' AND pg_get_constraintdef(oid) LIKE '%price_override%') THEN
    ALTER TABLE public.admin_audit_log DROP CONSTRAINT IF EXISTS admin_audit_log_entity_check;
    ALTER TABLE public.admin_audit_log ADD CONSTRAINT admin_audit_log_entity_check
      CHECK (entity IN ('customer', 'property', 'location_group', 'activation', 'calendar_feed', 'calendar_job',
                        'calendar_discrepancy', 'price_override', 'pay_override'));
  END IF;
END $$;

-- 3. Price overrides (B-D7, FR-A9.1–A9.5).
CREATE TABLE IF NOT EXISTS public.price_overrides (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  scope text NOT NULL CHECK (scope IN ('property', 'job')),
  property_id uuid NOT NULL REFERENCES public.properties(id),
  job_id uuid REFERENCES public.jobs(id),
  component text NOT NULL CHECK (component IN ('base', 'pet', 'laundry', 'hot_tub_service', 'hot_tub_drain', 'job_total')),
  amount_cents integer NOT NULL CHECK (amount_cents BETWEEN 0 AND 1000000),
  reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 5 AND 1000),
  effective_from date NOT NULL,
  source text NOT NULL DEFAULT 'admin' CHECK (source IN ('admin', 'cutover')),
  client_confirmation text,
  legacy_cents integer,
  created_by text NOT NULL,
  created_by_user_id uuid NOT NULL REFERENCES public.users(id),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  request_id text UNIQUE,
  revoked_at timestamptz,
  revoked_by text,
  revoke_reason text,
  revoke_request_id text UNIQUE,
  CONSTRAINT price_overrides_scope CHECK ((scope = 'property' AND job_id IS NULL AND component <> 'job_total')
                                       OR (scope = 'job' AND job_id IS NOT NULL)),
  CONSTRAINT price_overrides_cutover CHECK (
    (source = 'admin' AND client_confirmation IS NULL AND legacy_cents IS NULL)
    OR (source = 'cutover' AND scope = 'property' AND component = 'base' AND legacy_cents > 0
        AND length(btrim(coalesce(client_confirmation, ''))) BETWEEN 5 AND 500)),
  CONSTRAINT price_overrides_revoke CHECK ((revoked_at IS NULL) = (revoked_by IS NULL)
                                        AND (revoked_at IS NULL) = (revoke_reason IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS price_overrides_live_unit ON public.price_overrides (property_id, component, effective_from)
  WHERE scope = 'property' AND revoked_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS price_overrides_live_job ON public.price_overrides (job_id, component)
  WHERE scope = 'job' AND revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS price_overrides_property ON public.price_overrides (property_id, created_at);
ALTER TABLE public.price_overrides ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.price_overrides FROM PUBLIC, anon, authenticated;

-- A job's price is frozen once a receipt, a 3A finance quote or any payment identity exists,
-- or once it left the unassigned/assigned states (FR-A9.2 "price is locked").
CREATE OR REPLACE FUNCTION public.job_price_is_locked(target uuid) RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog, public AS $$
  SELECT j.rental_charge IS NOT NULL OR j.payment_intent_id IS NOT NULL OR j.payment_status IS NOT NULL
      OR j.status IS NULL OR j.status::text NOT IN ('unassigned', 'assigned')
      OR EXISTS (SELECT 1 FROM public.rental_job_finances f WHERE f.job_id = j.id)
  FROM public.jobs j WHERE j.id = target
$$;
REVOKE ALL ON FUNCTION public.job_price_is_locked(uuid) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.guard_price_override() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE
  actor_role text; p record; j record; today date := (clock_timestamp() AT TIME ZONE 'America/New_York')::date;
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'price_override_history_is_append_only'; END IF;
  IF TG_OP = 'UPDATE' THEN
    IF OLD.revoked_at IS NOT NULL OR NEW.revoked_at IS NULL
       OR (to_jsonb(NEW) - 'revoked_at' - 'revoked_by' - 'revoke_reason' - 'revoke_request_id')
          IS DISTINCT FROM (to_jsonb(OLD) - 'revoked_at' - 'revoked_by' - 'revoke_reason' - 'revoke_request_id') THEN
      RAISE EXCEPTION 'price_override_is_immutable: only a single revoke is allowed';
    END IF;
    IF OLD.scope = 'job' AND public.job_price_is_locked(OLD.job_id) THEN
      RAISE EXCEPTION 'price is locked: the job''s price is already frozen';
    END IF;
    NEW.revoked_at := clock_timestamp();
    RETURN NEW;
  END IF;

  NEW.created_at := clock_timestamp();
  NEW.revoked_at := NULL; NEW.revoked_by := NULL; NEW.revoke_reason := NULL; NEW.revoke_request_id := NULL;
  SELECT u.role INTO actor_role FROM public.users u WHERE u.id = NEW.created_by_user_id;
  IF actor_role IS NULL OR actor_role NOT IN ('admin', 'super_admin') THEN
    RAISE EXCEPTION 'price_override_requires_admin';
  END IF;
  SELECT pr.id, pr.service_type, COALESCE(pr.price_override_cents, 0) AS legacy INTO p
    FROM public.properties pr WHERE pr.id = NEW.property_id FOR SHARE;
  IF p.id IS NULL OR p.service_type IS DISTINCT FROM 'vacation_rental_subscription' THEN
    RAISE EXCEPTION 'price_override_rental_only';
  END IF;

  IF NEW.scope = 'job' THEN
    SELECT jb.id, jb.property_id, jb.service_type, jb.promo_code_id, jb.subscription_id INTO j
      FROM public.jobs jb WHERE jb.id = NEW.job_id FOR UPDATE;
    IF j.id IS NULL OR j.property_id IS DISTINCT FROM NEW.property_id OR j.service_type IS DISTINCT FROM 'vacation_rental_subscription' THEN
      RAISE EXCEPTION 'price_override_job_mismatch';
    END IF;
    IF public.job_price_is_locked(NEW.job_id) THEN
      RAISE EXCEPTION 'price is locked: the job''s price is already frozen';
    END IF;
    IF NEW.component = 'job_total' AND j.promo_code_id IS NOT NULL THEN
      RAISE EXCEPTION 'promo_and_job_total_cannot_combine';
    END IF;
    -- Under a legacy custom price (absorbs every add-on) only a whole-job total is
    -- unambiguous, until an accepted cutover base row covers this clean's day.
    IF NEW.component <> 'job_total' AND p.legacy > 0 AND NOT EXISTS (
         SELECT 1 FROM public.price_overrides c, public.jobs jb
          WHERE jb.id = NEW.job_id AND c.property_id = NEW.property_id AND c.source = 'cutover' AND c.revoked_at IS NULL
            AND c.effective_from <= (jb.check_in_time AT TIME ZONE 'America/New_York')::date) THEN
      RAISE EXCEPTION 'legacy_custom_price_applies: only a whole-job total can override this clean';
    END IF;
    -- M3-Q4: the originating unit's first clean settles at the prepaid amount.
    IF EXISTS (SELECT 1 FROM public.rental_finance_contracts c
               WHERE c.subscription_id = j.subscription_id AND c.entitlement_id IS NOT NULL
                 AND NOT EXISTS (SELECT 1 FROM public.prepaid_entries e
                                 WHERE e.entitlement_id = c.entitlement_id AND e.kind = 'application')) THEN
      RAISE EXCEPTION 'first_clean_is_prepaid: job price overrides wait until the prepaid first clean is applied';
    END IF;
    NEW.effective_from := today;
  ELSE
    IF NEW.effective_from < today THEN RAISE EXCEPTION 'price_override_effective_date_in_past'; END IF;
    IF NEW.source = 'admin' AND p.legacy > 0 THEN
      RAISE EXCEPTION 'legacy_custom_price_applies: use the existing-override cutover review';
    END IF;
    IF NEW.source = 'cutover' THEN
      IF actor_role <> 'super_admin' THEN RAISE EXCEPTION 'cutover_requires_super_admin'; END IF;
      IF p.legacy <= 0 OR NEW.legacy_cents IS DISTINCT FROM p.legacy THEN RAISE EXCEPTION 'cutover_legacy_mismatch'; END IF;
      IF NEW.effective_from < today + 7 THEN RAISE EXCEPTION 'cutover_notice_period: effective date must be at least 7 days out'; END IF;
    END IF;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.guard_price_override() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS guard_price_override ON public.price_overrides;
CREATE TRIGGER guard_price_override BEFORE INSERT OR UPDATE OR DELETE ON public.price_overrides
  FOR EACH ROW EXECUTE FUNCTION public.guard_price_override();

-- Promo cannot join a job that carries a live job_total (the other order is above).
CREATE OR REPLACE FUNCTION public.guard_job_promo_job_total() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF NEW.promo_code_id IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.promo_code_id IS DISTINCT FROM OLD.promo_code_id)
     AND EXISTS (SELECT 1 FROM public.price_overrides o WHERE o.job_id = NEW.id AND o.scope = 'job'
                 AND o.component = 'job_total' AND o.revoked_at IS NULL) THEN
    RAISE EXCEPTION 'promo_and_job_total_cannot_combine';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.guard_job_promo_job_total() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS guard_job_promo_job_total ON public.jobs;
CREATE TRIGGER guard_job_promo_job_total BEFORE INSERT OR UPDATE OF promo_code_id ON public.jobs
  FOR EACH ROW EXECUTE FUNCTION public.guard_job_promo_job_total();

-- 4. Cleaner pay overrides (FR-A9.6, B-D15). Separate from price by design.
CREATE TABLE IF NOT EXISTS public.pay_overrides (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  scope text NOT NULL CHECK (scope IN ('property', 'job')),
  property_id uuid NOT NULL REFERENCES public.properties(id),
  job_id uuid REFERENCES public.jobs(id),
  cleaner_id uuid REFERENCES public.cleaners(id),
  amount_cents integer NOT NULL CHECK (amount_cents BETWEEN 100 AND 100000),
  reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 5 AND 1000),
  engine_pay_cents integer,
  approved_by text NOT NULL,
  approved_by_user_id uuid NOT NULL REFERENCES public.users(id),
  approver_role text NOT NULL DEFAULT 'admin' CHECK (approver_role IN ('admin', 'super_admin')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  request_id text UNIQUE,
  revoked_at timestamptz,
  revoked_by text,
  revoke_reason text,
  revoke_request_id text UNIQUE,
  CONSTRAINT pay_overrides_scope CHECK ((scope = 'property' AND job_id IS NULL) OR (scope = 'job' AND job_id IS NOT NULL)),
  CONSTRAINT pay_overrides_revoke CHECK ((revoked_at IS NULL) = (revoked_by IS NULL) AND (revoked_at IS NULL) = (revoke_reason IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS pay_overrides_live_unit ON public.pay_overrides
  (property_id, COALESCE(cleaner_id, '00000000-0000-0000-0000-000000000000'::uuid))
  WHERE scope = 'property' AND revoked_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS pay_overrides_live_job ON public.pay_overrides
  (job_id, COALESCE(cleaner_id, '00000000-0000-0000-0000-000000000000'::uuid))
  WHERE scope = 'job' AND revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS pay_overrides_property ON public.pay_overrides (property_id, created_at);
ALTER TABLE public.pay_overrides ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.pay_overrides FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.guard_pay_override() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE actor_role text; p record; j record; rate integer;
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'pay_override_history_is_append_only'; END IF;
  IF TG_OP = 'UPDATE' THEN
    IF OLD.revoked_at IS NOT NULL OR NEW.revoked_at IS NULL
       OR (to_jsonb(NEW) - 'revoked_at' - 'revoked_by' - 'revoke_reason' - 'revoke_request_id')
          IS DISTINCT FROM (to_jsonb(OLD) - 'revoked_at' - 'revoked_by' - 'revoke_reason' - 'revoke_request_id') THEN
      RAISE EXCEPTION 'pay_override_is_immutable: only a single revoke is allowed';
    END IF;
    NEW.revoked_at := clock_timestamp();
    RETURN NEW;
  END IF;
  NEW.created_at := clock_timestamp();
  NEW.revoked_at := NULL; NEW.revoked_by := NULL; NEW.revoke_reason := NULL; NEW.revoke_request_id := NULL;
  SELECT u.role INTO actor_role FROM public.users u WHERE u.id = NEW.approved_by_user_id;
  IF actor_role IS NULL OR actor_role NOT IN ('admin', 'super_admin') THEN RAISE EXCEPTION 'pay_override_requires_admin'; END IF;
  NEW.approver_role := actor_role;
  SELECT pr.id, pr.service_type INTO p FROM public.properties pr WHERE pr.id = NEW.property_id;
  IF p.id IS NULL OR p.service_type IS DISTINCT FROM 'vacation_rental_subscription' THEN RAISE EXCEPTION 'pay_override_rental_only'; END IF;
  IF NEW.cleaner_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.cleaners c WHERE c.id = NEW.cleaner_id) THEN
    RAISE EXCEPTION 'pay_override_unknown_cleaner';
  END IF;
  NEW.engine_pay_cents := NULL;
  IF NEW.scope = 'job' THEN
    SELECT jb.id, jb.property_id, jb.service_type, jb.status::text AS status, jb.expected_hours INTO j
      FROM public.jobs jb WHERE jb.id = NEW.job_id;
    IF j.id IS NULL OR j.property_id IS DISTINCT FROM NEW.property_id OR j.service_type IS DISTINCT FROM 'vacation_rental_subscription' THEN
      RAISE EXCEPTION 'pay_override_job_mismatch';
    END IF;
    IF j.status NOT IN ('unassigned', 'assigned') THEN RAISE EXCEPTION 'pay_override_job_started'; END IF;
    SELECT COALESCE(NULLIF(c.hourly_rate_cents, 0), 1700) INTO rate FROM public.cleaners c WHERE c.id = NEW.cleaner_id;
    NEW.engine_pay_cents := round(COALESCE(j.expected_hours, 0) * COALESCE(rate, 1700));
  END IF;
  -- O-3 (owner default: any amount above engine pay). Unit-scope rows apply to jobs not
  -- yet known, so they always need a Super Admin; every freeze re-checks (section 5).
  IF (NEW.scope = 'property' OR NEW.amount_cents > NEW.engine_pay_cents) AND actor_role <> 'super_admin' THEN
    RAISE EXCEPTION 'pay_override_requires_super_admin';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.guard_pay_override() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS guard_pay_override ON public.pay_overrides;
CREATE TRIGGER guard_pay_override BEFORE INSERT OR UPDATE OR DELETE ON public.pay_overrides
  FOR EACH ROW EXECUTE FUNCTION public.guard_pay_override();

-- 5. Freeze the pay override at assignment (like frozen_hourly_rate_cents). The trigger
-- name sorts directly after ops_freeze_working_rate, so the frozen rate is already set.
ALTER TABLE public.jobs_to_cleaners
  ADD COLUMN IF NOT EXISTS frozen_pay_override_cents integer,
  ADD COLUMN IF NOT EXISTS pay_override_id uuid REFERENCES public.pay_overrides(id);
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.jobs_to_cleaners'::regclass AND conname = 'jobs_to_cleaners_pay_override') THEN
    ALTER TABLE public.jobs_to_cleaners ADD CONSTRAINT jobs_to_cleaners_pay_override CHECK (
      (frozen_pay_override_cents IS NULL) = (pay_override_id IS NULL) AND (frozen_pay_override_cents IS NULL OR frozen_pay_override_cents >= 100));
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.assignment_freeze_pay_override() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE j record; o record; engine numeric;
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.role::text IN ('primary', 'laundry_lead') THEN
    NEW.frozen_pay_override_cents := OLD.frozen_pay_override_cents; NEW.pay_override_id := OLD.pay_override_id;
    RETURN NEW;
  END IF;
  NEW.frozen_pay_override_cents := NULL; NEW.pay_override_id := NULL;
  IF NEW.role::text NOT IN ('primary', 'laundry_lead') THEN RETURN NEW; END IF;
  SELECT jb.property_id, jb.service_type, jb.expected_hours INTO j FROM public.jobs jb WHERE jb.id = NEW.job_id;
  IF j.service_type IS DISTINCT FROM 'vacation_rental_subscription' THEN RETURN NEW; END IF;
  engine := round(COALESCE(j.expected_hours, 0) * COALESCE(NEW.frozen_hourly_rate_cents,
            (SELECT NULLIF(c.hourly_rate_cents, 0) FROM public.cleaners c WHERE c.id = NEW.cleaner_id), 1700));
  -- Freeze re-check (O-3): an Admin-approved row that is above THIS cleaner's engine pay
  -- (lower rate, or fewer hours since it was saved) is not applied; the next valid row in
  -- precedence order, or engine pay, is frozen. Assignment never fails on an override.
  SELECT po.id, po.amount_cents INTO o FROM public.pay_overrides po
   WHERE po.revoked_at IS NULL
     AND ((po.scope = 'job' AND po.job_id = NEW.job_id) OR (po.scope = 'property' AND po.property_id = j.property_id))
     AND (po.cleaner_id IS NULL OR po.cleaner_id = NEW.cleaner_id)
     AND (po.approver_role = 'super_admin' OR po.amount_cents <= engine)
   ORDER BY (po.scope = 'job') DESC, (po.cleaner_id IS NOT NULL) DESC, po.created_at DESC
   LIMIT 1;
  IF o.id IS NULL THEN RETURN NEW; END IF;
  NEW.frozen_pay_override_cents := o.amount_cents; NEW.pay_override_id := o.id;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.assignment_freeze_pay_override() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS ops_freeze_working_rate_pay_override ON public.jobs_to_cleaners;
CREATE TRIGGER ops_freeze_working_rate_pay_override BEFORE INSERT OR UPDATE ON public.jobs_to_cleaners
  FOR EACH ROW EXECUTE FUNCTION public.assignment_freeze_pay_override();

-- 6. Audit every create and revoke (FR-A9.7), in the same statement as the change.
CREATE OR REPLACE FUNCTION public.audit_money_override() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE entity text := CASE TG_TABLE_NAME WHEN 'price_overrides' THEN 'price_override' ELSE 'pay_override' END;
  row_json jsonb := to_jsonb(NEW);
BEGIN
  -- The two tables have different columns, so read them through jsonb (a direct
  -- NEW.created_by on a pay_overrides row is a runtime error even inside a CASE).
  IF TG_OP = 'INSERT' THEN
    INSERT INTO public.admin_audit_log (actor, entity, entity_id, action, before, after, reason, request_id)
    VALUES (COALESCE(row_json->>'created_by', row_json->>'approved_by'),
            entity, NEW.id, CASE WHEN row_json->>'source' = 'cutover' THEN 'cutover_accept' ELSE 'create' END,
            NULL, row_json, NEW.reason, NEW.request_id);
  ELSE
    INSERT INTO public.admin_audit_log (actor, entity, entity_id, action, before, after, reason, request_id)
    VALUES (NEW.revoked_by, entity, NEW.id, 'revoke', to_jsonb(OLD), to_jsonb(NEW), NEW.revoke_reason, NEW.revoke_request_id);
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION public.audit_money_override() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS audit_price_override ON public.price_overrides;
CREATE TRIGGER audit_price_override AFTER INSERT OR UPDATE ON public.price_overrides
  FOR EACH ROW EXECUTE FUNCTION public.audit_money_override();
DROP TRIGGER IF EXISTS audit_pay_override ON public.pay_overrides;
CREATE TRIGGER audit_pay_override AFTER INSERT OR UPDATE ON public.pay_overrides
  FOR EACH ROW EXECUTE FUNCTION public.audit_money_override();

COMMIT;
