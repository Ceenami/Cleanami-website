-- 0076: Portfolio accounts, location groups, units, readiness, archive, admin audit,
-- and the job-creation guard for unready units (Phase 3B M1; PRD v1.2 §7, §8.2).
--
-- OWNER-APPLIED ONLY. Rehearse on TEST first (dry run, apply, verify, rollback,
-- re-apply), then production. Never `drizzle-kit push`.
-- Safe to run twice: every step is IF NOT EXISTS or checks the catalog first.
-- Rollback: db/supabase/rollbacks/0076_rollback.sql (refuses once 3B data exists).
--
-- Behaviour for existing data is unchanged:
--   * every existing customer gets account_status 'active' (column default);
--   * every existing property gets setup_status 'active' (column default), so the
--     new job guard never blocks a job that could be created before 0076;
--   * portal_access_enabled is not touched.
-- New rows created by the 3B admin flows start as 'draft'.
--
-- Client sources: D01.1b, D01.2b, D01.2c, N-A1..N-A5, N-Q04, N-Q09, S23 §01 (PRD App. A).
BEGIN;
SET LOCAL lock_timeout = '5s';

-- 1. Account status (FR-A2.1-A2.3). text + CHECK, the house style for new states.
-- Reason checks use coalesce(...): a CHECK that evaluates to NULL passes.
ALTER TABLE public.customers
  ADD COLUMN IF NOT EXISTS account_status text NOT NULL DEFAULT 'active',
  ADD COLUMN IF NOT EXISTS invited_at timestamptz,
  ADD COLUMN IF NOT EXISTS invited_by text,
  ADD COLUMN IF NOT EXISTS activated_at timestamptz,
  ADD COLUMN IF NOT EXISTS suspended_at timestamptz,
  ADD COLUMN IF NOT EXISTS suspended_reason text;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.customers'::regclass AND conname = 'customers_account_status_check') THEN
    ALTER TABLE public.customers ADD CONSTRAINT customers_account_status_check
      CHECK (account_status IN ('draft', 'invited', 'active', 'suspended'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.customers'::regclass AND conname = 'customers_suspension_reason_check') THEN
    ALTER TABLE public.customers ADD CONSTRAINT customers_suspension_reason_check
      CHECK (account_status <> 'suspended' OR (suspended_at IS NOT NULL AND coalesce(length(trim(suspended_reason)), 0) > 0));
  END IF;
END $$;

-- 2. Location groups (FR-A2.5). Admin-owned, not customer-scoped: two owners' units
-- in one building can share a group; customers never read this table.
CREATE TABLE IF NOT EXISTS public.location_groups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL CHECK (length(trim(name)) > 0),
  address text NOT NULL CHECK (length(trim(address)) > 0),
  normalized_address text NOT NULL CHECK (length(normalized_address) > 0),
  latitude numeric(10, 8),
  longitude numeric(11, 8),
  verified_at timestamptz,
  verified_by text,
  archived_at timestamptz,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((verified_at IS NULL) = (verified_by IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS location_groups_live_address
  ON public.location_groups (normalized_address) WHERE archived_at IS NULL;
ALTER TABLE public.location_groups ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.location_groups FROM PUBLIC, anon, authenticated;

-- 3. Units are ordinary properties rows (B-D1). New fields are null for single houses.
ALTER TABLE public.properties
  ADD COLUMN IF NOT EXISTS location_group_id uuid REFERENCES public.location_groups(id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS building_label text,
  ADD COLUMN IF NOT EXISTS unit_label text,
  ADD COLUMN IF NOT EXISTS external_unit_id text,
  ADD COLUMN IF NOT EXISTS setup_status text NOT NULL DEFAULT 'active',
  ADD COLUMN IF NOT EXISTS archived_at timestamptz,
  ADD COLUMN IF NOT EXISTS archived_by text,
  ADD COLUMN IF NOT EXISTS archived_reason text;

-- Drafts may lack the facts pricing needs (AC-09); the CHECK below keeps every
-- schedulable unit complete, so pricing/staffing never sees a null.
ALTER TABLE public.properties ALTER COLUMN bed_count DROP NOT NULL;
ALTER TABLE public.properties ALTER COLUMN bath_count DROP NOT NULL;
ALTER TABLE public.properties ALTER COLUMN laundry_type DROP NOT NULL;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.properties'::regclass AND conname = 'properties_setup_status_check') THEN
    ALTER TABLE public.properties ADD CONSTRAINT properties_setup_status_check
      CHECK (setup_status IN ('draft', 'needs_details', 'ready', 'active', 'archived'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.properties'::regclass AND conname = 'properties_ready_fields_check') THEN
    ALTER TABLE public.properties ADD CONSTRAINT properties_ready_fields_check
      CHECK (setup_status IN ('draft', 'needs_details')
             OR (bed_count IS NOT NULL AND bath_count IS NOT NULL AND laundry_type IS NOT NULL));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.properties'::regclass AND conname = 'properties_archive_record_check') THEN
    ALTER TABLE public.properties ADD CONSTRAINT properties_archive_record_check
      CHECK ((setup_status = 'archived') = (archived_at IS NOT NULL)
             AND (archived_at IS NULL OR (archived_by IS NOT NULL AND coalesce(length(trim(archived_reason)), 0) > 0)));
  END IF;
END $$;

-- Unique unit identity (AC-04): within a verified/admin group, within a customer's
-- building label, and the customer's own external unit ID. Archived units free the label.
CREATE UNIQUE INDEX IF NOT EXISTS properties_group_unit_label
  ON public.properties (location_group_id, lower(unit_label))
  WHERE archived_at IS NULL AND location_group_id IS NOT NULL AND unit_label IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS properties_customer_building_unit_label
  ON public.properties (customer_id, lower(coalesce(building_label, '')), lower(unit_label))
  WHERE archived_at IS NULL AND unit_label IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS properties_customer_external_unit_id
  ON public.properties (customer_id, external_unit_id) WHERE external_unit_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS properties_location_group_idx
  ON public.properties (location_group_id) WHERE location_group_id IS NOT NULL;

-- Setup status only moves forward once a unit can have work: draft/needs_details/ready
-- move freely among themselves, ready -> active (activation), ready/active -> archived.
-- A draft is deleted, not archived (no history; archived units must keep their facts).
-- An active or archived unit never returns to draft, so a unit with jobs keeps the
-- facts its jobs were priced on (the readiness CHECK alone would allow it).
CREATE OR REPLACE FUNCTION public.guard_property_setup_transition()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF NEW.setup_status IS NOT DISTINCT FROM OLD.setup_status THEN RETURN NEW; END IF;
  IF (OLD.setup_status IN ('draft', 'needs_details', 'ready') AND NEW.setup_status IN ('draft', 'needs_details', 'ready'))
     OR (OLD.setup_status = 'ready' AND NEW.setup_status = 'active')
     OR (OLD.setup_status IN ('ready', 'active') AND NEW.setup_status = 'archived') THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'property_setup_transition_refused' USING DETAIL = format('%s -> %s', OLD.setup_status, NEW.setup_status);
END $$;
REVOKE ALL ON FUNCTION public.guard_property_setup_transition() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS guard_property_setup_transition ON public.properties;
CREATE TRIGGER guard_property_setup_transition BEFORE UPDATE OF setup_status ON public.properties
FOR EACH ROW EXECUTE FUNCTION public.guard_property_setup_transition();

-- 4. Append-only admin audit (AF-09; PRD moved this from 0081 to 0076, v1.2).
CREATE TABLE IF NOT EXISTS public.admin_audit_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  actor text NOT NULL CHECK (length(actor) > 0),
  entity text NOT NULL CHECK (entity IN ('customer', 'property', 'location_group', 'activation')),
  entity_id uuid NOT NULL,
  action text NOT NULL CHECK (length(action) > 0),
  before jsonb,
  after jsonb,
  reason text,
  request_id text UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS admin_audit_log_entity ON public.admin_audit_log (entity, entity_id, created_at);
ALTER TABLE public.admin_audit_log ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.admin_audit_log FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.protect_admin_audit_log()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  RAISE EXCEPTION 'admin_audit_log is append only';
END $$;
REVOKE ALL ON FUNCTION public.protect_admin_audit_log() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS protect_admin_audit_log ON public.admin_audit_log;
CREATE TRIGGER protect_admin_audit_log BEFORE UPDATE OR DELETE ON public.admin_audit_log
FOR EACH ROW EXECUTE FUNCTION public.protect_admin_audit_log();

-- 5. No job for an unready unit or a draft account (D01.2c, N-A2, S23 §07).
-- FOR SHARE on the property serializes with the archive status change, so a sync
-- that races an archive either commits first (and archive reviews the job) or fails.
-- Lock order property -> customer matches every existing writer (none locks the
-- customer row before a property).
CREATE OR REPLACE FUNCTION public.guard_job_property_setup()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE unit_status text; owner_status text;
BEGIN
  IF NEW.property_id IS NULL THEN RETURN NEW; END IF;
  IF TG_OP = 'UPDATE' AND NEW.property_id IS NOT DISTINCT FROM OLD.property_id THEN RETURN NEW; END IF;
  SELECT p.setup_status INTO unit_status FROM public.properties p WHERE p.id = NEW.property_id FOR SHARE;
  SELECT c.account_status INTO owner_status
    FROM public.properties p JOIN public.customers c ON c.id = p.customer_id WHERE p.id = NEW.property_id;
  IF unit_status IS DISTINCT FROM 'active' THEN
    RAISE EXCEPTION 'property_not_active_for_jobs' USING DETAIL = format('setup_status=%s', unit_status);
  END IF;
  IF owner_status = 'draft' THEN
    RAISE EXCEPTION 'customer_draft_no_jobs';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.guard_job_property_setup() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS guard_job_property_setup ON public.jobs;
CREATE TRIGGER guard_job_property_setup BEFORE INSERT OR UPDATE OF property_id ON public.jobs
FOR EACH ROW EXECUTE FUNCTION public.guard_job_property_setup();

-- Post-conditions: fail the whole migration if anything is missing. That legacy rows
-- stay 'active' is proven by the rehearsal's before/after data snapshot, not here.
DO $$ BEGIN
  IF to_regclass('public.location_groups') IS NULL OR to_regclass('public.admin_audit_log') IS NULL
     OR NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'guard_job_property_setup' AND tgrelid = 'public.jobs'::regclass)
     OR NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'guard_property_setup_transition' AND tgrelid = 'public.properties'::regclass)
     OR NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'protect_admin_audit_log' AND tgrelid = 'public.admin_audit_log'::regclass) THEN
    RAISE EXCEPTION '0076 post: objects missing';
  END IF;
END $$;

COMMIT;
