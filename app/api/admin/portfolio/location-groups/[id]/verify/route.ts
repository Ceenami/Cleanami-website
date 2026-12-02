import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getAdminAuth } from "@/lib/admin-auth";
import { verifyLocationGroup } from "@/lib/services/portfolio/units.service";
import { NO_STORE, portfolioErrorResponse, requestIdSchema } from "@/lib/services/portfolio/http";

type Context = { params: Promise<{ id: string }> };

/** FR-A2.5: verification is a separate, audited admin step (used by M4 dispatch). */
export async function POST(request: NextRequest, { params }: Context) {
  const auth = await getAdminAuth(request);
  if (!auth.isAdmin || !auth.actorId) return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: NO_STORE });
  const { id } = await params;
  const input = z.object({ reason: z.string().trim().min(5).max(500), requestId: requestIdSchema }).strict().safeParse(await request.json().catch(() => null));
  if (!z.string().uuid().safeParse(id).success || !input.success) return NextResponse.json({ error: "Say how the building was verified." }, { status: 400, headers: NO_STORE });
  try {
    return NextResponse.json(await verifyLocationGroup(id, auth.actorId, input.data.reason, input.data.requestId), { headers: NO_STORE });
  } catch (error) { return portfolioErrorResponse(error, "POST /api/admin/portfolio/location-groups/[id]/verify"); }
}
