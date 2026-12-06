import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getJobsForCalendar } from "@/lib/queries/jobs";
import { getAdminAuth } from "@/lib/admin-auth";
import { isCalendarStatusGroup } from "@/lib/jobs/calendar-status";

const uuid = z.string().uuid();

export async function GET(request: NextRequest) {
  try {
    const { isAdmin, error: authError } = await getAdminAuth(request);
    if (!isAdmin) {
      return NextResponse.json(
        { error: authError ?? "Unauthorized" },
        { status: 401 }
      );
    }

    const searchParams = request.nextUrl.searchParams;
    const startDate = searchParams.get("startDate")
      ? new Date(searchParams.get("startDate")!)
      : new Date();
    const endDate = searchParams.get("endDate")
      ? new Date(searchParams.get("endDate")!)
      : new Date(new Date().getTime() + 30 * 24 * 60 * 60 * 1000);

    // 3B M5 (FR-A6.2): optional filters, validated before they reach the query.
    const customerId = searchParams.get("customerId") || undefined;
    const propertyId = searchParams.get("propertyId") || undefined;
    const building = searchParams.get("building") || undefined;
    const status = searchParams.get("status") || undefined;
    if ((customerId && !uuid.safeParse(customerId).success) || (propertyId && !uuid.safeParse(propertyId).success)
      || (building && building.length > 120) || (status && !isCalendarStatusGroup(status))
      || Number.isNaN(startDate.getTime()) || Number.isNaN(endDate.getTime())) {
      return NextResponse.json({ error: "Invalid calendar filter" }, { status: 400 });
    }

    const jobsByDate = await getJobsForCalendar({
      startDate, endDate, customerId, propertyId, building,
      status: status && isCalendarStatusGroup(status) ? status : undefined,
    });
    return NextResponse.json(jobsByDate);
  } catch (error) {
    console.error("Error fetching calendar jobs:", error);
    return NextResponse.json(
      { error: "Failed to fetch calendar jobs" },
      { status: 500 }
    );
  }
}

export type GetJobsForCalendarResponse = Awaited<ReturnType<typeof getJobsForCalendar>>;
