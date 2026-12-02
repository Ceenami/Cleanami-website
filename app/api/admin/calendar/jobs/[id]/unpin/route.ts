import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getAdminAuth } from "@/lib/admin-auth";
import { unpinJob } from "@/lib/services/calendar/discrepancy.service";
import { NO_STORE, calendarErrorResponse, uuidSchema } from "@/lib/services/calendar/http";

type Context = { params: Promise<{ id: string }> };

/** FR-A5.6: unpinning a kept clean is an audited admin action. */
export async function POST(request: NextRequest, { params }: Context) {
  const auth = await getAdminAuth(request);
  if (!auth.isAdmin || !auth.actorId) return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: NO_STORE });
  const { id } = await params;
  const input = z.object({ reason: z.string().trim().min(5).max(1000), requestId: uuidSchema }).strict().safeParse(await request.json().catch(() => null));
  if (!uuidSchema.safeParse(id).success || !input.success) return NextResponse.json({ error: "Give a reason for unpinning." }, { status: 400, headers: NO_STORE });
  try { return NextResponse.json(await unpinJob(id, auth.actorId, input.data.reason, input.data.requestId), { headers: NO_STORE }); }
  catch (error) { return calendarErrorResponse(error, "POST /api/admin/calendar/jobs/[id]/unpin"); }
}
