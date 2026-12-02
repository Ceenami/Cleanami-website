/**
 * 3B M1 (0076): a unit in `draft`/`needs_details` may lack beds, baths or laundry
 * type. Every schedulable unit has them: the DB CHECK `properties_ready_fields_check`
 * allows nulls only before readiness, and `guard_job_property_setup` gives jobs only
 * to `active` units. Code that prices, staffs, issues or bills work narrows the
 * property here, so a null can never become a $0 or NaN quote. If this throws, the
 * caller reached a draft unit through a path that should have refused it earlier.
 */
type MaybeServiceable = {
  bedCount: number | null;
  bathCount: string | number | null;
  laundryType: string | null;
};
export type Serviceable<T extends MaybeServiceable> = Omit<T, "bedCount" | "bathCount" | "laundryType"> & {
  bedCount: number;
  bathCount: NonNullable<T["bathCount"]>;
  laundryType: NonNullable<T["laundryType"]>;
};

export class PropertyNotServiceableError extends Error {
  constructor(missing: string[]) {
    super(`This unit is missing ${missing.join(", ")}. Complete its details before pricing or scheduling work.`);
    this.name = "PropertyNotServiceableError";
  }
}

export function missingServiceFacts(p: MaybeServiceable): string[] {
  const missing: string[] = [];
  if (p.bedCount === null || p.bedCount === undefined) missing.push("bedrooms");
  if (p.bathCount === null || p.bathCount === undefined) missing.push("bathrooms");
  if (p.laundryType === null || p.laundryType === undefined) missing.push("laundry type");
  return missing;
}

export function requireServiceableProperty<T extends MaybeServiceable>(p: T): Serviceable<T> {
  const missing = missingServiceFacts(p);
  if (missing.length) throw new PropertyNotServiceableError(missing);
  return p as unknown as Serviceable<T>;
}
