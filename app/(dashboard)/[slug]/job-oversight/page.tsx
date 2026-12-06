import { redirect } from "next/navigation";
import { JobOversightPageClient } from "@/components/dashbboard/admin/job-oversight/JobOversightPageClient";
import { PrefetchedInfinitePage } from "@/components/PrefetchedInfinitePage";
import { getJobsWithDetails } from "@/lib/queries/jobs";
import { getSessionRole } from "@/lib/auth/server-roles";
import { getCustomerAuth } from "@/lib/customer-auth";
import { CustomerJobList } from "@/components/customer/CustomerJobList";
import { toCustomerJobListItem } from "@/lib/customer/job-list";
import { CalendarReviewPanel } from "@/components/calendar/CalendarReviewPanel";
import { SameBuildingPanel } from "@/components/dashbboard/admin/job-oversight/SameBuildingPanel";
import { CustomerPortfolioCalendar } from "@/components/customer/CustomerPortfolioCalendar";
import Link from "next/link";

export default async function Page({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { slug } = await params;
  const { view } = await searchParams;
  // This route is shared by /admin and /customer. Resolve role before the
  // server-side prefetch: the API scopes customer data, but this direct query
  // otherwise serialises every job into a customer's RSC payload.
  const userRole = await getSessionRole();
  const isAdmin = userRole === "admin" || userRole === "super_admin";
  const isCustomer = userRole === "user";

  if (!isAdmin && !isCustomer) redirect("/sign-in");

  let customerId: string | undefined;
  if (!isAdmin || slug === "customer") {
    const { customerId: resolvedCustomerId, error } = await getCustomerAuth();
    if (!resolvedCustomerId) {
      redirect(
        `/?portalBlocked=1&message=${encodeURIComponent(
          error ?? "Portal unavailable",
        )}`,
      );
    }
    customerId = resolvedCustomerId;
  }

  if (customerId) {
    // 3B M5 (FR-A6.3/A6.4): the calendar is client-only and reads the customer-scoped API;
    // the list keeps its scoped prefetch. Nothing else enters this payload.
    const calendar = view === "calendar";
    const tab = (active: boolean) => `whitespace-nowrap px-4 py-3 text-sm font-medium ${active ? "border-b-2 border-teal-500 text-teal-700" : "text-gray-600 hover:text-gray-800"}`;
    return (
      <div className="space-y-4">
        <nav aria-label="Schedule views" className="flex border-b border-gray-200">
          <Link href="?view=list" aria-current={!calendar ? "page" : undefined} className={tab(!calendar)}>List</Link>
          <Link href="?view=calendar" aria-current={calendar ? "page" : undefined} className={tab(calendar)}>Calendar</Link>
        </nav>
        {calendar ? <CustomerPortfolioCalendar /> : (
      <PrefetchedInfinitePage
        queryKey={["customer-job-list"]}
        queryFn={async () => {
          const result = await getJobsWithDetails({
            page: 1,
            limit: 10,
            customerId,
            sortByCheckIn: "desc",
          });
          return {
            data: result.data.map(toCustomerJobListItem),
            nextPage: result.nextPage,
          };
        }}
      >
        <CustomerJobList />
      </PrefetchedInfinitePage>
        )}
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* 3B M2: client-only, admin-guarded API; nothing added to the SSR payload. */}
      {isAdmin && <CalendarReviewPanel scope="admin" />}
      {/* 3B M4: same-building switch; client-only, admin-guarded API. */}
      {isAdmin && <SameBuildingPanel isSuperAdmin={userRole === "super_admin"} />}
      <PrefetchedInfinitePage
        queryKey={["job-oversight"]}
        queryFn={() => getJobsWithDetails({ page: 1, limit: 10, customerId, includeRestockCounts: true })}
      >
        <JobOversightPageClient isAdmin={isAdmin} />
      </PrefetchedInfinitePage>
    </div>
  );
}
