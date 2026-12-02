import { NextRequest, NextResponse } from "next/server";
import { getAdminAuth } from "@/lib/admin-auth";
import { listDiscrepancies } from "@/lib/services/calendar/discrepancy.service";
import { NO_STORE, calendarErrorResponse } from "@/lib/services/calendar/http";

/** FR-A5.4 admin queue: unresolved reviews first, then the last 14 days of resolutions. */
export async function GET(request: NextRequest) {
  const auth = await getAdminAuth(request);
  if (!auth.isAdmin) return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: NO_STORE });
  try { return NextResponse.json({ discrepancies: await listDiscrepancies({ admin: true }) }, { headers: NO_STORE }); }
  catch (error) { return calendarErrorResponse(error, "GET /api/admin/calendar/discrepancies"); }
}
