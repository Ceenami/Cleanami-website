import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getAdminAuth } from "@/lib/admin-auth";
import { NO_STORE, portfolioErrorResponse, requestIdSchema } from "@/lib/services/portfolio/http";
import { revokePriceOverride } from "@/lib/services/pricing/overrides.service";

type Context = { params: Promise<{ id: string }> };
const bodySchema = z.object({ action: z.literal("revoke"), reason: z.string().trim().min(5).max(1000), requestId: requestIdSchema }).strict();

/** FR-A9.7: a single, audited revoke (history is append-only in SQL). */
export async function POST(request: NextRequest, { params }: Context) {
  const auth = await getAdminAuth(request);
  if (!auth.isAdmin || !auth.actorId) return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: NO_STORE });
  const { id } = await params;
  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!z.string().uuid().safeParse(id).success || !parsed.success) return NextResponse.json({ error: "Give a reason to revoke." }, { status: 400, headers: NO_STORE });
  try { return NextResponse.json(await revokePriceOverride({ supabaseUserId: auth.actorId }, id, parsed.data.reason, parsed.data.requestId), { headers: NO_STORE }); }
  catch (error) { return portfolioErrorResponse(error, "POST /api/admin/price-overrides/[id]"); }
}
