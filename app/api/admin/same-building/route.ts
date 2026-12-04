import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getAdminAuth } from "@/lib/admin-auth";
import { readSameBuildingSwitch, setSameBuildingSwitch } from "@/lib/services/assignment/same-building-switch";
import { errorChainText } from "@/lib/services/calendar/shared";
import { NO_STORE } from "@/lib/services/portfolio/http";

/** PRD FR-A7.7. Admins read the switch, the groups and the planned days; only a Super Admin changes it. */
export async function GET(request: NextRequest) {
  const auth = await getAdminAuth(request);
  if (!auth.isAdmin) return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: NO_STORE });
  try {
    return NextResponse.json(await readSameBuildingSwitch(), { headers: NO_STORE });
  } catch (error) {
    console.error("[GET /api/admin/same-building]", error);
    return NextResponse.json({ error: "Could not load the same-building settings." }, { status: 500, headers: NO_STORE });
  }
}

const body = z
  .object({
    scope: z.enum(["global", "location_group"]),
    groupId: z.string().uuid().nullable(),
    enabled: z.boolean(),
    reason: z.string().trim().min(5).max(1000),
  })
  .strict()
  .refine((b) => (b.scope === "global") === (b.groupId === null));

const REFUSALS: Record<string, string> = {
  dispatch_group_not_verified: "Verify the building before turning same-building dispatch on for it.",
  dispatch_group_missing: "That building no longer exists.",
  dispatch_switch_missing: "The same-building switch is not installed yet.",
};

export async function POST(request: NextRequest) {
  const auth = await getAdminAuth(request);
  if (!auth.isAdmin || !auth.actorId) return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: NO_STORE });
  if (auth.userRole !== "super_admin")
    return NextResponse.json({ error: "Only a Super Admin can change same-building dispatch." }, { status: 403, headers: NO_STORE });
  const input = body.safeParse(await request.json().catch(() => null));
  if (!input.success)
    return NextResponse.json({ error: "Choose what to change and give a reason (at least 5 characters)." }, { status: 400, headers: NO_STORE });
  try {
    await setSameBuildingSwitch({ ...input.data, actor: `admin:${auth.actorId}` });
    return NextResponse.json(await readSameBuildingSwitch(), { headers: NO_STORE });
  } catch (error) {
    const reason = errorChainText(error);
    const known = Object.keys(REFUSALS).find((k) => reason.includes(k));
    if (known) return NextResponse.json({ error: REFUSALS[known] }, { status: 409, headers: NO_STORE });
    console.error("[POST /api/admin/same-building]", error);
    return NextResponse.json({ error: "The change was not saved. Reload and try again." }, { status: 500, headers: NO_STORE });
  }
}
