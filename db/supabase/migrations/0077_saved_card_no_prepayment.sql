-- 0077: Later-added rental units use the saved card with no prepayment
-- (Phase 3B M1; PRD v1.2 §7, FR-A2.10/FR-A2.11; D01.3a-c, N-A5).
--
-- OWNER-APPLIED ONLY, after 0076. Rehearse on TEST first. Safe to run twice.
-- Rollback: db/supabase/rollbacks/0077_rollback.sql (refuses once a
-- saved_card_no_prepayment contract exists).
--
-- 1. rental_finance_contracts.entitlement_id becomes nullable, but ONLY for the new
--    policy: CHECK (policy = 'saved_card_no_prepayment') = (entitlement_id IS NULL).
-- 2. check_rental_finance_identity() gets an explicit no-prepayment branch. Before
--    this, a NULL entitlement made the ownership comparisons NULL, so they passed
--    silently. Now:
--      * the subscription must exist and match customer and property exactly;
--      * the property must belong to the customer;
--      * a no-prepayment contract needs no first-clean payment on its subscription,
--        and the customer must already hold a prepaid entitlement (one prepayment
--        per account, D01.3a; later units pay nothing upfront, D01.3b);
--      * the prepaid branch is unchanged except that it now also refuses a missing
--        entitlement row and uses IS DISTINCT FROM.
--    The jobs branch (trigger check_reactivated_job_dates) is unchanged.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE public.rental_finance_contracts ALTER COLUMN entitlement_id DROP NOT NULL;

DO $$
DECLARE def text;
BEGIN
  SELECT pg_get_constraintdef(oid) INTO def FROM pg_constraint
   WHERE conrelid = 'public.rental_finance_contracts'::regclass AND conname = 'rental_finance_contracts_policy_check';
  IF def IS NULL THEN RAISE EXCEPTION '0077: rental_finance_contracts_policy_check missing'; END IF;
  IF def NOT LIKE '%saved_card_no_prepayment%' THEN
    IF def NOT LIKE '%property_prepaid_separate_fee_v1%' THEN
      RAISE EXCEPTION '0077: unexpected policy check: %', def;
    END IF;
    ALTER TABLE public.rental_finance_contracts DROP CONSTRAINT rental_finance_contracts_policy_check;
    ALTER TABLE public.rental_finance_contracts ADD CONSTRAINT rental_finance_contracts_policy_check
      CHECK (policy IN ('property_prepaid_separate_fee_v1', 'saved_card_no_prepayment'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.rental_finance_contracts'::regclass
                  AND conname = 'rental_finance_contracts_entitlement_policy_check') THEN
    ALTER TABLE public.rental_finance_contracts ADD CONSTRAINT rental_finance_contracts_entitlement_policy_check
      CHECK ((policy = 'saved_card_no_prepayment') = (entitlement_id IS NULL));
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.check_rental_finance_identity() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
DECLARE c public.rental_finance_contracts; s public.subscriptions; e public.prepaid_entitlements;
BEGIN
 IF TG_TABLE_NAME='rental_finance_contracts' THEN
  SELECT * INTO s FROM public.subscriptions WHERE id=NEW.subscription_id;
  IF s.id IS NULL OR s.customer_id IS DISTINCT FROM NEW.customer_id OR s.property_id IS DISTINCT FROM NEW.property_id
    OR NOT EXISTS(SELECT 1 FROM public.properties WHERE id=NEW.property_id AND customer_id=NEW.customer_id) THEN RAISE EXCEPTION 'Financial contract ownership mismatch'; END IF;
  IF NEW.entitlement_id IS NULL THEN
   -- saved_card_no_prepayment (CHECK pins the policy): a later unit of an account
   -- that already made its one first-clean prepayment.
   IF NEW.reactivation_terms IS NULL AND s.first_clean_payment_id IS NOT NULL THEN RAISE EXCEPTION 'No-prepayment contract cannot carry a first-clean payment'; END IF;
   IF NOT EXISTS(SELECT 1 FROM public.prepaid_entitlements WHERE customer_id=NEW.customer_id) THEN RAISE EXCEPTION 'No-prepayment contract requires the account''s first-clean prepayment'; END IF;
  ELSE
   SELECT * INTO e FROM public.prepaid_entitlements WHERE id=NEW.entitlement_id;
   IF e.id IS NULL OR e.customer_id IS DISTINCT FROM NEW.customer_id OR e.property_id IS DISTINCT FROM NEW.property_id THEN RAISE EXCEPTION 'Financial contract ownership mismatch'; END IF;
   IF NEW.reactivation_terms IS NULL THEN
    IF s.first_clean_payment_id IS DISTINCT FROM e.source_payment_id THEN RAISE EXCEPTION 'Funding provenance mismatch'; END IF;
   END IF;
  END IF;
  IF NEW.reactivation_terms IS NOT NULL THEN
   IF s.start_date IS DISTINCT FROM (NEW.reactivation_terms->>'startDate')::date OR s.end_date IS DISTINCT FROM (NEW.reactivation_terms->>'endDate')::date
    OR s.end_date<s.start_date+30 OR s.first_clean_payment_id IS NOT NULL THEN RAISE EXCEPTION 'Reactivation term mismatch'; END IF;
  END IF;
 ELSE
  SELECT * INTO c FROM public.rental_finance_contracts WHERE subscription_id=NEW.subscription_id;
  IF c.reactivation_terms IS NOT NULL AND NEW.check_in_time IS NOT NULL AND
    ((NEW.check_in_time AT TIME ZONE 'America/New_York')::date NOT BETWEEN (c.reactivation_terms->>'startDate')::date AND (c.reactivation_terms->>'endDate')::date) THEN RAISE EXCEPTION 'Clean is outside reactivated term'; END IF;
 END IF;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.check_rental_finance_identity() FROM PUBLIC, anon, authenticated;

DO $$ BEGIN
  IF (SELECT attnotnull FROM pg_attribute WHERE attrelid = 'public.rental_finance_contracts'::regclass AND attname = 'entitlement_id')
     OR NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.rental_finance_contracts'::regclass AND conname = 'rental_finance_contracts_entitlement_policy_check')
     OR NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'check_rental_finance_identity' AND tgrelid = 'public.rental_finance_contracts'::regclass)
     OR NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'check_reactivated_job_dates' AND tgrelid = 'public.jobs'::regclass) THEN
    RAISE EXCEPTION '0077 post: objects missing';
  END IF;
END $$;

COMMIT;
