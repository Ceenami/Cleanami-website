-- 0075: Allow the 'friday' availability reminder stage.
--
-- OWNER-APPLIED ONLY. Apply to TEST first, then production.
-- Safe before or after 0073: it finds the reminder deliveries table under its
-- current name (availability_reminder_deliveries, or phase2c_reminder_deliveries
-- before 0073). Safe to run twice: a second run changes nothing.
--
-- The Friday-evening availability reminder (lib/scheduling/reminder-stage.ts)
-- records its deliveries with stage 'friday'. The stage CHECK from 0049 predates
-- that reminder and lists only morning, last_call and missed; this adds 'friday'.
-- Databases that already allow it are left as they are.
--
-- Changes only that CHECK, keeping its name. No data change; every existing row
-- already satisfies the wider rule.
BEGIN;
SET LOCAL lock_timeout = '5s';

DO $$
DECLARE
  t text;
  c text;
  def text;
BEGIN
  SELECT relname INTO t FROM pg_class
   WHERE relnamespace = 'public'::regnamespace AND relkind = 'r'
     AND relname IN ('availability_reminder_deliveries', 'phase2c_reminder_deliveries');
  IF t IS NULL THEN
    RAISE EXCEPTION '0075: reminder deliveries table not found';
  END IF;

  c := t || '_stage_check';
  SELECT pg_get_constraintdef(oid) INTO def FROM pg_constraint
   WHERE conrelid = format('public.%I', t)::regclass AND conname = c AND contype = 'c';
  IF def IS NULL THEN
    RAISE EXCEPTION '0075: constraint % missing', c;
  END IF;
  IF def LIKE '%''friday''%' THEN
    RAISE NOTICE '0075: % already allows friday; nothing to do', c;
    RETURN;
  END IF;
  IF def NOT LIKE '%''morning''%' OR def NOT LIKE '%''last_call''%' OR def NOT LIKE '%''missed''%' THEN
    RAISE EXCEPTION '0075: unexpected definition of %: %', c, def;
  END IF;

  EXECUTE format(
    'ALTER TABLE public.%I DROP CONSTRAINT %I, ADD CONSTRAINT %I CHECK (stage IN (''friday'', ''morning'', ''last_call'', ''missed''))',
    t, c, c);
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE contype = 'c'
       AND conname IN ('availability_reminder_deliveries_stage_check', 'phase2c_reminder_deliveries_stage_check')
       AND pg_get_constraintdef(oid) LIKE '%''friday''%'
       AND pg_get_constraintdef(oid) LIKE '%''missed''%') THEN
    RAISE EXCEPTION '0075 post: stage check does not allow friday';
  END IF;
END $$;

COMMIT;
