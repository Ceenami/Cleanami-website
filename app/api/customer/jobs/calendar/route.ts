import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { customerAuthErrorStatus, getCustomerAuth } from "@/lib/customer-auth";
import { customerPortfolioCalendar } from "@/lib/services/portfolio/calendar.service";
import { calendarRange, isCalendarStatusGroup } from "@/lib/jobs/calendar-status";
import { NO_STORE } from "@/lib/services/portfolio/http";

/**
 * FR-A6.1: the signed-in customer's portfolio calendar, ≤ 62 Eastern days.
 * The customer comes only from the session; unit/building/status only narrow it.
 */
const uuid = z.string().uuid();

export async function GET(request: NextRequest) {
  const auth = await getCustomerAuth();
  if (!auth.customerId) return NextResponse.json({ error: auth.error ?? "Unauthorized" }, { status: customerAuthErrorStatus(auth.error), headers: NO_STORE });
  const q = request.nextUrl.searchParams;
  const range = calendarRange(q.get("from"), q.get("to"));
  if (!range.ok) return NextResponse.json({ error: range.error }, { status: 400, headers: NO_STORE });
  const unit = q.get("unit"), building = q.get("building"), status = q.get("status");
  if (unit && !uuid.safeParse(unit).success) return NextResponse.json({ error: "Unknown unit." }, { status: 400, headers: NO_STORE });
  if (building && building.length > 120) return NextResponse.json({ error: "Unknown building." }, { status: 400, headers: NO_STORE });
  if (status && !isCalendarStatusGroup(status)) return NextResponse.json({ error: "Unknown status." }, { status: 400, headers: NO_STORE });
  try {
    const data = await customerPortfolioCalendar({ customerId: auth.customerId, from: range.from, to: range.to,
      unitId: unit ?? undefined, building: building ?? undefined, status: status && isCalendarStatusGroup(status) ? status : undefined });
    return NextResponse.json(data, { headers: NO_STORE });
  } catch (error) {
    console.error("[GET /api/customer/jobs/calendar]", error);
    return NextResponse.json({ error: "Could not load your calendar. Refresh to try again." }, { status: 500, headers: NO_STORE });
  }
}
