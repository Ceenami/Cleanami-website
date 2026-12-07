import { requireServiceableProperty } from "@/lib/properties/serviceable";
import type { Property } from "@/db/schemas/properties.schema";
import {
  DEFAULT_CHECKLIST_ITEMS,
  RESIDENTIAL_DEFAULT_CHECKLIST_ITEMS,
} from "@/lib/constants/default-checklist";
import type { ChecklistSnapshot } from "@/lib/cleaner/checklist-snapshot";

export type RoomPhotoRequirement = {
  roomKey: string;
  label: string;
  /**
   * How many photos the cleaner must supply. `0` means the room is offered but
   * never blocks submission — `getMissingPhotoRequirements` can't report it, so
   * a `0` requirement is how "optional" is expressed throughout.
   */
  minPhotos: number;
};

export function getRoomPhotoRequirements(property: {
  bedCount: number;
  bathCount: string | number;
  hasHotTub: boolean;
  laundryType?: string | null;
}): RoomPhotoRequirement[] {
  const requirements: RoomPhotoRequirement[] = [];
  const bathCount = Math.ceil(parseFloat(String(property.bathCount)));

  for (let i = 1; i <= property.bedCount; i++) {
    requirements.push({
      roomKey: `bedroom-${i}`,
      label: `Bedroom ${i}`,
      minPhotos: 1,
    });
  }

  for (let i = 1; i <= bathCount; i++) {
    requirements.push({
      roomKey: `bathroom-${i}`,
      label: `Bathroom ${i}`,
      minPhotos: 2,
    });
  }

  requirements.push({
    roomKey: "living",
    label: "Living area",
    minPhotos: 1,
  });

  // One photo per room — bedroom, kitchen, living area, hallway. Bed
  // rooms are counted above; a property always has one kitchen and one hallway
  // for evidence purposes (the schema does not track their counts).
  requirements.push({
    roomKey: "kitchen",
    label: "Kitchen",
    minPhotos: 1,
  });

  requirements.push({
    roomKey: "hallway",
    label: "Hallway",
    minPhotos: 1,
  });

  if (property.hasHotTub) {
    requirements.push({
      roomKey: "hot-tub",
      label: "Hot tub",
      minPhotos: 2,
    });
  }

  // Off-site laundry needs proof it was actually done : a single
  // receipt or machine-in-use photo. In-unit / no laundry needs nothing extra.
  if (property.laundryType === "off_site") {
    requirements.push({
      roomKey: "laundry",
      label: "Laundry (receipt or machine-in-use)",
      minPhotos: 1,
    });
  }

  // Exterior shots, offered for every property but never required (client
  // request, 2026-08). They exist for the customer's benefit — the outside is
  // what a guest sees first — and are optional because the cleaner's scope is
  // the interior: an unmowed lawn or a dark arrival is not something they can
  // fix, so a missing exterior photo must never hold up their payout.
  //
  // Listed last so the required rooms stay contiguous at the top of the form.
  requirements.push({
    roomKey: "front-exterior",
    label: "Front yard / porch",
    minPhotos: 0,
  });
  requirements.push({
    roomKey: "back-exterior",
    label: "Backyard",
    minPhotos: 0,
  });

  return requirements;
}

export type RoomPhotosMap = Record<string, string[]>;

export type ChecklistLogPayload = {
  items: { id: string; task: string; completed: boolean; section?: string }[];
  roomPhotos?: RoomPhotosMap;
};

export function getMissingPhotoRequirements(
  requirements: RoomPhotoRequirement[],
  roomPhotos: RoomPhotosMap,
): string[] {
  const missing: string[] = [];

  for (const req of requirements) {
    const count = new Set(roomPhotos[req.roomKey] ?? []).size;
    if (count < req.minPhotos) {
      missing.push(
        `${req.label}: ${count}/${req.minPhotos} photo${req.minPhotos > 1 ? "s" : ""}`,
      );
    }
  }

  return missing;
}

/**
 * Human label for a room key that has no matching requirement.
 *
 * Requirements are derived from the property as it is *now*, but photos were
 * taken against the property as it was *then*. Remove a bedroom or turn off
 * the hot tub and the stored evidence still contains `bedroom-3` /`hot-tub`,
 * with no requirement left to supply a label. Those photos must still be
 * shown — evidence is a historical record, not a view of current config.
 */
function fallbackRoomLabel(roomKey: string): string {
  const match = roomKey.match(/^(.*?)-(\d+)$/);
  const base = match ? match[1] : roomKey;
  const suffix = match ? ` ${match[2]}` : "";
  const words = base.replace(/[-_]+/g, " ").trim();
  return words.charAt(0).toUpperCase() + words.slice(1) + suffix;
}

export type EvidenceRoomGroup = {
  roomKey: string;
  label: string;
  /** Stored object paths, or signed URLs once a caller has swapped them. */
  photos: string[];
  /** What the requirement asks for; 0 for a room no longer required. */
  minPhotos: number;
};

/**
 * Group a packet's room photos for display, in requirement order.
 *
 * Required rooms come first and in the order the cleaner was asked for them,
 * including any that ended up with no photos (so a reviewer can see the gap).
 * Anything left in the packet that no longer maps to a requirement is appended
 * rather than dropped.
 */
export function buildEvidenceRoomGroups(
  requirements: RoomPhotoRequirement[],
  roomPhotos: RoomPhotosMap,
): EvidenceRoomGroup[] {
  const groups: EvidenceRoomGroup[] = requirements.map((req) => ({
    roomKey: req.roomKey,
    label: req.label,
    photos: roomPhotos[req.roomKey] ?? [],
    minPhotos: req.minPhotos,
  }));

  const known = new Set(requirements.map((req) => req.roomKey));
  for (const [roomKey, photos] of Object.entries(roomPhotos)) {
    if (known.has(roomKey) || photos.length === 0) continue;
    groups.push({
      roomKey,
      label: fallbackRoomLabel(roomKey),
      photos,
      minPhotos: 0,
    });
  }

  return groups;
}

export function flattenRoomPhotos(roomPhotos: RoomPhotosMap): string[] {
  return Object.values(roomPhotos).flat();
}

export type ExpectedChecklistItem = {
  id: string;
  task: string;
  section?: string;
};

/**
 * A property with its own uploaded checklist
 * (`useDefaultChecklist = false`) must have the cleaner review and check off
 * that specific checklist, not the generic system default. `checklist_files`
 * stores documents (PDF/photo), not structured line items, so each uploaded
 * file becomes one review-and-confirm item. Falls back to the system default
 * when the property opts into it, or when it opts out but nothing has been
 * uploaded yet (fail open — an admin oversight shouldn't block a job).
 */
export function getExpectedChecklistItems(
  property: Pick<Property, "useDefaultChecklist"> & {
    /**
     * 0041. Optional so the ~half-dozen existing call sites keep compiling and
     * keep behaving exactly as before — an omitted service type is a
     * vacation-rental turnover, which is what every property was until 0041.
     */
    serviceType?: string | null;
  },
  checklistFiles: { id: string; fileName: string }[],
): ExpectedChecklistItem[] {
  // Unchanged, and it comes FIRST on purpose: a residential customer who
  // uploaded their own checklist gets their own checklist, exactly as a rental
  // owner does. The service-type branch below only chooses which *default*
  // applies.
  if (!property.useDefaultChecklist && checklistFiles.length > 0) {
    return checklistFiles.map((file) => ({
      id: file.id,
      task: `Reviewed & completed: ${file.fileName}`,
    }));
  }
  // Item 18. Four of the turnover items are wrong in a lived-in home — see
  // `RESIDENTIAL_DEFAULT_CHECKLIST_ITEMS` for which, and why the ids differ.
  //
  // The fail-open behaviour above is deliberately preserved: a property that
  // opted out of the default but uploaded nothing still gets a default rather
  // than an empty checklist, so an admin oversight cannot block a job.
  const items =
    property.serviceType === "residential_one_time"
      ? RESIDENTIAL_DEFAULT_CHECKLIST_ITEMS
      : DEFAULT_CHECKLIST_ITEMS;

  return items.map(({ id, task, section }) => ({ id, task, section }));
}

export function getExpectedChecklistItemsFromSnapshot(
  snapshot: ChecklistSnapshot,
): ExpectedChecklistItem[] {
  return snapshot.items.map(({ id, task, section }) => ({ id, task, section }));
}

/** Recomputes the expected items and overlays any prior completion state by id. */
export function mergeChecklistItems(
  expected: ExpectedChecklistItem[],
  existing: { id: string; completed: boolean }[],
): { id: string; task: string; completed: boolean; section?: string }[] {
  const completedById = new Map(
    existing.map((item) => [item.id, item.completed]),
  );
  return expected.map((item) => ({
    ...item,
    completed: completedById.get(item.id) ?? false,
  }));
}

/** Every expected item's id must appear, completed, in the submission. */
export function getMissingChecklistItems(
  expected: ExpectedChecklistItem[],
  submitted: { id: string; completed: boolean }[],
): string[] {
  const completedIds = new Set(
    submitted.filter((item) => item.completed).map((item) => item.id),
  );
  return expected
    .filter((item) => !completedIds.has(item.id))
    .map((item) => item.task);
}

export function validateEvidenceComplete(
  evidence: {
    isChecklistComplete: boolean | null;
    checklistLog: unknown;
    photoUrls: string[] | null;
  },
  property: Pick<
    Property,
    "bedCount" | "bathCount" | "hasHotTub" | "laundryType"
  >,
): { valid: boolean; missing: string[] } {
  const missing: string[] = [];

  if (!evidence.isChecklistComplete) {
    missing.push("Checklist not marked complete");
  }

  const log = evidence.checklistLog as ChecklistLogPayload | null;
  const roomPhotos = log?.roomPhotos ?? {};
  const requirements = getRoomPhotoRequirements(requireServiceableProperty(property));
  missing.push(...getMissingPhotoRequirements(requirements, roomPhotos));

  if (
    !evidence.photoUrls?.length &&
    flattenRoomPhotos(roomPhotos).length === 0
  ) {
    missing.push("No photos uploaded");
  }

  return { valid: missing.length === 0, missing };
}
