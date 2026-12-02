"use client";

import { useState } from "react";
import { usePropertyScheduleRefresh } from "@/hooks/usePropertyScheduleRefresh";
import { Card } from "./Card";
import { PencilIcon } from "lucide-react";
import { PropertyScheduleSync } from "./PropertyScheduleSync";
import type { PropertyDetails } from "@/lib/queries/properties";
import {
  MAX_GEOFENCE_RADIUS_METERS,
  MIN_GEOFENCE_RADIUS_METERS,
} from "@/lib/constants/geofence";

type LaundryType = "in_unit" | "off_site" | "none";
const clockValue = (value: string) =>
  value.length === 5 ? `${value}:00` : value;
type DrainCadence =
  | "4_weeks"
  | "6_weeks"
  | "2_months"
  | "3_months"
  | "4_months";

interface Props {
  property: PropertyDetails;
}

export const PropertyEditForm = ({ property }: Props) => {
  // 3B M2: a live unit's calendar is replaced through CalendarFeedPanel (preview + reconcile).
  const calendarLocked = property.setupStatus === "active" && !!property.iCalUrl;
  const refreshSchedule = usePropertyScheduleRefresh();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [outOfAreaPrompt, setOutOfAreaPrompt] = useState<string | null>(null);

  const [form, setForm] = useState({
    address: property.address ?? "",
    sqFt: property.sqFt?.toString() ?? "",
    bedCount: property.bedCount?.toString() ?? "",
    bathCount: property.bathCount?.toString() ?? "",
    hasHotTub: property.hasHotTub ?? false,
    laundryType: (property.laundryType ?? "none") as LaundryType,
    laundryLoads: property.laundryLoads?.toString() ?? "",
    hotTubServiceLevel: property.hotTubServiceLevel ?? false,
    hotTubDrain: property.hotTubDrain ?? false,
    hotTubDrainCadence: (property.hotTubDrainCadence ?? "") as
      | DrainCadence
      | "",
    iCalUrl: property.iCalUrl ?? "",
    defaultCheckInTime: property.defaultCheckInTime ?? "16:00:00",
    defaultCheckOutTime: property.defaultCheckOutTime ?? "09:00:00",
    priceOverrideDollars:
      property.priceOverrideCents != null
        ? (property.priceOverrideCents / 100).toString()
        : "",
    geofenceRadiusMeters:
      property.geofenceRadiusMeters != null
        ? property.geofenceRadiusMeters.toString()
        : "",
  });

  const submit = async (confirmOutOfServiceArea: boolean) => {
    setSaving(true);
    setError(null);
    setSuccess(null);
    if (!confirmOutOfServiceArea) setOutOfAreaPrompt(null);

    const payload: Record<string, unknown> = {
      address: form.address.trim(),
      sqFt: form.sqFt === "" ? null : Number(form.sqFt),
      bedCount: Number(form.bedCount),
      bathCount: Number(form.bathCount),
      hasHotTub: form.hasHotTub,
      laundryType: form.laundryType,
      // Null only when there is no laundry service; otherwise send the number
      // so a blank is rejected rather than silently priced at $0.
      laundryLoads:
        form.laundryType === "none" || form.laundryLoads === ""
          ? null
          : Number(form.laundryLoads),
      hotTubServiceLevel: form.hotTubServiceLevel,
      hotTubDrain: form.hotTubDrain,
      hotTubDrainCadence:
        form.hotTubDrainCadence === "" ? null : form.hotTubDrainCadence,
      iCalUrl: form.iCalUrl.trim() === "" ? null : form.iCalUrl.trim(),
      defaultCheckInTime: form.defaultCheckInTime,
      defaultCheckOutTime: form.defaultCheckOutTime,
      priceOverrideCents:
        form.priceOverrideDollars.trim() === ""
          ? null
          : Math.round(Number(form.priceOverrideDollars) * 100),
      geofenceRadiusMeters:
        form.geofenceRadiusMeters.trim() === ""
          ? null
          : Math.round(Number(form.geofenceRadiusMeters)),
      ...(confirmOutOfServiceArea ? { confirmOutOfServiceArea: true } : {}),
    };

    try {
      const res = await fetch(`/api/properties/${property.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        // An admin may deliberately keep a property outside the service area,
        // so this refusal offers a confirm step instead of a dead end.
        if (body.code === "OUT_OF_SERVICE_AREA") {
          setOutOfAreaPrompt(
            body.error ?? "That address is outside our service area.",
          );
          return;
        }
        throw new Error(body.error ?? "Failed to update property");
      }
      const result = await res.json();
      setSuccess(
        result.updatedBookings === undefined
          ? "Property updated."
          : `Property updated. ${result.updatedBookings} upcoming bookings updated; ${result.preservedBookings} kept their schedules.`,
      );
      refreshSchedule();
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to update property",
      );
    } finally {
      setSaving(false);
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    void submit(false);
  };

  const inputClass =
    "mt-1 block w-full rounded-md border border-gray-300 px-3 py-2 text-sm text-gray-800 focus:border-teal-500 focus:outline-none focus:ring-teal-500";
  const labelClass = "block text-sm font-medium text-gray-600";

  return (
    <Card icon={<PencilIcon />} title="Edit Property">
      <form onSubmit={handleSubmit} className="space-y-4">
        <div>
          <label className={labelClass}>Address</label>
          <input
            className={inputClass}
            value={form.address}
            onChange={(e) => setForm({ ...form, address: e.target.value })}
            required
          />
        </div>

        <div className="grid grid-cols-1 items-end gap-3 sm:grid-cols-3">
          <div>
            <label className={labelClass}>Sq. Ft.</label>
            <input
              type="number"
              min={0}
              className={inputClass}
              value={form.sqFt}
              onChange={(e) => setForm({ ...form, sqFt: e.target.value })}
            />
          </div>
          <div>
            <label className={labelClass}>Bedrooms</label>
            <input
              type="number"
              min={1}
              className={inputClass}
              value={form.bedCount}
              onChange={(e) => setForm({ ...form, bedCount: e.target.value })}
              required
            />
          </div>
          <div>
            <label className={labelClass}>Bathrooms</label>
            <input
              type="number"
              min={1}
              step={1}
              className={inputClass}
              value={form.bathCount}
              onChange={(e) => setForm({ ...form, bathCount: e.target.value })}
              required
            />
          </div>
        </div>

        <div className="grid grid-cols-1 items-end gap-3 sm:grid-cols-2">
          <div>
            <label className={labelClass}>Laundry</label>
            <select
              className={inputClass}
              value={form.laundryType}
              onChange={(e) =>
                setForm({ ...form, laundryType: e.target.value as LaundryType })
              }
            >
              <option value="none">None</option>
              <option value="in_unit">In-Unit</option>
              <option value="off_site">Off-Site</option>
            </select>
          </div>
          {/* Required whenever laundry is billable — a blank count prices
              laundry at $0 and loses the off-site base fee entirely. */}
          {form.laundryType !== "none" && (
            <div>
              <label className={labelClass}>Estimated loads per turnover</label>
              <input
                type="number"
                min={1}
                step={1}
                required
                className={inputClass}
                value={form.laundryLoads}
                onChange={(e) =>
                  setForm({ ...form, laundryLoads: e.target.value })
                }
                placeholder="e.g. 3"
              />
            </div>
          )}
        </div>

        <div className="flex flex-wrap gap-4">
          <label className="flex min-h-11 items-center gap-2 text-sm text-gray-700 sm:min-h-0">
            <input
              type="checkbox"
              checked={form.hasHotTub}
              onChange={(e) =>
                setForm({ ...form, hasHotTub: e.target.checked })
              }
            />
            Has hot tub
          </label>
          <label className="flex min-h-11 items-center gap-2 text-sm text-gray-700 sm:min-h-0">
            <input
              type="checkbox"
              checked={form.hotTubServiceLevel}
              onChange={(e) =>
                setForm({ ...form, hotTubServiceLevel: e.target.checked })
              }
            />
            Hot tub service
          </label>
          <label className="flex min-h-11 items-center gap-2 text-sm text-gray-700 sm:min-h-0">
            <input
              type="checkbox"
              checked={form.hotTubDrain}
              onChange={(e) =>
                setForm({ ...form, hotTubDrain: e.target.checked })
              }
            />
            Needs drain
          </label>
        </div>

        {form.hotTubDrain && (
          <div>
            <label className={labelClass}>Drain Cadence</label>
            <select
              className={inputClass}
              value={form.hotTubDrainCadence}
              onChange={(e) =>
                setForm({
                  ...form,
                  hotTubDrainCadence: e.target.value as DrainCadence | "",
                })
              }
            >
              <option value="">—</option>
              <option value="4_weeks">4 weeks</option>
              <option value="6_weeks">6 weeks</option>
              <option value="2_months">2 months</option>
              <option value="3_months">3 months</option>
              <option value="4_months">4 months</option>
            </select>
          </div>
        )}

        <div>
          <label className={labelClass}>iCal URL</label>
          <input
            type="url"
            className={inputClass}
            value={form.iCalUrl}
            onChange={(e) => setForm({ ...form, iCalUrl: e.target.value })}
            placeholder="https://..."
            readOnly={calendarLocked}
            aria-describedby={calendarLocked ? "ical-locked-help" : undefined}
          />
          {calendarLocked && (
            <p id="ical-locked-help" className="mt-1 text-xs text-gray-600">
              Change a live unit&apos;s calendar with &ldquo;Replace calendar&rdquo; below, so its upcoming cleans are checked against the new calendar.
            </p>
          )}
        </div>

        <p className="text-sm text-gray-600">
          Times are Eastern. Saving also updates upcoming rental bookings that
          follow this home&apos;s times, even when the defaults haven&apos;t
          changed. Individual overrides and explicit calendar times
          are respected. Started bookings and chosen residential windows keep
          their schedules.
        </p>
        <div className="grid grid-cols-1 items-end gap-3 sm:grid-cols-2">
          <div>
            <label
              className={labelClass}
              htmlFor={`default-check-in-${property.id}`}
            >
              Default Check-in
            </label>
            <input
              type="time"
              id={`default-check-in-${property.id}`}
              step={1}
              className={inputClass}
              value={form.defaultCheckInTime}
              onChange={(e) =>
                setForm({ ...form, defaultCheckInTime: e.target.value })
              }
            />
          </div>
          <div>
            <label
              className={labelClass}
              htmlFor={`default-check-out-${property.id}`}
            >
              Default Check-out
            </label>
            <input
              type="time"
              id={`default-check-out-${property.id}`}
              step={1}
              className={inputClass}
              value={form.defaultCheckOutTime}
              onChange={(e) =>
                setForm({ ...form, defaultCheckOutTime: e.target.value })
              }
            />
          </div>
        </div>

        <div>
          <label className={labelClass}>Price override ($ per clean)</label>
          <input
            type="number"
            min={0}
            step="0.01"
            placeholder="Leave blank to use calculated price"
            className={inputClass}
            value={form.priceOverrideDollars}
            onChange={(e) =>
              setForm({ ...form, priceOverrideDollars: e.target.value })
            }
          />
          <p className="mt-1 text-xs text-gray-500">
            Overrides the calculated per-clean price for this property on every
            charge (recurring and one-off). Blank = use standard pricing.
          </p>
        </div>

        <div>
          <label className={labelClass}>Check-in radius (metres)</label>
          <input
            type="number"
            min={MIN_GEOFENCE_RADIUS_METERS}
            max={MAX_GEOFENCE_RADIUS_METERS}
            step={10}
            placeholder="Leave blank for the standard 483 m"
            className={inputClass}
            value={form.geofenceRadiusMeters}
            onChange={(e) =>
              setForm({ ...form, geofenceRadiusMeters: e.target.value })
            }
          />
          <p className="mt-1 text-xs text-gray-500">
            How far from the property a cleaner may be and still check in.
            Distance is measured from the geocoded street address, so raise this
            for a property whose lot is large enough that the door is a long way
            from the road. Blank = the standard 483 m. Max{" "}
            {MAX_GEOFENCE_RADIUS_METERS} m — widening it also widens the range a
            cleaner can check in from without ever reaching the property.
          </p>
        </div>

        {error && <p className="text-sm text-red-600">{error}</p>}
        {success && (
          <p role="status" className="text-sm text-green-600">
            {success}
          </p>
        )}
        {outOfAreaPrompt && (
          <div className="rounded-md border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800">
            <p>{outOfAreaPrompt}</p>
            <p className="mt-2">
              Saving anyway keeps a property we do not currently service.
              Cleaner matching works from the property&apos;s location, so it
              may find nobody nearby.
            </p>
            <div className="mt-3 flex flex-col gap-2 sm:flex-row">
              <button
                type="button"
                disabled={saving}
                onClick={() => void submit(true)}
                className="min-h-11 rounded-md bg-amber-600 px-3 py-1.5 text-sm font-semibold text-white hover:bg-amber-700 disabled:bg-gray-400"
              >
                {saving ? "Saving…" : "Save anyway"}
              </button>
              <button
                type="button"
                disabled={saving}
                onClick={() => setOutOfAreaPrompt(null)}
                className="min-h-11 rounded-md border border-gray-300 px-3 py-1.5 text-sm font-medium text-gray-700 hover:bg-gray-50"
              >
                Change the address
              </button>
            </div>
          </div>
        )}

        <button
          type="submit"
          disabled={saving}
          className="min-h-11 w-full rounded-lg bg-teal-600 px-4 py-2 font-semibold text-white hover:bg-teal-700 disabled:cursor-not-allowed disabled:bg-gray-400"
        >
          {saving ? "Saving..." : "Save Changes"}
        </button>
      </form>
      <PropertyScheduleSync
        key={`${property.defaultCheckOutTime}:${property.defaultCheckInTime}:${property.iCalUrl}`}
        propertyId={property.id}
        disabled={
          saving ||
          clockValue(form.defaultCheckInTime) !==
            clockValue(property.defaultCheckInTime ?? "16:00:00") ||
          clockValue(form.defaultCheckOutTime) !==
            clockValue(property.defaultCheckOutTime ?? "09:00:00") ||
          form.iCalUrl.trim() !== (property.iCalUrl ?? "")
        }
      />
    </Card>
  );
};
