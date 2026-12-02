import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { customerAuthErrorStatus, getCustomerAuth } from "@/lib/customer-auth";
import { keepDiscrepancy, removalTerms, requestRemoval } from "@/lib/services/calendar/discrepancy.service";
import { NO_STORE, calendarErrorResponse, uuidSchema } from "@/lib/services/calendar/http";

type Context = { params: Promise<{ id: string }> };

/** What removing this clean would cost under the existing policy, before confirming. */
export async function GET(_request: NextRequest, { params }: Context) {
  const auth = await getCustomerAuth();
  if (!auth.customerId) return NextResponse.json({ error: auth.error ?? "Unauthorized" }, { status: customerAuthErrorStatus(auth.error), headers: NO_STORE });
  const { id } = await params;
  if (!uuidSchema.safeParse(id).success) return NextResponse.json({ error: "Review not found." }, { status: 404, headers: NO_STORE });
  try { return NextResponse.json(await removalTerms(id, { kind: "customer", customerId: auth.customerId }), { headers: NO_STORE }); }
  catch (error) { return calendarErrorResponse(error, "GET /api/customer/calendar/discrepancies/[id]"); }
}

/** FR-A5.5: Keep (resolves now, no money effect) or ask CleanNami to Remove. */
export async function POST(request: NextRequest, { params }: Context) {
  const auth = await getCustomerAuth();
  if (!auth.customerId) return NextResponse.json({ error: auth.error ?? "Unauthorized" }, { status: customerAuthErrorStatus(auth.error), headers: NO_STORE });
  const { id } = await params;
  const input = z.object({ action: z.enum(["keep", "remove"]), requestId: uuidSchema }).strict().safeParse(await request.json().catch(() => null));
  if (!uuidSchema.safeParse(id).success || !input.success) return NextResponse.json({ error: "Choose Keep or Remove." }, { status: 400, headers: NO_STORE });
  const actor = { kind: "customer" as const, customerId: auth.customerId };
  try {
    return NextResponse.json(input.data.action === "keep"
      ? await keepDiscrepancy(id, actor, input.data.requestId)
      : await requestRemoval(id, actor, input.data.requestId), { headers: NO_STORE });
  } catch (error) { return calendarErrorResponse(error, "POST /api/customer/calendar/discrepancies/[id]"); }
}
