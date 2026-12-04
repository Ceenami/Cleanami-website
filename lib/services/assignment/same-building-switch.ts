import "server-only";

import { sql } from "drizzle-orm";
import { db } from "@/db";
import { sameBuildingReady } from "./same-building";

/**
 * Same-building dispatch switch (PRD FR-A7.7): one global row plus a per-group flag, both off by
 * default. Changes go only through `set_same_building_dispatch` (Super Admin, reason, append-only
 * `dispatch_switch_audit`). Turning a switch off returns NEW assignments to the one-job rule at
 * once. Turning it off unassigns nobody: days already planned are listed here for review. A later
 * time change on such a day is re-planned under the rule then in force, so with the switch off it
 * releases the moved job (as any other one-job-rule conflict would).
 */

export type SameBuildingSwitchState =
  | { available: false }
  | {
      available: true;
      globalOn: boolean;
      groups: Array<{ id: string; name: string; address: string; verified: boolean; dispatchEnabled: boolean }>;
      plannedDays: Array<{ cleanerId: string; cleanerName: string; day: string; jobs: number; firstStart: string; lastEnd: string }>;
      audit: Array<{ scope: string; groupName: string | null; enabled: boolean; actor: string; reason: string; createdAt: string }>;
    };

function rows<T>(result: unknown): T[] {
  return (Array.isArray(result) ? result : (result as { rows: T[] }).rows) as T[];
}

/** ISO 8601 for the browser (Postgres text timestamps do not parse in every browser). */
const iso = (value: unknown) => new Date(value as string | Date).toISOString();

export async function readSameBuildingSwitch(): Promise<SameBuildingSwitchState> {
  if (!(await sameBuildingReady())) return { available: false };
  const [global] = rows<{ on: boolean }>(
    await db.execute(sql`select coalesce((select int_value from public.platform_config where key = 'same_building_dispatch_enabled'), 0) = 1 as on`),
  );
  const groups = rows<{ id: string; name: string; address: string; verified: boolean; dispatch_enabled: boolean }>(
    await db.execute(sql`select id, name, address, verified_at is not null as verified, dispatch_enabled
      from public.location_groups where archived_at is null order by name, id`),
  );
  const plannedDays = rows<{ cleaner_id: string; cleaner_name: string; day: string; jobs: number; first_start: unknown; last_end: unknown }>(
    await db.execute(sql`select p.cleaner_id, coalesce(c.full_name, '') as cleaner_name,
        to_char((p.planned_start at time zone 'America/New_York')::date, 'YYYY-MM-DD') as day,
        count(*)::int as jobs, min(p.planned_start) as first_start, max(p.planned_end) as last_end
      from public.cleaner_job_plans p
      join public.jobs j on j.id = p.job_id
      left join public.cleaners c on c.id = p.cleaner_id
      where j.status::text in ('assigned', 'unassigned', 'in-progress') and p.planned_end > now() - interval '1 day'
      group by 1, 2, 3 order by 3, 2 limit 200`),
  );
  const audit = rows<{ scope: string; group_name: string | null; enabled: boolean; actor: string; reason: string; created_at: unknown }>(
    await db.execute(sql`select a.scope, g.name as group_name, a.enabled, a.actor, a.reason, a.created_at
      from public.dispatch_switch_audit a left join public.location_groups g on g.id = a.location_group_id
      order by a.created_at desc limit 20`),
  );
  return {
    available: true,
    globalOn: !!global?.on,
    groups: groups.map((g) => ({ id: g.id, name: g.name, address: g.address, verified: g.verified, dispatchEnabled: g.dispatch_enabled })),
    plannedDays: plannedDays.map((d) => ({
      cleanerId: d.cleaner_id, cleanerName: d.cleaner_name, day: d.day, jobs: d.jobs, firstStart: iso(d.first_start), lastEnd: iso(d.last_end),
    })),
    audit: audit.map((a) => ({
      scope: a.scope, groupName: a.group_name, enabled: a.enabled, actor: a.actor, reason: a.reason, createdAt: iso(a.created_at),
    })),
  };
}

export async function setSameBuildingSwitch(input: {
  scope: "global" | "location_group";
  groupId: string | null;
  enabled: boolean;
  actor: string;
  reason: string;
}): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.execute(sql`select public.set_same_building_dispatch(${input.scope}, ${input.groupId}::uuid, ${input.enabled}, ${input.actor}, ${input.reason})`);
  });
}
