import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { customerAuthErrorStatus, getCustomerAuth } from "@/lib/customer-auth";
import { startFirstActivation } from "@/lib/services/portfolio/activation.service";
import { NO_STORE, portfolioErrorResponse } from "@/lib/services/portfolio/http";

type Context = { params: Promise<{ id: string }> };

/** FR-A2.9 step 1: frozen first-clean checkout for the account's first unit.
 * The form is built server-side from the stored unit; the client sends only the term. */
export async function POST(request: NextRequest, { params }: Context) {
  const auth = await getCustomerAuth();
  if (!auth.customerId) return NextResponse.json({ error: auth.error ?? "Unauthorized" }, { status: customerAuthErrorStatus(auth.error), headers: NO_STORE });
  const { id } = await params;
  const input = z.object({ subscriptionMonths: z.number().int().min(1).max(6) }).strict().safeParse(await request.json().catch(() => null));
  if (!z.string().uuid().safeParse(id).success || !input.success) return NextResponse.json({ error: "Choose a term." }, { status: 400, headers: NO_STORE });
  try {
    const r = await startFirstActivation(auth.customerId, id, input.data.subscriptionMonths);
    return NextResponse.json({ clientSecret: r.clientSecret, amountInCents: r.amountInCents, financePolicy: r.financePolicy,
      minimumCommitmentPolicy: r.minimumCommitmentPolicy, termEndPolicy: r.termEndPolicy }, { headers: NO_STORE });
  } catch (error) { return portfolioErrorResponse(error, "POST /api/customer/units/[id]/checkout"); }
}
