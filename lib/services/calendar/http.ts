import "server-only";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { properties } from "@/db/schemas";
import { getAdminAuth } from "@/lib/admin-auth";
import { customerAuthErrorStatus, getCustomerAuth } from "@/lib/customer-auth";
import { NO_STORE } from "@/lib/services/portfolio/http";
import { CalendarError } from "./shared";

export { NO_STORE };
export const uuidSchema = z.string().uuid();

/** Refusals carry their own message; anything else stays generic and is logged. */
export function calendarErrorResponse(error: unknown, context: string) {
  if (error instanceof CalendarError) return NextResponse.json({ error: error.message }, { status: error.status, headers: NO_STORE });
  console.error(`[${context}]`, error);
  return NextResponse.json({ error: "Something went wrong. Reload to see the current state before retrying, or contact support." }, { status: 500, headers: NO_STORE });
}

export type UnitActor = { kind: "admin"; actorId: string } | { kind: "customer"; customerId: string };

/**
 * An admin, or the customer who owns the unit. Admin is decided from the session
 * role, never the URL; another customer's unit answers 404 (no existence leak).
 */
export async function unitActor(request: NextRequest, propertyId: string): Promise<UnitActor | NextResponse> {
  if (!uuidSchema.safeParse(propertyId).success) return NextResponse.json({ error: "Invalid unit" }, { status: 400, headers: NO_STORE });
  const admin = await getAdminAuth(request);
  if (admin.isAdmin && admin.actorId) return { kind: "admin", actorId: admin.actorId };
  const customer = await getCustomerAuth();
  if (!customer.customerId) return NextResponse.json({ error: customer.error ?? "Unauthorized" }, { status: customerAuthErrorStatus(customer.error), headers: NO_STORE });
  const [p] = await db.select({ customerId: properties.customerId }).from(properties).where(eq(properties.id, propertyId));
  if (!p || p.customerId !== customer.customerId) return NextResponse.json({ error: "Unit not found" }, { status: 404, headers: NO_STORE });
  return { kind: "customer", customerId: customer.customerId };
}
