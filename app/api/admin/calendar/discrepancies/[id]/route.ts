import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getAdminAuth } from "@/lib/admin-auth";
import { confirmRemoval, keepDiscrepancy, removalTerms, reopenDiscrepancy } from "@/lib/services/calendar/discrepancy.service";
import { rematchToFeedEvent } from "@/lib/services/calendar/reconcile.service";
import { NO_STORE, calendarErrorResponse, uuidSchema } from "@/lib/services/calendar/http";

type Context = { params: Promise<{ id: string }> };

const actionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("keep"), requestId: uuidSchema }).strict(),
  z.object({ action: z.literal("remove"), reason: z.string().trim().min(5).max(1000), requestId: uuidSchema }).strict(),
  z.object({ action: z.literal("rematch"), key: z.string().min(1).max(1000), reason: z.string().trim().min(5).max(1000), requestId: uuidSchema }).strict(),
  z.object({ action: z.literal("reopen"), reason: z.string().trim().min(5).max(1000), requestId: uuidSchema }).strict(),
]);

/** The fee the existing policy would apply to a removal (shown before confirming). */
export async function GET(request: NextRequest, { params }: Context) {
  const auth = await getAdminAuth(request);
  if (!auth.isAdmin || !auth.actorId) return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: NO_STORE });
  const { id } = await params;
  if (!uuidSchema.safeParse(id).success) return NextResponse.json({ error: "Invalid review" }, { status: 400, headers: NO_STORE });
  try { return NextResponse.json(await removalTerms(id, { kind: "admin", actorId: auth.actorId }), { headers: NO_STORE }); }
  catch (error) { return calendarErrorResponse(error, "GET /api/admin/calendar/discrepancies/[id]"); }
}

/** FR-A5.5 admin actions: keep (pin), confirm removal, re-match, reopen a request. */
export async function POST(request: NextRequest, { params }: Context) {
  const auth = await getAdminAuth(request);
  if (!auth.isAdmin || !auth.actorId) return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: NO_STORE });
  const { id } = await params;
  const input = actionSchema.safeParse(await request.json().catch(() => null));
  if (!uuidSchema.safeParse(id).success || !input.success) return NextResponse.json({ error: "Choose an action and give a reason." }, { status: 400, headers: NO_STORE });
  const a = input.data;
  try {
    if (a.action === "keep") return NextResponse.json(await keepDiscrepancy(id, { kind: "admin", actorId: auth.actorId }, a.requestId), { headers: NO_STORE });
    if (a.action === "remove") return NextResponse.json(await confirmRemoval(id, auth.actorId, a.reason, a.requestId), { headers: NO_STORE });
    if (a.action === "rematch") return NextResponse.json(await rematchToFeedEvent(id, auth.actorId, a.key, a.reason, a.requestId), { headers: NO_STORE });
    return NextResponse.json(await reopenDiscrepancy(id, auth.actorId, a.reason, a.requestId), { headers: NO_STORE });
  } catch (error) { return calendarErrorResponse(error, "POST /api/admin/calendar/discrepancies/[id]"); }
}
