import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getAdminAuth } from "@/lib/admin-auth";
import { createDraftCustomer } from "@/lib/services/portfolio/accounts.service";
import { NO_STORE, portfolioErrorResponse, requestIdSchema } from "@/lib/services/portfolio/http";

/** FR-A2.1: admin creates a draft customer (no payment, property or booking). */
const body = z.object({
  name: z.string().trim().min(2).max(200),
  email: z.email().max(320),
  phone: z.string().trim().max(40).nullable().optional(),
  requestId: requestIdSchema,
}).strict();

export async function POST(request: NextRequest) {
  const auth = await getAdminAuth(request);
  if (!auth.isAdmin || !auth.actorId) return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: NO_STORE });
  const input = body.safeParse(await request.json().catch(() => null));
  if (!input.success) return NextResponse.json({ error: "Enter a name and a valid email." }, { status: 400, headers: NO_STORE });
  try {
    const result = await createDraftCustomer(input.data, auth.actorId, input.data.requestId);
    return NextResponse.json(result, { status: result.created ? 201 : 200, headers: NO_STORE });
  } catch (error) { return portfolioErrorResponse(error, "POST /api/admin/portfolio/customers"); }
}
