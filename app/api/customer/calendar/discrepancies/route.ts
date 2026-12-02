import { NextResponse } from "next/server";
import { customerAuthErrorStatus, getCustomerAuth } from "@/lib/customer-auth";
import { listDiscrepancies } from "@/lib/services/calendar/discrepancy.service";
import { NO_STORE, calendarErrorResponse } from "@/lib/services/calendar/http";

/** FR-A5.4 customer view: only the signed-in customer's units (RP-11). */
export async function GET() {
  const auth = await getCustomerAuth();
  if (!auth.customerId) return NextResponse.json({ error: auth.error ?? "Unauthorized" }, { status: customerAuthErrorStatus(auth.error), headers: NO_STORE });
  try { return NextResponse.json({ discrepancies: await listDiscrepancies({ customerId: auth.customerId }) }, { headers: NO_STORE }); }
  catch (error) { return calendarErrorResponse(error, "GET /api/customer/calendar/discrepancies"); }
}
