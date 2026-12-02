-- Rollback for 0077. OWNER-APPLIED ONLY. Refuses if any saved_card_no_prepayment
-- contract exists: those rows are financial history and cannot be removed
-- (protect_prepaid_history); roll the code forward instead.
-- Restores the 0067 policy CHECK, NOT NULL and the 0067 function body exactly.
BEGIN;
SET LOCAL lock_timeout = '5s';
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM public.rental_finance_contracts WHERE entitlement_id IS NULL OR policy <> 'property_prepaid_separate_fee_v1') THEN
    RAISE EXCEPTION '0077 rollback refused: saved_card_no_prepayment contracts exist';
  END IF;
END $$;
ALTER TABLE public.rental_finance_contracts DROP CONSTRAINT IF EXISTS rental_finance_contracts_entitlement_policy_check;
ALTER TABLE public.rental_finance_contracts DROP CONSTRAINT IF EXISTS rental_finance_contracts_policy_check;
ALTER TABLE public.rental_finance_contracts ADD CONSTRAINT rental_finance_contracts_policy_check CHECK (policy='property_prepaid_separate_fee_v1');
ALTER TABLE public.rental_finance_contracts ALTER COLUMN entitlement_id SET NOT NULL;
CREATE OR REPLACE FUNCTION public.check_rental_finance_identity() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
DECLARE c public.rental_finance_contracts; s public.subscriptions; e public.prepaid_entitlements;
BEGIN
 IF TG_TABLE_NAME='rental_finance_contracts' THEN
  SELECT * INTO s FROM public.subscriptions WHERE id=NEW.subscription_id;
  SELECT * INTO e FROM public.prepaid_entitlements WHERE id=NEW.entitlement_id;
  IF s.customer_id<>NEW.customer_id OR s.property_id<>NEW.property_id OR e.customer_id<>NEW.customer_id OR e.property_id<>NEW.property_id
    OR NOT EXISTS(SELECT 1 FROM public.properties WHERE id=NEW.property_id AND customer_id=NEW.customer_id) THEN RAISE EXCEPTION 'Financial contract ownership mismatch'; END IF;
  IF NEW.reactivation_terms IS NULL THEN
   IF s.first_clean_payment_id IS DISTINCT FROM e.source_payment_id THEN RAISE EXCEPTION 'Funding provenance mismatch'; END IF;
  ELSE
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
COMMIT;
