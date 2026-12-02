import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getAdminAuth } from "@/lib/admin-auth";
import { NO_STORE, portfolioErrorResponse, requestIdSchema } from "@/lib/services/portfolio/http";
import { acceptCutover, cutoverReview } from "@/lib/services/pricing/overrides.service";

const bodySchema = z.object({
  action: z.literal("accept"),
  propertyId: z.string().uuid(),
  baseCents: z.number().int().min(0).max(1_000_000),
  effectiveFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  clientConfirmation: z.string().trim().min(5).max(500),
  reason: z.string().trim().min(5).max(1000),
  requestId: requestIdSchema,
}).strict();

/** FR-A9.5 review: units on the old all-in custom price; old vs new per clean. Read-only. */
export async function GET(request: NextRequest) {
  const auth = await getAdminAuth(request);
  if (!auth.isAdmin || !auth.actorId) return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: NO_STORE });
  try { return NextResponse.json({ units: await cutoverReview(), superAdmin: auth.userRole === "super_admin" }, { headers: NO_STORE }); }
  catch (error) { return portfolioErrorResponse(error, "GET /api/admin/overrides/cutover"); }
}

/** Accept/adjust: Super Admin + the client's written confirmation (both enforced in SQL). */
export async function POST(request: NextRequest) {
  const auth = await getAdminAuth(request);
  if (!auth.isAdmin || !auth.actorId) return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: NO_STORE });
  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Give the new base price, an effective date, the client's written confirmation reference and a reason." }, { status: 400, headers: NO_STORE });
  const { propertyId, baseCents, effectiveFrom, clientConfirmation, reason, requestId } = parsed.data;
  try {
    return NextResponse.json(await acceptCutover({ supabaseUserId: auth.actorId },
      { propertyId, baseCents, effectiveFrom, clientConfirmation, reason }, requestId), { headers: NO_STORE });
  }
  catch (error) { return portfolioErrorResponse(error, "POST /api/admin/overrides/cutover"); }
}
