-- 0080 rollback (Phase 3B M4). OWNER-APPLIED ONLY. Restores the eight guard bodies exactly as
-- reviewed before 0080 (0073 / 0053) and removes the dispatch objects. Refuses while the switch or a
-- group is on, or once planned windows or switch history exist (turn dispatch off first; history is
-- kept, as in the M3 rollbacks). btree_gist stays installed (harmless, may be shared).
BEGIN;
SET LOCAL lock_timeout = '5s';
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM public.platform_config WHERE key = 'same_building_dispatch_enabled' AND int_value <> 0) THEN
    RAISE EXCEPTION '0080 rollback refused: the same-building switch is on'; END IF;
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'location_groups' AND column_name = 'dispatch_enabled') THEN
    IF EXISTS (SELECT 1 FROM public.location_groups WHERE dispatch_enabled) THEN RAISE EXCEPTION '0080 rollback refused: a location group has dispatch on'; END IF;
  END IF;
  IF to_regclass('public.cleaner_job_plans') IS NOT NULL THEN
    IF EXISTS (SELECT 1 FROM public.cleaner_job_plans) THEN RAISE EXCEPTION '0080 rollback refused: planned windows exist'; END IF;
  END IF;
  IF to_regclass('public.dispatch_switch_audit') IS NOT NULL THEN
    IF EXISTS (SELECT 1 FROM public.dispatch_switch_audit) THEN RAISE EXCEPTION '0080 rollback refused: switch history exists'; END IF;
  END IF;
END $$;

-- The eight guard bodies as before 0080.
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

CREATE OR REPLACE FUNCTION job_execution_private.schedule_assignment_guard()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public'
AS $function$
DECLARE target_id uuid; cleaner_id_to_lock uuid; j public.jobs;
BEGIN
  IF TG_OP='DELETE' THEN target_id:=OLD.job_id; cleaner_id_to_lock:=OLD.cleaner_id;
  ELSE target_id:=NEW.job_id; cleaner_id_to_lock:=NEW.cleaner_id; END IF;
  PERFORM 1 FROM public.jobs WHERE id=target_id FOR UPDATE;
  PERFORM 1 FROM public.cleaners WHERE id IN (cleaner_id_to_lock,CASE WHEN TG_OP='UPDATE' THEN OLD.cleaner_id ELSE cleaner_id_to_lock END) ORDER BY id FOR UPDATE;
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  SELECT * INTO j FROM public.jobs WHERE id=target_id;
  IF NEW.role <> 'backup' AND j.status NOT IN ('canceled','completed') AND EXISTS (
    SELECT 1 FROM public.jobs_to_cleaners a JOIN public.jobs other ON other.id=a.job_id
    WHERE a.cleaner_id=NEW.cleaner_id AND a.role<>'backup' AND other.id<>j.id
      AND other.status NOT IN ('canceled','completed')
      AND other.check_in_time < j.check_in_time + coalesce(nullif(j.expected_hours,0),4) * interval '1 hour'
      AND other.check_in_time + coalesce(nullif(other.expected_hours,0),4) * interval '1 hour' > j.check_in_time
      AND EXISTS (SELECT 1 FROM public.job_schedule_revisions r WHERE r.source='property_defaults' AND r.job_id IN (j.id,other.id))
  ) THEN RAISE EXCEPTION 'Cleaner schedule overlaps an updated booking'; END IF;
  RETURN NEW;
END $function$;

DROP TRIGGER IF EXISTS clear_stale_job_plans ON public.jobs;
DROP TRIGGER IF EXISTS clear_plan_on_role_change ON public.jobs_to_cleaners;
DROP TRIGGER IF EXISTS guard_dispatch_switch ON public.platform_config;
DROP TRIGGER IF EXISTS guard_dispatch_switch ON public.location_groups;
DROP FUNCTION IF EXISTS public.same_building_day_allows(uuid, uuid, text);
DROP FUNCTION IF EXISTS public.same_building_day_ok(uuid, public.jobs, text, boolean, boolean);
DROP FUNCTION IF EXISTS public.same_building_day_check(uuid, public.jobs, text, boolean, boolean);
DROP FUNCTION IF EXISTS public.same_building_day_facts(uuid, public.jobs, text, boolean);
DROP FUNCTION IF EXISTS public.same_building_day_eval(jsonb);
DROP FUNCTION IF EXISTS public.clear_stale_job_plans();
DROP FUNCTION IF EXISTS public.clear_plan_on_role_change();
DROP FUNCTION IF EXISTS public.same_building_job_minutes(numeric);
DROP FUNCTION IF EXISTS public.same_building_team_size(jsonb);
DROP FUNCTION IF EXISTS public.set_same_building_dispatch(text, uuid, boolean, text, text);
DROP TABLE IF EXISTS public.cleaner_job_plans;
DROP FUNCTION IF EXISTS public.verify_cleaner_job_plan();
DROP FUNCTION IF EXISTS public.cleaner_plan_range(timestamptz, timestamptz);
DROP TABLE IF EXISTS public.dispatch_switch_audit;
DROP FUNCTION IF EXISTS public.guard_dispatch_switch_audit_history();
DROP FUNCTION IF EXISTS public.guard_dispatch_switch();
DELETE FROM public.platform_config WHERE key = 'same_building_dispatch_enabled';
ALTER TABLE public.platform_config DROP CONSTRAINT IF EXISTS platform_config_dispatch_switch_check;
ALTER TABLE public.location_groups DROP COLUMN IF EXISTS dispatch_enabled;
COMMIT;
