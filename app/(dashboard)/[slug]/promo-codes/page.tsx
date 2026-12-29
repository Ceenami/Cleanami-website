import { notFound } from "next/navigation";
import { getAdminAuth } from "@/lib/admin-auth";
import {
  isPromoCodesEnabled,
  listPromoCodes,
} from "@/lib/services/promo-code.service";
import { PromoCodesClientPage } from "@/components/dashbboard/admin/promo-codes/PromoCodesClientPage";

export default async function AdminPromoCodesPage({
  params,
}: {
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await params;
  const { isAdmin } = await getAdminAuth();
  if (slug !== "admin" || !isAdmin) notFound();

  const codes = await listPromoCodes();
  const promoCodesEnabled = await isPromoCodesEnabled();

  return (
    <div className="p-4 sm:p-6 lg:p-8 space-y-8">
      <div className="border-b pb-6">
        <h1 className="text-3xl font-bold tracking-tight text-gray-900">
          Promo Codes
        </h1>
        <p className="mt-2 text-sm text-gray-600">
          Codes customers can enter at checkout. Codes apply to residential
          cleans, one-off cleans, and vacation-rental first or upcoming cleans
          (never recurring charges automatically). For vacation-rental signups,
          the code is applied after the subscription-term discount and the
          global first-clean discount.
        </p>
      </div>

      <PromoCodesClientPage
        promoCodesEnabled={promoCodesEnabled}
        codes={codes.map((code) => ({
          ...code,
          startsAt: code.startsAt?.toISOString() ?? null,
          expiresAt: code.expiresAt?.toISOString() ?? null,
          createdAt: code.createdAt.toISOString(),
        }))}
      />
    </div>
  );
}
