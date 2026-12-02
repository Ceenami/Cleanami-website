import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getAdminAuth } from "@/lib/admin-auth";
import { archivePreview, archiveUnit } from "@/lib/services/portfolio/archive.service";
import { NO_STORE, portfolioErrorResponse, requestIdSchema } from "@/lib/services/portfolio/http";

type Context = { params: Promise<{ id: string }> };

/** AC-18: read-only preview so the admin sees the counts before confirming. */
export async function GET(request: NextRequest, { params }: Context) {
  const auth = await getAdminAuth(request);
  if (!auth.isAdmin) return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: NO_STORE });
  const { id } = await params;
  if (!z.string().uuid().safeParse(id).success) return NextResponse.json({ error: "Invalid unit" }, { status: 400, headers: NO_STORE });
  try { return NextResponse.json(await archivePreview(id), { headers: NO_STORE }); }
  catch (error) { return portfolioErrorResponse(error, "GET /api/admin/portfolio/units/[id]/archive"); }
}

/** FR-A2.13. Returns the jobs it canceled and the ones left for an admin decision. */
export async function POST(request: NextRequest, { params }: Context) {
  const auth = await getAdminAuth(request);
  if (!auth.isAdmin || !auth.actorId) return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: NO_STORE });
  const { id } = await params;
  const input = z.object({ reason: z.string().trim().min(5).max(1000), requestId: requestIdSchema }).strict().safeParse(await request.json().catch(() => null));
  if (!z.string().uuid().safeParse(id).success || !input.success) return NextResponse.json({ error: "Give a reason for archiving." }, { status: 400, headers: NO_STORE });
  try {
    return NextResponse.json(await archiveUnit(id, auth.actorId, input.data.reason, input.data.requestId), { headers: NO_STORE });
  } catch (error) { return portfolioErrorResponse(error, "POST /api/admin/portfolio/units/[id]/archive"); }
}
