"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { trackPaidBooking } from "@/lib/analytics";
import {
  earliestBookableDateFromKeys,
  getBookableWindowsFromKeys,
  RESIDENTIAL_NO_WINDOW_MESSAGE,
} from "@/lib/scheduling/residential-notice";
import { getArrivalWindow } from "@/lib/scheduling/arrival-windows";
import { ConditionReviewFields } from "@/components/customers/cta-booking-button/residential/ConditionReviewFields";
import { ResidentialLevelChoice } from "@/components/customers/cta-booking-button/residential/ResidentialLevelChoice";
import type { ResidentialAddonSelection } from "@/components/customers/cta-booking-button/residential/ResidentialAddons";
import type {
  ResidentialCleaningLevel,
  toPublicResidentialQuote,
} from "@/lib/pricing/residential";
import {
  SERVICE_TYPE_LABELS,
  getJobDisplay,
  type ServiceType,
} from "@/lib/constants/service-type";
import type { ResidentialPurpose } from "@/lib/constants/residential-purpose";

type PropertyItem = {
  id: string;
  address: string | null;
  price: number | null;
  serviceType: string;
  residentialOptions: ReturnType<typeof toPublicResidentialQuote>[];
};

function minDate(): string {
  // Two days out (matches the server buffer for a rental), formatted yyyy-mm-dd.
  const d = new Date();
  d.setDate(d.getDate() + 2);
  return d.toISOString().slice(0, 10);
}

const serviceTypeLabel = (value: string) =>
  SERVICE_TYPE_LABELS[value as ServiceType] ?? "";

export function OneOffCleanBooking({
  properties,
  promoCodesEnabled = true,
}: {
  properties: PropertyItem[];
  promoCodesEnabled?: boolean;
}) {
  const router = useRouter();
  const [propertyId, setPropertyId] = useState(properties[0]?.id ?? "");
  const [date, setDate] = useState("");
  const [arrivalWindow, setArrivalWindow] = useState("");
  const [cleaningLevel, setCleaningLevel] = useState<
    ResidentialCleaningLevel | undefined
  >();
  const promoSequence = useRef(0);
  const [purpose, setPurpose] = useState<ResidentialPurpose>();
  const [condition, setCondition] = useState<{ unusualConditions: boolean; conditionDescription?: string }>({ unusualConditions: false });
  const [addons, setAddons] = useState<ResidentialAddonSelection>({
    hotTub: "none",
    inUnitLaundryLoads: 0,
  });
  const [scopeQuote, setScopeQuote] = useState<{
    key: string;
    quote: ReturnType<typeof toPublicResidentialQuote> | null;
  }>();
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmed, setConfirmed] = useState<{
    amountCents: number;
    promoCode?: string;
    serviceLabel: string;
  } | null>(null);

  const [promoInput, setPromoInput] = useState("");
  const [promoChecking, setPromoChecking] = useState(false);
  const [promoError, setPromoError] = useState<string | null>(null);
  const [promo, setPromo] = useState<{
    code: string;
    discountCents: number;
    finalAmountCents: number;
    capped: boolean;
  } | null>(null);

  const selected = useMemo(
    () => properties.find((p) => p.id === propertyId) ?? null,
    [properties, propertyId],
  );
  // A home and a rental are scheduled by different rules, and this is the only
  // place the portal needs to know that. The public residential wizard uses
  // these same three helpers, so the two flows cannot drift apart again.
  const isResidential = selected?.serviceType === "residential_one_time";
  const initialResidentialQuote = selected?.residentialOptions.find(
    (q) => q.cleaningLevel === cleaningLevel,
  );
  const scopeKey = JSON.stringify([
    propertyId,
    cleaningLevel,
    addons.hotTub,
    addons.inUnitLaundryLoads,
    purpose,
  ]);
  const residentialQuote =
    initialResidentialQuote?.ruleVersion === "residential-v2"
      ? scopeQuote?.key === scopeKey
        ? scopeQuote.quote
        : null
      : initialResidentialQuote;
  useEffect(() => {
    if (
      initialResidentialQuote?.ruleVersion !== "residential-v2" ||
      !cleaningLevel
    )
      return;
    let superseded = false;
    const key = scopeKey;
    promoSequence.current++;
    setPromo(null);
    setPromoChecking(false);
    void fetch("/api/customer/one-off/quote", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        propertyId,
        cleaningLevel,
        ...(purpose ? { purpose } : {}),
        pricingVersion: "residential-v2",
        ...addons,
      }),
    })
      .then(async (r) => {
        const body = await r.json();
        if (!r.ok) throw new Error("Quote service unavailable");
        if (!body.refused && (
          body.ruleVersion !== "residential-v2" ||
          !Number.isSafeInteger(body.amountCents) || body.amountCents <= 0 ||
          typeof body.inputIdentity !== "string" || !body.inputIdentity ||
          !Array.isArray(body.arrivalWindowKeys) || !body.arrivalWindowKeys.length ||
          body.arrivalWindowKeys.some((key: string) => !getArrivalWindow(key))
        )) throw new Error("Invalid quote response");
        return body;
      })
      .then((q) => {
        if (!superseded) {
          setScopeQuote({ key, quote: q.refused ? null : q });
          setError(q.refused ? q.message : null);
        }
      })
      .catch(() => {
        if (!superseded) {
          setScopeQuote({ key, quote: null });
          setError("Could not update your quote.");
        }
      });
    return () => {
      superseded = true;
    };
  }, [
    scopeKey,
    initialResidentialQuote?.ruleVersion,
    propertyId,
    cleaningLevel,
    purpose,
    addons,
  ]);
  const arrivalWindowKeys = residentialQuote?.arrivalWindowKeys;

  const windowsThatFitTheDay = useMemo(
    () =>
      isResidential && arrivalWindowKeys
        ? arrivalWindowKeys.flatMap((key) => {
            const w = getArrivalWindow(key);
            return w ? [w] : [];
          })
        : [],
    [isResidential, arrivalWindowKeys],
  );

  const bookableWindows = useMemo(
    () =>
      isResidential && arrivalWindowKeys && date
        ? getBookableWindowsFromKeys(date, arrivalWindowKeys)
        : [],
    [isResidential, arrivalWindowKeys, date],
  );

  const earliest = useMemo(() => {
    if (isResidential && arrivalWindowKeys) {
      return earliestBookableDateFromKeys(arrivalWindowKeys) ?? minDate();
    }
    return minDate();
  }, [isResidential, arrivalWindowKeys]);

  // A window chosen for one date can stop being offered on another — the
  // 48-hour rule is per window, not per day — so drop a selection that is no
  // longer on the list rather than submitting one the server will refuse.
  useEffect(() => {
    if (!isResidential) {
      if (arrivalWindow) setArrivalWindow("");
      return;
    }
    if (
      arrivalWindow &&
      !bookableWindows.some((w) => w.key === arrivalWindow)
    ) {
      setArrivalWindow("");
    }
  }, [isResidential, bookableWindows, arrivalWindow]);

  /**
   * Parses a response that is *supposed* to be JSON, and explains it when it
   * isn't. A bare `res.json()` on an error page throws `Unexpected token '<'`,
   * which tells the customer nothing and hides the status that would — a
   * gateway timeout returns an HTML 504, not JSON.
   */
  async function readJson(res: Response, fallback: string) {
    const text = await res.text();
    try {
      return JSON.parse(text);
    } catch {
      throw new Error(
        res.status === 502 || res.status === 504
          ? "The server took too long to respond. We could not confirm the outcome. Check your upcoming cleans or contact CleanNami before making another payment."
          : `${fallback} (server error ${res.status})`,
      );
    }
  }

  if (properties.length === 0) {
    return (
      <div className="rounded-xl border border-gray-200 bg-white p-6 text-sm text-gray-600">
        You don&apos;t have any properties yet. Add a property first to book a
        clean.
      </div>
    );
  }

  if (confirmed) {
    return (
      <div className="rounded-xl border border-green-200 bg-green-50 p-6 text-center">
        <h2 className="text-lg font-semibold text-green-800">
          {confirmed.serviceLabel} booked
        </h2>
        <p className="mt-1 text-sm text-green-700">
          We charged ${(confirmed.amountCents / 100).toFixed(2)}
          {confirmed.promoCode ? ` (${confirmed.promoCode} applied)` : ""} and
          are assigning a cleaner. You&apos;ll see it in your upcoming cleans.
        </p>
        <button
          type="button"
          onClick={() => {
            setConfirmed(null);
            setDate("");
            setArrivalWindow("");
            setCleaningLevel(undefined);
          }}
          className="mt-4 rounded-lg bg-teal-600 px-4 py-2 text-sm font-semibold text-white hover:bg-teal-700"
        >
          Book another
        </button>
      </div>
    );
  }

  // A home cannot be booked without a window; a rental has none to choose.
  const canSubmit = Boolean(
    propertyId &&
    date &&
    !submitting &&
    !promoChecking &&
    (!isResidential || (arrivalWindow && residentialQuote && (!condition.unusualConditions || condition.conditionDescription?.trim()))),
  );
  // What the button will actually charge.
  const chargeDollars =
    promo != null
      ? promo.finalAmountCents / 100
      : isResidential
        ? residentialQuote
          ? residentialQuote.amountCents / 100
          : null
        : (selected?.price ?? null);
  const undiscountedDollars = isResidential
    ? residentialQuote
      ? residentialQuote.amountCents / 100
      : null
    : (selected?.price ?? null);

  async function applyPromo() {
    const code = promoInput.trim();
    if (!code || !propertyId) return;
    if (isResidential && !residentialQuote) return;
    const sequence = ++promoSequence.current;

    setPromoChecking(true);
    setPromoError(null);
    try {
      const res = await fetch("/api/customer/one-off/preview-promo", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          propertyId,
          code,
          ...(isResidential
            ? {
                cleaningLevel,
                ...(purpose ? { purpose } : {}),
                pricingVersion: residentialQuote?.ruleVersion,
                ...addons,
              }
            : {}),
        }),
      });
      const data = await readJson(res, "Could not check that promo code.");
      if (sequence !== promoSequence.current) return;
      if (!res.ok || !data.valid) {
        setPromo(null);
        throw new Error(data.message ?? "That promo code is not valid.");
      }
      setPromo({
        code: data.code,
        discountCents: data.discountCents,
        finalAmountCents: data.finalAmountCents,
        capped: data.capped,
      });
      setPromoInput("");
    } catch (e) {
      if (sequence !== promoSequence.current) return;
      setPromoError(
        e instanceof Error ? e.message : "That promo code is not valid.",
      );
    } finally {
      if (sequence === promoSequence.current) setPromoChecking(false);
    }
  }

  function clearPromo() {
    promoSequence.current++;
    setPromoChecking(false);
    setPromo(null);
    setPromoError(null);
    setPromoInput("");
  }

  async function submit() {
    if (!canSubmit) return;
    setSubmitting(true);
    setError(null);
    try {
      const res = await fetch("/api/customer/one-off", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          propertyId,
          date,
          ...(isResidential && arrivalWindow ? { arrivalWindow, ...condition } : {}),
          ...(isResidential
            ? {
                cleaningLevel,
                ...(purpose ? { purpose } : {}),
                quoteIdentity: residentialQuote?.inputIdentity,
                pricingVersion: residentialQuote?.ruleVersion,
                ...addons,
              }
            : {}),
          ...(promo ? { promoCode: promo.code } : {}),
        }),
      });
      const data = await readJson(res, "Could not book the clean.");
      if (!res.ok || data.success !== true) throw new Error(data.error ?? "Could not book the clean.");
      trackPaidBooking(data.tracking);
      setConfirmed({
        amountCents: data.amountCents,
        promoCode: data.promoCode,
        serviceLabel: isResidential
          ? getJobDisplay({ serviceType: "residential_one_time", cleaningLevel, purpose }).label
          : "Vacation Rental Turnover",
      });
      clearPromo();
      router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not book the clean.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="dashboard-form min-w-0 space-y-5 rounded-xl border border-gray-200 bg-white p-4 sm:p-6">
      <div>
        <label className="block text-sm font-medium text-gray-700">
          Property
        </label>
        <select
          value={propertyId}
          onChange={(e) => {
            setPropertyId(e.target.value);
            // The next property may be scheduled by different rules, so a date
            // and window chosen for the previous one cannot carry over.
            setDate("");
            setArrivalWindow("");
            setCleaningLevel(undefined);
            setPurpose(undefined);
            setAddons({ hotTub: "none", inUnitLaundryLoads: 0 });
            setCondition({ unusualConditions: false });
            // The quote was priced against the previous property.
            clearPromo();
          }}
          className="mt-1 block w-full rounded-md border border-gray-300 px-3 py-2 text-sm text-gray-800 focus:border-teal-500 focus:outline-none focus:ring-teal-500"
        >
          {properties.map((p) => (
            <option key={p.id} value={p.id}>
              {p.address ?? "Property"}
              {serviceTypeLabel(p.serviceType)
                ? ` — ${serviceTypeLabel(p.serviceType)}`
                : ""}
            </option>
          ))}
        </select>
      </div>

      {isResidential && (
        <ResidentialLevelChoice
          value={cleaningLevel}
          purpose={purpose}
          pricingVersion={
            initialResidentialQuote?.ruleVersion ??
            selected?.residentialOptions[0]?.ruleVersion
          }
          disabled={submitting}
          onChange={(level, selection) => {
            setCleaningLevel(level);
            setPurpose(selection);
            setArrivalWindow("");
            setError(null);
            clearPromo();
          }}
        />
      )}

      {isResidential && <ConditionReviewFields selected={condition.unusualConditions} description={condition.conditionDescription} onChange={setCondition} disabled={submitting} />}

      {/* A home big enough to need more time than any window allows cannot be
          scheduled online at all, and the refusal is the client's own wording —
          the same one the public wizard shows. Do not invent a second. */}
      {isResidential &&
      cleaningLevel &&
      windowsThatFitTheDay.length === 0 &&
      initialResidentialQuote?.ruleVersion !== "residential-v2" ? (
        <div className="rounded-lg border border-yellow-200 bg-yellow-50 p-4 text-sm text-yellow-800">
          {RESIDENTIAL_NO_WINDOW_MESSAGE}
        </div>
      ) : (
        <>
          <div>
            <label className="block text-sm font-medium text-gray-700">
              Clean date
            </label>
            <input
              type="date"
              min={earliest}
              value={date}
              onChange={(e) => setDate(e.target.value)}
              className="mt-1 block w-full rounded-md border border-gray-300 px-3 py-2 text-sm text-gray-800 focus:border-teal-500 focus:outline-none focus:ring-teal-500"
            />
            <p className="mt-1 text-xs text-gray-500">
              {isResidential
                ? "One-time house cleanings require at least 48 hours notice so we can properly staff your clean."
                : "Choose a date at least 2 days out so we can assign a cleaner."}
            </p>
          </div>

          {isResidential && (
            <div>
              <label className="block text-sm font-medium text-gray-700">
                Arrival window
              </label>
              {!residentialQuote ? (
                <p className="mt-1 text-xs text-gray-500">
                  Arrival windows will appear after your quote is confirmed.
                </p>
              ) : !date ? (
                <p className="mt-1 text-xs text-gray-500">
                  Choose a date to see the available windows.
                </p>
              ) : bookableWindows.length === 0 ? (
                // A date can be partly bookable: at 10am on Monday, Wednesday's
                // 9-11 slot is 47 hours out and refused while its 1-3 slot is
                // 51 and fine. So an empty list here means "not this date",
                // not "not this home".
                <p className="mt-1 text-xs text-amber-700">
                  No arrival window on that date gives us the 48 hours&apos;
                  notice we need. Please choose a later date.
                </p>
              ) : (
                <select
                  value={arrivalWindow}
                  onChange={(e) => setArrivalWindow(e.target.value)}
                  className="mt-1 block w-full rounded-md border border-gray-300 px-3 py-2 text-sm text-gray-800 focus:border-teal-500 focus:outline-none focus:ring-teal-500"
                >
                  <option value="">Choose a window…</option>
                  {bookableWindows.map((w) => (
                    <option key={w.key} value={w.key}>
                      {w.label}
                    </option>
                  ))}
                </select>
              )}
            </div>
          )}
        </>
      )}

      {promoCodesEnabled && undiscountedDollars != null && (
          <div>
            <label className="block text-sm font-medium text-gray-700">
              Promo code{" "}
              <span className="font-normal text-gray-400">(optional)</span>
            </label>
            {promo ? (
              <div className="mt-1 flex flex-wrap items-center justify-between gap-2 rounded-md border border-teal-200 bg-teal-50 px-3 py-2">
                <span className="min-w-0 break-words text-sm font-medium text-teal-800">
                  {promo.code} applied
                </span>
                <button
                  type="button"
                  onClick={clearPromo}
                  disabled={submitting}
                  className="min-h-11 text-sm font-medium text-red-600 hover:text-red-800 disabled:opacity-50"
                >
                  Remove
                </button>
              </div>
            ) : (
              <div className="mt-1 flex gap-2">
                <input
                  type="text"
                  value={promoInput}
                  onChange={(e) => {
                    setPromoInput(e.target.value.toUpperCase());
                    setPromoError(null);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      void applyPromo();
                    }
                  }}
                  placeholder="CODE"
                  autoComplete="off"
                  spellCheck={false}
                  className="block w-full rounded-md border border-gray-300 px-3 py-2 text-sm uppercase tracking-wide text-gray-800 placeholder:normal-case focus:border-teal-500 focus:outline-none focus:ring-teal-500"
                />
                <button
                  type="button"
                  onClick={() => void applyPromo()}
                  disabled={promoChecking || !promoInput.trim()}
                  className="shrink-0 rounded-md bg-gray-800 px-4 py-2 text-sm font-medium text-white hover:bg-gray-900 disabled:cursor-not-allowed disabled:bg-gray-300"
                >
                  {promoChecking ? "Checking…" : "Apply"}
                </button>
              </div>
            )}
            {promoError && (
              <p className="mt-1 text-xs text-red-600">{promoError}</p>
            )}
            {promo?.capped && (
              <p className="mt-1 text-xs text-gray-500">
                Discount reduced to keep the charge above the minimum.
              </p>
            )}
            <p className="mt-1 text-xs text-gray-500">
              One code per customer, applied to this clean only.
            </p>
          </div>
        )}

      <div className="space-y-1 rounded-lg bg-gray-50 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
          <span className="font-medium text-gray-700">Price for this clean</span>
          <span
            className={
              promo
                ? "text-gray-500 line-through"
                : "font-semibold text-gray-900"
            }
          >
            {undiscountedDollars != null
              ? `$${undiscountedDollars.toFixed(2)}`
              : "Custom quote — contact us"}
          </span>
        </div>
        {promo && (
          <>
            <div className="flex items-center justify-between text-sm">
              <span className="text-teal-700">{promo.code}</span>
              <span className="text-teal-700">
                −${(promo.discountCents / 100).toFixed(2)}
              </span>
            </div>
            <div className="flex items-center justify-between border-t border-gray-200 pt-1 text-sm">
              <span className="font-medium text-gray-700">Total today</span>
              <span className="font-semibold text-gray-900">
                ${(promo.finalAmountCents / 100).toFixed(2)}
              </span>
            </div>
          </>
        )}
      </div>

      {error && (
        <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
          {error}
        </div>
      )}

      <button
        type="button"
        onClick={submit}
        disabled={!canSubmit || chargeDollars == null}
        className="w-full rounded-lg bg-teal-600 py-3 text-sm font-semibold text-white hover:bg-teal-700 disabled:cursor-not-allowed disabled:bg-gray-400"
      >
        {submitting
          ? "Booking…"
          : chargeDollars != null
            ? `Book & pay $${chargeDollars.toFixed(2)}`
            : "Custom quote required"}
      </button>
      <p className="text-center text-xs text-gray-400">
        Your card on file will be charged now for this one-off clean.
      </p>
    </div>
  );
}
