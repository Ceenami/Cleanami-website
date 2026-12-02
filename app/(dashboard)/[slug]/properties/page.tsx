import { getPropertiesWithOwner } from '@/lib/queries/properties';
import { PropertiesPageClient } from '@/components/dashbboard/admin/properties/PropertiesPageClient';
import { PrefetchedInfinitePage } from '@/components/PrefetchedInfinitePage';
import { getCustomerAuth } from '@/lib/customer-auth';
import { redirect } from 'next/navigation';
import { PortfolioUnits } from '@/components/customer/PortfolioUnits';
import { CalendarReviewPanel } from '@/components/calendar/CalendarReviewPanel';

export default async function Page({
  params,
}: {
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await params;

  // This page is shared with /admin/properties — without this, the
  // server-side prefetch below has no customer filter and every property in
  // the system (address, owner name) gets embedded in the SSR payload for
  // /customer/properties, before the client's own scoped refetch corrects
  // what's actually rendered.
  let customerId: string | undefined;
  if (slug === 'customer') {
    const auth = await getCustomerAuth();
    if (!auth.customerId) {
      redirect(`/?portalBlocked=1&message=${encodeURIComponent(auth.error ?? 'Portal unavailable')}`);
    }
    customerId = auth.customerId;
  }

  return (
    <div className="space-y-6">
      {/* 3B M1: client-only, session-scoped (/api/customer/units); no SSR prefetch. */}
      {/* 3B M2: client-only, session-scoped (/api/customer/calendar/discrepancies). */}
      {slug === 'customer' && <CalendarReviewPanel scope="customer" />}
      {slug === 'customer' && <PortfolioUnits />}
      <PrefetchedInfinitePage
        queryKey={['properties', { search: '' }]}
        queryFn={() => getPropertiesWithOwner({ page: 1, limit: 10, query: '', customerId })}
      >
        <PropertiesPageClient />
      </PrefetchedInfinitePage>
    </div>
  );
}