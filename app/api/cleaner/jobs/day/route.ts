import { NextRequest, NextResponse } from "next/server";
import { cleanerAuthErrorStatus, getCleanerAuth } from "@/lib/cleaner-auth";
import { getCleanerDayView, isDayParam } from "@/lib/queries/cleaner-day";

/**
 * PRD FR-A8.1 day view data for the signed-in cleaner only. Separate from `/api/cleaner/jobs` so the
 * list keeps its contract: the list never carries access details; this carries them only for the
 * cleaner's own working units on one day, through the job detail reader's rules.
 */
export async function GET(request: NextRequest) {
  const { cleanerId, error } = await getCleanerAuth();
  if (!cleanerId)
    return NextResponse.json({ error: error ?? "Unauthorized" }, { status: cleanerAuthErrorStatus(error) });
  const date = request.nextUrl.searchParams.get("date");
  if (!isDayParam(date)) return NextResponse.json({ error: "Choose a day (YYYY-MM-DD)." }, { status: 400 });
  try {
    return NextResponse.json(await getCleanerDayView(cleanerId, date), {
      headers: { "Cache-Control": "private, no-store" },
    });
  } catch (err) {
    console.error("[GET /api/cleaner/jobs/day]", err);
    return NextResponse.json({ error: "Failed to load the day" }, { status: 500 });
  }
}
