import { NextResponse } from "next/server";
import { customerAuthErrorStatus, getCustomerAuth } from "@/lib/customer-auth";
import { customerPortfolio } from "@/lib/services/portfolio/overview.service";
import { NO_STORE, portfolioErrorResponse } from "@/lib/services/portfolio/http";

/** FR-A2.4/A2.8: the signed-in customer's own units only (AF-01). */
export async function GET() {
  const auth = await getCustomerAuth();
  if (!auth.customerId) return NextResponse.json({ error: auth.error ?? "Unauthorized" }, { status: customerAuthErrorStatus(auth.error), headers: NO_STORE });
  try { return NextResponse.json(await customerPortfolio(auth.customerId), { headers: NO_STORE }); }
  catch (error) { return portfolioErrorResponse(error, "GET /api/customer/units"); }
}
