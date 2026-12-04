-- 0080: Same-building sequential dispatch (Phase 3B M4; PRD v1.2 §7, §8.7 A7).
--
-- OWNER-APPLIED ONLY, after 0076 (location_groups). Independent of 0077–0079 and 0081/0082.
-- Rehearse on TEST first. Never `drizzle-kit push`. Safe to run twice.
-- Rollback: db/supabase/rollbacks/0080_rollback.sql (refuses while the switch or a group is on,
-- or once plans or switch history exist).
--
-- Installs the predicate and the switch together, switch OFF (N-C6, D01.6d): with the switch
-- off every guard behaves exactly as before (the predicate returns false first, and each guard's
-- refusal condition is the old one AND NOT false).
--
-- What it adds:
--   * platform_config row same_building_dispatch_enabled (0/1, default 0);
--     location_groups.dispatch_enabled (default false); both change only through
--     set_same_building_dispatch(), which writes the append-only dispatch_switch_audit.
--   * cleaner_job_plans(job_id, cleaner_id, planned_start, planned_end): a cleaner's planned
--     window per unit on a multi-unit day. A separate table (not jobs_to_cleaners columns) so
--     planning never updates an assignment row and no pay/rate trigger fires (PRD §7 as built).
--     EXCLUDE (btree_gist): one cleaner's windows never overlap and are >= 10 minutes apart
--     (half-open ranges: exactly 10 passes, 9 fails).
--   * same_building_day_eval(jsonb): the predicate, pure (TS mirror lib/scheduling/same-building-rule.ts);
--     same_building_day_check/_ok gather the day from the tables; same_building_day_allows (PRD name).
--   * The same-day branch of all EIGHT live guard sites becomes "old condition AND NOT (predicate
--     holds AND the other job is on the same Eastern day)". Legacy physical overlap still applies to
--     adjacent-day jobs and to every pair not proven by stored windows.
--   * Plans are cleared when a job is canceled or its times no longer contain the window, and when
--     an assignment leaves a working role.
--   * A deferred constraint trigger re-verifies every written window against the cleaner's whole day
--     at commit, so the database (not the application planner) is the authority.
--
-- Rules (PRD §8.7 conditions 1–5, owner answers 4 Dec): switch on; every working job of the cleaner
-- that Eastern day is a rental unit in ONE verified, dispatch-enabled, unarchived location group;
-- solo jobs only (team jobs keep the one-job rule until Q6); nothing started; no standby role or
-- offer-only commitment that day; each window inside its job's [check-in, deadline] and at least
-- ceil(expected_hours × 60) minutes (null/0 h = 4 h); windows >= 10 minutes apart; Σ minutes +
-- 10 × (units − 1) <= 540. The Super Admin same-day override GUC is unchanged.
--
-- Client sources: N-C1–N-C6, N-T4, N-Q05, S23 T04–T08, T26, D01.6a–d (PRD App. A).
BEGIN;
SET LOCAL lock_timeout = '5s';

DO $$ BEGIN
  IF to_regclass('public.location_groups') IS NULL THEN RAISE EXCEPTION 'Apply 0076 before 0080'; END IF;
  IF to_regclass('public.platform_config') IS NULL THEN RAISE EXCEPTION 'platform_config is missing'; END IF;
END $$;

-- The eight guard bodies must be the ones this file was written against (0073 / 0053, line endings
-- ignored), so an unreviewed change is never overwritten. A body already calling the predicate is 0080.
DO $$
DECLARE r record; actual text; body text;
BEGIN
  FOR r IN SELECT * FROM (VALUES
    ('public','guard_job_assignment','c01cf30353ae19a53df13b52ff5ed388'),
    ('public','guard_job_schedule_edit','f0d81e17b09b12dd4a55d3a686de9fef'),
    ('public','assignment_assert_candidate','dfafb1eadb0c59e273bff193cfde0cd0'),
    ('public','property_priority_assert_candidate','9811f875a390871af1f3720df2cd676d'),
    ('public','assignment_candidate_is_eligible','570452449fac469b8b19698eddc368ac'),
    ('public','assignment_guard_reservation','00016accff5c6cbaae3c7ebe90f9ec39'),
    ('public','assignment_sync_schedule','ee6dfe08e7db38f4385eb978ad9f8eab'),
    ('job_execution_private','schedule_assignment_guard','d90ee866f16fa5d1af1fa321d9e7e6f9')) AS t(s, n, md5)
  LOOP
    SELECT replace(pg_get_functiondef(p.oid), E'\r', '') INTO body
      FROM pg_proc p JOIN pg_namespace ns ON ns.oid = p.pronamespace WHERE ns.nspname = r.s AND p.proname = r.n;
    IF body IS NULL THEN RAISE EXCEPTION '0080: %.% is missing', r.s, r.n; END IF;
    actual := md5(body);
    IF actual <> r.md5 AND position('same_building_day_ok' in body) = 0 THEN
      RAISE EXCEPTION '0080: %.% differs from the reviewed definition (md5 %); stop and compare', r.s, r.n, actual;
    END IF;
  END LOOP;
END $$;

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'extensions') THEN
    EXECUTE 'CREATE EXTENSION IF NOT EXISTS btree_gist WITH SCHEMA extensions';
  ELSE
    EXECUTE 'CREATE EXTENSION IF NOT EXISTS btree_gist';
  END IF;
END $$;

-- ---------------------------------------------------------------- switch (default off)
INSERT INTO public.platform_config(key, int_value, updated_at)
  VALUES ('same_building_dispatch_enabled', 0, now()) ON CONFLICT (key) DO NOTHING;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'platform_config_dispatch_switch_check') THEN
    ALTER TABLE public.platform_config ADD CONSTRAINT platform_config_dispatch_switch_check
      CHECK (key <> 'same_building_dispatch_enabled' OR coalesce(int_value, -1) IN (0, 1));
  END IF;
END $$;
ALTER TABLE public.location_groups ADD COLUMN IF NOT EXISTS dispatch_enabled boolean NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS public.dispatch_switch_audit (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  scope text NOT NULL CHECK (scope IN ('global', 'location_group')),
  location_group_id uuid REFERENCES public.location_groups(id),
  enabled boolean NOT NULL,
  actor text NOT NULL CHECK (coalesce(length(trim(actor)), 0) > 0),
  reason text NOT NULL CHECK (coalesce(length(trim(reason)), 0) BETWEEN 5 AND 1000),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT dispatch_switch_audit_scope_target CHECK ((scope = 'global') = (location_group_id IS NULL))
);
ALTER TABLE public.dispatch_switch_audit ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.dispatch_switch_audit FROM anon, authenticated;

CREATE OR REPLACE FUNCTION public.guard_dispatch_switch_audit_history() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN RAISE EXCEPTION 'dispatch_switch_audit is append-only'; END $$;
DROP TRIGGER IF EXISTS guard_dispatch_switch_audit_history ON public.dispatch_switch_audit;
CREATE TRIGGER guard_dispatch_switch_audit_history BEFORE UPDATE OR DELETE ON public.dispatch_switch_audit
  FOR EACH ROW EXECUTE FUNCTION public.guard_dispatch_switch_audit_history();

-- Switch values change only inside set_same_building_dispatch() (which audits).
CREATE OR REPLACE FUNCTION public.guard_dispatch_switch() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'dispatch_switch_row_is_permanent'; END IF;
  IF coalesce(current_setting('cleannami.dispatch_switch', true), '') <> 'audited' THEN
    RAISE EXCEPTION 'dispatch_switch_requires_audit';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS guard_dispatch_switch ON public.platform_config;
CREATE TRIGGER guard_dispatch_switch BEFORE UPDATE OR DELETE ON public.platform_config
  FOR EACH ROW WHEN (OLD.key = 'same_building_dispatch_enabled') EXECUTE FUNCTION public.guard_dispatch_switch();
DROP TRIGGER IF EXISTS guard_dispatch_switch ON public.location_groups;
CREATE TRIGGER guard_dispatch_switch BEFORE UPDATE OF dispatch_enabled ON public.location_groups
  FOR EACH ROW WHEN (OLD.dispatch_enabled IS DISTINCT FROM NEW.dispatch_enabled) EXECUTE FUNCTION public.guard_dispatch_switch();

CREATE OR REPLACE FUNCTION public.set_same_building_dispatch(p_scope text, p_group uuid, p_enabled boolean, p_actor text, p_reason text)
RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF p_scope NOT IN ('global', 'location_group') OR p_enabled IS NULL THEN RAISE EXCEPTION 'dispatch_switch_invalid'; END IF;
  PERFORM set_config('cleannami.dispatch_switch', 'audited', true);
  IF p_scope = 'global' THEN
    UPDATE public.platform_config SET int_value = CASE WHEN p_enabled THEN 1 ELSE 0 END, updated_at = now()
      WHERE key = 'same_building_dispatch_enabled';
    IF NOT FOUND THEN RAISE EXCEPTION 'dispatch_switch_missing'; END IF;
  ELSE
    IF p_enabled AND NOT EXISTS (SELECT 1 FROM public.location_groups WHERE id = p_group AND verified_at IS NOT NULL AND archived_at IS NULL) THEN
      RAISE EXCEPTION 'dispatch_group_not_verified';
    END IF;
    UPDATE public.location_groups SET dispatch_enabled = p_enabled, updated_at = now() WHERE id = p_group;
    IF NOT FOUND THEN RAISE EXCEPTION 'dispatch_group_missing'; END IF;
  END IF;
  INSERT INTO public.dispatch_switch_audit(scope, location_group_id, enabled, actor, reason)
    VALUES (p_scope, CASE WHEN p_scope = 'global' THEN NULL ELSE p_group END, p_enabled, p_actor, p_reason);
  PERFORM set_config('cleannami.dispatch_switch', '', true);
END $$;

-- ---------------------------------------------------------------- planned windows
-- The exclusion range: a window plus the 10-minute transition, half-open. Adding a fixed number of
-- minutes never depends on the time zone, so this is immutable (timestamptz + interval in general
-- is only stable, because day/month intervals do).
CREATE OR REPLACE FUNCTION public.cleaner_plan_range(planned_start timestamptz, planned_end timestamptz) RETURNS tstzrange
LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog AS $$
  SELECT tstzrange(planned_start, planned_end + make_interval(mins => 10), '[)')
$$;

CREATE TABLE IF NOT EXISTS public.cleaner_job_plans (
  job_id uuid NOT NULL,
  cleaner_id uuid NOT NULL,
  planned_start timestamptz NOT NULL,
  planned_end timestamptz NOT NULL,
  planned_by text NOT NULL CHECK (coalesce(length(trim(planned_by)), 0) > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (job_id, cleaner_id),
  -- Deferred so a window can be written just before the assignment row it belongs to; the guard on
  -- that insert reads it. ON DELETE CASCADE is never deferred.
  CONSTRAINT cleaner_job_plans_assignment_fk FOREIGN KEY (job_id, cleaner_id)
    REFERENCES public.jobs_to_cleaners(job_id, cleaner_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  CONSTRAINT cleaner_job_plans_window CHECK (planned_end > planned_start AND planned_end - planned_start <= interval '9 hours'),
  CONSTRAINT cleaner_job_plans_no_overlap EXCLUDE USING gist
    (cleaner_id WITH =, public.cleaner_plan_range(planned_start, planned_end) WITH &&)
);
ALTER TABLE public.cleaner_job_plans ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.cleaner_job_plans FROM anon, authenticated;

-- ---------------------------------------------------------------- predicate
CREATE OR REPLACE FUNCTION public.same_building_job_minutes(hours numeric) RETURNS integer
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, public AS $$
  SELECT ceil(CASE WHEN hours IS NULL OR hours <= 0 THEN 4 ELSE hours END * 60)::integer
$$;

-- Pure evaluator. Input: {switchOn, target{jobId, role, rental, team, started, standby, groupId,
-- groupEnabled, checkIn, checkOut, hours, window{start,end}|null}, others[{jobId, rental, team,
-- started, groupId, checkIn, checkOut, hours, window|null}], standbySameDay, offerOnlySameDay}.
-- Returns NULL when allowed, else the first failing reason (same order as the TS mirror).
-- Without a target window it is a preview (order-independent conditions only); with one it also
-- checks every window. Never raises on well-formed input.
CREATE OR REPLACE FUNCTION public.same_building_day_eval(facts jsonb) RETURNS text
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, public AS $$
DECLARE
  t jsonb := facts->'target';
  others jsonb := coalesce(facts->'others', '[]'::jsonb);
  allj jsonb;
  o jsonb;
  m integer;
  total integer := 0;
  prev_end timestamptz := NULL;
  w record;
BEGIN
  IF coalesce(t->>'role', '') NOT IN ('primary', 'laundry_lead') THEN RETURN 'not_working_role'; END IF;
  IF NOT coalesce((facts->>'switchOn')::boolean, false) THEN RETURN 'switch_off'; END IF;
  IF NOT coalesce((t->>'rental')::boolean, false) THEN RETURN 'not_rental_job'; END IF;
  IF t->>'groupId' IS NULL THEN RETURN 'no_location_group'; END IF;
  IF NOT coalesce((t->>'groupEnabled')::boolean, false) THEN RETURN 'group_not_enabled'; END IF;
  IF coalesce((t->>'standby')::boolean, false) THEN RETURN 'standby_candidate'; END IF;
  IF coalesce((t->>'started')::boolean, false) THEN RETURN 'job_started'; END IF;
  IF coalesce((t->>'team')::boolean, false) THEN RETURN 'team_job'; END IF;
  IF coalesce((facts->>'standbySameDay')::boolean, false) THEN RETURN 'standby_same_day'; END IF;
  IF coalesce((facts->>'offerOnlySameDay')::boolean, false) THEN RETURN 'offer_only_commitment'; END IF;
  FOR o IN SELECT value FROM jsonb_array_elements(others) LOOP
    IF NOT coalesce((o->>'rental')::boolean, false) THEN RETURN 'not_rental_job'; END IF;
  END LOOP;
  FOR o IN SELECT value FROM jsonb_array_elements(others) LOOP
    IF coalesce((o->>'started')::boolean, false) THEN RETURN 'other_job_started'; END IF;
  END LOOP;
  FOR o IN SELECT value FROM jsonb_array_elements(others) LOOP
    IF coalesce((o->>'team')::boolean, false) THEN RETURN 'team_job'; END IF;
  END LOOP;
  FOR o IN SELECT value FROM jsonb_array_elements(others) LOOP
    IF (o->>'groupId') IS DISTINCT FROM (t->>'groupId') THEN RETURN 'different_location_group'; END IF;
  END LOOP;
  allj := jsonb_build_array(t) || others;
  FOR o IN SELECT value FROM jsonb_array_elements(allj) LOOP
    IF (o->>'checkIn') IS NULL OR (o->>'checkOut') IS NULL THEN RETURN 'job_unschedulable'; END IF;
    m := public.same_building_job_minutes((o->>'hours')::numeric);
    IF (o->>'checkIn')::timestamptz + make_interval(mins => m) > (o->>'checkOut')::timestamptz THEN RETURN 'unit_window_too_short'; END IF;
    total := total + m;
  END LOOP;
  IF total + 10 * (jsonb_array_length(allj) - 1) > 540 THEN RETURN 'exceeds_daily_cap'; END IF;
  IF jsonb_typeof(t->'window') IS DISTINCT FROM 'object' THEN RETURN NULL; END IF;  -- preview
  FOR o IN SELECT value FROM jsonb_array_elements(allj) LOOP
    IF jsonb_typeof(o->'window') IS DISTINCT FROM 'object' THEN RETURN 'missing_window'; END IF;
  END LOOP;
  FOR o IN SELECT value FROM jsonb_array_elements(allj) LOOP
    m := public.same_building_job_minutes((o->>'hours')::numeric);
    IF (o->'window'->>'start')::timestamptz < (o->>'checkIn')::timestamptz
      OR (o->'window'->>'end')::timestamptz > (o->>'checkOut')::timestamptz
      OR (o->'window'->>'end')::timestamptz - (o->'window'->>'start')::timestamptz < make_interval(mins => m)
    THEN RETURN 'window_outside_job'; END IF;
  END LOOP;
  FOR w IN SELECT (value->'window'->>'start')::timestamptz s, (value->'window'->>'end')::timestamptz e
           FROM jsonb_array_elements(allj) ORDER BY 1, 2 LOOP
    IF prev_end IS NOT NULL AND w.s < prev_end + interval '10 minutes' THEN RETURN 'transition_gap'; END IF;
    prev_end := greatest(coalesce(prev_end, w.e), w.e);
  END LOOP;
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION public.same_building_team_size(snapshot jsonb) RETURNS numeric
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, public AS $$
  SELECT CASE jsonb_typeof(snapshot->'teamSize') WHEN 'number' THEN (snapshot->>'teamSize')::numeric WHEN 'null' THEN 99 ELSE 1 END
$$;

-- Gathers cleaner cid's Eastern day around job j (j may be a trigger's NEW row, or a row with
-- proposed times from jsonb_populate_record) as the evaluator's facts. Read by the TS planner too,
-- so SQL and TS always see the same day. p_standby: the cleaner is considered as a paired backup.
CREATE OR REPLACE FUNCTION public.same_building_day_facts(cid uuid, j public.jobs, p_role text, p_standby boolean)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path = pg_catalog, public AS $$
DECLARE d date; g uuid; own record; others jsonb; target jsonb;
BEGIN
  IF cid IS NULL OR j.id IS NULL OR j.check_in_time IS NULL THEN RETURN NULL; END IF;
  d := (j.check_in_time AT TIME ZONE 'America/New_York')::date;
  SELECT p.location_group_id INTO g FROM public.properties p WHERE p.id = j.property_id;
  SELECT planned_start, planned_end INTO own FROM public.cleaner_job_plans WHERE job_id = j.id AND cleaner_id = cid;
  target := jsonb_build_object(
    'jobId', j.id, 'role', p_role, 'rental', j.service_type::text = 'vacation_rental_subscription',
    'team', public.same_building_team_size(j.addons_snapshot) > 1
      OR EXISTS (SELECT 1 FROM public.jobs_to_cleaners m WHERE m.job_id = j.id AND m.cleaner_id <> cid AND m.role::text IN ('primary', 'laundry_lead')),
    'started', j.status IS NULL OR j.status::text NOT IN ('assigned', 'unassigned')
      OR EXISTS (SELECT 1 FROM public.evidence_packets e WHERE e.job_id = j.id AND e.gps_check_in_timestamp IS NOT NULL),
    'standby', coalesce(p_standby, false), 'groupId', g,
    'groupEnabled', EXISTS (SELECT 1 FROM public.location_groups lg WHERE lg.id = g AND lg.verified_at IS NOT NULL AND lg.dispatch_enabled AND lg.archived_at IS NULL),
    'checkIn', j.check_in_time, 'checkOut', j.check_out_time, 'hours', j.expected_hours,
    'window', CASE WHEN own.planned_start IS NULL THEN NULL ELSE jsonb_build_object('start', own.planned_start, 'end', own.planned_end) END);
  SELECT coalesce(jsonb_agg(jsonb_build_object(
      'jobId', o.id, 'rental', o.service_type::text = 'vacation_rental_subscription',
      'team', public.same_building_team_size(o.addons_snapshot) > 1
        OR EXISTS (SELECT 1 FROM public.jobs_to_cleaners m WHERE m.job_id = o.id AND m.cleaner_id <> cid AND m.role::text IN ('primary', 'laundry_lead')),
      'started', o.status::text NOT IN ('assigned', 'unassigned')
        OR EXISTS (SELECT 1 FROM public.evidence_packets e WHERE e.job_id = o.id AND e.gps_check_in_timestamp IS NOT NULL),
      'groupId', op.location_group_id, 'checkIn', o.check_in_time, 'checkOut', o.check_out_time, 'hours', o.expected_hours,
      'window', CASE WHEN pl.planned_start IS NULL THEN NULL ELSE jsonb_build_object('start', pl.planned_start, 'end', pl.planned_end) END)
      ORDER BY o.check_in_time, o.id), '[]'::jsonb)
    INTO others
    FROM public.jobs o
    JOIN public.jobs_to_cleaners x ON x.job_id = o.id AND x.cleaner_id = cid AND x.role::text IN ('primary', 'laundry_lead')
    LEFT JOIN public.properties op ON op.id = o.property_id
    LEFT JOIN public.cleaner_job_plans pl ON pl.job_id = o.id AND pl.cleaner_id = cid
    WHERE o.id <> j.id AND o.status::text <> 'canceled' AND o.check_in_time IS NOT NULL
      AND (o.check_in_time AT TIME ZONE 'America/New_York')::date = d;
  RETURN jsonb_build_object(
    'switchOn', coalesce((SELECT int_value FROM public.platform_config WHERE key = 'same_building_dispatch_enabled'), 0) = 1,
    'day', d, 'target', target, 'others', others,
    'standbySameDay', EXISTS (SELECT 1 FROM public.jobs_to_cleaners x JOIN public.jobs o ON o.id = x.job_id
      WHERE x.cleaner_id = cid AND x.job_id <> j.id AND x.role::text NOT IN ('primary', 'laundry_lead') AND o.status::text <> 'canceled'
        AND (o.check_in_time AT TIME ZONE 'America/New_York')::date = d),
    'offerOnlySameDay', EXISTS (SELECT 1 FROM public.assignment_offers a JOIN public.jobs o ON o.id = a.job_id
      WHERE a.cleaner_id = cid AND a.job_id <> j.id AND a.state IN ('pending', 'accepted') AND o.status::text <> 'canceled'
        AND (o.check_in_time AT TIME ZONE 'America/New_York')::date = d
        AND NOT EXISTS (SELECT 1 FROM public.jobs_to_cleaners x WHERE x.job_id = a.job_id AND x.cleaner_id = cid AND x.role::text IN ('primary', 'laundry_lead'))));
END $$;

-- p_require_window: commit-time guards demand a stored window for j (verify mode); previews pass false.
CREATE OR REPLACE FUNCTION public.same_building_day_check(cid uuid, j public.jobs, p_role text, p_standby boolean, p_require_window boolean)
RETURNS text LANGUAGE plpgsql STABLE SET search_path = pg_catalog, public AS $$
DECLARE facts jsonb;
BEGIN
  IF coalesce(p_role, '') NOT IN ('primary', 'laundry_lead') THEN RETURN 'not_working_role'; END IF;
  IF coalesce((SELECT int_value FROM public.platform_config WHERE key = 'same_building_dispatch_enabled'), 0) <> 1 THEN RETURN 'switch_off'; END IF;
  facts := public.same_building_day_facts(cid, j, p_role, p_standby);
  IF facts IS NULL THEN RETURN 'job_unschedulable'; END IF;
  IF p_require_window AND jsonb_typeof(facts->'target'->'window') IS DISTINCT FROM 'object' THEN RETURN 'missing_window'; END IF;
  RETURN public.same_building_day_eval(facts);
END $$;

CREATE OR REPLACE FUNCTION public.same_building_day_ok(cid uuid, j public.jobs, p_role text, p_standby boolean, p_require_window boolean)
RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog, public AS $$
  SELECT public.same_building_day_check(cid, j, p_role, p_standby, p_require_window) IS NULL
$$;

-- PRD FR-A7.1 name: may cid hold job jid in role on that day under the same-building rule? (preview,
-- or verify when a window is stored)
CREATE OR REPLACE FUNCTION public.same_building_day_allows(cid uuid, jid uuid, p_role text)
RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog, public AS $$
  SELECT coalesce((SELECT public.same_building_day_ok(cid, j, p_role, false, false) FROM public.jobs j WHERE j.id = jid), false)
$$;

-- ---------------------------------------------------------------- stale windows
CREATE OR REPLACE FUNCTION public.clear_stale_job_plans() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  IF NEW.status::text = 'canceled' THEN
    DELETE FROM public.cleaner_job_plans WHERE job_id = NEW.id;
  ELSE
    DELETE FROM public.cleaner_job_plans p WHERE p.job_id = NEW.id AND (
      NEW.check_in_time IS NULL OR NEW.check_out_time IS NULL
      OR p.planned_start < NEW.check_in_time OR p.planned_end > NEW.check_out_time
      OR p.planned_end - p.planned_start < make_interval(mins => public.same_building_job_minutes(NEW.expected_hours)));
  END IF;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS clear_stale_job_plans ON public.jobs;
CREATE TRIGGER clear_stale_job_plans AFTER UPDATE OF status, check_in_time, check_out_time, expected_hours ON public.jobs
  FOR EACH ROW EXECUTE FUNCTION public.clear_stale_job_plans();

CREATE OR REPLACE FUNCTION public.clear_plan_on_role_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  IF NEW.role::text NOT IN ('primary', 'laundry_lead') THEN
    DELETE FROM public.cleaner_job_plans WHERE job_id = NEW.job_id AND cleaner_id = NEW.cleaner_id;
  END IF;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS clear_plan_on_role_change ON public.jobs_to_cleaners;
CREATE TRIGGER clear_plan_on_role_change AFTER UPDATE OF role ON public.jobs_to_cleaners
  FOR EACH ROW EXECUTE FUNCTION public.clear_plan_on_role_change();

-- The database, not the planner, is the authority: at commit every written window must still verify
-- against the cleaner's whole day (and the cleaner must still hold a working role on the job).
CREATE OR REPLACE FUNCTION public.verify_cleaner_job_plan() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE r text; j public.jobs; reason text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.cleaner_job_plans WHERE job_id = NEW.job_id AND cleaner_id = NEW.cleaner_id) THEN RETURN NULL; END IF;
  SELECT x.role::text INTO r FROM public.jobs_to_cleaners x
    WHERE x.job_id = NEW.job_id AND x.cleaner_id = NEW.cleaner_id AND x.role::text IN ('primary', 'laundry_lead') LIMIT 1;
  IF r IS NULL THEN RAISE EXCEPTION 'same_building_plan_invalid: not_working_role'; END IF;
  SELECT * INTO j FROM public.jobs WHERE id = NEW.job_id;
  reason := public.same_building_day_check(NEW.cleaner_id, j, r, false, true);
  IF reason IS NOT NULL THEN RAISE EXCEPTION 'same_building_plan_invalid: %', reason; END IF;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS verify_cleaner_job_plan ON public.cleaner_job_plans;
CREATE CONSTRAINT TRIGGER verify_cleaner_job_plan AFTER INSERT OR UPDATE ON public.cleaner_job_plans
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.verify_cleaner_job_plan();

REVOKE ALL ON FUNCTION public.cleaner_plan_range(timestamptz, timestamptz), public.same_building_job_minutes(numeric), public.same_building_team_size(jsonb),
  public.same_building_day_eval(jsonb), public.same_building_day_facts(uuid, public.jobs, text, boolean), public.same_building_day_check(uuid, public.jobs, text, boolean, boolean),
  public.same_building_day_ok(uuid, public.jobs, text, boolean, boolean), public.same_building_day_allows(uuid, uuid, text),
  public.set_same_building_dispatch(text, uuid, boolean, text, text), public.clear_stale_job_plans(),
  public.clear_plan_on_role_change(), public.verify_cleaner_job_plan(), public.guard_dispatch_switch(), public.guard_dispatch_switch_audit_history()
  FROM PUBLIC, anon, authenticated;

-- ---------------------------------------------------------------- the eight guard sites
CREATE OR REPLACE FUNCTION public.guard_job_assignment()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
AS $function$
 DECLARE j public.jobs%ROWTYPE; c public.cleaners%ROWTYPE; d date; a public.cleaner_availability_days%ROWTYPE; sb boolean := false;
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
 -- 0080: same-building day (predicate with stored windows) relaxes the same-day rule and same-day legacy overlap only.
 IF EXISTS(SELECT 1 FROM public.jobs_to_cleaners x JOIN public.jobs other ON other.id=x.job_id WHERE x.cleaner_id=c.id AND x.job_id<>j.id AND x.role::text IN ('primary','laundry_lead') AND other.status::text<>'canceled' AND (other.check_in_time AT TIME ZONE 'America/New_York')::date=d) THEN
  sb := public.same_building_day_ok(c.id, j, NEW.role::text, false, true);
 END IF;
 IF EXISTS(SELECT 1 FROM public.jobs_to_cleaners x JOIN public.jobs other ON other.id=x.job_id
  WHERE x.cleaner_id=c.id AND x.job_id<>j.id AND x.role::text IN ('primary','laundry_lead') AND other.status::text<>'canceled'
  AND other.check_in_time<CASE WHEN j.service_type='residential_one_time' THEN GREATEST(j.check_out_time,j.check_in_time+COALESCE(j.expected_hours,4)*interval '1 hour') ELSE j.check_in_time+COALESCE(j.expected_hours,4)*interval '1 hour' END
  AND CASE WHEN other.service_type='residential_one_time' THEN GREATEST(other.check_out_time,other.check_in_time+COALESCE(other.expected_hours,4)*interval '1 hour') ELSE other.check_in_time+COALESCE(other.expected_hours,4)*interval '1 hour' END>j.check_in_time
  AND NOT (sb AND (other.check_in_time AT TIME ZONE 'America/New_York')::date=d)) THEN RAISE EXCEPTION 'physical_overlap'; END IF;
 IF EXISTS(SELECT 1 FROM public.jobs_to_cleaners x JOIN public.jobs other ON other.id=x.job_id
  WHERE x.cleaner_id=c.id AND x.job_id<>j.id AND x.role::text IN ('primary','laundry_lead') AND other.status::text<>'canceled'
  AND (other.check_in_time AT TIME ZONE 'America/New_York')::date=d)
  AND COALESCE(current_setting('cleannami.same_day_override',true),'')<>'approved' AND NOT sb THEN RAISE EXCEPTION 'same_day_conflict'; END IF;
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
DECLARE cid uuid; d date; a public.cleaner_availability_days%ROWTYPE; sb boolean;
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
  sb := false;
  IF EXISTS(SELECT 1 FROM public.jobs_to_cleaners x JOIN public.jobs other ON other.id=x.job_id WHERE x.cleaner_id=cid AND x.job_id<>NEW.id AND x.role::text IN ('primary','laundry_lead') AND other.status::text<>'canceled' AND (other.check_in_time AT TIME ZONE 'America/New_York')::date=d) THEN
   sb := public.same_building_day_ok(cid, NEW, (SELECT role::text FROM public.jobs_to_cleaners WHERE job_id=NEW.id AND cleaner_id=cid), false, true);
  END IF;
  IF EXISTS(SELECT 1 FROM public.jobs_to_cleaners x JOIN public.jobs other ON other.id=x.job_id WHERE x.cleaner_id=cid AND x.job_id<>NEW.id AND x.role::text IN ('primary','laundry_lead') AND other.status::text<>'canceled'
    AND other.check_in_time<CASE WHEN NEW.service_type='residential_one_time' THEN GREATEST(NEW.check_out_time,NEW.check_in_time+COALESCE(NEW.expected_hours,4)*interval '1 hour') ELSE NEW.check_in_time+COALESCE(NEW.expected_hours,4)*interval '1 hour' END
    AND CASE WHEN other.service_type='residential_one_time' THEN GREATEST(other.check_out_time,other.check_in_time+COALESCE(other.expected_hours,4)*interval '1 hour') ELSE other.check_in_time+COALESCE(other.expected_hours,4)*interval '1 hour' END>NEW.check_in_time
    AND NOT (sb AND (other.check_in_time AT TIME ZONE 'America/New_York')::date=d)) THEN RAISE EXCEPTION 'physical_overlap'; END IF;
  IF EXISTS(SELECT 1 FROM public.jobs_to_cleaners x JOIN public.jobs other ON other.id=x.job_id
    WHERE x.cleaner_id=cid AND x.job_id<>NEW.id AND x.role::text IN ('primary','laundry_lead') AND other.status::text<>'canceled'
    AND (other.check_in_time AT TIME ZONE 'America/New_York')::date=d)
    AND COALESCE(current_setting('cleannami.same_day_override',true),'')<>'approved' AND NOT sb THEN RAISE EXCEPTION 'same_day_conflict'; END IF;
 END LOOP;
 RETURN NEW;
END $function$;

CREATE OR REPLACE FUNCTION public.assignment_assert_candidate(jid uuid, cid uuid, worker uuid, assigned_role text)
 RETURNS void
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE j public.jobs%ROWTYPE; c public.cleaners%ROWTYPE; d date; hot boolean; laundry boolean; sb boolean := false;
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
 -- 0080: same-building day relaxes only same-day commitments (preview; commit guards verify windows).
 IF EXISTS(SELECT 1 FROM public.jobs_to_cleaners x JOIN public.jobs other ON other.id=x.job_id WHERE x.cleaner_id=cid AND x.job_id<>jid AND x.role::text IN ('primary','laundry_lead') AND other.status::text<>'canceled' AND (other.check_in_time AT TIME ZONE 'America/New_York')::date=d)
  OR EXISTS(SELECT 1 FROM public.assignment_offers o JOIN public.jobs other ON other.id=o.job_id WHERE o.cleaner_id=cid AND o.job_id<>jid AND o.state IN ('pending','accepted') AND other.status::text<>'canceled' AND (other.check_in_time AT TIME ZONE 'America/New_York')::date=d) THEN
  sb := public.same_building_day_ok(cid, j, assigned_role, worker IS NOT NULL, false);
 END IF;
 IF EXISTS(SELECT 1 FROM public.jobs_to_cleaners x JOIN public.jobs other ON other.id=x.job_id
  WHERE x.cleaner_id=cid AND x.job_id<>jid AND x.role::text IN ('primary','laundry_lead') AND other.status::text<>'canceled'
  AND ((other.check_in_time AT TIME ZONE 'America/New_York')::date=d OR
   (other.check_in_time<CASE WHEN j.service_type='residential_one_time' THEN GREATEST(j.check_out_time,j.check_in_time+COALESCE(j.expected_hours,4)*interval '1 hour') ELSE j.check_in_time+COALESCE(j.expected_hours,4)*interval '1 hour' END
    AND CASE WHEN other.service_type='residential_one_time' THEN GREATEST(other.check_out_time,other.check_in_time+COALESCE(other.expected_hours,4)*interval '1 hour') ELSE other.check_in_time+COALESCE(other.expected_hours,4)*interval '1 hour' END>j.check_in_time)) AND NOT (sb AND (other.check_in_time AT TIME ZONE 'America/New_York')::date=d))
  OR EXISTS(SELECT 1 FROM public.assignment_offers o JOIN public.jobs other ON other.id=o.job_id WHERE o.cleaner_id=cid AND o.job_id<>jid AND o.state IN ('pending','accepted') AND other.status::text<>'canceled' AND ((other.check_in_time AT TIME ZONE 'America/New_York')::date=d OR (other.check_in_time<CASE WHEN j.service_type='residential_one_time' THEN GREATEST(j.check_out_time,j.check_in_time+COALESCE(j.expected_hours,4)*interval '1 hour') ELSE j.check_in_time+COALESCE(j.expected_hours,4)*interval '1 hour' END AND CASE WHEN other.service_type='residential_one_time' THEN GREATEST(other.check_out_time,other.check_in_time+COALESCE(other.expected_hours,4)*interval '1 hour') ELSE other.check_in_time+COALESCE(other.expected_hours,4)*interval '1 hour' END>j.check_in_time)) AND NOT (sb AND (other.check_in_time AT TIME ZONE 'America/New_York')::date=d))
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
DECLARE j public.jobs%ROWTYPE; c public.cleaners%ROWTYPE; d date; hot boolean; laundry boolean; sb boolean := false;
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
 -- 0080: same-building day relaxes only same-day commitments (preview; commit guards verify windows).
 IF EXISTS(SELECT 1 FROM public.jobs_to_cleaners x JOIN public.jobs other ON other.id=x.job_id WHERE x.cleaner_id=cid AND x.job_id<>jid AND x.role::text IN ('primary','laundry_lead') AND other.status::text<>'canceled' AND (other.check_in_time AT TIME ZONE 'America/New_York')::date=d)
  OR EXISTS(SELECT 1 FROM public.assignment_offers o JOIN public.jobs other ON other.id=o.job_id WHERE o.cleaner_id=cid AND o.job_id<>jid AND o.state IN ('pending','accepted') AND other.status::text<>'canceled' AND (other.check_in_time AT TIME ZONE 'America/New_York')::date=d) THEN
  sb := public.same_building_day_ok(cid, j, assigned_role, worker IS NOT NULL, false);
 END IF;
 IF EXISTS(SELECT 1 FROM public.jobs_to_cleaners x JOIN public.jobs other ON other.id=x.job_id
  WHERE x.cleaner_id=cid AND x.job_id<>jid AND x.job_id IS DISTINCT FROM ignored_job AND x.role::text IN ('primary','laundry_lead') AND other.status::text<>'canceled'
  AND ((other.check_in_time AT TIME ZONE 'America/New_York')::date=d OR
   (other.check_in_time<CASE WHEN j.service_type='residential_one_time' THEN GREATEST(j.check_out_time,j.check_in_time+COALESCE(j.expected_hours,4)*interval '1 hour') ELSE j.check_in_time+COALESCE(j.expected_hours,4)*interval '1 hour' END
    AND CASE WHEN other.service_type='residential_one_time' THEN GREATEST(other.check_out_time,other.check_in_time+COALESCE(other.expected_hours,4)*interval '1 hour') ELSE other.check_in_time+COALESCE(other.expected_hours,4)*interval '1 hour' END>j.check_in_time)) AND NOT (sb AND (other.check_in_time AT TIME ZONE 'America/New_York')::date=d))
  OR EXISTS(SELECT 1 FROM public.assignment_offers o JOIN public.jobs other ON other.id=o.job_id WHERE o.cleaner_id=cid AND o.job_id<>jid AND o.job_id IS DISTINCT FROM ignored_job AND o.state IN ('pending','accepted') AND other.status::text<>'canceled' AND ((other.check_in_time AT TIME ZONE 'America/New_York')::date=d OR (other.check_in_time<CASE WHEN j.service_type='residential_one_time' THEN GREATEST(j.check_out_time,j.check_in_time+COALESCE(j.expected_hours,4)*interval '1 hour') ELSE j.check_in_time+COALESCE(j.expected_hours,4)*interval '1 hour' END AND CASE WHEN other.service_type='residential_one_time' THEN GREATEST(other.check_out_time,other.check_in_time+COALESCE(other.expected_hours,4)*interval '1 hour') ELSE other.check_in_time+COALESCE(other.expected_hours,4)*interval '1 hour' END>j.check_in_time)) AND NOT (sb AND (other.check_in_time AT TIME ZONE 'America/New_York')::date=d))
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
     AND CASE WHEN other.service_type='residential_one_time' THEN greatest(other.check_out_time,other.check_in_time+coalesce(other.expected_hours,4)*interval '1 hour') ELSE other.check_in_time+coalesce(other.expected_hours,4)*interval '1 hour' END>j.check_in_time))
   AND NOT ((other.check_in_time AT TIME ZONE 'America/New_York')::date=(j.check_in_time AT TIME ZONE 'America/New_York')::date
    AND public.same_building_day_ok(cid, j, assigned_role, worker IS NOT NULL, false)))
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
DECLARE j public.jobs%ROWTYPE; d date; sb boolean := false;
BEGIN
 IF NEW.role::text NOT IN ('primary','laundry_lead') THEN RETURN NEW; END IF;
 IF TG_OP='UPDATE' AND NEW.job_id=OLD.job_id AND NEW.cleaner_id=OLD.cleaner_id AND NEW.role=OLD.role THEN RETURN NEW; END IF;
 SELECT * INTO j FROM public.jobs WHERE id=NEW.job_id FOR UPDATE;
 d=(j.check_in_time AT TIME ZONE 'America/New_York')::date;
 PERFORM pg_advisory_xact_lock(hashtextextended('cleaner:'||NEW.cleaner_id::text||':'||d::text,0));
 IF EXISTS(SELECT 1 FROM public.assignment_offers o JOIN public.jobs other ON other.id=o.job_id WHERE o.cleaner_id=NEW.cleaner_id AND o.job_id<>NEW.job_id AND o.state IN ('pending','accepted') AND other.status::text<>'canceled' AND (other.check_in_time AT TIME ZONE 'America/New_York')::date=d) THEN
  sb := public.same_building_day_ok(NEW.cleaner_id, j, NEW.role::text, false, true);
 END IF;
 IF EXISTS(SELECT 1 FROM public.assignment_offers o JOIN public.jobs other ON other.id=o.job_id WHERE o.cleaner_id=NEW.cleaner_id AND o.job_id<>NEW.job_id AND o.state IN ('pending','accepted') AND other.status::text<>'canceled'
  AND ((other.check_in_time AT TIME ZONE 'America/New_York')::date=d OR (other.check_in_time<CASE WHEN j.service_type='residential_one_time' THEN GREATEST(j.check_out_time,j.check_in_time+COALESCE(j.expected_hours,4)*interval '1 hour') ELSE j.check_in_time+COALESCE(j.expected_hours,4)*interval '1 hour' END AND CASE WHEN other.service_type='residential_one_time' THEN GREATEST(other.check_out_time,other.check_in_time+COALESCE(other.expected_hours,4)*interval '1 hour') ELSE other.check_in_time+COALESCE(other.expected_hours,4)*interval '1 hour' END>j.check_in_time)) AND NOT (sb AND (other.check_in_time AT TIME ZONE 'America/New_York')::date=d)) THEN RAISE EXCEPTION 'reserved_offer_conflict'; END IF;
 RETURN NEW;
END $function$;

CREATE OR REPLACE FUNCTION public.assignment_sync_schedule()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE v integer; o record; cid uuid; d date; sb boolean;
BEGIN
 IF NEW.check_in_time IS DISTINCT FROM OLD.check_in_time OR NEW.check_out_time IS DISTINCT FROM OLD.check_out_time OR NEW.expected_hours IS DISTINCT FROM OLD.expected_hours THEN
  d=(NEW.check_in_time AT TIME ZONE 'America/New_York')::date;
  FOR cid IN SELECT cleaner_id FROM public.jobs_to_cleaners WHERE job_id=NEW.id AND role::text IN ('primary','laundry_lead') ORDER BY cleaner_id LOOP
   PERFORM pg_advisory_xact_lock(hashtextextended('cleaner:'||cid::text||':'||d::text,0));
   sb := false;
   IF EXISTS(SELECT 1 FROM public.assignment_offers a JOIN public.jobs other ON other.id=a.job_id WHERE a.cleaner_id=cid AND a.job_id<>NEW.id AND a.state IN ('pending','accepted') AND other.status::text<>'canceled' AND (other.check_in_time AT TIME ZONE 'America/New_York')::date=d) THEN
    sb := public.same_building_day_ok(cid, NEW, (SELECT role::text FROM public.jobs_to_cleaners WHERE job_id=NEW.id AND cleaner_id=cid), false, true);
   END IF;
   IF EXISTS(SELECT 1 FROM public.assignment_offers a JOIN public.jobs other ON other.id=a.job_id WHERE a.cleaner_id=cid AND a.job_id<>NEW.id AND a.state IN ('pending','accepted') AND other.status::text<>'canceled' AND ((other.check_in_time AT TIME ZONE 'America/New_York')::date=d OR (other.check_in_time<CASE WHEN NEW.service_type='residential_one_time' THEN GREATEST(NEW.check_out_time,NEW.check_in_time+COALESCE(NEW.expected_hours,4)*interval '1 hour') ELSE NEW.check_in_time+COALESCE(NEW.expected_hours,4)*interval '1 hour' END AND CASE WHEN other.service_type='residential_one_time' THEN GREATEST(other.check_out_time,other.check_in_time+COALESCE(other.expected_hours,4)*interval '1 hour') ELSE other.check_in_time+COALESCE(other.expected_hours,4)*interval '1 hour' END>NEW.check_in_time)) AND NOT (sb AND (other.check_in_time AT TIME ZONE 'America/New_York')::date=d)) THEN RAISE EXCEPTION 'reserved_offer_schedule_conflict'; END IF;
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
DECLARE target_id uuid; cleaner_id_to_lock uuid; j public.jobs; sb boolean := false;
BEGIN
  IF TG_OP='DELETE' THEN target_id:=OLD.job_id; cleaner_id_to_lock:=OLD.cleaner_id;
  ELSE target_id:=NEW.job_id; cleaner_id_to_lock:=NEW.cleaner_id; END IF;
  PERFORM 1 FROM public.jobs WHERE id=target_id FOR UPDATE;
  PERFORM 1 FROM public.cleaners WHERE id IN (cleaner_id_to_lock,CASE WHEN TG_OP='UPDATE' THEN OLD.cleaner_id ELSE cleaner_id_to_lock END) ORDER BY id FOR UPDATE;
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  SELECT * INTO j FROM public.jobs WHERE id=target_id;
  -- 0080: a same-building day proven by stored windows is not an overlap with the updated booking.
  IF NEW.role <> 'backup' AND EXISTS (SELECT 1 FROM public.jobs_to_cleaners a JOIN public.jobs other ON other.id=a.job_id WHERE a.cleaner_id=NEW.cleaner_id AND a.role<>'backup' AND other.id<>j.id AND other.status NOT IN ('canceled','completed') AND (other.check_in_time AT TIME ZONE 'America/New_York')::date=(j.check_in_time AT TIME ZONE 'America/New_York')::date) THEN
    sb := public.same_building_day_ok(NEW.cleaner_id, j, NEW.role::text, false, true);
  END IF;
  IF NEW.role <> 'backup' AND j.status NOT IN ('canceled','completed') AND EXISTS (
    SELECT 1 FROM public.jobs_to_cleaners a JOIN public.jobs other ON other.id=a.job_id
    WHERE a.cleaner_id=NEW.cleaner_id AND a.role<>'backup' AND other.id<>j.id
      AND other.status NOT IN ('canceled','completed')
      AND other.check_in_time < j.check_in_time + coalesce(nullif(j.expected_hours,0),4) * interval '1 hour'
      AND other.check_in_time + coalesce(nullif(other.expected_hours,0),4) * interval '1 hour' > j.check_in_time
      AND EXISTS (SELECT 1 FROM public.job_schedule_revisions r WHERE r.source='property_defaults' AND r.job_id IN (j.id,other.id))
      AND NOT (sb AND (other.check_in_time AT TIME ZONE 'America/New_York')::date=(j.check_in_time AT TIME ZONE 'America/New_York')::date)
  ) THEN RAISE EXCEPTION 'Cleaner schedule overlaps an updated booking'; END IF;
  RETURN NEW;
END $function$;

COMMIT;
