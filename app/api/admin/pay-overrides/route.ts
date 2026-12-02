import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getAdminAuth } from "@/lib/admin-auth";
import { NO_STORE, portfolioErrorResponse, requestIdSchema } from "@/lib/services/portfolio/http";
import { createPayOverride, listPayOverrides, previewPayOverride } from "@/lib/services/pricing/overrides.service";

const fields = {
  propertyId: z.string().uuid(),
  jobId: z.string().uuid().nullable(),
  cleanerId: z.string().uuid().nullable(),
  amountCents: z.number().int().min(100).max(100_000),
  reason: z.string().trim().min(5).max(1000),
};
const bodySchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("preview"), ...fields, reason: fields.reason.optional() }).strict(),
  z.object({ action: z.literal("create"), ...fields, requestId: requestIdSchema }).strict(),
]);

/** FR-A9.6: a unit's cleaner pay overrides (history included). */
export async function GET(request: NextRequest) {
  const auth = await getAdminAuth(request);
  if (!auth.isAdmin || !auth.actorId) return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: NO_STORE });
  const propertyId = request.nextUrl.searchParams.get("propertyId") ?? "";
  if (!z.string().uuid().safeParse(propertyId).success) return NextResponse.json({ error: "Invalid unit" }, { status: 400, headers: NO_STORE });
  try { return NextResponse.json({ overrides: await listPayOverrides(propertyId) }, { headers: NO_STORE }); }
  catch (error) { return portfolioErrorResponse(error, "GET /api/admin/pay-overrides"); }
}

/** Preview engine pay vs override, price, card fee and contribution; then create. */
export async function POST(request: NextRequest) {
  const auth = await getAdminAuth(request);
  if (!auth.isAdmin || !auth.actorId) return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: NO_STORE });
  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Check the pay override fields ($1.00 to $1,000.00, reason required)." }, { status: 400, headers: NO_STORE });
  const b = parsed.data;
  try {
    const input = { propertyId: b.propertyId, jobId: b.jobId, cleanerId: b.cleanerId, amountCents: b.amountCents, reason: b.reason ?? "" };
    if (b.action === "preview") return NextResponse.json(await previewPayOverride(input), { headers: NO_STORE });
    return NextResponse.json(await createPayOverride({ supabaseUserId: auth.actorId }, input, b.requestId), { headers: NO_STORE });
  } catch (error) { return portfolioErrorResponse(error, "POST /api/admin/pay-overrides"); }
}
