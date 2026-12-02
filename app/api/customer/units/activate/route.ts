import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { customerAuthErrorStatus, getCustomerAuth } from "@/lib/customer-auth";
import { activateLaterUnits } from "@/lib/services/portfolio/activation.service";
import { NO_STORE, portfolioErrorResponse, requestIdSchema } from "@/lib/services/portfolio/http";

/** FR-A2.10: later units, saved card, no payment now; one consent for the list. */
const body = z.object({
  units: z.array(z.object({ propertyId: z.string().uuid(), subscriptionMonths: z.number().int().min(1).max(6) }).strict()).min(1).max(50),
  accepted: z.literal(true),
  requestId: requestIdSchema,
}).strict();

export async function POST(request: NextRequest) {
  const auth = await getCustomerAuth();
  if (!auth.customerId) return NextResponse.json({ error: auth.error ?? "Unauthorized" }, { status: customerAuthErrorStatus(auth.error), headers: NO_STORE });
  const input = body.safeParse(await request.json().catch(() => null));
  if (!input.success) return NextResponse.json({ error: "Choose units, terms and accept the terms." }, { status: 400, headers: NO_STORE });
  try {
    const result = await activateLaterUnits(auth.customerId, input.data.units,
      { actor: `customer:${auth.customerId}`, accepted: true, requestId: input.data.requestId });
    return NextResponse.json(result, { headers: NO_STORE });
  } catch (error) { return portfolioErrorResponse(error, "POST /api/customer/units/activate"); }
}
