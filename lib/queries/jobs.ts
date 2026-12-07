// lib/queries/jobs.ts
import "server-only";
import { requireServiceableProperty } from "@/lib/properties/serviceable";
import { financialCancellationKinds } from "@/lib/services/payment/rental-finance-labels";
import { financeContract } from "@/lib/services/payment/rental-credit";
import { jobFinance } from "@/lib/services/payment/rental-finance.service";
import { effectiveChecklist } from "@/lib/services/effective-checklist";
import { db } from "@/db";
import {
  jobs,
  properties,
  subscriptions,
  jobsToCleaners,
  cleaners,
  evidencePackets,
  payouts,
  promoCodes,
} from "@/db/schemas";
import { getJobDisplay } from "@/lib/constants/service-type";
import { loadAdminJobOperations } from "@/lib/services/admin-job-operations";
import { assignmentIssueFilter } from "@/lib/services/assignment/lifecycle-read.service";
import type { AssignmentIssue } from "@/lib/services/assignment/lifecycle-policy";
import { loadJobRestockCounts } from "@/lib/queries/admin-restocking";
import { eq, sql, and, gte, lte, asc, desc, inArray, type SQL } from "drizzle-orm";
import { CALENDAR_STATUS_GROUPS, type CalendarStatusGroup } from "@/lib/jobs/calendar-status";
import { EVIDENCE_BUCKET, createSignedUrls } from "@/lib/storage/signed-url";
import { toEasternDateString } from "@/lib/time/eastern";
import {
  buildEvidenceRoomGroups,
  getRoomPhotoRequirements,
  type ChecklistLogPayload,
  type EvidenceRoomGroup,
  type RoomPhotoRequirement,
} from "@/lib/cleaner/evidence";
import { isChecklistSnapshot } from "@/lib/cleaner/checklist-snapshot";
import {
  PaginationParams,
  SearchParams,
  buildPaginatedResponse,
  buildSearchCondition,
  getPaginationOffset,
  ordering,
  filters,
} from "./utils/queryBuilder";

type JobStatus =
  "unassigned" | "assigned" | "in-progress" | "completed" | "canceled";

/** the admin job list filters by service type. */
type JobServiceType = "vacation_rental_subscription" | "residential_one_time";

interface GetJobsParams extends PaginationParams, SearchParams {
  includeRestockCounts?: boolean;
  conditionReviewOnly?: boolean;
  assignmentIssue?: AssignmentIssue;
  status?: JobStatus | "all";
  startDate?: Date;
  endDate?: Date;
  propertyId?: string;
  cleanerId?: string;
  customerId?: string;
  serviceType?: JobServiceType | "all";
  /** When set, orders by check-in time instead of created-at. */
  sortByCheckIn?: "asc" | "desc";
}

export async function getJobsWithDetails({
  includeRestockCounts = false,
  conditionReviewOnly = false,
  assignmentIssue = "all",
  page = 1,
  limit = 10,
  status = "all",
  query = "",
  startDate,
  endDate,
  propertyId,
  cleanerId,
  customerId,
  serviceType = "all",
  sortByCheckIn,
}: GetJobsParams) {
  const offset = getPaginationOffset(page, limit);

  const whereConditions = [
    filters.byStatus(jobs.status, status),
    filters.byDateRange(jobs.checkInTime, startDate, endDate),
    propertyId ? eq(jobs.propertyId, propertyId) : undefined,
    customerId ? eq(properties.customerId, customerId) : undefined,
    // Read off the JOB, not the property. `jobs.service_type` is frozen at
    // creation, so a filtered list stays truthful even if a property is
    // later reclassified — and it needs no join, which is the reason the column
    // is denormalised in the first place.
    conditionReviewOnly && !customerId ? sql`${jobs.addonsSnapshot} ? 'conditionReview'` : undefined,
    !customerId ? assignmentIssueFilter(assignmentIssue) : undefined,
    serviceType !== "all" ? eq(jobs.serviceType, serviceType) : undefined,
  ].filter(Boolean);

  const data = await db
    .select({
      id: jobs.id,
      subscriptionId: jobs.subscriptionId,
      propertyId: jobs.propertyId,
      status: jobs.status,
      checkInTime: jobs.checkInTime,
      checkOutTime: jobs.checkOutTime,
      // isUrgentBonus: jobsToCleaners.urgentBonus,
      calendarEventUid: jobs.calendarEventUid,
      serviceType: jobs.serviceType,
      jobSource: jobs.jobSource,
      // An admin's manual "this one is a reclean" override. Selected here and
      // not derived, because the label resolver silently falls back to the
      // service type when the field is absent - which looks exactly like "the
      // label works on some screens and not others".
      jobLabel: jobs.jobLabel,
      cleaningLevel: sql<
        string | null
      >`${jobs.addonsSnapshot} ->> 'cleaningLevel'`.as("cleaning_level"),
      purpose: sql<import("@/lib/constants/residential-purpose").ResidentialPurpose | null>`${jobs.addonsSnapshot} -> 'residentialPricing' -> 'input' ->> 'purpose'`.as("residential_purpose"),
      // The arrival-window KEY only, not the whole snapshot. On a residential
      // job check_out_time is the finish deadline (window end PLUS expected
      // hours), so the window cannot be reconstructed from the two timestamps;
      // this key is the only truthful source for what the customer was told.
      arrivalWindow: sql<
        string | null
      >`${jobs.addonsSnapshot} ->> 'arrivalWindow'`.as("arrival_window"),
      // Needed so the customer portal knows whether this clean is still open
      // for a promo-code change (only before pre-authorize has run/failed).
      paymentIntentId: jobs.paymentIntentId,
      conditionReviewRequired: sql<boolean>`${jobs.addonsSnapshot} ? 'conditionReview'`.as("condition_review_required"),
      paymentStatus: jobs.paymentStatus,
      promoCodeId: jobs.promoCodeId,
      appliedPromoCode: promoCodes.code,
      createdAt: jobs.createdAt,
      updatedAt: jobs.updatedAt,

      property: {
        id: properties.id,
        address: properties.address,
        bedCount: properties.bedCount,
        bathCount: properties.bathCount,
        hasHotTub: properties.hasHotTub,
        laundryType: properties.laundryType,
        unitLabel: properties.unitLabel,
        buildingLabel: properties.buildingLabel,
      },

      subscription: {
        id: subscriptions.id,
        status: subscriptions.status,
        durationMonths: subscriptions.durationMonths,
      },

      assignedCleaners: sql<
        Array<{
          id: string;
          fullName: string;
          role: string;
        }>
      >`(
        SELECT COALESCE(json_agg(json_build_object(
          'id', ${cleaners.id},
          'fullName', ${cleaners.fullName},
          'role', ${jobsToCleaners.role}
        )), '[]'::json)
        FROM ${jobsToCleaners}
        INNER JOIN ${cleaners} ON ${jobsToCleaners.cleanerId} = ${cleaners.id}
        WHERE ${jobsToCleaners.jobId} = ${jobs.id}
      )`.as("assigned_cleaners"),

      evidencePacket: sql<{
        id: string;
        status: string;
        isChecklistComplete: boolean;
        photoCount: number;
      } | null>`(
        SELECT json_build_object(
          'id', ${evidencePackets.id},
          'status', ${evidencePackets.status},
          'isChecklistComplete', ${evidencePackets.isChecklistComplete},
          'photoCount', COALESCE(array_length(${evidencePackets.photoUrls}, 1), 0)
        )
        FROM ${evidencePackets}
        WHERE ${evidencePackets.jobId} = ${jobs.id}
      )`.as("evidence_packet"),

      totalPayout: sql<string>`(
        SELECT CAST(COALESCE(SUM(${payouts.amount}), 0) AS TEXT)
        FROM ${payouts}
        WHERE ${payouts.jobId} = ${jobs.id}
      )`.as("total_payout"),

      payoutStatus: sql<string | null>`(
        SELECT ${payouts.status}
        FROM ${payouts}
        WHERE ${payouts.jobId} = ${jobs.id}
        LIMIT 1
      )`.as("payout_status"),
    })
    .from(jobs)
    .leftJoin(properties, eq(jobs.propertyId, properties.id))
    .leftJoin(subscriptions, eq(jobs.subscriptionId, subscriptions.id))
    .leftJoin(promoCodes, eq(jobs.promoCodeId, promoCodes.id))
    .where(
      and(
        ...whereConditions,
        buildSearchCondition(query, [properties.address]),
      ),
    )
    .orderBy(
      sortByCheckIn === "asc"
        ? asc(jobs.checkInTime)
        : sortByCheckIn === "desc"
          ? desc(jobs.checkInTime)
          : ordering.createdAtDesc(jobs),
    )
    .limit(limit)
    .offset(offset);

  let filteredData = data;
  if (cleanerId) {
    filteredData = data.filter((job) =>
      job.assignedCleaners.some((c) => c.id === cleanerId),
    );
  }

  const operations = await loadAdminJobOperations(
    customerId ? [] : filteredData.map((job) => job.id),
  );
  const restockCounts = await loadJobRestockCounts(includeRestockCounts && !customerId ? filteredData.map(job => job.id) : []);
  const cancellationKinds = await financialCancellationKinds(filteredData.map(job => job.id));
  return buildPaginatedResponse(
    filteredData.map((job) => ({
      ...job,
      cancellationKind: cancellationKinds.get(job.id) ?? null,
      statusLabel: cancellationKinds.get(job.id) === "late_customer" ? "Late Canceled" : job.status,
      operations: operations.get(job.id) ?? null,
      ...(includeRestockCounts && !customerId ? { openRestockCount: restockCounts.get(job.id) ?? 0 } : {}),
    })),
    page,
    limit,
  );
}

export type JobsWithDetails = Awaited<ReturnType<typeof getJobsWithDetails>>;

type EvidencePacketRow = {
  photoUrls: string[] | null;
  checklistLog: unknown;
};

/**
 * Swap every stored object path on an evidence packet for a signed URL, and
 * attach the room-grouped view the photo gallery renders from.
 *
 * The raw `roomPhotos` paths are stripped from the returned `checklistLog`.
 * They are useless to a browser (the bucket is private) and they carry the
 * cleaner's id in the path, so there is nothing to gain by shipping them.
 */
async function signEvidencePacket<T extends EvidencePacketRow>(
  packet: T | null,
  property: {
    bedCount: number;
    bathCount: string | number;
    hasHotTub: boolean;
    laundryType?: string | null;
  } | null,
  frozenRequirements?: RoomPhotoRequirement[],
): Promise<
  | (Omit<T, "checklistLog"> & {
      checklistLog: unknown;
      roomGroups: EvidenceRoomGroup[];
    })
  | null
> {
  if (!packet) return null;

  const log = (packet.checklistLog ?? null) as ChecklistLogPayload | null;
  const roomPhotos = log?.roomPhotos ?? {};
  const requirements =
    frozenRequirements ?? (property ? getRoomPhotoRequirements(property) : []);
  const groups = buildEvidenceRoomGroups(requirements, roomPhotos);

  // One batch for the flat list plus every room, so a 12-photo packet costs a
  // single round trip instead of one per room.
  const flat = packet.photoUrls ?? [];
  const groupPaths = groups.flatMap((group) => group.photos);
  const signed = await createSignedUrls(EVIDENCE_BUCKET, [
    ...flat,
    ...groupPaths,
  ]);

  const signedFlat = signed.slice(0, flat.length).map((url) => url ?? "");
  let cursor = flat.length;
  const roomGroups: EvidenceRoomGroup[] = groups.map((group) => {
    const photos = signed
      .slice(cursor, cursor + group.photos.length)
      .map((url) => url ?? "");
    cursor += group.photos.length;
    // Drop anything that failed to sign — a broken <img> is worse than an
    // honest "no photo" for that room.
    return { ...group, photos };
  });

  // Fallback for a packet that has photos but no room map — anything written
  // before evidence became room-keyed. Without this the gallery would render
  // nothing at all for those rows, which is the exact failure being fixed.
  if (roomGroups.every((g) => g.photos.length === 0) && flat.length > 0) {
    roomGroups.push({
      roomKey: "__ungrouped",
      label: "Photos",
      photos: signedFlat.filter(Boolean),
      minPhotos: 0,
    });
  }

  return {
    ...packet,
    photoUrls: signedFlat,
    checklistLog: log ? { ...log, roomPhotos: undefined } : log,
    roomGroups,
  };
}

export async function getJobDetails(jobId: string) {
  const job = await db.query.jobs.findFirst({
    where: eq(jobs.id, jobId),
    with: {
      promoCode: { columns: { code: true } },
      property: {
        with: {
          customer: {
            columns: {
              id: true,
              name: true,
              email: true,
              phone: true,
            },
          },
          checklistFiles: {
            orderBy: (files, { desc }) => [desc(files.createdAt)],
            limit: 1,
          },
        },
      },
      subscription: true,
      cleaners: {
        with: {
          cleaner: {
            with: {
              payouts: {
                where: eq(payouts.jobId, jobId),
              },
            },
          },
        },
      },
      evidencePacket: true,
      payouts: {
        with: {
          cleaner: {
            columns: {
              fullName: true,
            },
          },
        },
      },
    },
  });

  if (!job) {
    throw new Error("Job not found");
  }
  job.checklistSnapshot = await effectiveChecklist(jobId, job.checklistSnapshot);

  const totalPayout = job.payouts.reduce(
    (sum, p) => sum + parseFloat(p.amount),
    0,
  );

  // Evidence photos live in a private bucket; the stored values are object
  // paths (older rows hold legacy public URLs). Swap them for short-lived
  // signed URLs so the viewer can render them.
  //
  // `photoUrls` is the flat list the packet keeps for validation. The viewer
  // needs them grouped by room, which only `checklistLog.roomPhotos` knows —
  // so both are signed, and both are signed in ONE round trip rather than one
  // per room.
  const evidencePacket = await signEvidencePacket(
    job.evidencePacket,
    job.property ? requireServiceableProperty(job.property) : job.property,
    isChecklistSnapshot(job.checklistSnapshot)
      ? job.checklistSnapshot.photoRequirements
      : undefined,
  );

  const cancellationKinds = await financialCancellationKinds([jobId]);
  const financialContract = await financeContract(job.subscriptionId);
  const financialQuote = financialContract ? await jobFinance(jobId) : null;
  return {
    ...job,
    cancellationKind: cancellationKinds.get(jobId) ?? null,
    financialPolicy: financialContract?.policy ?? null,
    financialQuoteFrozen: !!financialQuote,
    statusLabel: cancellationKinds.get(jobId) === "late_customer" ? "Late Canceled" : job.status,
    evidencePacket,
    totalPayout: totalPayout.toFixed(2),
    hasEvidencePacket: !!job.evidencePacket,
    isPayoutComplete: job.payouts.every((p) => p.status === "released"),
  };
}

export type JobDetails = Awaited<ReturnType<typeof getJobDetails>>;

export async function getJobsForCalendar({
  startDate,
  endDate,
  customerId,
  propertyId,
  building,
  status,
}: {
  startDate: Date;
  endDate: Date;
  /** Optional admin filters (client N-B6: unit, date, status), combined with AND. */
  customerId?: string;
  propertyId?: string;
  building?: string;
  status?: CalendarStatusGroup;
}) {
  const unitScope: SQL[] = [];
  if (customerId) unitScope.push(eq(properties.customerId, customerId));
  if (propertyId) unitScope.push(eq(properties.id, propertyId));
  if (building) unitScope.push(sql`lower(trim(coalesce(${properties.buildingLabel}, ''))) = ${building.trim().toLowerCase()}`);
  const rows = await db.query.jobs.findMany({
    where: and(
      gte(jobs.checkInTime, startDate),
      lte(jobs.checkInTime, endDate),
      // One statement: the unit filter is a sub-select, not a second query.
      unitScope.length ? inArray(jobs.propertyId, db.select({ id: properties.id }).from(properties).where(and(...unitScope))) : undefined,
      status ? inArray(jobs.status, [...CALENDAR_STATUS_GROUPS[status]]) : undefined,
    ),
    orderBy: (jobs, { asc }) => [asc(jobs.checkInTime)],
    with: {
      evidencePacket: { columns: { gpsCheckInTimestamp: true } },
      property: {
        columns: {
          address: true,
          buildingLabel: true,
          unitLabel: true,
        },
      },
      cleaners: {
        with: {
          cleaner: {
            columns: {
              fullName: true,
              hasHotTubCert: true,
              hasLaundryLeadCert: true,
            },
          },
        },
      },
    },
  });

  const operations = await loadAdminJobOperations(rows.map((job) => job.id));
  const restockCounts = await loadJobRestockCounts(rows.map(job => job.id));
  const jobData = rows.map((job) => {
    const operation = operations.get(job.id);
    return {
      ...job,
      serviceLabel: getJobDisplay(job).label,
      operations: operation ?? null,
      warnings: operation?.warnings ?? [],
      openRestockCount: restockCounts.get(job.id) ?? 0,
    };
  });
  const jobsByDate: Record<string, typeof jobData> = {};

  jobData.forEach((job) => {
    if (job.checkInTime) {
      const dateKey = toEasternDateString(new Date(job.checkInTime));
      if (!jobsByDate[dateKey]) {
        jobsByDate[dateKey] = [];
      }
      jobsByDate[dateKey].push(job);
    }
  });

  return jobsByDate;
}

export type JobsForCalendar = Awaited<ReturnType<typeof getJobsForCalendar>>;
