import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { feedStatus } from "@/lib/services/calendar/feeds.service";
import { applyFeedChange } from "@/lib/services/calendar/reconcile.service";
import { NO_STORE, calendarErrorResponse, unitActor, uuidSchema } from "@/lib/services/calendar/http";

type Context = { params: Promise<{ id: string }> };

/** The unit's calendar: source, last successful sync and Sync Error (N-B5). Admin or owner. */
export async function GET(request: NextRequest, { params }: Context) {
  const { id } = await params;
  const actor = await unitActor(request, id);
  if (actor instanceof NextResponse) return actor;
  try {
    const status = await feedStatus(id);
    return NextResponse.json({ ...status, canSetMultiPlatform: actor.kind === "admin" }, { headers: NO_STORE });
  } catch (error) { return calendarErrorResponse(error, "GET /api/calendar/units/[id]/feed"); }
}

const applySchema = z.object({
  url: z.string().trim().min(8).max(2000),
  token: z.string().regex(/^[0-9a-f]{64}$/),
  requestId: uuidSchema,
  duplicateReason: z.string().trim().max(1000).optional(),
}).strict();

/** FR-A5.1 / §8.4.9: apply exactly the change the preview showed (token). */
export async function POST(request: NextRequest, { params }: Context) {
  const { id } = await params;
  const actor = await unitActor(request, id);
  if (actor instanceof NextResponse) return actor;
  const input = applySchema.safeParse(await request.json().catch(() => null));
  if (!input.success) return NextResponse.json({ error: "Preview the calendar again before confirming." }, { status: 400, headers: NO_STORE });
  try {
    const result = await applyFeedChange({ propertyId: id, ...input.data, actor });
    return NextResponse.json(result, { headers: NO_STORE });
  } catch (error) { return calendarErrorResponse(error, "POST /api/calendar/units/[id]/feed"); }
}
