import { JobsPageClient } from "@/components/cleaner/JobsPageClient";
import { CleanerDayView } from "@/components/cleaner/CleanerDayView";
import { easternToday } from "@/lib/cleaner/availability-deadline";

const DATE = /^\d{4}-\d{2}-\d{2}$/;

export default async function CleanerJobsPage({
  searchParams,
}: {
  searchParams: Promise<{ view?: string; date?: string }>;
}) {
  const { view, date } = await searchParams;
  // 3B M4 (FR-A8.1): /cleaner/jobs?view=day&date=YYYY-MM-DD. Data loads client-side from the
  // cleaner-scoped API; nothing is prefetched into this page.
  if (view === "day") {
    const day = date && DATE.test(date) ? date : easternToday();
    return (
      <div className="space-y-4">
        <div>
          <h2 className="text-xl font-bold text-gray-900">Your Day</h2>
          <p className="text-sm text-gray-500">Units in order, with each job&apos;s own pay</p>
        </div>
        <CleanerDayView date={day} />
      </div>
    );
  }
  return (
    <div className="space-y-4">
      <div>
        <h2 className="text-xl font-bold text-gray-900">Your Jobs</h2>
        <p className="text-sm text-gray-500">Upcoming assignments</p>
      </div>
      <JobsPageClient />
    </div>
  );
}
