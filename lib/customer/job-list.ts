import type { JobsWithDetails } from "@/lib/queries/jobs";
import { getJobDisplay } from "@/lib/constants/service-type";
import { getArrivalWindow } from "@/lib/scheduling/arrival-windows";
import { unitName } from "@/lib/services/calendar/shared";
export function toCustomerJobListItem(job: JobsWithDetails["data"][number]) {
  return {
    id: job.id,
    status: job.status,
    serviceLabel: getJobDisplay(job).label,
    // Units of one building share an address; the unit label tells them apart.
    address: job.property ? unitName(job.property) : null,
    plannedArrival: job.checkInTime,
    arrivalWindowLabel:
      getArrivalWindow(job.arrivalWindow ?? "")?.label ?? null,
  };
}
export type CustomerJobListItem = ReturnType<typeof toCustomerJobListItem>;
