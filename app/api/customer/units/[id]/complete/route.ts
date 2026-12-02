import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { customerAuthErrorStatus, getCustomerAuth } from "@/lib/customer-auth";
import { completeFirstActivation } from "@/lib/services/portfolio/activation.service";
import { NO_STORE, portfolioErrorResponse } from "@/lib/services/portfolio/http";

type Context = { params: Promise<{ id: string }> };

/** FR-A2.9 step 2: the public completion, bound to this unit and this account. */
export async function POST(request: NextRequest, { params }: Context) {
  const auth = await getCustomerAuth();
  if (!auth.customerId) return NextResponse.json({ error: auth.error ?? "Unauthorized" }, { status: customerAuthErrorStatus(auth.error), headers: NO_STORE });
  const { id } = await params;
  const input = z.object({ subscriptionMonths: z.number().int().min(1).max(6), paymentIntentId: z.string().regex(/^pi_[A-Za-z0-9_-]+$/) })
    .strict().safeParse(await request.json().catch(() => null));
  if (!z.string().uuid().safeParse(id).success || !input.success) return NextResponse.json({ error: "Invalid activation request." }, { status: 400, headers: NO_STORE });
  try {
    const result = await completeFirstActivation(auth.customerId, id, input.data.subscriptionMonths, input.data.paymentIntentId);
    return NextResponse.json({ success: true, subscriptionId: result.data?.subscription.id }, { headers: NO_STORE });
  } catch (error) { return portfolioErrorResponse(error, "POST /api/customer/units/[id]/complete"); }
}
