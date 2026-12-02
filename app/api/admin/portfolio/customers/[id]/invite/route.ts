import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getAdminAuth } from "@/lib/admin-auth";
import { inviteCustomer } from "@/lib/services/portfolio/accounts.service";
import { NO_STORE, portfolioErrorResponse, requestIdSchema } from "@/lib/services/portfolio/http";

type Context = { params: Promise<{ id: string }> };

/** FR-A2.2: draft → invited, or resend while invited. One email per request ID. */
export async function POST(request: NextRequest, { params }: Context) {
  const auth = await getAdminAuth(request);
  if (!auth.isAdmin || !auth.actorId) return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: NO_STORE });
  const { id } = await params;
  const input = z.object({ requestId: requestIdSchema }).strict().safeParse(await request.json().catch(() => null));
  if (!z.string().uuid().safeParse(id).success || !input.success) return NextResponse.json({ error: "Invalid request" }, { status: 400, headers: NO_STORE });
  try {
    return NextResponse.json(await inviteCustomer(id, auth.actorId, input.data.requestId), { headers: NO_STORE });
  } catch (error) { return portfolioErrorResponse(error, "POST /api/admin/portfolio/customers/[id]/invite"); }
}
