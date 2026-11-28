-- 0074: Drop the temporary phase-name compatibility layer left by 0073.
--
-- OWNER-APPLIED ONLY, and only after BOTH are true on the target database:
--   1. the build that uses the new names is deployed and healthy there; and
--   2. every build that uses old names has been retired (web, scheduled jobs and
--      old deploy links) and rolling back to it has been ruled out. Query
--      statistics showing no old-name use support this but cannot prove it.
--      Anything still using an old name fails after this.
-- Removes 22 views and 4 wrapper functions. No table, data or grant is touched.
BEGIN;
SET LOCAL lock_timeout = '5s';

DO $pre$
BEGIN
 IF to_regclass('public.assignment_offers') IS NULL OR to_regclass('public.audit_events') IS NULL THEN
  RAISE EXCEPTION '0074: apply 0073 first';
 END IF;
END
$pre$;

DROP VIEW IF EXISTS public.phase2c_assignment_runs RESTRICT;
DROP VIEW IF EXISTS public.phase2c_audit RESTRICT;
DROP VIEW IF EXISTS public.phase2c_availability_days RESTRICT;
DROP VIEW IF EXISTS public.phase2c_evidence_drafts RESTRICT;
DROP VIEW IF EXISTS public.phase2c_property_checklists RESTRICT;
DROP VIEW IF EXISTS public.phase2c_property_exclusions RESTRICT;
DROP VIEW IF EXISTS public.phase2c_property_policy RESTRICT;
DROP VIEW IF EXISTS public.phase2c_public_job_notes RESTRICT;
DROP VIEW IF EXISTS public.phase2c_reminder_deliveries RESTRICT;
DROP VIEW IF EXISTS public.phase2c_residential_checkout_attempts RESTRICT;
DROP VIEW IF EXISTS public.phase3a_assignment_offers RESTRICT;
DROP VIEW IF EXISTS public.phase3a_coverage_alerts RESTRICT;
DROP VIEW IF EXISTS public.phase3a_lifecycle_actions RESTRICT;
DROP VIEW IF EXISTS public.phase3a_message_status RESTRICT;
DROP VIEW IF EXISTS public.phase3a_notification_events RESTRICT;
DROP VIEW IF EXISTS public.phase3a_offer_events RESTRICT;
DROP VIEW IF EXISTS public.phase3a_offer_jobs RESTRICT;
DROP VIEW IF EXISTS public.phase3a_priority_events RESTRICT;
DROP VIEW IF EXISTS public.phase3a_priority_move_approvals RESTRICT;
DROP VIEW IF EXISTS public.phase3a_priority_notices RESTRICT;
DROP VIEW IF EXISTS public.phase3a_priority_plans RESTRICT;
DROP VIEW IF EXISTS public.phase3a_reconfirmations RESTRICT;

DROP FUNCTION IF EXISTS public.phase3a_assert_candidate(uuid, uuid, uuid, text) RESTRICT;
DROP FUNCTION IF EXISTS public.phase3a_assert_priority_candidate(uuid, uuid, uuid, text, uuid) RESTRICT;
DROP FUNCTION IF EXISTS public.phase3a_candidate_is_eligible(uuid, uuid, uuid, text) RESTRICT;
DROP FUNCTION IF EXISTS public.phase3a_priority_fingerprint(uuid) RESTRICT;

DO $post$
DECLARE n int;
BEGIN
 SELECT count(*) INTO n FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relname ~ '^phase(2c|3a)_';
 IF n <> 0 THEN RAISE EXCEPTION '0074 post: % phase-named relations remain', n; END IF;
 SELECT count(*) INTO n FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname ~ '^phase(2c|3a)_';
 IF n <> 0 THEN RAISE EXCEPTION '0074 post: % phase-named functions remain', n; END IF;
END
$post$;

COMMIT;
