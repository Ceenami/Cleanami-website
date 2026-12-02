import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { previewFeedChange } from "@/lib/services/calendar/reconcile.service";
import { NO_STORE, calendarErrorResponse, unitActor } from "@/lib/services/calendar/http";

type Context = { params: Promise<{ id: string }> };

/**
 * §8.4.9: validates the calendar and shows what attaching or replacing it would do
 * (source, events, cleans to create, blocks skipped, cancelled ignored, and the
 * reconciliation of upcoming cleans). Read-only; returns the token to confirm with.
 */
export async function POST(request: NextRequest, { params }: Context) {
  const { id } = await params;
  const actor = await unitActor(request, id);
  if (actor instanceof NextResponse) return actor;
  const input = z.object({ url: z.string().trim().min(8).max(2000) }).strict().safeParse(await request.json().catch(() => null));
  if (!input.success) return NextResponse.json({ error: "Enter the calendar's https:// link." }, { status: 400, headers: NO_STORE });
  try {
    const preview = await previewFeedChange(id, input.data.url);
    // Customers learn only that the link is taken, not which unit or owner has it.
    return NextResponse.json(actor.kind === "admin" ? preview : { ...preview, duplicateOf: preview.duplicateOf ? "another unit" : null }, { headers: NO_STORE });
  } catch (error) { return calendarErrorResponse(error, "POST /api/calendar/units/[id]/feed/preview"); }
}
