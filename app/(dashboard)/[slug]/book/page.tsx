import { redirect } from "next/navigation";
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { properties } from "@/db/schemas";
import { getCustomerAuth } from "@/lib/customer-auth";
import { priceRentalQuote } from "@/lib/services/pricing/rental-price.service";
import { OneOffCleanBooking } from "@/components/customer/OneOffCleanBooking";
import { toPublicResidentialQuote } from "@/lib/pricing/residential";
import { evaluateResidentialSale } from "@/lib/pricing/residential-sales";
import { isPromoCodesEnabled } from "@/lib/services/promo-code.service";

export default async function BookOneOffPage() {
  const { customerId, error } = await getCustomerAuth();
  if (!customerId) {
    redirect(
      `/?portalBlocked=1&message=${encodeURIComponent(error ?? "Portal unavailable")}`,
    );
  }

  const props = await db.query.properties.findMany({
    where: eq(properties.customerId, customerId),
  });

  // Priced one property at a time (sequential awaits): concurrent DB reads here
  // would risk the pooler-pipelining hang described in db/index.ts.
  const items = [];
  for (const p of props) {
    if (p.serviceType === "residential_one_time") {
      const residentialOptions =
        p.priceOverrideCents != null
          ? []
          : (["standard", "deep"] as const).flatMap((cleaningLevel) => {
              const result = evaluateResidentialSale({
                bedrooms: p.bedCount,
                bathrooms: Number(p.bathCount),
                sqft: p.sqFt,
                petsAllowed: p.petsAllowed,
                cleaningLevel,
                hotTub: "none",
                inUnitLaundryLoads: 0,
              });
              return result.ok ? [toPublicResidentialQuote(result.terms)] : [];
            });
      items.push({
        id: p.id,
        address: p.address,
        price: null,
        serviceType: p.serviceType,
        residentialOptions,
      });
      continue;
    }
    // The same price source `priceOneOffCents` charges from,
    // with this unit's live overrides, on the booking day.
    let price: number | null = null;
    if (p.bedCount != null && p.bathCount != null && p.laundryType != null) {
      const quote = await priceRentalQuote({ property: { ...p, bedCount: p.bedCount, bathCount: p.bathCount, laundryType: p.laundryType }, months: 1 });
      if (quote.resolved?.mode === "overrides") {
        price = quote.refusal || quote.resolved.amountCents === 0 ? null : quote.resolved.amountCents / 100;
      } else {
        const pd = quote.legacy ?? quote.engine;
        price = pd.pricingUnavailable || pd.isCustomQuote ? null : pd.totalPerClean;
      }
    }
    items.push({
      id: p.id,
      address: p.address,
      price,
      serviceType: p.serviceType,
      residentialOptions: [],
    });
  }

  const promoCodesEnabled = await isPromoCodesEnabled();

  return (
    <div className="mx-auto max-w-2xl p-4 sm:p-6 lg:p-8">
      <h1 className="text-2xl font-bold text-gray-900">Book a one-off clean</h1>
      <p className="mt-2 text-sm text-gray-600">
        A single, non-recurring clean for one of your properties. Charged up
        front to your card on file. No subscription commitment.
      </p>
      <div className="mt-6">
        <OneOffCleanBooking
          properties={items}
          promoCodesEnabled={promoCodesEnabled}
        />
      </div>
    </div>
  );
}
