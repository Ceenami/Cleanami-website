import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getAdminAuth } from "@/lib/admin-auth";
import { setMultiPlatformListing } from "@/lib/services/calendar/feeds.service";
import { NO_STORE, calendarErrorResponse, uuidSchema } from "@/lib/services/calendar/http";

type Context = { params: Promise<{ id: string }> };

/** B-D9 / M2-Q1: a listing on two platforms creates a clean for every event. Audited. */
export async function POST(request: NextRequest, { params }: Context) {
  const auth = await getAdminAuth(request);
  if (!auth.isAdmin || !auth.actorId) return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: NO_STORE });
  const { id } = await params;
  const input = z.object({ enabled: z.boolean(), reason: z.string().trim().min(5).max(1000), requestId: uuidSchema }).strict()
    .safeParse(await request.json().catch(() => null));
  if (!uuidSchema.safeParse(id).success || !input.success) return NextResponse.json({ error: "Give a reason for the change." }, { status: 400, headers: NO_STORE });
  try {
    return NextResponse.json(await setMultiPlatformListing(id, input.data.enabled, auth.actorId, input.data.reason, input.data.requestId), { headers: NO_STORE });
  } catch (error) { return calendarErrorResponse(error, "POST /api/admin/calendar/units/[id]/multi-platform"); }
}
