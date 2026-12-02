-- Rollback for 0078. OWNER-APPLIED ONLY, after 0079_rollback.
-- Refuses once 3B calendar data exists that the migration did not derive: a feed
-- attached or replaced through the app, a re-matched or pinned job link, or a
-- multi-platform listing switched on, or calendar audit rows. Feed event snapshots are derived (the next
-- sync rebuilds them) and are dropped. properties.ical_url was never changed.
BEGIN;
SET LOCAL lock_timeout = '5s';
DO $$ BEGIN
  IF to_regclass('public.calendar_discrepancies') IS NOT NULL THEN
    RAISE EXCEPTION '0078 rollback refused: roll back 0079 first';
  END IF;
  IF to_regclass('public.calendar_feeds') IS NOT NULL THEN
    IF EXISTS (SELECT 1 FROM public.calendar_feeds WHERE created_by <> 'migration:0078' OR state <> 'active') THEN
      RAISE EXCEPTION '0078 rollback refused: feeds were attached or replaced after 0078';
    END IF;
    IF EXISTS (SELECT 1 FROM public.calendar_job_links l JOIN public.jobs j ON j.id = l.job_id
               WHERE l.pinned_at IS NOT NULL OR l.raw_key <> regexp_replace(j.calendar_event_uid, '(~[0-9a-f-]{36})?_[^_]*$', '')) THEN
      RAISE EXCEPTION '0078 rollback refused: job calendar links were pinned or re-matched';
    END IF;
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'properties' AND column_name = 'multi_platform_listing')
     AND EXISTS (SELECT 1 FROM public.properties WHERE multi_platform_listing) THEN
    RAISE EXCEPTION '0078 rollback refused: multi-platform listings are set';
  END IF;
  IF EXISTS (SELECT 1 FROM public.admin_audit_log WHERE entity LIKE 'calendar%') THEN
    RAISE EXCEPTION '0078 rollback refused: calendar audit history exists (append-only)';
  END IF;
END $$;
ALTER TABLE public.admin_audit_log DROP CONSTRAINT IF EXISTS admin_audit_log_entity_check;
ALTER TABLE public.admin_audit_log ADD CONSTRAINT admin_audit_log_entity_check
  CHECK (entity IN ('customer', 'property', 'location_group', 'activation'));
DROP TRIGGER IF EXISTS link_calendar_job ON public.jobs;
DROP FUNCTION IF EXISTS public.link_calendar_job();
DROP TABLE IF EXISTS public.calendar_job_links;
DROP TABLE IF EXISTS public.calendar_feed_events;
DROP TABLE IF EXISTS public.calendar_feeds;
ALTER TABLE public.properties DROP COLUMN IF EXISTS multi_platform_listing;
COMMIT;
