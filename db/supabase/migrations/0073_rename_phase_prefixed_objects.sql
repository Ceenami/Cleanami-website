-- 0073: Replace project-phase prefixes (phase2c_/phase3a_) with domain names.
--
-- OWNER-APPLIED ONLY. Apply to TEST first, then production.
-- Generated from a read-only catalog snapshot of production taken 2026-11-28
-- (TEST identical apart from CRLF line endings in function sources); generator and
-- reviewed naming map are kept outside the repo. Do not hand-edit the generated
-- function bodies: regenerate instead.
--
-- What this does, in one transaction:
--   * renames 22 tables, their 3 sequences, 101 constraints (and the indexes backing
--     primary keys / unique constraints), 27 standalone indexes, 30 functions and 26 triggers;
--   * re-creates the 30 function bodies with the new table/function names
--     (bodies are otherwise byte-identical to production, apart from line endings);
--   * leaves a TEMPORARY compatibility layer so the build that is live while this
--     runs keeps working: an auto-updatable security_invoker view under each old
--     table name and a wrapper under each of the 4 function names the app calls.
--     Migration 0074 removes that layer after the renamed build is deployed.
--
-- What it does NOT do: no data, column, type, default, constraint-definition,
-- privilege, RLS or behaviour change. Stored values that look like phase names
-- ('phase3a_property_priority', 'phase3a_accepted_promotion' assignment sources,
-- policy_version 'phase2c-v1') are data and stay as they are.
--
-- Deliberate exceptions: the constraint triggers phase2c_job_team_guard (jobs) and
-- phase2c_working_team_guard (jobs_to_cleaners) KEEP their names, as do their
-- pg_constraint rows. Application code names them in SET CONSTRAINTS and a
-- constraint name cannot be aliased. Do not rename them without changing every
-- deployed caller in the same release.
--
-- Trigger names: PostgreSQL fires triggers of the same event in name order. The new
-- "ops_" names sort into the slot the phase names held on every shared table (after
-- job_execution_*/job_track_*, before rental_*/residential_v2_*/zz_*), so order among
-- immediate triggers is unchanged, as is order among deferred constraint triggers.
-- The final block asserts each table's trigger set.
--
-- Safety: aborts if any object is missing, any new name is taken, or any function
-- body differs from the reviewed snapshot (md5 of source, CR stripped). lock_timeout
-- makes it fail fast instead of queueing behind a long transaction and stalling
-- traffic on jobs/jobs_to_cleaners; if it times out, simply re-run it.
--
-- After this runs, NEVER re-run 0049-0069 against this database. They are
-- re-runnable only against the old names: re-running one would re-create
-- old-named functions and triggers beside the renamed ones (guards firing twice)
-- and, after 0074, empty old-named tables. The synthetic tests replay them
-- through scripts/migration-sql.cjs, which applies this file's renames first.
--
-- Deploy order: 0073 -> deploy the build that uses the new names -> retire every
-- older build -> 0074. The previous build keeps working until 0074. Apply when no
-- property-priority plan is pending.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '120s';

-- 1. Preconditions -------------------------------------------------------------
DO $pre$
DECLARE r record;
BEGIN
 FOR r IN SELECT * FROM (VALUES
  ('phase2c_assignment_runs', 'assignment_runs'),
  ('phase2c_audit', 'audit_events'),
  ('phase2c_availability_days', 'cleaner_availability_days'),
  ('phase2c_evidence_drafts', 'cleaner_evidence_drafts'),
  ('phase2c_property_checklists', 'property_checklists'),
  ('phase2c_property_exclusions', 'property_cleaner_exclusions'),
  ('phase2c_property_policy', 'property_assignment_policies'),
  ('phase2c_public_job_notes', 'public_job_notes'),
  ('phase2c_reminder_deliveries', 'availability_reminder_deliveries'),
  ('phase2c_residential_checkout_attempts', 'residential_checkout_attempts'),
  ('phase3a_assignment_offers', 'assignment_offers'),
  ('phase3a_coverage_alerts', 'assignment_coverage_alerts'),
  ('phase3a_lifecycle_actions', 'assignment_lifecycle_actions'),
  ('phase3a_message_status', 'message_delivery_statuses'),
  ('phase3a_notification_events', 'notification_workflow_events'),
  ('phase3a_offer_events', 'assignment_offer_events'),
  ('phase3a_offer_jobs', 'assignment_offer_jobs'),
  ('phase3a_priority_events', 'property_priority_events'),
  ('phase3a_priority_move_approvals', 'property_priority_move_approvals'),
  ('phase3a_priority_notices', 'property_priority_notices'),
  ('phase3a_priority_plans', 'property_priority_plans'),
  ('phase3a_reconfirmations', 'assignment_reconfirmations')
 ) v(old_name, new_name) LOOP
  IF to_regclass('public.' || r.old_name) IS NULL OR (SELECT relkind FROM pg_class WHERE oid = to_regclass('public.' || r.old_name)) <> 'r' THEN
   RAISE EXCEPTION '0073: table public.% missing (already renamed?)', r.old_name;
  END IF;
  IF to_regclass('public.' || r.new_name) IS NOT NULL THEN
   RAISE EXCEPTION '0073: public.% already exists', r.new_name;
  END IF;
 END LOOP;
 FOR r IN SELECT * FROM (VALUES
  ('phase2c_guard_assignment', 'guard_job_assignment', '0a406c4c849f6f226d723d03b4bc79e8'),
  ('phase2c_guard_schedule_edit', 'guard_job_schedule_edit', '2974c99636f81f6022daef777819adae'),
  ('phase2c_guard_working_team', 'guard_working_team', 'a5e9dd187c7fdb6f7fe15bab25309c17'),
  ('phase3a_assert_candidate', 'assignment_assert_candidate', 'cae3250da6d87bd2882eb92532d7f883'),
  ('phase3a_assert_priority_candidate', 'property_priority_assert_candidate', '8a8d7604d644fe286146aec33b57c52c'),
  ('phase3a_audit_reconfirmation', 'assignment_audit_reconfirmation', '975701cec2db914b87a944b14421a6d2'),
  ('phase3a_candidate_is_eligible', 'assignment_candidate_is_eligible', '1e0b3505138a839addcab91f8ca4c86c'),
  ('phase3a_freeze_working_rate', 'assignment_freeze_working_rate', '5d40ec12324e0d6041ec453695a85817'),
  ('phase3a_guard_automation_policy', 'assignment_guard_automation_policy', 'dba85f37116a35f017b0026300dff6c7'),
  ('phase3a_guard_event_history', 'assignment_guard_offer_event_history', '2e2864eb3f304eafdc3859a6fc8f0c29'),
  ('phase3a_guard_lifecycle_history', 'assignment_guard_lifecycle_history', 'daff91148c92feb64be7f45555dfa55e'),
  ('phase3a_guard_photo_phase', 'evidence_guard_photo_phase', 'ee54c9828f0c7094b81f688cba909d7b'),
  ('phase3a_guard_priority_approval', 'property_priority_guard_approval', '7d9de65ff1594072752a7815905a08e6'),
  ('phase3a_guard_reconfirmation', 'assignment_guard_reconfirmation', '7fc9dfd1333cd738e9720a65a42ce424'),
  ('phase3a_guard_reservation', 'assignment_guard_reservation', '300e12915d3d2ee462b504fb9dfd98f2'),
  ('phase3a_guard_response_deadline', 'assignment_guard_response_deadline', '07d57f3d8a22aa2aec3dfb132ecbd166'),
  ('phase3a_offer_audit', 'assignment_offer_audit', 'adfe35791587277cd5976e66737719e8'),
  ('phase3a_priority_accept_guard', 'property_priority_accept_guard', '17608f3560943a826cbfbfe55cb500cb'),
  ('phase3a_priority_audit', 'property_priority_audit', 'b328df33e805163e36db8894ce7c2819'),
  ('phase3a_priority_fingerprint', 'property_priority_fingerprint', 'f82dd9ce6c51005673a4b6f1ea33cfba'),
  ('phase3a_priority_history_guard', 'property_priority_history_guard', '1044f9e4d7de8537fc17c992c8fcf9f1'),
  ('phase3a_priority_notice_guard', 'property_priority_notice_guard', 'd71ddaa83ea22461eb8c8ff3a9d0f8aa'),
  ('phase3a_queue_booking_notice', 'notification_queue_booking_notice', '6555eab8828c2e5df2bd96296a5d524f'),
  ('phase3a_queue_offer_lifecycle', 'assignment_queue_offer_lifecycle', 'c9fe369f4c2fc1d2993f529fb6bf3ac4'),
  ('phase3a_queue_removed_notice', 'notification_queue_removed_notice', '79a3f45bd501539c8cd24cdcba707d11'),
  ('phase3a_reissue_reserved_workers', 'assignment_reissue_reserved_workers', '0a810d2b7b5249b9bf65e940c6c95d94'),
  ('phase3a_stamp_response_deadline', 'assignment_stamp_response_deadline', 'c4167180e95383f2496b02962f576835'),
  ('phase3a_sync_membership', 'assignment_sync_membership', '751e30cb48876edd3ac4110bcef29430'),
  ('phase3a_sync_schedule', 'assignment_sync_schedule', 'aecc7def5400e48631ff6f6cb0b96faf'),
  ('phase3a_sync_swap', 'assignment_sync_swap', '04309b79c6b92719a3b79945db23fee7')
 ) v(old_name, new_name, src_md5) LOOP
  IF (SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = r.old_name) <> 1 THEN
   RAISE EXCEPTION '0073: function public.% missing or overloaded', r.old_name;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = r.new_name) THEN
   RAISE EXCEPTION '0073: function public.% already exists', r.new_name;
  END IF;
  IF (SELECT md5(replace(prosrc, E'\r', '')) FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = r.old_name) <> r.src_md5 THEN
   RAISE EXCEPTION '0073: public.% differs from the reviewed snapshot; regenerate this migration', r.old_name;
  END IF;
 END LOOP;
END
$pre$;

-- 2. Tables --------------------------------------------------------------------
ALTER TABLE public.phase2c_assignment_runs RENAME TO assignment_runs;
ALTER TABLE public.phase2c_audit RENAME TO audit_events;
ALTER TABLE public.phase2c_availability_days RENAME TO cleaner_availability_days;
ALTER TABLE public.phase2c_evidence_drafts RENAME TO cleaner_evidence_drafts;
ALTER TABLE public.phase2c_property_checklists RENAME TO property_checklists;
ALTER TABLE public.phase2c_property_exclusions RENAME TO property_cleaner_exclusions;
ALTER TABLE public.phase2c_property_policy RENAME TO property_assignment_policies;
ALTER TABLE public.phase2c_public_job_notes RENAME TO public_job_notes;
ALTER TABLE public.phase2c_reminder_deliveries RENAME TO availability_reminder_deliveries;
ALTER TABLE public.phase2c_residential_checkout_attempts RENAME TO residential_checkout_attempts;
ALTER TABLE public.phase3a_assignment_offers RENAME TO assignment_offers;
ALTER TABLE public.phase3a_coverage_alerts RENAME TO assignment_coverage_alerts;
ALTER TABLE public.phase3a_lifecycle_actions RENAME TO assignment_lifecycle_actions;
ALTER TABLE public.phase3a_message_status RENAME TO message_delivery_statuses;
ALTER TABLE public.phase3a_notification_events RENAME TO notification_workflow_events;
ALTER TABLE public.phase3a_offer_events RENAME TO assignment_offer_events;
ALTER TABLE public.phase3a_offer_jobs RENAME TO assignment_offer_jobs;
ALTER TABLE public.phase3a_priority_events RENAME TO property_priority_events;
ALTER TABLE public.phase3a_priority_move_approvals RENAME TO property_priority_move_approvals;
ALTER TABLE public.phase3a_priority_notices RENAME TO property_priority_notices;
ALTER TABLE public.phase3a_priority_plans RENAME TO property_priority_plans;
ALTER TABLE public.phase3a_reconfirmations RENAME TO assignment_reconfirmations;

-- 3. Identity sequences --------------------------------------------------------
ALTER SEQUENCE public.phase3a_assignment_offers_version_seq RENAME TO assignment_offers_version_seq;
ALTER SEQUENCE public.phase3a_offer_events_id_seq RENAME TO assignment_offer_events_id_seq;
ALTER SEQUENCE public.phase3a_priority_events_id_seq RENAME TO property_priority_events_id_seq;

-- 4. Constraints (renaming a primary key / unique constraint renames its index) --
ALTER TABLE public.assignment_runs RENAME CONSTRAINT phase2c_assignment_runs_job_id_fkey TO assignment_runs_job_id_fkey;
ALTER TABLE public.assignment_runs RENAME CONSTRAINT phase2c_assignment_runs_pkey TO assignment_runs_pkey;
ALTER TABLE public.audit_events RENAME CONSTRAINT phase2c_audit_pkey TO audit_events_pkey;
ALTER TABLE public.cleaner_availability_days RENAME CONSTRAINT phase2c_availability_days_check TO cleaner_availability_days_check;
ALTER TABLE public.cleaner_availability_days RENAME CONSTRAINT phase2c_availability_days_cleaner_id_fkey TO cleaner_availability_days_cleaner_id_fkey;
ALTER TABLE public.cleaner_availability_days RENAME CONSTRAINT phase2c_availability_days_pkey TO cleaner_availability_days_pkey;
ALTER TABLE public.cleaner_availability_days RENAME CONSTRAINT phase2c_availability_days_revision_check TO cleaner_availability_days_revision_check;
ALTER TABLE public.cleaner_evidence_drafts RENAME CONSTRAINT phase2c_evidence_drafts_cleaner_id_fkey TO cleaner_evidence_drafts_cleaner_id_fkey;
ALTER TABLE public.cleaner_evidence_drafts RENAME CONSTRAINT phase2c_evidence_drafts_job_id_fkey TO cleaner_evidence_drafts_job_id_fkey;
ALTER TABLE public.cleaner_evidence_drafts RENAME CONSTRAINT phase2c_evidence_drafts_pkey TO cleaner_evidence_drafts_pkey;
ALTER TABLE public.property_checklists RENAME CONSTRAINT phase2c_property_checklists_pkey TO property_checklists_pkey;
ALTER TABLE public.property_checklists RENAME CONSTRAINT phase2c_property_checklists_property_id_fkey TO property_checklists_property_id_fkey;
ALTER TABLE public.property_checklists RENAME CONSTRAINT phase2c_property_checklists_published_revision_check TO property_checklists_published_revision_check;
ALTER TABLE public.property_checklists RENAME CONSTRAINT phase2c_property_checklists_revision_check TO property_checklists_revision_check;
ALTER TABLE public.property_checklists RENAME CONSTRAINT phase2c_property_checklists_status_check TO property_checklists_status_check;
ALTER TABLE public.property_cleaner_exclusions RENAME CONSTRAINT phase2c_property_exclusions_cleaner_id_fkey TO property_cleaner_exclusions_cleaner_id_fkey;
ALTER TABLE public.property_cleaner_exclusions RENAME CONSTRAINT phase2c_property_exclusions_pkey TO property_cleaner_exclusions_pkey;
ALTER TABLE public.property_cleaner_exclusions RENAME CONSTRAINT phase2c_property_exclusions_property_id_fkey TO property_cleaner_exclusions_property_id_fkey;
ALTER TABLE public.property_cleaner_exclusions RENAME CONSTRAINT phase2c_property_exclusions_reason_check TO property_cleaner_exclusions_reason_check;
ALTER TABLE public.property_assignment_policies RENAME CONSTRAINT phase2c_property_policy_admin_notes_check TO property_assignment_policies_admin_notes_check;
ALTER TABLE public.property_assignment_policies RENAME CONSTRAINT phase2c_property_policy_pkey TO property_assignment_policies_pkey;
ALTER TABLE public.property_assignment_policies RENAME CONSTRAINT phase2c_property_policy_property_id_fkey TO property_assignment_policies_property_id_fkey;
ALTER TABLE public.property_assignment_policies RENAME CONSTRAINT phase2c_property_policy_revision_check TO property_assignment_policies_revision_check;
ALTER TABLE public.public_job_notes RENAME CONSTRAINT phase2c_public_job_notes_category_check TO public_job_notes_category_check;
ALTER TABLE public.public_job_notes RENAME CONSTRAINT phase2c_public_job_notes_job_id_fkey TO public_job_notes_job_id_fkey;
ALTER TABLE public.public_job_notes RENAME CONSTRAINT phase2c_public_job_notes_pkey TO public_job_notes_pkey;
ALTER TABLE public.public_job_notes RENAME CONSTRAINT phase2c_public_job_notes_text_check TO public_job_notes_text_check;
ALTER TABLE public.availability_reminder_deliveries RENAME CONSTRAINT phase2c_reminder_deliveries_cleaner_id_fkey TO availability_reminder_deliveries_cleaner_id_fkey;
ALTER TABLE public.availability_reminder_deliveries RENAME CONSTRAINT phase2c_reminder_deliveries_cleaner_id_period_start_stage_key TO availability_reminder_deliveries_dedupe_key;
ALTER TABLE public.availability_reminder_deliveries RENAME CONSTRAINT phase2c_reminder_deliveries_pkey TO availability_reminder_deliveries_pkey;
ALTER TABLE public.availability_reminder_deliveries RENAME CONSTRAINT phase2c_reminder_deliveries_stage_check TO availability_reminder_deliveries_stage_check;
ALTER TABLE public.availability_reminder_deliveries RENAME CONSTRAINT phase2c_reminder_deliveries_status_check TO availability_reminder_deliveries_status_check;
ALTER TABLE public.residential_checkout_attempts RENAME CONSTRAINT phase2c_residential_checkout_attempt_amount_charged_cents_check TO residential_checkout_attempt_amount_charged_cents_check;
ALTER TABLE public.residential_checkout_attempts RENAME CONSTRAINT phase2c_residential_checkout_attempts_generation_check TO residential_checkout_attempts_generation_check;
ALTER TABLE public.residential_checkout_attempts RENAME CONSTRAINT phase2c_residential_checkout_attempts_job_id_fkey TO residential_checkout_attempts_job_id_fkey;
ALTER TABLE public.residential_checkout_attempts RENAME CONSTRAINT phase2c_residential_checkout_attempts_pkey TO residential_checkout_attempts_pkey;
ALTER TABLE public.assignment_offers RENAME CONSTRAINT phase3a_assignment_offers_check TO assignment_offers_check;
ALTER TABLE public.assignment_offers RENAME CONSTRAINT phase3a_assignment_offers_check1 TO assignment_offers_check1;
ALTER TABLE public.assignment_offers RENAME CONSTRAINT phase3a_assignment_offers_check2 TO assignment_offers_check2;
ALTER TABLE public.assignment_offers RENAME CONSTRAINT phase3a_assignment_offers_cleaner_id_fkey TO assignment_offers_cleaner_id_fkey;
ALTER TABLE public.assignment_offers RENAME CONSTRAINT phase3a_assignment_offers_dispatch_state_check TO assignment_offers_dispatch_state_check;
ALTER TABLE public.assignment_offers RENAME CONSTRAINT phase3a_assignment_offers_job_id_fkey TO assignment_offers_job_id_fkey;
ALTER TABLE public.assignment_offers RENAME CONSTRAINT phase3a_assignment_offers_paired_worker_id_fkey TO assignment_offers_paired_worker_id_fkey;
ALTER TABLE public.assignment_offers RENAME CONSTRAINT phase3a_assignment_offers_pkey TO assignment_offers_pkey;
ALTER TABLE public.assignment_offers RENAME CONSTRAINT phase3a_assignment_offers_replaces_cleaner_id_fkey TO assignment_offers_replaces_cleaner_id_fkey;
ALTER TABLE public.assignment_offers RENAME CONSTRAINT phase3a_assignment_offers_role_check TO assignment_offers_role_check;
ALTER TABLE public.assignment_offers RENAME CONSTRAINT phase3a_assignment_offers_state_check TO assignment_offers_state_check;
ALTER TABLE public.assignment_offers RENAME CONSTRAINT phase3a_assignment_offers_swap_request_id_fkey TO assignment_offers_swap_request_id_fkey;
ALTER TABLE public.assignment_offers RENAME CONSTRAINT phase3a_assignment_offers_version_key TO assignment_offers_version_key;
ALTER TABLE public.assignment_coverage_alerts RENAME CONSTRAINT phase3a_coverage_alerts_job_id_fkey TO assignment_coverage_alerts_job_id_fkey;
ALTER TABLE public.assignment_coverage_alerts RENAME CONSTRAINT phase3a_coverage_alerts_pkey TO assignment_coverage_alerts_pkey;
ALTER TABLE public.assignment_lifecycle_actions RENAME CONSTRAINT phase3a_lifecycle_actions_dispatch_state_check TO assignment_lifecycle_actions_dispatch_state_check;
ALTER TABLE public.assignment_lifecycle_actions RENAME CONSTRAINT phase3a_lifecycle_actions_kind_check TO assignment_lifecycle_actions_kind_check;
ALTER TABLE public.assignment_lifecycle_actions RENAME CONSTRAINT phase3a_lifecycle_actions_offer_id_fkey TO assignment_lifecycle_actions_offer_id_fkey;
ALTER TABLE public.assignment_lifecycle_actions RENAME CONSTRAINT phase3a_lifecycle_actions_offer_id_kind_key TO assignment_lifecycle_actions_offer_id_kind_key;
ALTER TABLE public.assignment_lifecycle_actions RENAME CONSTRAINT phase3a_lifecycle_actions_pkey TO assignment_lifecycle_actions_pkey;
ALTER TABLE public.assignment_lifecycle_actions RENAME CONSTRAINT phase3a_lifecycle_actions_reconfirmation_id_fkey TO assignment_lifecycle_actions_reconfirmation_id_fkey;
ALTER TABLE public.message_delivery_statuses RENAME CONSTRAINT phase3a_message_status_message_sid_check TO message_delivery_statuses_message_sid_check;
ALTER TABLE public.message_delivery_statuses RENAME CONSTRAINT phase3a_message_status_pkey TO message_delivery_statuses_pkey;
ALTER TABLE public.message_delivery_statuses RENAME CONSTRAINT phase3a_message_status_rank_check TO message_delivery_statuses_rank_check;
ALTER TABLE public.message_delivery_statuses RENAME CONSTRAINT phase3a_message_status_status_check TO message_delivery_statuses_status_check;
ALTER TABLE public.notification_workflow_events RENAME CONSTRAINT phase3a_notification_events_cleaner_id_fkey TO notification_workflow_events_cleaner_id_fkey;
ALTER TABLE public.notification_workflow_events RENAME CONSTRAINT phase3a_notification_events_job_id_fkey TO notification_workflow_events_job_id_fkey;
ALTER TABLE public.notification_workflow_events RENAME CONSTRAINT phase3a_notification_events_kind_check TO notification_workflow_events_kind_check;
ALTER TABLE public.notification_workflow_events RENAME CONSTRAINT phase3a_notification_events_pkey TO notification_workflow_events_pkey;
ALTER TABLE public.notification_workflow_events RENAME CONSTRAINT phase3a_notification_events_state_check TO notification_workflow_events_state_check;
ALTER TABLE public.notification_workflow_events RENAME CONSTRAINT phase3a_notification_events_subscription_id_fkey TO notification_workflow_events_subscription_id_fkey;
ALTER TABLE public.assignment_offer_events RENAME CONSTRAINT phase3a_offer_events_kind_check TO assignment_offer_events_kind_check;
ALTER TABLE public.assignment_offer_events RENAME CONSTRAINT phase3a_offer_events_offer_id_fkey TO assignment_offer_events_offer_id_fkey;
ALTER TABLE public.assignment_offer_events RENAME CONSTRAINT phase3a_offer_events_pkey TO assignment_offer_events_pkey;
ALTER TABLE public.assignment_offer_jobs RENAME CONSTRAINT phase3a_offer_jobs_automation_policy_check TO assignment_offer_jobs_automation_policy_check;
ALTER TABLE public.assignment_offer_jobs RENAME CONSTRAINT phase3a_offer_jobs_job_id_fkey TO assignment_offer_jobs_job_id_fkey;
ALTER TABLE public.assignment_offer_jobs RENAME CONSTRAINT phase3a_offer_jobs_pkey TO assignment_offer_jobs_pkey;
ALTER TABLE public.assignment_offer_jobs RENAME CONSTRAINT phase3a_offer_jobs_schedule_version_check TO assignment_offer_jobs_schedule_version_check;
ALTER TABLE public.property_priority_events RENAME CONSTRAINT phase3a_priority_events_pkey TO property_priority_events_pkey;
ALTER TABLE public.property_priority_events RENAME CONSTRAINT phase3a_priority_events_plan_id_fkey TO property_priority_events_plan_id_fkey;
ALTER TABLE public.property_priority_move_approvals RENAME CONSTRAINT phase3a_priority_move_approvals_check TO property_priority_move_approvals_check;
ALTER TABLE public.property_priority_move_approvals RENAME CONSTRAINT phase3a_priority_move_approvals_cleaner_id_fkey TO property_priority_move_approvals_cleaner_id_fkey;
ALTER TABLE public.property_priority_move_approvals RENAME CONSTRAINT phase3a_priority_move_approvals_pkey TO property_priority_move_approvals_pkey;
ALTER TABLE public.property_priority_move_approvals RENAME CONSTRAINT phase3a_priority_move_approvals_plan_id_fkey TO property_priority_move_approvals_plan_id_fkey;
ALTER TABLE public.property_priority_move_approvals RENAME CONSTRAINT phase3a_priority_move_approvals_state_check TO property_priority_move_approvals_state_check;
ALTER TABLE public.property_priority_notices RENAME CONSTRAINT phase3a_priority_notices_cleaner_id_fkey TO property_priority_notices_cleaner_id_fkey;
ALTER TABLE public.property_priority_notices RENAME CONSTRAINT phase3a_priority_notices_dispatch_state_check TO property_priority_notices_dispatch_state_check;
ALTER TABLE public.property_priority_notices RENAME CONSTRAINT phase3a_priority_notices_job_id_fkey TO property_priority_notices_job_id_fkey;
ALTER TABLE public.property_priority_notices RENAME CONSTRAINT phase3a_priority_notices_pkey TO property_priority_notices_pkey;
ALTER TABLE public.property_priority_notices RENAME CONSTRAINT phase3a_priority_notices_plan_id_fkey TO property_priority_notices_plan_id_fkey;
ALTER TABLE public.property_priority_plans RENAME CONSTRAINT phase3a_priority_plans_check TO property_priority_plans_check;
ALTER TABLE public.property_priority_plans RENAME CONSTRAINT phase3a_priority_plans_cleaner_id_fkey TO property_priority_plans_cleaner_id_fkey;
ALTER TABLE public.property_priority_plans RENAME CONSTRAINT phase3a_priority_plans_donor_job_id_fkey TO property_priority_plans_donor_job_id_fkey;
ALTER TABLE public.property_priority_plans RENAME CONSTRAINT phase3a_priority_plans_donor_offer_id_fkey TO property_priority_plans_donor_offer_id_fkey;
ALTER TABLE public.property_priority_plans RENAME CONSTRAINT phase3a_priority_plans_pkey TO property_priority_plans_pkey;
ALTER TABLE public.property_priority_plans RENAME CONSTRAINT phase3a_priority_plans_replacement_offer_id_fkey TO property_priority_plans_replacement_offer_id_fkey;
ALTER TABLE public.property_priority_plans RENAME CONSTRAINT phase3a_priority_plans_replacement_offer_id_key TO property_priority_plans_replacement_offer_id_key;
ALTER TABLE public.property_priority_plans RENAME CONSTRAINT phase3a_priority_plans_state_check TO property_priority_plans_state_check;
ALTER TABLE public.property_priority_plans RENAME CONSTRAINT phase3a_priority_plans_target_job_id_fkey TO property_priority_plans_target_job_id_fkey;
ALTER TABLE public.property_priority_plans RENAME CONSTRAINT phase3a_priority_plans_target_team_check TO property_priority_plans_target_team_check;
ALTER TABLE public.assignment_reconfirmations RENAME CONSTRAINT phase3a_reconfirmations_check TO assignment_reconfirmations_check;
ALTER TABLE public.assignment_reconfirmations RENAME CONSTRAINT phase3a_reconfirmations_offer_id_fkey TO assignment_reconfirmations_offer_id_fkey;
ALTER TABLE public.assignment_reconfirmations RENAME CONSTRAINT phase3a_reconfirmations_offer_id_key TO assignment_reconfirmations_offer_id_key;
ALTER TABLE public.assignment_reconfirmations RENAME CONSTRAINT phase3a_reconfirmations_pkey TO assignment_reconfirmations_pkey;
ALTER TABLE public.assignment_reconfirmations RENAME CONSTRAINT phase3a_reconfirmations_state_check TO assignment_reconfirmations_state_check;

-- 5. Standalone indexes --------------------------------------------------------
ALTER INDEX public.phase2c_assignment_job_idx RENAME TO assignment_runs_job_idx;
ALTER INDEX public.phase2c_audit_subject_idx RENAME TO audit_events_subject_idx;
ALTER INDEX public.phase2c_availability_date_idx RENAME TO cleaner_availability_days_date_idx;
ALTER INDEX public.phase2c_draft_cleaner_idx RENAME TO cleaner_evidence_drafts_cleaner_idx;
ALTER INDEX public.phase2c_exclusion_cleaner_idx RENAME TO property_cleaner_exclusions_cleaner_idx;
ALTER INDEX public.phase2c_public_notes_job_idx RENAME TO public_job_notes_job_idx;
ALTER INDEX public.phase2c_reminder_status_idx RENAME TO availability_reminder_deliveries_status_idx;
ALTER INDEX public.phase3a_lifecycle_pending RENAME TO assignment_lifecycle_pending;
ALTER INDEX public.phase3a_notification_job RENAME TO notification_workflow_job;
ALTER INDEX public.phase3a_notification_pending RENAME TO notification_workflow_pending;
ALTER INDEX public.phase3a_offer_current_cleaner RENAME TO assignment_offer_current_cleaner;
ALTER INDEX public.phase3a_offer_current_pair RENAME TO assignment_offer_current_pair;
ALTER INDEX public.phase3a_offer_dispatch RENAME TO assignment_offer_dispatch;
ALTER INDEX public.phase3a_offer_due RENAME TO assignment_offer_due;
ALTER INDEX public.phase3a_offer_event_history RENAME TO assignment_offer_event_history;
ALTER INDEX public.phase3a_offer_job_history RENAME TO assignment_offer_job_history;
ALTER INDEX public.phase3a_priority_active_cleaner RENAME TO property_priority_active_cleaner;
ALTER INDEX public.phase3a_priority_active_donor RENAME TO property_priority_active_donor;
ALTER INDEX public.phase3a_priority_active_target RENAME TO property_priority_active_target;
ALTER INDEX public.phase3a_priority_approval_cleaner RENAME TO property_priority_approval_cleaner;
ALTER INDEX public.phase3a_priority_donor_history RENAME TO property_priority_donor_history;
ALTER INDEX public.phase3a_priority_event_history RENAME TO property_priority_event_history;
ALTER INDEX public.phase3a_priority_notice_identity RENAME TO property_priority_notice_identity;
ALTER INDEX public.phase3a_priority_notice_job RENAME TO property_priority_notice_job;
ALTER INDEX public.phase3a_priority_notice_pending RENAME TO property_priority_notice_pending;
ALTER INDEX public.phase3a_priority_target_history RENAME TO property_priority_target_history;
ALTER INDEX public.phase3a_reconfirmation_due RENAME TO assignment_reconfirmation_due;

-- 6. Functions (rename keeps OID, so triggers and grants follow) ----------------
ALTER FUNCTION public.phase2c_guard_assignment() RENAME TO guard_job_assignment;
ALTER FUNCTION public.phase2c_guard_schedule_edit() RENAME TO guard_job_schedule_edit;
ALTER FUNCTION public.phase2c_guard_working_team() RENAME TO guard_working_team;
ALTER FUNCTION public.phase3a_assert_candidate(uuid, uuid, uuid, text) RENAME TO assignment_assert_candidate;
ALTER FUNCTION public.phase3a_assert_priority_candidate(uuid, uuid, uuid, text, uuid) RENAME TO property_priority_assert_candidate;
ALTER FUNCTION public.phase3a_audit_reconfirmation() RENAME TO assignment_audit_reconfirmation;
ALTER FUNCTION public.phase3a_candidate_is_eligible(uuid, uuid, uuid, text) RENAME TO assignment_candidate_is_eligible;
ALTER FUNCTION public.phase3a_freeze_working_rate() RENAME TO assignment_freeze_working_rate;
ALTER FUNCTION public.phase3a_guard_automation_policy() RENAME TO assignment_guard_automation_policy;
ALTER FUNCTION public.phase3a_guard_event_history() RENAME TO assignment_guard_offer_event_history;
ALTER FUNCTION public.phase3a_guard_lifecycle_history() RENAME TO assignment_guard_lifecycle_history;
ALTER FUNCTION public.phase3a_guard_photo_phase() RENAME TO evidence_guard_photo_phase;
ALTER FUNCTION public.phase3a_guard_priority_approval() RENAME TO property_priority_guard_approval;
ALTER FUNCTION public.phase3a_guard_reconfirmation() RENAME TO assignment_guard_reconfirmation;
ALTER FUNCTION public.phase3a_guard_reservation() RENAME TO assignment_guard_reservation;
ALTER FUNCTION public.phase3a_guard_response_deadline() RENAME TO assignment_guard_response_deadline;
ALTER FUNCTION public.phase3a_offer_audit() RENAME TO assignment_offer_audit;
ALTER FUNCTION public.phase3a_priority_accept_guard() RENAME TO property_priority_accept_guard;
ALTER FUNCTION public.phase3a_priority_audit() RENAME TO property_priority_audit;
ALTER FUNCTION public.phase3a_priority_fingerprint(uuid) RENAME TO property_priority_fingerprint;
ALTER FUNCTION public.phase3a_priority_history_guard() RENAME TO property_priority_history_guard;
ALTER FUNCTION public.phase3a_priority_notice_guard() RENAME TO property_priority_notice_guard;
ALTER FUNCTION public.phase3a_queue_booking_notice() RENAME TO notification_queue_booking_notice;
ALTER FUNCTION public.phase3a_queue_offer_lifecycle() RENAME TO assignment_queue_offer_lifecycle;
ALTER FUNCTION public.phase3a_queue_removed_notice() RENAME TO notification_queue_removed_notice;
ALTER FUNCTION public.phase3a_reissue_reserved_workers() RENAME TO assignment_reissue_reserved_workers;
ALTER FUNCTION public.phase3a_stamp_response_deadline() RENAME TO assignment_stamp_response_deadline;
ALTER FUNCTION public.phase3a_sync_membership() RENAME TO assignment_sync_membership;
ALTER FUNCTION public.phase3a_sync_schedule() RENAME TO assignment_sync_schedule;
ALTER FUNCTION public.phase3a_sync_swap() RENAME TO assignment_sync_swap;

-- 7. Triggers ------------------------------------------------------------------
ALTER TRIGGER phase3a_guard_photo_phase ON public.evidence_upload_phases RENAME TO ops_guard_photo_phase;
ALTER TRIGGER phase2c_schedule_edit_guard ON public.jobs RENAME TO ops_schedule_edit_guard;
ALTER TRIGGER phase3a_queue_job_notice ON public.jobs RENAME TO ops_queue_job_notice;
ALTER TRIGGER phase3a_reissue_reserved_workers ON public.jobs RENAME TO ops_reissue_reserved_workers;
ALTER TRIGGER phase3a_sync_schedule ON public.jobs RENAME TO ops_sync_schedule;
ALTER TRIGGER phase2c_assignment_guard ON public.jobs_to_cleaners RENAME TO ops_assignment_guard;
ALTER TRIGGER phase3a_freeze_working_rate ON public.jobs_to_cleaners RENAME TO ops_freeze_working_rate;
ALTER TRIGGER phase3a_guard_reservation ON public.jobs_to_cleaners RENAME TO ops_guard_reservation;
ALTER TRIGGER phase3a_queue_removed_notice ON public.jobs_to_cleaners RENAME TO ops_queue_removed_notice;
ALTER TRIGGER phase3a_sync_membership ON public.jobs_to_cleaners RENAME TO ops_sync_membership;
ALTER TRIGGER phase3a_guard_response_deadline ON public.assignment_offers RENAME TO ops_guard_response_deadline;
ALTER TRIGGER phase3a_offer_audit ON public.assignment_offers RENAME TO ops_offer_audit;
ALTER TRIGGER phase3a_priority_accept_guard ON public.assignment_offers RENAME TO ops_priority_accept_guard;
ALTER TRIGGER phase3a_queue_offer_lifecycle ON public.assignment_offers RENAME TO ops_queue_offer_lifecycle;
ALTER TRIGGER phase3a_stamp_response_deadline ON public.assignment_offers RENAME TO ops_stamp_response_deadline;
ALTER TRIGGER phase3a_guard_lifecycle_history ON public.assignment_lifecycle_actions RENAME TO ops_guard_lifecycle_history;
ALTER TRIGGER phase3a_guard_event_history ON public.assignment_offer_events RENAME TO ops_guard_event_history;
ALTER TRIGGER phase3a_guard_automation_policy ON public.assignment_offer_jobs RENAME TO ops_guard_automation_policy;
ALTER TRIGGER phase3a_priority_history_guard ON public.property_priority_events RENAME TO ops_priority_history_guard;
ALTER TRIGGER phase3a_guard_priority_approval ON public.property_priority_move_approvals RENAME TO ops_guard_priority_approval;
ALTER TRIGGER phase3a_priority_notice_guard ON public.property_priority_notices RENAME TO ops_priority_notice_guard;
ALTER TRIGGER phase3a_priority_audit ON public.property_priority_plans RENAME TO ops_priority_audit;
ALTER TRIGGER phase3a_audit_reconfirmation ON public.assignment_reconfirmations RENAME TO ops_audit_reconfirmation;
ALTER TRIGGER phase3a_guard_reconfirmation ON public.assignment_reconfirmations RENAME TO ops_guard_reconfirmation;
ALTER TRIGGER phase3a_queue_subscription_notice ON public.subscriptions RENAME TO ops_queue_subscription_notice;
ALTER TRIGGER phase3a_sync_swap ON public.swap_requests RENAME TO ops_sync_swap;
-- phase2c_job_team_guard and phase2c_working_team_guard are intentionally absent.

-- 8. Function bodies with new names --------------------------------------------

CREATE OR REPLACE FUNCTION public.guard_job_assignment()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
AS $function$
 DECLARE j public.jobs%ROWTYPE; c public.cleaners%ROWTYPE; d date; a public.cleaner_availability_days%ROWTYPE;
BEGIN
 -- Existing issued assignments are not re-underwritten by a leader/bonus edit.
 IF TG_OP='UPDATE' AND NEW.cleaner_id=OLD.cleaner_id AND NEW.job_id=OLD.job_id AND NEW.role=OLD.role THEN
  NEW.frozen_hourly_rate_cents=OLD.frozen_hourly_rate_cents; RETURN NEW;
 END IF;
 SELECT * INTO j FROM public.jobs WHERE id=NEW.job_id FOR UPDATE;
 SELECT * INTO c FROM public.cleaners WHERE id=NEW.cleaner_id FOR SHARE;
 PERFORM pg_advisory_xact_lock(hashtextextended('property:'||j.property_id::text,0));
 IF j.id IS NULL OR c.id IS NULL OR NOT c.eligible_for_assignments OR c.account_status::text<>'active' THEN RAISE EXCEPTION 'inactive_or_ineligible'; END IF;
 IF EXISTS(SELECT 1 FROM public.property_cleaner_exclusions WHERE property_id=j.property_id AND cleaner_id=c.id) THEN RAISE EXCEPTION 'do_not_assign'; END IF;
 IF j.service_type='residential_one_time' AND (NOT c.residential_qualified OR (COALESCE((j.addons_snapshot->>'petsAllowed')::boolean,false) AND NOT c.pet_comfortable)) THEN RAISE EXCEPTION 'residential_capability'; END IF;
 IF j.status::text NOT IN ('assigned','unassigned') THEN RAISE EXCEPTION 'job_not_assignable'; END IF;
 IF current_setting('cleannami.assignment_source',true)='automatic' AND COALESCE(c.reliability_score,100)<80 THEN RAISE EXCEPTION 'reliability_below_80'; END IF;
 IF NEW.role::text NOT IN ('primary','laundry_lead') THEN RETURN NEW; END IF;
 IF j.status::text IN ('completed','canceled','awaiting_capture','completed_pending_evidence') THEN RAISE EXCEPTION 'job_not_assignable'; END IF;
 IF j.check_in_time IS NULL THEN RAISE EXCEPTION 'missing_arrival'; END IF;
 d=(j.check_in_time AT TIME ZONE 'America/New_York')::date;
 PERFORM pg_advisory_xact_lock(hashtextextended('cleaner:'||c.id::text||':'||d::text,0));
 SELECT * INTO a FROM public.cleaner_availability_days WHERE cleaner_id=c.id AND date=d;
 IF a.cleaner_id IS NOT NULL THEN
  IF NOT a.is_available THEN RAISE EXCEPTION 'unavailable'; END IF;
 ELSE
  IF NOT EXISTS(SELECT 1 FROM public.cleaner_availability_submissions WHERE cleaner_id=c.id AND period_start<=d AND period_end>=d)
   OR NOT EXISTS(SELECT 1 FROM public.availability WHERE cleaner_id=c.id AND date=d) THEN RAISE EXCEPTION 'no_acknowledged_coverage'; END IF;
 END IF;
 IF current_setting('cleannami.assignment_source',true)='automatic' AND (
  EXISTS(SELECT 1 FROM public.property_cleaners WHERE property_id=j.property_id AND cleaner_id=c.id AND tier::text='on_call')
  OR (j.service_type<>'residential_one_time' AND NOT EXISTS(SELECT 1 FROM public.property_cleaners WHERE property_id=j.property_id AND cleaner_id=c.id))
 ) THEN
  IF a.cleaner_id IS NOT NULL THEN
   IF NOT a.on_call_eligible AND NOT a.open_pool_eligible THEN RAISE EXCEPTION 'not_opted_into_fallback_pool'; END IF;
   IF EXISTS(SELECT 1 FROM public.property_cleaners WHERE property_id=j.property_id AND cleaner_id=c.id AND tier::text='on_call') AND NOT a.on_call_eligible THEN RAISE EXCEPTION 'not_opted_into_on_call'; END IF;
  ELSIF NOT EXISTS(SELECT 1 FROM public.availability WHERE cleaner_id=c.id AND date=d AND (on_call_eligible OR open_pool_eligible)) THEN RAISE EXCEPTION 'not_opted_into_fallback_pool';
  ELSIF EXISTS(SELECT 1 FROM public.property_cleaners WHERE property_id=j.property_id AND cleaner_id=c.id AND tier::text='on_call') AND NOT EXISTS(SELECT 1 FROM public.availability WHERE cleaner_id=c.id AND date=d AND on_call_eligible) THEN RAISE EXCEPTION 'not_opted_into_on_call'; END IF;
 END IF;
 IF EXISTS(SELECT 1 FROM public.jobs_to_cleaners x JOIN public.jobs other ON other.id=x.job_id
  WHERE x.cleaner_id=c.id AND x.job_id<>j.id AND x.role::text IN ('primary','laundry_lead') AND other.status::text<>'canceled'
  AND other.check_in_time<CASE WHEN j.service_type='residential_one_time' THEN GREATEST(j.check_out_time,j.check_in_time+COALESCE(j.expected_hours,4)*interval '1 hour') ELSE j.check_in_time+COALESCE(j.expected_hours,4)*interval '1 hour' END
  AND CASE WHEN other.service_type='residential_one_time' THEN GREATEST(other.check_out_time,other.check_in_time+COALESCE(other.expected_hours,4)*interval '1 hour') ELSE other.check_in_time+COALESCE(other.expected_hours,4)*interval '1 hour' END>j.check_in_time) THEN RAISE EXCEPTION 'physical_overlap'; END IF;
 IF EXISTS(SELECT 1 FROM public.jobs_to_cleaners x JOIN public.jobs other ON other.id=x.job_id
  WHERE x.cleaner_id=c.id AND x.job_id<>j.id AND x.role::text IN ('primary','laundry_lead') AND other.status::text<>'canceled'
  AND (other.check_in_time AT TIME ZONE 'America/New_York')::date=d)
  AND COALESCE(current_setting('cleannami.same_day_override',true),'')<>'approved' THEN RAISE EXCEPTION 'same_day_conflict'; END IF;
 IF NEW.role::text='laundry_lead' AND NOT c.has_laundry_lead_cert THEN RAISE EXCEPTION 'laundry_lead_not_qualified'; END IF;
 IF j.service_type='residential_one_time' AND j.addons_snapshot ? 'residentialPricing' THEN
  NEW.frozen_hourly_rate_cents=CASE WHEN TG_OP='UPDATE' AND OLD.frozen_hourly_rate_cents IS NOT NULL THEN OLD.frozen_hourly_rate_cents ELSE COALESCE(NULLIF(c.hourly_rate_cents,0),1700) END;
 END IF;
 IF COALESCE(current_setting('cleannami.assignment_source',true),'')<>'automatic' THEN
  INSERT INTO public.assignment_runs(job_id,outcome,candidates,reason,actor_id,context)
  VALUES(j.id,'assigned',jsonb_build_array(jsonb_build_object('cleanerId',c.id,'source',COALESCE(NULLIF(current_setting('cleannami.assignment_source',true),''),'replacement'),'reasons','[]'::jsonb,'selected',true)),NEW.role::text,NULLIF(current_setting('cleannami.assignment_actor',true),''),jsonb_build_object('scheduledAt',j.check_in_time,'teamSize',j.addons_snapshot->'teamSize','override',NULLIF(current_setting('cleannami.assignment_override',true),'')));
 END IF;
 RETURN NEW;
END $function$;

CREATE OR REPLACE FUNCTION public.guard_job_schedule_edit()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE cid uuid; d date; a public.cleaner_availability_days%ROWTYPE;
BEGIN
 IF OLD.service_type='residential_one_time' AND (NEW.addons_snapshot IS DISTINCT FROM OLD.addons_snapshot OR NEW.expected_hours IS DISTINCT FROM OLD.expected_hours OR NEW.service_type IS DISTINCT FROM OLD.service_type) THEN RAISE EXCEPTION 'booked_residential_terms_are_frozen'; END IF;
 IF NEW.check_in_time IS NOT DISTINCT FROM OLD.check_in_time AND NEW.expected_hours IS NOT DISTINCT FROM OLD.expected_hours AND NEW.check_out_time IS NOT DISTINCT FROM OLD.check_out_time THEN RETURN NEW; END IF;
 IF OLD.status::text IN ('in-progress','completed_pending_evidence','awaiting_capture','completed') THEN RAISE EXCEPTION 'started_job_schedule_is_frozen'; END IF;
 IF NEW.check_in_time IS NULL THEN
  IF EXISTS(SELECT 1 FROM public.jobs_to_cleaners WHERE job_id=NEW.id AND role::text IN ('primary','laundry_lead')) THEN RAISE EXCEPTION 'staffed_job_requires_arrival'; END IF;
  RETURN NEW;
 END IF;
 d=(NEW.check_in_time AT TIME ZONE 'America/New_York')::date;
 PERFORM pg_advisory_xact_lock(hashtextextended('property:'||NEW.property_id::text,0));
 FOR cid IN SELECT cleaner_id FROM public.jobs_to_cleaners WHERE job_id=NEW.id AND role::text IN ('primary','laundry_lead') ORDER BY cleaner_id LOOP
  PERFORM pg_advisory_xact_lock(hashtextextended('cleaner:'||cid::text||':'||d::text,0));
  SELECT * INTO a FROM public.cleaner_availability_days WHERE cleaner_id=cid AND date=d;
  IF a.cleaner_id IS NOT NULL THEN
   IF NOT a.is_available THEN RAISE EXCEPTION 'unavailable'; END IF;
  ELSIF NOT EXISTS(SELECT 1 FROM public.cleaner_availability_submissions WHERE cleaner_id=cid AND period_start<=d AND period_end>=d) OR NOT EXISTS(SELECT 1 FROM public.availability WHERE cleaner_id=cid AND date=d) THEN RAISE EXCEPTION 'no_acknowledged_coverage'; END IF;
  IF EXISTS(SELECT 1 FROM public.jobs_to_cleaners x JOIN public.jobs other ON other.id=x.job_id WHERE x.cleaner_id=cid AND x.job_id<>NEW.id AND x.role::text IN ('primary','laundry_lead') AND other.status::text<>'canceled'
    AND other.check_in_time<CASE WHEN NEW.service_type='residential_one_time' THEN GREATEST(NEW.check_out_time,NEW.check_in_time+COALESCE(NEW.expected_hours,4)*interval '1 hour') ELSE NEW.check_in_time+COALESCE(NEW.expected_hours,4)*interval '1 hour' END
    AND CASE WHEN other.service_type='residential_one_time' THEN GREATEST(other.check_out_time,other.check_in_time+COALESCE(other.expected_hours,4)*interval '1 hour') ELSE other.check_in_time+COALESCE(other.expected_hours,4)*interval '1 hour' END>NEW.check_in_time) THEN RAISE EXCEPTION 'physical_overlap'; END IF;
  IF EXISTS(SELECT 1 FROM public.jobs_to_cleaners x JOIN public.jobs other ON other.id=x.job_id
    WHERE x.cleaner_id=cid AND x.job_id<>NEW.id AND x.role::text IN ('primary','laundry_lead') AND other.status::text<>'canceled'
    AND (other.check_in_time AT TIME ZONE 'America/New_York')::date=d)
    AND COALESCE(current_setting('cleannami.same_day_override',true),'')<>'approved' THEN RAISE EXCEPTION 'same_day_conflict'; END IF;
 END LOOP;
 RETURN NEW;
END $function$;

CREATE OR REPLACE FUNCTION public.guard_working_team()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE jid uuid; j public.jobs%ROWTYPE; hot boolean; laundry boolean;
BEGIN
 IF TG_TABLE_NAME='jobs' THEN jid=NEW.id; ELSE jid=COALESCE(NEW.job_id,OLD.job_id); END IF;
 SELECT * INTO j FROM public.jobs WHERE id=jid;
 IF j.id IS NULL OR j.status::text<>'assigned' THEN RETURN NULL; END IF;
 IF COALESCE((j.addons_snapshot->>'requiresManualStaffing')::boolean,false) THEN RAISE EXCEPTION 'manual_staffing_required'; END IF;
 IF (SELECT count(*) FROM public.jobs_to_cleaners WHERE job_id=jid AND role::text IN ('primary','laundry_lead')) <> COALESCE((j.addons_snapshot->>'teamSize')::integer,1) THEN RAISE EXCEPTION 'working_team_size_mismatch'; END IF;
 SELECT bool_or(c.has_hot_tub_cert),bool_or(x.role::text='laundry_lead' AND c.has_laundry_lead_cert) INTO hot,laundry
 FROM public.jobs_to_cleaners x JOIN public.cleaners c ON c.id=x.cleaner_id WHERE x.job_id=jid AND x.role::text IN ('primary','laundry_lead');
 IF (COALESCE(j.addons_snapshot->>'hotTubServiceLevel','none')<>'none' OR COALESCE((j.checklist_snapshot->'capabilityRequirements'->>'hotTub')::boolean,false)) AND NOT COALESCE(hot,false) THEN RAISE EXCEPTION 'team_missing_hot_tub_capability'; END IF;
 IF (j.addons_snapshot->>'laundryType'='off_site' OR COALESCE((j.checklist_snapshot->'capabilityRequirements'->>'laundryLead')::boolean,false)) AND NOT COALESCE(laundry,false) THEN RAISE EXCEPTION 'team_missing_laundry_lead'; END IF;
 RETURN NULL;
END $function$;

CREATE OR REPLACE FUNCTION public.assignment_assert_candidate(jid uuid, cid uuid, worker uuid, assigned_role text)
 RETURNS void
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE j public.jobs%ROWTYPE; c public.cleaners%ROWTYPE; d date; hot boolean; laundry boolean;
BEGIN
 SELECT * INTO j FROM public.jobs WHERE id=jid FOR UPDATE;
 SELECT * INTO c FROM public.cleaners WHERE id=cid FOR SHARE;
 IF j.id IS NULL OR c.id IS NULL OR j.check_in_time IS NULL OR j.status::text NOT IN ('assigned','unassigned')
  OR EXISTS(SELECT 1 FROM public.evidence_packets WHERE job_id=jid AND gps_check_in_timestamp IS NOT NULL)
 THEN RAISE EXCEPTION 'offer_job_not_assignable'; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('property:'||j.property_id::text,0));
 d=(j.check_in_time AT TIME ZONE 'America/New_York')::date;
 PERFORM pg_advisory_xact_lock(hashtextextended('cleaner:'||cid::text||':'||d::text,0));
 IF NOT c.eligible_for_assignments OR c.account_status::text<>'active' OR COALESCE(c.reliability_score,100)<80 THEN RAISE EXCEPTION 'offer_cleaner_ineligible'; END IF;
 IF EXISTS(SELECT 1 FROM public.property_cleaner_exclusions WHERE property_id=j.property_id AND cleaner_id=cid) THEN RAISE EXCEPTION 'do_not_assign'; END IF;
 IF j.service_type='residential_one_time' AND (NOT c.residential_qualified OR (COALESCE((j.addons_snapshot->>'petsAllowed')::boolean,false) AND NOT c.pet_comfortable)) THEN RAISE EXCEPTION 'residential_capability'; END IF;
 IF EXISTS(SELECT 1 FROM public.cleaner_availability_days WHERE cleaner_id=cid AND date=d) THEN
  IF NOT EXISTS(SELECT 1 FROM public.cleaner_availability_days WHERE cleaner_id=cid AND date=d AND is_available) THEN RAISE EXCEPTION 'unavailable'; END IF;
 ELSIF NOT EXISTS(SELECT 1 FROM public.availability WHERE cleaner_id=cid AND date=d)
  OR NOT EXISTS(SELECT 1 FROM public.cleaner_availability_submissions WHERE cleaner_id=cid AND period_start<=d AND period_end>=d) THEN RAISE EXCEPTION 'no_acknowledged_coverage'; END IF;
 IF EXISTS(SELECT 1 FROM public.property_cleaners WHERE property_id=j.property_id AND cleaner_id=cid AND tier::text='on_call') THEN
  IF NOT COALESCE((SELECT on_call_eligible FROM public.cleaner_availability_days WHERE cleaner_id=cid AND date=d),(SELECT on_call_eligible FROM public.availability WHERE cleaner_id=cid AND date=d),false) THEN RAISE EXCEPTION 'not_opted_into_on_call'; END IF;
 ELSIF j.service_type<>'residential_one_time' AND NOT EXISTS(SELECT 1 FROM public.property_cleaners WHERE property_id=j.property_id AND cleaner_id=cid) THEN
  IF NOT COALESCE((SELECT on_call_eligible OR open_pool_eligible FROM public.cleaner_availability_days WHERE cleaner_id=cid AND date=d),(SELECT on_call_eligible OR open_pool_eligible FROM public.availability WHERE cleaner_id=cid AND date=d),false) THEN RAISE EXCEPTION 'not_opted_into_fallback_pool'; END IF;
 END IF;
 IF EXISTS(SELECT 1 FROM public.jobs_to_cleaners x JOIN public.jobs other ON other.id=x.job_id
  WHERE x.cleaner_id=cid AND x.job_id<>jid AND x.role::text IN ('primary','laundry_lead') AND other.status::text<>'canceled'
  AND ((other.check_in_time AT TIME ZONE 'America/New_York')::date=d OR
   (other.check_in_time<CASE WHEN j.service_type='residential_one_time' THEN GREATEST(j.check_out_time,j.check_in_time+COALESCE(j.expected_hours,4)*interval '1 hour') ELSE j.check_in_time+COALESCE(j.expected_hours,4)*interval '1 hour' END
    AND CASE WHEN other.service_type='residential_one_time' THEN GREATEST(other.check_out_time,other.check_in_time+COALESCE(other.expected_hours,4)*interval '1 hour') ELSE other.check_in_time+COALESCE(other.expected_hours,4)*interval '1 hour' END>j.check_in_time)))
  OR EXISTS(SELECT 1 FROM public.assignment_offers o JOIN public.jobs other ON other.id=o.job_id WHERE o.cleaner_id=cid AND o.job_id<>jid AND o.state IN ('pending','accepted') AND other.status::text<>'canceled' AND ((other.check_in_time AT TIME ZONE 'America/New_York')::date=d OR (other.check_in_time<CASE WHEN j.service_type='residential_one_time' THEN GREATEST(j.check_out_time,j.check_in_time+COALESCE(j.expected_hours,4)*interval '1 hour') ELSE j.check_in_time+COALESCE(j.expected_hours,4)*interval '1 hour' END AND CASE WHEN other.service_type='residential_one_time' THEN GREATEST(other.check_out_time,other.check_in_time+COALESCE(other.expected_hours,4)*interval '1 hour') ELSE other.check_in_time+COALESCE(other.expected_hours,4)*interval '1 hour' END>j.check_in_time)))
 THEN RAISE EXCEPTION 'offer_schedule_conflict'; END IF;
 IF assigned_role='laundry_lead' AND NOT c.has_laundry_lead_cert THEN RAISE EXCEPTION 'laundry_lead_not_qualified'; END IF;
 IF worker IS NOT NULL THEN
  IF NOT EXISTS(SELECT 1 FROM public.jobs_to_cleaners WHERE job_id=jid AND cleaner_id=worker AND role::text IN ('primary','laundry_lead')) THEN RAISE EXCEPTION 'paired_worker_missing'; END IF;
  IF EXISTS(SELECT 1 FROM public.jobs_to_cleaners WHERE job_id=jid AND cleaner_id=worker AND role::text='laundry_lead') AND NOT c.has_laundry_lead_cert THEN RAISE EXCEPTION 'backup_laundry_lead_not_qualified'; END IF;
  IF (COALESCE(j.addons_snapshot->>'hotTubServiceLevel','none')<>'none' OR COALESCE((j.checklist_snapshot->'capabilityRequirements'->>'hotTub')::boolean,false))
   AND EXISTS(SELECT 1 FROM public.cleaners WHERE id=worker AND has_hot_tub_cert) AND NOT COALESCE(c.has_hot_tub_cert,false) THEN RAISE EXCEPTION 'paired_backup_hot_tub_not_qualified'; END IF;
  SELECT bool_or(p.has_hot_tub_cert),bool_or((x.role::text='laundry_lead' OR x.cleaner_id=worker) AND p.has_laundry_lead_cert)
   INTO hot,laundry FROM public.jobs_to_cleaners x JOIN public.cleaners p ON p.id=CASE WHEN x.cleaner_id=worker THEN cid ELSE x.cleaner_id END
   WHERE x.job_id=jid AND x.role::text IN ('primary','laundry_lead');
  IF (COALESCE(j.addons_snapshot->>'hotTubServiceLevel','none')<>'none' OR COALESCE((j.checklist_snapshot->'capabilityRequirements'->>'hotTub')::boolean,false)) AND NOT COALESCE(hot,false) THEN RAISE EXCEPTION 'backup_missing_hot_tub_capability'; END IF;
  IF (j.addons_snapshot->>'laundryType'='off_site' OR COALESCE((j.checklist_snapshot->'capabilityRequirements'->>'laundryLead')::boolean,false)) AND NOT COALESCE(laundry,false) THEN RAISE EXCEPTION 'backup_missing_laundry_lead'; END IF;
 END IF;
END $function$;

CREATE OR REPLACE FUNCTION public.property_priority_assert_candidate(jid uuid, cid uuid, worker uuid, assigned_role text, ignored_job uuid)
 RETURNS void
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE j public.jobs%ROWTYPE; c public.cleaners%ROWTYPE; d date; hot boolean; laundry boolean;
BEGIN
 SELECT * INTO j FROM public.jobs WHERE id=jid FOR UPDATE;
 SELECT * INTO c FROM public.cleaners WHERE id=cid FOR SHARE;
 IF j.id IS NULL OR c.id IS NULL OR j.check_in_time IS NULL OR j.status::text NOT IN ('assigned','unassigned')
  OR EXISTS(SELECT 1 FROM public.evidence_packets WHERE job_id=jid AND gps_check_in_timestamp IS NOT NULL)
 THEN RAISE EXCEPTION 'offer_job_not_assignable'; END IF;
 IF ignored_job IS NOT NULL THEN
  IF NOT EXISTS(SELECT 1 FROM public.property_cleaners WHERE property_id=j.property_id AND cleaner_id=cid AND tier::text='main_primary')
   OR ((SELECT count(*) FROM public.property_cleaners WHERE cleaner_id=cid AND tier::text='main_primary')<>1 AND NOT EXISTS(SELECT 1 FROM public.assignment_offer_jobs WHERE job_id=jid AND automation_policy='phase3a-complete-2026-11-13')) OR EXISTS(SELECT 1 FROM public.property_cleaners r JOIN public.jobs incumbent ON incumbent.property_id=r.property_id WHERE incumbent.id=ignored_job AND r.cleaner_id=cid AND r.tier::text='main_primary')
   OR NOT EXISTS(SELECT 1 FROM public.jobs donor JOIN public.jobs_to_cleaners x ON x.job_id=donor.id WHERE donor.id=ignored_job AND donor.property_id<>j.property_id AND x.cleaner_id=cid AND x.role::text IN ('primary','laundry_lead') AND donor.status::text='assigned' AND donor.check_in_time>clock_timestamp())
   OR EXISTS(SELECT 1 FROM public.evidence_packets WHERE job_id=ignored_job AND gps_check_in_timestamp IS NOT NULL)
  THEN RAISE EXCEPTION 'priority_designation_or_donor_changed'; END IF;
 END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('property:'||j.property_id::text,0));
 d=(j.check_in_time AT TIME ZONE 'America/New_York')::date;
 PERFORM pg_advisory_xact_lock(hashtextextended('cleaner:'||cid::text||':'||d::text,0));
 IF NOT c.eligible_for_assignments OR c.account_status::text<>'active' OR COALESCE(c.reliability_score,100)<80 THEN RAISE EXCEPTION 'offer_cleaner_ineligible'; END IF;
 IF EXISTS(SELECT 1 FROM public.property_cleaner_exclusions WHERE property_id=j.property_id AND cleaner_id=cid) THEN RAISE EXCEPTION 'do_not_assign'; END IF;
 IF j.service_type='residential_one_time' AND (NOT c.residential_qualified OR (COALESCE((j.addons_snapshot->>'petsAllowed')::boolean,false) AND NOT c.pet_comfortable)) THEN RAISE EXCEPTION 'residential_capability'; END IF;
 IF EXISTS(SELECT 1 FROM public.cleaner_availability_days WHERE cleaner_id=cid AND date=d) THEN
  IF NOT EXISTS(SELECT 1 FROM public.cleaner_availability_days WHERE cleaner_id=cid AND date=d AND is_available) THEN RAISE EXCEPTION 'unavailable'; END IF;
 ELSIF NOT EXISTS(SELECT 1 FROM public.availability WHERE cleaner_id=cid AND date=d)
  OR NOT EXISTS(SELECT 1 FROM public.cleaner_availability_submissions WHERE cleaner_id=cid AND period_start<=d AND period_end>=d) THEN RAISE EXCEPTION 'no_acknowledged_coverage'; END IF;
 IF EXISTS(SELECT 1 FROM public.property_cleaners WHERE property_id=j.property_id AND cleaner_id=cid AND tier::text='on_call') THEN
  IF NOT COALESCE((SELECT on_call_eligible FROM public.cleaner_availability_days WHERE cleaner_id=cid AND date=d),(SELECT on_call_eligible FROM public.availability WHERE cleaner_id=cid AND date=d),false) THEN RAISE EXCEPTION 'not_opted_into_on_call'; END IF;
 ELSIF j.service_type<>'residential_one_time' AND NOT EXISTS(SELECT 1 FROM public.property_cleaners WHERE property_id=j.property_id AND cleaner_id=cid) THEN
  IF NOT COALESCE((SELECT on_call_eligible OR open_pool_eligible FROM public.cleaner_availability_days WHERE cleaner_id=cid AND date=d),(SELECT on_call_eligible OR open_pool_eligible FROM public.availability WHERE cleaner_id=cid AND date=d),false) THEN RAISE EXCEPTION 'not_opted_into_fallback_pool'; END IF;
 END IF;
 IF EXISTS(SELECT 1 FROM public.jobs_to_cleaners x JOIN public.jobs other ON other.id=x.job_id
  WHERE x.cleaner_id=cid AND x.job_id<>jid AND x.job_id IS DISTINCT FROM ignored_job AND x.role::text IN ('primary','laundry_lead') AND other.status::text<>'canceled'
  AND ((other.check_in_time AT TIME ZONE 'America/New_York')::date=d OR
   (other.check_in_time<CASE WHEN j.service_type='residential_one_time' THEN GREATEST(j.check_out_time,j.check_in_time+COALESCE(j.expected_hours,4)*interval '1 hour') ELSE j.check_in_time+COALESCE(j.expected_hours,4)*interval '1 hour' END
    AND CASE WHEN other.service_type='residential_one_time' THEN GREATEST(other.check_out_time,other.check_in_time+COALESCE(other.expected_hours,4)*interval '1 hour') ELSE other.check_in_time+COALESCE(other.expected_hours,4)*interval '1 hour' END>j.check_in_time)))
  OR EXISTS(SELECT 1 FROM public.assignment_offers o JOIN public.jobs other ON other.id=o.job_id WHERE o.cleaner_id=cid AND o.job_id<>jid AND o.job_id IS DISTINCT FROM ignored_job AND o.state IN ('pending','accepted') AND other.status::text<>'canceled' AND ((other.check_in_time AT TIME ZONE 'America/New_York')::date=d OR (other.check_in_time<CASE WHEN j.service_type='residential_one_time' THEN GREATEST(j.check_out_time,j.check_in_time+COALESCE(j.expected_hours,4)*interval '1 hour') ELSE j.check_in_time+COALESCE(j.expected_hours,4)*interval '1 hour' END AND CASE WHEN other.service_type='residential_one_time' THEN GREATEST(other.check_out_time,other.check_in_time+COALESCE(other.expected_hours,4)*interval '1 hour') ELSE other.check_in_time+COALESCE(other.expected_hours,4)*interval '1 hour' END>j.check_in_time)))
 THEN RAISE EXCEPTION 'offer_schedule_conflict'; END IF;
 IF assigned_role='laundry_lead' AND NOT c.has_laundry_lead_cert THEN RAISE EXCEPTION 'laundry_lead_not_qualified'; END IF;
 IF worker IS NOT NULL THEN
  IF NOT EXISTS(SELECT 1 FROM public.jobs_to_cleaners WHERE job_id=jid AND cleaner_id=worker AND role::text IN ('primary','laundry_lead')) THEN RAISE EXCEPTION 'paired_worker_missing'; END IF;
  IF EXISTS(SELECT 1 FROM public.jobs_to_cleaners WHERE job_id=jid AND cleaner_id=worker AND role::text='laundry_lead') AND NOT c.has_laundry_lead_cert THEN RAISE EXCEPTION 'backup_laundry_lead_not_qualified'; END IF;
  IF (COALESCE(j.addons_snapshot->>'hotTubServiceLevel','none')<>'none' OR COALESCE((j.checklist_snapshot->'capabilityRequirements'->>'hotTub')::boolean,false))
   AND EXISTS(SELECT 1 FROM public.cleaners WHERE id=worker AND has_hot_tub_cert) AND NOT COALESCE(c.has_hot_tub_cert,false) THEN RAISE EXCEPTION 'paired_backup_hot_tub_not_qualified'; END IF;
  SELECT bool_or(p.has_hot_tub_cert),bool_or((x.role::text='laundry_lead' OR x.cleaner_id=worker) AND p.has_laundry_lead_cert)
   INTO hot,laundry FROM public.jobs_to_cleaners x JOIN public.cleaners p ON p.id=CASE WHEN x.cleaner_id=worker THEN cid ELSE x.cleaner_id END
   WHERE x.job_id=jid AND x.role::text IN ('primary','laundry_lead');
  IF (COALESCE(j.addons_snapshot->>'hotTubServiceLevel','none')<>'none' OR COALESCE((j.checklist_snapshot->'capabilityRequirements'->>'hotTub')::boolean,false)) AND NOT COALESCE(hot,false) THEN RAISE EXCEPTION 'backup_missing_hot_tub_capability'; END IF;
  IF (j.addons_snapshot->>'laundryType'='off_site' OR COALESCE((j.checklist_snapshot->'capabilityRequirements'->>'laundryLead')::boolean,false)) AND NOT COALESCE(laundry,false) THEN RAISE EXCEPTION 'backup_missing_laundry_lead'; END IF;
 END IF;
END $function$;

CREATE OR REPLACE FUNCTION public.assignment_audit_reconfirmation()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
AS $function$
BEGIN
 IF TG_OP='INSERT' THEN
  INSERT INTO public.assignment_lifecycle_actions(offer_id,reconfirmation_id,kind,occurred_at) VALUES(NEW.offer_id,NEW.id,'reconfirmation_request',NEW.requested_at);
 ELSIF OLD.state='pending' AND NEW.state IN ('confirmed','cannot_fulfill') THEN
  INSERT INTO public.assignment_lifecycle_actions(offer_id,reconfirmation_id,kind,occurred_at,details,dispatch_state)
   VALUES(NEW.offer_id,NEW.id,'reconfirmation_response',NEW.responded_at,jsonb_build_object('response',NEW.state,'actorId',current_setting('cleannami.assignment_actor',true)),CASE WHEN NEW.state='cannot_fulfill' THEN 'pending' ELSE 'skipped' END);
  UPDATE public.assignment_lifecycle_actions SET dispatch_state='skipped' WHERE reconfirmation_id=NEW.id AND dispatch_state='pending' AND kind IN ('reconfirmation_request','reconfirmation_reminder','reconfirmation_escalation');
 END IF;
 RETURN NEW;
END $function$;

CREATE OR REPLACE FUNCTION public.assignment_candidate_is_eligible(jid uuid, cid uuid, worker uuid, assigned_role text)
 RETURNS boolean
 LANGUAGE sql
 STABLE
 SET search_path TO 'public', 'pg_temp'
AS $function$
 SELECT EXISTS(SELECT 1 FROM jobs j JOIN cleaners c ON c.id=cid WHERE j.id=jid AND j.check_in_time IS NOT NULL
  AND j.status::text IN ('assigned','unassigned') AND c.account_status::text='active' AND c.eligible_for_assignments AND coalesce(c.reliability_score,100)>=80
  AND NOT EXISTS(SELECT 1 FROM evidence_packets e WHERE e.job_id=jid AND e.gps_check_in_timestamp IS NOT NULL)
  AND NOT EXISTS(SELECT 1 FROM property_cleaner_exclusions e WHERE e.property_id=j.property_id AND e.cleaner_id=cid)
  AND (j.service_type<>'residential_one_time' OR c.residential_qualified AND (NOT coalesce((j.addons_snapshot->>'petsAllowed')::boolean,false) OR c.pet_comfortable))
  AND CASE WHEN EXISTS(SELECT 1 FROM cleaner_availability_days d WHERE d.cleaner_id=cid AND d.date=(j.check_in_time AT TIME ZONE 'America/New_York')::date)
   THEN EXISTS(SELECT 1 FROM cleaner_availability_days d WHERE d.cleaner_id=cid AND d.date=(j.check_in_time AT TIME ZONE 'America/New_York')::date AND d.is_available)
   ELSE EXISTS(SELECT 1 FROM availability a WHERE a.cleaner_id=cid AND a.date=(j.check_in_time AT TIME ZONE 'America/New_York')::date)
    AND EXISTS(SELECT 1 FROM cleaner_availability_submissions a WHERE a.cleaner_id=cid AND a.period_start<=(j.check_in_time AT TIME ZONE 'America/New_York')::date AND a.period_end>=(j.check_in_time AT TIME ZONE 'America/New_York')::date) END
  AND CASE WHEN EXISTS(SELECT 1 FROM property_cleaners r WHERE r.property_id=j.property_id AND r.cleaner_id=cid AND r.tier::text='on_call')
   THEN coalesce((SELECT on_call_eligible FROM cleaner_availability_days WHERE cleaner_id=cid AND date=(j.check_in_time AT TIME ZONE 'America/New_York')::date),(SELECT on_call_eligible FROM availability WHERE cleaner_id=cid AND date=(j.check_in_time AT TIME ZONE 'America/New_York')::date),false)
   ELSE j.service_type='residential_one_time' OR EXISTS(SELECT 1 FROM property_cleaners r WHERE r.property_id=j.property_id AND r.cleaner_id=cid)
    OR coalesce((SELECT on_call_eligible OR open_pool_eligible FROM cleaner_availability_days WHERE cleaner_id=cid AND date=(j.check_in_time AT TIME ZONE 'America/New_York')::date),(SELECT on_call_eligible OR open_pool_eligible FROM availability WHERE cleaner_id=cid AND date=(j.check_in_time AT TIME ZONE 'America/New_York')::date),false) END
  AND NOT EXISTS(SELECT 1 FROM jobs_to_cleaners x JOIN jobs other ON other.id=x.job_id WHERE x.cleaner_id=cid AND other.id<>jid AND other.status::text<>'canceled'
   AND ((other.check_in_time AT TIME ZONE 'America/New_York')::date=(j.check_in_time AT TIME ZONE 'America/New_York')::date
    OR (other.check_in_time<CASE WHEN j.service_type='residential_one_time' THEN greatest(j.check_out_time,j.check_in_time+coalesce(j.expected_hours,4)*interval '1 hour') ELSE j.check_in_time+coalesce(j.expected_hours,4)*interval '1 hour' END
     AND CASE WHEN other.service_type='residential_one_time' THEN greatest(other.check_out_time,other.check_in_time+coalesce(other.expected_hours,4)*interval '1 hour') ELSE other.check_in_time+coalesce(other.expected_hours,4)*interval '1 hour' END>j.check_in_time)))
  AND (assigned_role<>'laundry_lead' OR c.has_laundry_lead_cert)
  AND (worker IS NULL OR EXISTS(SELECT 1 FROM jobs_to_cleaners x JOIN cleaners w ON w.id=x.cleaner_id WHERE x.job_id=jid AND x.cleaner_id=worker AND x.role::text IN ('primary','laundry_lead')
   AND (x.role::text<>'laundry_lead' OR c.has_laundry_lead_cert)
   AND (NOT(coalesce(j.addons_snapshot->>'hotTubServiceLevel','none')<>'none' OR coalesce((j.checklist_snapshot->'capabilityRequirements'->>'hotTub')::boolean,false)) OR NOT w.has_hot_tub_cert OR c.has_hot_tub_cert)))
 );
$function$;

CREATE OR REPLACE FUNCTION public.assignment_freeze_working_rate()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public'
AS $function$
BEGIN
 IF TG_OP='UPDATE' AND OLD.role::text IN('primary','laundry_lead') THEN
  NEW.frozen_hourly_rate_cents=OLD.frozen_hourly_rate_cents; RETURN NEW;
 END IF;
 IF NEW.role::text IN('primary','laundry_lead') AND EXISTS(SELECT 1 FROM public.assignment_offer_jobs WHERE job_id=NEW.job_id AND automation_policy='phase3a-complete-2026-11-13') THEN
  IF (SELECT addons_snapshot->'residentialPricing'->>'ruleVersion' FROM public.jobs WHERE id=NEW.job_id)='residential-v2' THEN NEW.frozen_hourly_rate_cents=1900;
  ELSE SELECT coalesce(nullif(hourly_rate_cents,0),1700) INTO NEW.frozen_hourly_rate_cents FROM public.cleaners WHERE id=NEW.cleaner_id; END IF;
 END IF;
 RETURN NEW;
END $function$;

CREATE OR REPLACE FUNCTION public.assignment_guard_automation_policy()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public'
AS $function$
BEGIN
 IF TG_OP='UPDATE' AND OLD.automation_policy IS NOT NULL AND NEW.automation_policy IS DISTINCT FROM OLD.automation_policy THEN RAISE EXCEPTION 'assignment_automation_policy_frozen'; END IF;
 IF NEW.automation_policy IS NOT NULL AND (TG_OP='INSERT' OR OLD.automation_policy IS NULL) THEN
  IF NOT NEW.lifecycle_enabled OR NOT EXISTS(SELECT 1 FROM public.jobs j WHERE j.id=NEW.job_id AND j.status::text IN('unassigned','assigned') AND j.check_in_time>clock_timestamp()
    AND NOT EXISTS(SELECT 1 FROM public.evidence_packets e WHERE e.job_id=j.id AND e.gps_check_in_timestamp IS NOT NULL)) THEN RAISE EXCEPTION 'automation_enrollment_requires_future_unstarted_job'; END IF;
 END IF;
 RETURN NEW;
END $function$;

CREATE OR REPLACE FUNCTION public.assignment_guard_offer_event_history()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
AS $function$
BEGIN
 IF TG_OP='UPDATE' OR EXISTS(SELECT 1 FROM public.assignment_offers WHERE id=OLD.offer_id) THEN RAISE EXCEPTION 'offer_history_is_append_only'; END IF;
 RETURN OLD; -- Parent-job cascade only; no application history edit/delete.
END $function$;

CREATE OR REPLACE FUNCTION public.assignment_guard_lifecycle_history()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
AS $function$
BEGIN
 IF TG_OP='DELETE' THEN
  IF EXISTS(SELECT 1 FROM public.assignment_offers WHERE id=OLD.offer_id) THEN RAISE EXCEPTION 'lifecycle_history_is_append_only'; END IF;
  RETURN OLD;
 END IF;
 IF NEW.id<>OLD.id OR NEW.offer_id<>OLD.offer_id OR NEW.kind<>OLD.kind OR NEW.reconfirmation_id IS DISTINCT FROM OLD.reconfirmation_id OR NEW.occurred_at<>OLD.occurred_at OR NEW.details IS DISTINCT FROM OLD.details THEN RAISE EXCEPTION 'lifecycle_history_is_append_only'; END IF;
 RETURN NEW;
END $function$;

CREATE OR REPLACE FUNCTION public.evidence_guard_photo_phase()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
AS $function$
BEGIN
 IF TG_OP<>'INSERT' THEN RAISE EXCEPTION 'photo_phase_immutable'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.evidence_upload_manifest WHERE upload_id=NEW.upload_id AND state='reserved'
   AND ((NEW.phase='before')=(position('/issued-before/' IN path)>0)))
 THEN RAISE EXCEPTION 'photo_phase_requires_new_reservation'; END IF;
 RETURN NEW;
END $function$;

CREATE OR REPLACE FUNCTION public.property_priority_guard_approval()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public'
AS $function$
BEGIN
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'priority_approval_history_frozen'; END IF;
 IF TG_OP='INSERT' THEN
  IF NEW.state<>'pending' OR NEW.responded_at IS NOT NULL OR jsonb_typeof(NEW.details)<>'object'
    OR NOT (NEW.details ?& ARRAY['address','plannedStart','plannedEnd','role','expectedHours','rateCents'])
    OR NEW.details->>'role' NOT IN('primary','laundry_lead')
  THEN RAISE EXCEPTION 'priority_approval_must_start_pending'; END IF;
  IF NOT EXISTS(SELECT 1 FROM public.property_priority_plans p JOIN public.assignment_offer_jobs j ON j.job_id=p.target_job_id
    WHERE p.id=NEW.plan_id AND p.cleaner_id=NEW.cleaner_id AND p.state='pending' AND j.schedule_version=NEW.target_schedule_version
      AND j.automation_policy='phase3a-complete-2026-11-13') THEN RAISE EXCEPTION 'priority_approval_plan_changed'; END IF;
 ELSE
  IF (to_jsonb(NEW)-'state'-'responded_at'-'reason') IS DISTINCT FROM (to_jsonb(OLD)-'state'-'responded_at'-'reason')
   OR (OLD.responded_at IS NOT NULL AND NEW.responded_at IS DISTINCT FROM OLD.responded_at)
   OR NOT ((OLD.state='pending' AND NEW.state IN('accepted','declined','revoked')) OR (OLD.state='accepted' AND NEW.state='revoked') OR NEW IS NOT DISTINCT FROM OLD)
   OR (OLD.state='pending' AND NEW.state IN('accepted','declined') AND (NEW.responded_at IS NULL OR clock_timestamp()>=OLD.response_due_at))
  THEN RAISE EXCEPTION 'priority_approval_identity_or_response_frozen'; END IF;
 END IF;
 RETURN NEW;
END $function$;

CREATE OR REPLACE FUNCTION public.assignment_guard_reconfirmation()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
AS $function$
BEGIN
 IF NEW.id<>OLD.id OR NEW.offer_id<>OLD.offer_id OR NEW.schedule_version<>OLD.schedule_version OR NEW.planned_start<>OLD.planned_start OR NEW.requested_at<>OLD.requested_at OR NEW.reminder_at<>OLD.reminder_at OR NEW.escalate_at<>OLD.escalate_at THEN RAISE EXCEPTION 'reconfirmation_identity_immutable'; END IF;
 IF OLD.responded_at IS NOT NULL AND NEW.responded_at IS DISTINCT FROM OLD.responded_at THEN RAISE EXCEPTION 'reconfirmation_response_immutable'; END IF;
 IF NEW.state IN ('confirmed','cannot_fulfill') AND NEW.responded_at IS NULL THEN RAISE EXCEPTION 'reconfirmation_response_timestamp_required'; END IF;
 IF NOT ((OLD.state='pending' AND NEW.state IN ('confirmed','cannot_fulfill','revoked')) OR (OLD.state IN ('confirmed','cannot_fulfill') AND NEW.state='revoked') OR NEW IS NOT DISTINCT FROM OLD) THEN RAISE EXCEPTION 'reconfirmation_response_immutable'; END IF;
 RETURN NEW;
END $function$;

CREATE OR REPLACE FUNCTION public.assignment_guard_reservation()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE j public.jobs%ROWTYPE; d date;
BEGIN
 IF NEW.role::text NOT IN ('primary','laundry_lead') THEN RETURN NEW; END IF;
 IF TG_OP='UPDATE' AND NEW.job_id=OLD.job_id AND NEW.cleaner_id=OLD.cleaner_id AND NEW.role=OLD.role THEN RETURN NEW; END IF;
 SELECT * INTO j FROM public.jobs WHERE id=NEW.job_id FOR UPDATE;
 d=(j.check_in_time AT TIME ZONE 'America/New_York')::date;
 PERFORM pg_advisory_xact_lock(hashtextextended('cleaner:'||NEW.cleaner_id::text||':'||d::text,0));
 IF EXISTS(SELECT 1 FROM public.assignment_offers o JOIN public.jobs other ON other.id=o.job_id WHERE o.cleaner_id=NEW.cleaner_id AND o.job_id<>NEW.job_id AND o.state IN ('pending','accepted') AND other.status::text<>'canceled'
  AND ((other.check_in_time AT TIME ZONE 'America/New_York')::date=d OR (other.check_in_time<CASE WHEN j.service_type='residential_one_time' THEN GREATEST(j.check_out_time,j.check_in_time+COALESCE(j.expected_hours,4)*interval '1 hour') ELSE j.check_in_time+COALESCE(j.expected_hours,4)*interval '1 hour' END AND CASE WHEN other.service_type='residential_one_time' THEN GREATEST(other.check_out_time,other.check_in_time+COALESCE(other.expected_hours,4)*interval '1 hour') ELSE other.check_in_time+COALESCE(other.expected_hours,4)*interval '1 hour' END>j.check_in_time))) THEN RAISE EXCEPTION 'reserved_offer_conflict'; END IF;
 RETURN NEW;
END $function$;

CREATE OR REPLACE FUNCTION public.assignment_guard_response_deadline()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
AS $function$
BEGIN
 IF NEW.response_due_at IS DISTINCT FROM OLD.response_due_at OR NEW.response_reminder_at IS DISTINCT FROM OLD.response_reminder_at OR NEW.deadline_gate IS DISTINCT FROM OLD.deadline_gate THEN RAISE EXCEPTION 'offer_deadline_is_immutable'; END IF;
 IF OLD.state='pending' AND NEW.state IN ('accepted','declined') AND OLD.response_due_at<=clock_timestamp() THEN RAISE EXCEPTION 'offer_response_deadline_passed'; END IF;
 RETURN NEW;
END $function$;

CREATE OR REPLACE FUNCTION public.assignment_offer_audit()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
AS $function$
BEGIN
 IF TG_OP='UPDATE' AND (NEW.id<>OLD.id OR NEW.version<>OLD.version OR NEW.job_id<>OLD.job_id OR NEW.cleaner_id<>OLD.cleaner_id OR NEW.role<>OLD.role
  OR NEW.paired_worker_id IS DISTINCT FROM OLD.paired_worker_id OR NEW.replaces_cleaner_id IS DISTINCT FROM OLD.replaces_cleaner_id
  OR NEW.swap_request_id IS DISTINCT FROM OLD.swap_request_id
  OR NEW.schedule_version<>OLD.schedule_version OR NEW.offered_at<>OLD.offered_at) THEN RAISE EXCEPTION 'offer_identity_immutable'; END IF;
 IF TG_OP='UPDATE' AND NEW.state IS DISTINCT FROM OLD.state AND NOT ((OLD.state='pending' AND NEW.state IN ('accepted','declined','revoked')) OR (OLD.state IN ('accepted','declined') AND NEW.state='revoked')) THEN RAISE EXCEPTION 'offer_response_immutable'; END IF;
 IF TG_OP='INSERT' OR NEW.state IS DISTINCT FROM OLD.state THEN
  UPDATE public.assignment_offer_jobs SET change_version=change_version+1,needs_dispatch=true WHERE job_id=NEW.job_id;
  INSERT INTO public.assignment_offer_events(offer_id,kind,actor_id,reason,assignment_terms) VALUES(NEW.id,CASE WHEN TG_OP='INSERT' THEN 'offered' ELSE NEW.state END,COALESCE(NULLIF(current_setting('cleannami.assignment_actor',true),''),'assignment-system'),NEW.reason,(SELECT to_jsonb(x) FROM public.jobs_to_cleaners x WHERE x.job_id=NEW.job_id AND x.cleaner_id=NEW.cleaner_id));
 END IF;
 RETURN NEW;
END $function$;

CREATE OR REPLACE FUNCTION public.property_priority_accept_guard()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
AS $function$
BEGIN
 IF NEW.state='accepted' AND OLD.state<>'accepted' AND EXISTS(
  SELECT 1 FROM property_priority_plans p WHERE p.replacement_offer_id=NEW.id
   AND (p.state<>'pending' OR p.id::text IS DISTINCT FROM current_setting('cleannami.accepting_priority_plan',true)))
 THEN RAISE EXCEPTION 'priority_coordinator_required'; END IF;
 RETURN NEW;
END $function$;

CREATE OR REPLACE FUNCTION public.property_priority_audit()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
AS $function$
BEGIN
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'priority_plan_history_frozen'; END IF;
 IF TG_OP='UPDATE' THEN
  IF (to_jsonb(NEW)-'state'-'reason'-'resolved_at') IS DISTINCT FROM (to_jsonb(OLD)-'state'-'reason'-'resolved_at') THEN RAISE EXCEPTION 'priority_plan_identity_frozen'; END IF;
  IF OLD.state<>'pending' AND to_jsonb(NEW) IS DISTINCT FROM to_jsonb(OLD) THEN RAISE EXCEPTION 'priority_plan_terminal'; END IF;
  IF NEW.state=OLD.state THEN
   IF to_jsonb(NEW) IS DISTINCT FROM to_jsonb(OLD) THEN RAISE EXCEPTION 'priority_transition_required'; END IF;
   RETURN NEW;
  END IF;
  IF NEW.resolved_at IS NULL OR (NEW.state IN ('failed','canceled') AND NULLIF(NEW.reason,'') IS NULL) THEN RAISE EXCEPTION 'priority_resolution_required'; END IF;
 END IF;
 INSERT INTO property_priority_events(plan_id,state,reason,actor_id) VALUES(NEW.id,NEW.state,NEW.reason,COALESCE(NULLIF(current_setting('cleannami.assignment_actor',true),''),NEW.actor_id));
 INSERT INTO property_priority_notices(plan_id,state,job_id,audience)
  SELECT NEW.id,NEW.state,jid,'admin' FROM unnest(ARRAY[NEW.target_job_id,NEW.donor_job_id]) jid ON CONFLICT DO NOTHING;
 IF NEW.state<>'pending' THEN
  INSERT INTO property_priority_notices(plan_id,state,job_id,audience,cleaner_id)
   SELECT NEW.id,NEW.state,x.job_id,'cleaner',x.cleaner_id FROM jobs_to_cleaners x WHERE x.job_id IN(NEW.target_job_id,NEW.donor_job_id)
   UNION SELECT NEW.id,NEW.state,NEW.donor_job_id,'cleaner',NEW.cleaner_id
   UNION SELECT NEW.id,NEW.state,NEW.donor_job_id,'cleaner',o.cleaner_id FROM assignment_offers o WHERE o.id=NEW.replacement_offer_id
   ON CONFLICT DO NOTHING;
 END IF;
 RETURN NEW;
END $function$;

CREATE OR REPLACE FUNCTION public.property_priority_fingerprint(jid uuid)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'public', 'pg_temp'
AS $function$
 SELECT jsonb_build_object('property',j.property_id,'status',j.status,'start',j.check_in_time,'end',j.check_out_time,
  'hours',j.expected_hours,'service',j.service_type,'terms',j.addons_snapshot,'checklist',j.checklist_snapshot,
  'schedule',(SELECT schedule_version FROM assignment_offer_jobs WHERE job_id=jid),
  'workers',COALESCE((SELECT jsonb_agg(jsonb_build_object('cleaner',x.cleaner_id,'role',x.role,'created',x.created_at) ORDER BY x.cleaner_id)
    FROM jobs_to_cleaners x WHERE x.job_id=jid AND x.role::text IN ('primary','laundry_lead')),'[]'::jsonb)) FROM jobs j WHERE j.id=jid
$function$;

CREATE OR REPLACE FUNCTION public.property_priority_history_guard()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$ BEGIN RAISE EXCEPTION 'priority_events_append_only'; END $function$;

CREATE OR REPLACE FUNCTION public.property_priority_notice_guard()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
AS $function$
BEGIN
 IF (to_jsonb(NEW)-'dispatch_state'-'claimed_at') IS DISTINCT FROM (to_jsonb(OLD)-'dispatch_state'-'claimed_at') THEN RAISE EXCEPTION 'priority_notice_identity_frozen'; END IF;
 IF NOT ((OLD.dispatch_state='pending' AND NEW.dispatch_state='claimed' AND NEW.claimed_at IS NOT NULL)
  OR (OLD.dispatch_state='claimed' AND NEW.dispatch_state IN ('sent','failed','skipped') AND NEW.claimed_at IS NOT DISTINCT FROM OLD.claimed_at)
  OR to_jsonb(NEW) IS NOT DISTINCT FROM to_jsonb(OLD)) THEN RAISE EXCEPTION 'priority_notice_no_replay'; END IF;
 RETURN NEW;
END $function$;

CREATE OR REPLACE FUNCTION public.notification_queue_booking_notice()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
AS $function$
BEGIN
 IF TG_TABLE_NAME='subscriptions' THEN
  IF NEW.status::text='active' AND NEW.first_clean_payment_id IS NOT NULL THEN
   INSERT INTO notification_workflow_events(identity,kind,subscription_id)
    VALUES('subscription_purchase:'||NEW.id,'subscription_purchase',NEW.id) ON CONFLICT DO NOTHING;
  END IF;
 ELSE
  IF TG_OP='INSERT' AND NEW.job_source::text='ical' THEN
   INSERT INTO notification_workflow_events(identity,kind,job_id) VALUES('turnover_created:'||NEW.id,'turnover_created',NEW.id) ON CONFLICT DO NOTHING;
  END IF;
  IF NEW.job_source::text IN ('customer_one_off','public_residential_booking') AND NEW.status::text<>'canceled'
   AND (NEW.payment_status::text='captured' OR NEW.payment_intent_id LIKE 'skip_%'
     OR NEW.addons_snapshot->'residentialPricing'->>'exception'='owner_comp') THEN
   INSERT INTO notification_workflow_events(identity,kind,job_id) VALUES('one_off_booking:'||NEW.id,'one_off_booking',NEW.id) ON CONFLICT DO NOTHING;
   INSERT INTO notification_workflow_events(identity,kind,job_id) VALUES('one_off_receipt:'||NEW.id,'one_off_receipt',NEW.id) ON CONFLICT DO NOTHING;
  END IF;
 END IF;
 RETURN NEW;
END $function$;

CREATE OR REPLACE FUNCTION public.assignment_queue_offer_lifecycle()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE start_at timestamptz;
BEGIN
 IF TG_OP='INSERT' THEN
  IF NOT EXISTS(SELECT 1 FROM public.assignment_offer_jobs WHERE job_id=NEW.job_id AND lifecycle_enabled) THEN RETURN NEW; END IF;
  SELECT check_in_time INTO start_at FROM public.jobs WHERE id=NEW.job_id;
  IF NEW.deadline_gate IS NOT NULL THEN
   INSERT INTO public.assignment_lifecycle_actions(offer_id,kind,details) VALUES(NEW.id,'deadline_policy_review',jsonb_build_object('reason',NEW.deadline_gate));
  ELSIF start_at<NEW.offered_at+interval '24 hours' THEN
   INSERT INTO public.assignment_lifecycle_actions(offer_id,kind) VALUES(NEW.id,'immediate_admin');
  END IF;
 ELSIF NEW.state IS DISTINCT FROM OLD.state THEN
  UPDATE public.assignment_lifecycle_actions SET dispatch_state='skipped' WHERE offer_id=NEW.id AND dispatch_state='pending' AND kind IN ('initial_reminder','deadline_policy_review');
  IF NEW.state='revoked' THEN
   UPDATE public.assignment_reconfirmations SET state='revoked',revoked_at=now() WHERE offer_id=NEW.id AND state<>'revoked';
   UPDATE public.assignment_lifecycle_actions SET dispatch_state='skipped' WHERE offer_id=NEW.id AND dispatch_state='pending';
  END IF;
 END IF;
 RETURN NEW;
END $function$;

CREATE OR REPLACE FUNCTION public.notification_queue_removed_notice()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE k text;
BEGIN
 IF TG_OP='UPDATE' AND NEW.role IS NOT DISTINCT FROM OLD.role THEN RETURN NEW; END IF;
 IF NOT EXISTS(SELECT 1 FROM jobs WHERE id=OLD.job_id AND status::text IN ('assigned','unassigned'))
   OR current_setting('cleannami.assignment_source',true)='phase3a_property_priority' THEN RETURN OLD; END IF;
 -- The old membership identity plus transaction distinguishes genuine later role changes.
 FOREACH k IN ARRAY ARRAY['worker_removed_email','worker_removed_cleaner'] LOOP
  INSERT INTO notification_workflow_events(identity,kind,job_id,cleaner_id)
   VALUES(k||':'||OLD.job_id||':'||OLD.cleaner_id||':'||txid_current()::text,k,OLD.job_id,OLD.cleaner_id) ON CONFLICT DO NOTHING;
 END LOOP;
 RETURN OLD;
END $function$;

CREATE OR REPLACE FUNCTION public.assignment_reissue_reserved_workers()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
AS $function$
BEGIN
 IF NEW.status::text NOT IN ('assigned','unassigned') OR (NEW.check_in_time IS NOT DISTINCT FROM OLD.check_in_time AND NEW.check_out_time IS NOT DISTINCT FROM OLD.check_out_time AND NEW.expected_hours IS NOT DISTINCT FROM OLD.expected_hours) THEN RETURN NEW; END IF;
 INSERT INTO public.assignment_offers(job_id,cleaner_id,role,schedule_version)
  SELECT x.job_id,x.cleaner_id,x.role::text,j.schedule_version FROM public.jobs_to_cleaners x JOIN public.assignment_offer_jobs j ON j.job_id=x.job_id
  WHERE x.job_id=NEW.id AND j.lifecycle_enabled AND x.role::text IN ('primary','laundry_lead')
   AND NOT EXISTS(SELECT 1 FROM public.assignment_offers o WHERE o.job_id=x.job_id AND o.cleaner_id=x.cleaner_id AND o.schedule_version=j.schedule_version AND o.state IN ('pending','accepted','declined'));
 RETURN NEW;
END $function$;

CREATE OR REPLACE FUNCTION public.assignment_stamp_response_deadline()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public'
AS $function$
DECLARE start_at timestamptz; lead interval; window_size interval; policy text;
BEGIN
 NEW.response_due_at=NULL; NEW.response_reminder_at=NULL; NEW.deadline_gate=NULL;
 SELECT automation_policy INTO policy FROM public.assignment_offer_jobs WHERE job_id=NEW.job_id AND lifecycle_enabled;
 IF NOT FOUND THEN RETURN NEW; END IF;
 SELECT check_in_time INTO start_at FROM public.jobs WHERE id=NEW.job_id;
 lead=start_at-NEW.offered_at;
 IF policy='phase3a-complete-2026-11-13' THEN
  IF start_at IS NULL THEN NEW.deadline_gate='missing_schedule'; RETURN NEW; END IF;
  window_size=greatest(interval '0',least(lead,CASE WHEN lead>interval '72 hours' THEN interval '12 hours' WHEN lead>=interval '24 hours' THEN interval '2 hours' ELSE interval '30 minutes' END));
  NEW.response_due_at=NEW.offered_at+window_size;
  NEW.response_reminder_at=NEW.offered_at+window_size/2;
 ELSIF NEW.role='backup' THEN NEW.deadline_gate='backup_deadline_policy';
 ELSIF NEW.replaces_cleaner_id IS NOT NULL THEN NEW.deadline_gate='promotion_deadline_policy';
 ELSIF NEW.schedule_version>1 THEN NEW.deadline_gate='rescheduled_deadline_policy';
 ELSIF start_at IS NULL OR lead<interval '30 minutes' THEN NEW.deadline_gate='near_start_deadline_policy';
 ELSE
  window_size=CASE WHEN lead>interval '72 hours' THEN interval '12 hours' WHEN lead>=interval '24 hours' THEN interval '2 hours' ELSE interval '30 minutes' END;
  NEW.response_due_at=NEW.offered_at+window_size; NEW.response_reminder_at=NEW.offered_at+window_size/2;
 END IF;
 RETURN NEW;
END $function$;

CREATE OR REPLACE FUNCTION public.assignment_sync_membership()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE jid uuid; c uuid; v integer; j public.jobs%ROWTYPE;
BEGIN
 jid=CASE WHEN TG_OP='DELETE' THEN OLD.job_id ELSE NEW.job_id END;
 SELECT * INTO j FROM public.jobs WHERE id=jid FOR UPDATE;
 SELECT schedule_version INTO v FROM public.assignment_offer_jobs WHERE job_id=jid;
 IF v IS NULL THEN RETURN NULL; END IF;
 IF TG_OP='UPDATE' AND (NEW.job_id<>OLD.job_id OR NEW.cleaner_id<>OLD.cleaner_id) THEN RAISE EXCEPTION 'offer_membership_identity_frozen'; END IF;
 IF TG_OP='UPDATE' AND NEW.job_id=OLD.job_id AND NEW.cleaner_id=OLD.cleaner_id AND NEW.role=OLD.role THEN RETURN NULL; END IF;
 UPDATE public.assignment_offer_jobs SET change_version=change_version+1,needs_dispatch=true WHERE job_id=jid;
 IF j.status::text NOT IN ('assigned','unassigned','canceled') OR EXISTS(SELECT 1 FROM public.evidence_packets WHERE job_id=jid AND gps_check_in_timestamp IS NOT NULL) THEN RAISE EXCEPTION 'started_offer_membership_frozen'; END IF;
 IF TG_OP<>'INSERT' THEN
  INSERT INTO public.assignment_offer_events(offer_id,kind,actor_id,reason,assignment_terms)
   SELECT id,'membership_removed',COALESCE(NULLIF(current_setting('cleannami.assignment_actor',true),''),'assignment-system'),'membership_changed',to_jsonb(OLD)
   FROM public.assignment_offers WHERE job_id=jid AND cleaner_id=OLD.cleaner_id ORDER BY version DESC LIMIT 1;
  UPDATE public.assignment_offers SET state='revoked',revoked_at=now(),reason='membership_changed'
   WHERE job_id=jid AND state IN ('pending','accepted','declined') AND (cleaner_id=OLD.cleaner_id OR paired_worker_id=OLD.cleaner_id)
   AND id::text IS DISTINCT FROM current_setting('cleannami.accepting_offer',true);
 END IF;
 IF TG_OP<>'DELETE' AND NEW.role::text IN ('primary','laundry_lead') THEN
  -- A direct backup promotion cannot bypass fresh working acceptance.
  IF TG_OP='UPDATE' AND OLD.role::text='backup' AND NOT EXISTS(SELECT 1 FROM public.assignment_offers WHERE id::text=current_setting('cleannami.accepting_offer',true) AND job_id=jid AND cleaner_id=NEW.cleaner_id AND role=NEW.role::text AND state='accepted' AND schedule_version=v) THEN RAISE EXCEPTION 'working_acceptance_required'; END IF;
  IF NOT EXISTS(SELECT 1 FROM public.assignment_offers WHERE job_id=jid AND cleaner_id=NEW.cleaner_id AND role=NEW.role::text AND state='accepted' AND schedule_version=v) THEN
   INSERT INTO public.assignment_offers(job_id,cleaner_id,role,schedule_version) VALUES(jid,NEW.cleaner_id,NEW.role::text,v);
  END IF;
 END IF;
 RETURN NULL;
END $function$;

CREATE OR REPLACE FUNCTION public.assignment_sync_schedule()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE v integer; o record; cid uuid; d date;
BEGIN
 IF NEW.check_in_time IS DISTINCT FROM OLD.check_in_time OR NEW.check_out_time IS DISTINCT FROM OLD.check_out_time OR NEW.expected_hours IS DISTINCT FROM OLD.expected_hours THEN
  d=(NEW.check_in_time AT TIME ZONE 'America/New_York')::date;
  FOR cid IN SELECT cleaner_id FROM public.jobs_to_cleaners WHERE job_id=NEW.id AND role::text IN ('primary','laundry_lead') ORDER BY cleaner_id LOOP
   PERFORM pg_advisory_xact_lock(hashtextextended('cleaner:'||cid::text||':'||d::text,0));
   IF EXISTS(SELECT 1 FROM public.assignment_offers a JOIN public.jobs other ON other.id=a.job_id WHERE a.cleaner_id=cid AND a.job_id<>NEW.id AND a.state IN ('pending','accepted') AND other.status::text<>'canceled' AND ((other.check_in_time AT TIME ZONE 'America/New_York')::date=d OR (other.check_in_time<CASE WHEN NEW.service_type='residential_one_time' THEN GREATEST(NEW.check_out_time,NEW.check_in_time+COALESCE(NEW.expected_hours,4)*interval '1 hour') ELSE NEW.check_in_time+COALESCE(NEW.expected_hours,4)*interval '1 hour' END AND CASE WHEN other.service_type='residential_one_time' THEN GREATEST(other.check_out_time,other.check_in_time+COALESCE(other.expected_hours,4)*interval '1 hour') ELSE other.check_in_time+COALESCE(other.expected_hours,4)*interval '1 hour' END>NEW.check_in_time))) THEN RAISE EXCEPTION 'reserved_offer_schedule_conflict'; END IF;
  END LOOP;
 END IF;
 IF NOT EXISTS(SELECT 1 FROM public.assignment_offer_jobs WHERE job_id=NEW.id) THEN RETURN NEW; END IF;
 IF NEW.status::text='in-progress' AND OLD.status::text<>'in-progress' AND EXISTS(
  SELECT 1 FROM public.jobs_to_cleaners x WHERE x.job_id=NEW.id AND x.role::text IN ('primary','laundry_lead') AND NOT EXISTS(SELECT 1 FROM public.assignment_offers a WHERE a.job_id=NEW.id AND a.cleaner_id=x.cleaner_id AND a.role=x.role::text AND a.state='accepted')
 ) THEN RAISE EXCEPTION 'working_acceptance_required'; END IF;
 IF NEW.check_in_time IS NOT DISTINCT FROM OLD.check_in_time AND NEW.check_out_time IS NOT DISTINCT FROM OLD.check_out_time AND NEW.expected_hours IS NOT DISTINCT FROM OLD.expected_hours AND NEW.status::text<>'canceled' THEN RETURN NEW; END IF;
 UPDATE public.assignment_offer_jobs SET schedule_version=schedule_version+1 WHERE job_id=NEW.id RETURNING schedule_version INTO v;
 -- Capture each identity before revoking it; every revised schedule needs a new response.
 FOR o IN SELECT * FROM public.assignment_offers WHERE job_id=NEW.id AND state IN ('pending','accepted','declined') LOOP
  UPDATE public.assignment_offers SET state='revoked',revoked_at=now(),reason='schedule_or_status_changed' WHERE id=o.id;
  IF NEW.status::text IN ('assigned','unassigned') AND o.replaces_cleaner_id IS NULL THEN
   INSERT INTO public.assignment_offers(job_id,cleaner_id,role,paired_worker_id,schedule_version) VALUES(NEW.id,o.cleaner_id,o.role,o.paired_worker_id,v);
  ELSIF NEW.status::text IN ('assigned','unassigned') AND o.replaces_cleaner_id IS NOT NULL THEN
   -- An unaccepted promotion has not changed membership. Reoffer the actual standby role.
   INSERT INTO public.assignment_offers(job_id,cleaner_id,role,paired_worker_id,schedule_version)
    SELECT NEW.id,o.cleaner_id,CASE WHEN x.role::text='backup' THEN 'backup' ELSE x.role::text END,CASE WHEN x.role::text='backup' THEN o.replaces_cleaner_id ELSE NULL END,v FROM public.jobs_to_cleaners x WHERE x.job_id=NEW.id AND x.cleaner_id=o.cleaner_id;
  END IF;
 END LOOP;
 RETURN NEW;
END $function$;

CREATE OR REPLACE FUNCTION public.assignment_sync_swap()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
AS $function$
BEGIN
 IF OLD.status::text='pending' AND NEW.status IS DISTINCT FROM OLD.status THEN
  UPDATE public.assignment_offers SET state='revoked',revoked_at=now(),reason='swap_closed'
   WHERE swap_request_id=NEW.id AND state='pending';
 END IF;
 RETURN NEW;
END $function$;

-- 9. Temporary compatibility layer (removed by 0074) ---------------------------
-- security_invoker: the view checks the caller's rights on the base table (and its
-- RLS), so it can never widen access. Supabase's default privileges would grant
-- anon/authenticated on a new view, hence the explicit REVOKE.
CREATE VIEW public.phase2c_assignment_runs WITH (security_invoker = true) AS SELECT * FROM public.assignment_runs;
CREATE VIEW public.phase2c_audit WITH (security_invoker = true) AS SELECT * FROM public.audit_events;
CREATE VIEW public.phase2c_availability_days WITH (security_invoker = true) AS SELECT * FROM public.cleaner_availability_days;
CREATE VIEW public.phase2c_evidence_drafts WITH (security_invoker = true) AS SELECT * FROM public.cleaner_evidence_drafts;
CREATE VIEW public.phase2c_property_checklists WITH (security_invoker = true) AS SELECT * FROM public.property_checklists;
CREATE VIEW public.phase2c_property_exclusions WITH (security_invoker = true) AS SELECT * FROM public.property_cleaner_exclusions;
CREATE VIEW public.phase2c_property_policy WITH (security_invoker = true) AS SELECT * FROM public.property_assignment_policies;
CREATE VIEW public.phase2c_public_job_notes WITH (security_invoker = true) AS SELECT * FROM public.public_job_notes;
CREATE VIEW public.phase2c_reminder_deliveries WITH (security_invoker = true) AS SELECT * FROM public.availability_reminder_deliveries;
CREATE VIEW public.phase2c_residential_checkout_attempts WITH (security_invoker = true) AS SELECT * FROM public.residential_checkout_attempts;
CREATE VIEW public.phase3a_assignment_offers WITH (security_invoker = true) AS SELECT * FROM public.assignment_offers;
CREATE VIEW public.phase3a_coverage_alerts WITH (security_invoker = true) AS SELECT * FROM public.assignment_coverage_alerts;
CREATE VIEW public.phase3a_lifecycle_actions WITH (security_invoker = true) AS SELECT * FROM public.assignment_lifecycle_actions;
CREATE VIEW public.phase3a_message_status WITH (security_invoker = true) AS SELECT * FROM public.message_delivery_statuses;
CREATE VIEW public.phase3a_notification_events WITH (security_invoker = true) AS SELECT * FROM public.notification_workflow_events;
CREATE VIEW public.phase3a_offer_events WITH (security_invoker = true) AS SELECT * FROM public.assignment_offer_events;
CREATE VIEW public.phase3a_offer_jobs WITH (security_invoker = true) AS SELECT * FROM public.assignment_offer_jobs;
CREATE VIEW public.phase3a_priority_events WITH (security_invoker = true) AS SELECT * FROM public.property_priority_events;
CREATE VIEW public.phase3a_priority_move_approvals WITH (security_invoker = true) AS SELECT * FROM public.property_priority_move_approvals;
CREATE VIEW public.phase3a_priority_notices WITH (security_invoker = true) AS SELECT * FROM public.property_priority_notices;
CREATE VIEW public.phase3a_priority_plans WITH (security_invoker = true) AS SELECT * FROM public.property_priority_plans;
CREATE VIEW public.phase3a_reconfirmations WITH (security_invoker = true) AS SELECT * FROM public.assignment_reconfirmations;
DO $grants$
DECLARE v text;
BEGIN
 FOREACH v IN ARRAY ARRAY['phase2c_assignment_runs','phase2c_audit','phase2c_availability_days','phase2c_evidence_drafts','phase2c_property_checklists','phase2c_property_exclusions','phase2c_property_policy','phase2c_public_job_notes','phase2c_reminder_deliveries','phase2c_residential_checkout_attempts','phase3a_assignment_offers','phase3a_coverage_alerts','phase3a_lifecycle_actions','phase3a_message_status','phase3a_notification_events','phase3a_offer_events','phase3a_offer_jobs','phase3a_priority_events','phase3a_priority_move_approvals','phase3a_priority_notices','phase3a_priority_plans','phase3a_reconfirmations'] LOOP
  EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC, anon, authenticated', v);
  EXECUTE format('GRANT ALL ON public.%I TO service_role', v);
  EXECUTE format('COMMENT ON VIEW public.%I IS %L', v, 'Temporary alias kept by migration 0073 for the previous build; dropped by 0074.');
 END LOOP;
END
$grants$;

CREATE FUNCTION public.phase3a_assert_candidate(jid uuid, cid uuid, worker uuid, assigned_role text)
 RETURNS void
 LANGUAGE sql
 SET search_path TO 'public', 'pg_temp'
AS $compat$ SELECT public.assignment_assert_candidate(jid, cid, worker, assigned_role) $compat$;
REVOKE ALL ON FUNCTION public.phase3a_assert_candidate(uuid, uuid, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.phase3a_assert_candidate(uuid, uuid, uuid, text) TO service_role;
COMMENT ON FUNCTION public.phase3a_assert_candidate(uuid, uuid, uuid, text) IS 'Temporary alias for assignment_assert_candidate, kept by migration 0073 for the previous build; dropped by 0074.';

CREATE FUNCTION public.phase3a_assert_priority_candidate(jid uuid, cid uuid, worker uuid, assigned_role text, ignored_job uuid)
 RETURNS void
 LANGUAGE sql
 SET search_path TO 'public', 'pg_temp'
AS $compat$ SELECT public.property_priority_assert_candidate(jid, cid, worker, assigned_role, ignored_job) $compat$;
REVOKE ALL ON FUNCTION public.phase3a_assert_priority_candidate(uuid, uuid, uuid, text, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.phase3a_assert_priority_candidate(uuid, uuid, uuid, text, uuid) TO service_role;
COMMENT ON FUNCTION public.phase3a_assert_priority_candidate(uuid, uuid, uuid, text, uuid) IS 'Temporary alias for property_priority_assert_candidate, kept by migration 0073 for the previous build; dropped by 0074.';

CREATE FUNCTION public.phase3a_candidate_is_eligible(jid uuid, cid uuid, worker uuid, assigned_role text)
 RETURNS boolean
 LANGUAGE sql STABLE
 SET search_path TO 'public', 'pg_temp'
AS $compat$ SELECT public.assignment_candidate_is_eligible(jid, cid, worker, assigned_role) $compat$;
REVOKE ALL ON FUNCTION public.phase3a_candidate_is_eligible(uuid, uuid, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.phase3a_candidate_is_eligible(uuid, uuid, uuid, text) TO service_role;
COMMENT ON FUNCTION public.phase3a_candidate_is_eligible(uuid, uuid, uuid, text) IS 'Temporary alias for assignment_candidate_is_eligible, kept by migration 0073 for the previous build; dropped by 0074.';

CREATE FUNCTION public.phase3a_priority_fingerprint(jid uuid)
 RETURNS jsonb
 LANGUAGE sql STABLE
 SET search_path TO 'public', 'pg_temp'
AS $compat$ SELECT public.property_priority_fingerprint(jid) $compat$;
REVOKE ALL ON FUNCTION public.phase3a_priority_fingerprint(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.phase3a_priority_fingerprint(uuid) TO service_role;
COMMENT ON FUNCTION public.phase3a_priority_fingerprint(uuid) IS 'Temporary alias for property_priority_fingerprint, kept by migration 0073 for the previous build; dropped by 0074.';

-- 10. Postconditions -----------------------------------------------------------
DO $post$
DECLARE r record; n int;
BEGIN
 FOR r IN SELECT * FROM (VALUES
  ('phase2c_assignment_runs', 'assignment_runs'),
  ('phase2c_audit', 'audit_events'),
  ('phase2c_availability_days', 'cleaner_availability_days'),
  ('phase2c_evidence_drafts', 'cleaner_evidence_drafts'),
  ('phase2c_property_checklists', 'property_checklists'),
  ('phase2c_property_exclusions', 'property_cleaner_exclusions'),
  ('phase2c_property_policy', 'property_assignment_policies'),
  ('phase2c_public_job_notes', 'public_job_notes'),
  ('phase2c_reminder_deliveries', 'availability_reminder_deliveries'),
  ('phase2c_residential_checkout_attempts', 'residential_checkout_attempts'),
  ('phase3a_assignment_offers', 'assignment_offers'),
  ('phase3a_coverage_alerts', 'assignment_coverage_alerts'),
  ('phase3a_lifecycle_actions', 'assignment_lifecycle_actions'),
  ('phase3a_message_status', 'message_delivery_statuses'),
  ('phase3a_notification_events', 'notification_workflow_events'),
  ('phase3a_offer_events', 'assignment_offer_events'),
  ('phase3a_offer_jobs', 'assignment_offer_jobs'),
  ('phase3a_priority_events', 'property_priority_events'),
  ('phase3a_priority_move_approvals', 'property_priority_move_approvals'),
  ('phase3a_priority_notices', 'property_priority_notices'),
  ('phase3a_priority_plans', 'property_priority_plans'),
  ('phase3a_reconfirmations', 'assignment_reconfirmations')
 ) v(old_name, new_name) LOOP
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = ('public.' || r.new_name)::regclass AND relkind = 'r') THEN
   RAISE EXCEPTION '0073 post: % is not an RLS-enabled table', r.new_name;
  END IF;
  IF (SELECT relkind FROM pg_class WHERE oid = ('public.' || r.old_name)::regclass) <> 'v'
     OR NOT EXISTS (SELECT 1 FROM pg_class WHERE oid = ('public.' || r.old_name)::regclass AND 'security_invoker=true' = ANY (reloptions)) THEN
   RAISE EXCEPTION '0073 post: compatibility view % missing or not security_invoker', r.old_name;
  END IF;
  IF has_table_privilege('anon', 'public.' || r.new_name, 'SELECT,INSERT,UPDATE,DELETE')
     OR has_table_privilege('authenticated', 'public.' || r.new_name, 'SELECT,INSERT,UPDATE,DELETE')
     OR has_table_privilege('anon', 'public.' || r.old_name, 'SELECT,INSERT,UPDATE,DELETE')
     OR has_table_privilege('authenticated', 'public.' || r.old_name, 'SELECT,INSERT,UPDATE,DELETE') THEN
   RAISE EXCEPTION '0073 post: anon/authenticated can reach % / %', r.new_name, r.old_name;
  END IF;
 END LOOP;
 SELECT count(*) INTO n FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relname ~ '^phase(2c|3a)_' AND relkind <> 'v';
 IF n <> 0 THEN RAISE EXCEPTION '0073 post: % phase-named tables/indexes/sequences remain', n; END IF;
 SELECT count(*) INTO n FROM pg_constraint WHERE connamespace = 'public'::regnamespace AND conname ~ '^phase(2c|3a)_' AND conname NOT IN ('phase2c_job_team_guard', 'phase2c_working_team_guard');
 IF n <> 0 THEN RAISE EXCEPTION '0073 post: % phase-named constraints remain', n; END IF;
 SELECT count(*) INTO n FROM pg_trigger WHERE NOT tgisinternal AND tgname ~ '^phase(2c|3a)_' AND tgname NOT IN ('phase2c_job_team_guard', 'phase2c_working_team_guard');
 IF n <> 0 THEN RAISE EXCEPTION '0073 post: % phase-named triggers remain', n; END IF;
 SELECT count(*) INTO n FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname ~ '^phase(2c|3a)_'
   AND proname NOT IN ('phase3a_assert_candidate', 'phase3a_assert_priority_candidate', 'phase3a_candidate_is_eligible', 'phase3a_priority_fingerprint');
 IF n <> 0 THEN RAISE EXCEPTION '0073 post: % phase-named functions remain', n; END IF;
 SELECT count(*) INTO n FROM pg_proc WHERE pronamespace = 'public'::regnamespace
   AND regexp_replace(prosrc, 'phase3a_property_priority|phase3a_accepted_promotion', '', 'g') ~ 'phase(2c|3a)_'
   AND proname NOT IN ('phase3a_assert_candidate', 'phase3a_assert_priority_candidate', 'phase3a_candidate_is_eligible', 'phase3a_priority_fingerprint');
 IF n <> 0 THEN RAISE EXCEPTION '0073 post: % function bodies still reference phase names', n; END IF;
 -- every renamed trigger still calls the same (renamed) function
 FOR r IN SELECT * FROM (VALUES
  ('evidence_upload_phases', 'ops_guard_photo_phase', 'evidence_guard_photo_phase'),
  ('jobs', 'phase2c_job_team_guard', 'guard_working_team'),
  ('jobs', 'ops_schedule_edit_guard', 'guard_job_schedule_edit'),
  ('jobs', 'ops_queue_job_notice', 'notification_queue_booking_notice'),
  ('jobs', 'ops_reissue_reserved_workers', 'assignment_reissue_reserved_workers'),
  ('jobs', 'ops_sync_schedule', 'assignment_sync_schedule'),
  ('jobs_to_cleaners', 'ops_assignment_guard', 'guard_job_assignment'),
  ('jobs_to_cleaners', 'phase2c_working_team_guard', 'guard_working_team'),
  ('jobs_to_cleaners', 'ops_freeze_working_rate', 'assignment_freeze_working_rate'),
  ('jobs_to_cleaners', 'ops_guard_reservation', 'assignment_guard_reservation'),
  ('jobs_to_cleaners', 'ops_queue_removed_notice', 'notification_queue_removed_notice'),
  ('jobs_to_cleaners', 'ops_sync_membership', 'assignment_sync_membership'),
  ('assignment_offers', 'ops_guard_response_deadline', 'assignment_guard_response_deadline'),
  ('assignment_offers', 'ops_offer_audit', 'assignment_offer_audit'),
  ('assignment_offers', 'ops_priority_accept_guard', 'property_priority_accept_guard'),
  ('assignment_offers', 'ops_queue_offer_lifecycle', 'assignment_queue_offer_lifecycle'),
  ('assignment_offers', 'ops_stamp_response_deadline', 'assignment_stamp_response_deadline'),
  ('assignment_lifecycle_actions', 'ops_guard_lifecycle_history', 'assignment_guard_lifecycle_history'),
  ('assignment_offer_events', 'ops_guard_event_history', 'assignment_guard_offer_event_history'),
  ('assignment_offer_jobs', 'ops_guard_automation_policy', 'assignment_guard_automation_policy'),
  ('property_priority_events', 'ops_priority_history_guard', 'property_priority_history_guard'),
  ('property_priority_move_approvals', 'ops_guard_priority_approval', 'property_priority_guard_approval'),
  ('property_priority_notices', 'ops_priority_notice_guard', 'property_priority_notice_guard'),
  ('property_priority_plans', 'ops_priority_audit', 'property_priority_audit'),
  ('assignment_reconfirmations', 'ops_audit_reconfirmation', 'assignment_audit_reconfirmation'),
  ('assignment_reconfirmations', 'ops_guard_reconfirmation', 'assignment_guard_reconfirmation'),
  ('subscriptions', 'ops_queue_subscription_notice', 'notification_queue_booking_notice'),
  ('swap_requests', 'ops_sync_swap', 'assignment_sync_swap')
 ) v(tbl, tg, fn) LOOP
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = ('public.' || r.tbl)::regclass AND tgname = r.tg AND NOT tgisinternal
                 AND tgfoid::regproc::text IN (r.fn, 'public.' || r.fn) AND tgenabled = 'O') THEN
   RAISE EXCEPTION '0073 post: trigger % on % missing, disabled or not calling %', r.tg, r.tbl, r.fn;
  END IF;
 END LOOP;
 -- exact trigger set (and therefore name/firing order) on every affected table
 FOR r IN SELECT * FROM (VALUES
  ('evidence_upload_phases', 'ops_guard_photo_phase'),
  ('jobs', 'check_reactivated_job_dates,create_job_reminders_trigger,guard_recorded_subscription_job_term,guard_rental_financial_job,job_execution_insert_receipt,job_execution_row_guard,job_track_schedule_override,ops_queue_job_notice,ops_reissue_reserved_workers,ops_schedule_edit_guard,ops_sync_schedule,phase2c_job_team_guard,rental_charge_guard,residential_v2_job_identity,residential_v2_job_terms'),
  ('jobs_to_cleaners', 'job_execution_assignment_guard,job_schedule_assignment_guard,ops_assignment_guard,ops_freeze_working_rate,ops_guard_reservation,ops_queue_removed_notice,ops_sync_membership,phase2c_working_team_guard,residential_v2_team_terms,zz_residential_v2_assignment'),
  ('assignment_offers', 'ops_guard_response_deadline,ops_offer_audit,ops_priority_accept_guard,ops_queue_offer_lifecycle,ops_stamp_response_deadline'),
  ('assignment_lifecycle_actions', 'ops_guard_lifecycle_history'),
  ('assignment_offer_events', 'ops_guard_event_history'),
  ('assignment_offer_jobs', 'ops_guard_automation_policy'),
  ('property_priority_events', 'ops_priority_history_guard'),
  ('property_priority_move_approvals', 'ops_guard_priority_approval'),
  ('property_priority_notices', 'ops_priority_notice_guard'),
  ('property_priority_plans', 'ops_priority_audit'),
  ('assignment_reconfirmations', 'ops_audit_reconfirmation,ops_guard_reconfirmation'),
  ('subscriptions', 'guard_rental_subscription_contract,ops_queue_subscription_notice,protect_recorded_subscription_dates'),
  ('swap_requests', 'ops_sync_swap,update_swap_requests_updated_at')
 ) v(tbl, expected) LOOP
  IF (SELECT string_agg(tgname, ',' ORDER BY tgname COLLATE "C") FROM pg_trigger WHERE tgrelid = ('public.' || r.tbl)::regclass AND NOT tgisinternal) <> r.expected THEN
   RAISE EXCEPTION '0073 post: unexpected trigger set on %', r.tbl;
  END IF;
 END LOOP;
END
$post$;

COMMIT;
