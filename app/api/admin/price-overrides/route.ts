import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getAdminAuth } from "@/lib/admin-auth";
import { NO_STORE, portfolioErrorResponse, requestIdSchema } from "@/lib/services/portfolio/http";
import { createPriceOverride, listPriceOverrides, previewPriceOverride } from "@/lib/services/pricing/overrides.service";

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const fields = {
  propertyId: z.string().uuid(),
  jobId: z.string().uuid().nullable(),
  component: z.enum(["base", "pet", "laundry", "hot_tub_service", "hot_tub_drain", "job_total"]),
  amountCents: z.number().int().min(0).max(1_000_000),
  reason: z.string().trim().min(5).max(1000),
  effectiveFrom: day.nullable(),
};
const shape = (v: { jobId: string | null; component: string; effectiveFrom: string | null }) =>
  v.jobId ? v.effectiveFrom === null : v.component !== "job_total" && v.effectiveFrom !== null;
const bodySchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("preview"), ...fields, reason: fields.reason.optional() }).strict(),
  z.object({ action: z.literal("create"), ...fields, requestId: requestIdSchema }).strict(),
]).refine(shape, "A clean override has no effective date; a unit override needs one and cannot be a whole-job total.");

/** FR-A9.2: a unit's price overrides (history included) and its current price lines. */
export async function GET(request: NextRequest) {
  const auth = await getAdminAuth(request);
  if (!auth.isAdmin || !auth.actorId) return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: NO_STORE });
  const propertyId = request.nextUrl.searchParams.get("propertyId") ?? "";
  if (!z.string().uuid().safeParse(propertyId).success) return NextResponse.json({ error: "Invalid unit" }, { status: 400, headers: NO_STORE });
  try { return NextResponse.json(await listPriceOverrides(propertyId), { headers: NO_STORE }); }
  catch (error) { return portfolioErrorResponse(error, "GET /api/admin/price-overrides"); }
}

/** Preview line items and the final charge, then create (reason required). */
export async function POST(request: NextRequest) {
  const auth = await getAdminAuth(request);
  if (!auth.isAdmin || !auth.actorId) return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: NO_STORE });
  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: parsed.error.issues[0]?.message ?? "Check the override fields." }, { status: 400, headers: NO_STORE });
  const b = parsed.data;
  try {
    const input = { propertyId: b.propertyId, jobId: b.jobId, component: b.component, amountCents: b.amountCents, reason: b.reason ?? "", effectiveFrom: b.effectiveFrom };
    if (b.action === "preview") return NextResponse.json(await previewPriceOverride(input), { headers: NO_STORE });
    return NextResponse.json(await createPriceOverride({ supabaseUserId: auth.actorId }, input, b.requestId), { headers: NO_STORE });
  } catch (error) { return portfolioErrorResponse(error, "POST /api/admin/price-overrides"); }
}
