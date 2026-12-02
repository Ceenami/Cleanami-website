import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { isNull } from "drizzle-orm";
import { db } from "@/db";
import { locationGroups } from "@/db/schemas";
import { getAdminAuth } from "@/lib/admin-auth";
import { createLocationGroup } from "@/lib/services/portfolio/units.service";
import { NO_STORE, portfolioErrorResponse, requestIdSchema } from "@/lib/services/portfolio/http";

/** FR-A2.5: admin-owned location groups. Never exposed to customers. */
export async function GET(request: NextRequest) {
  const auth = await getAdminAuth(request);
  if (!auth.isAdmin) return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: NO_STORE });
  const groups = await db.select({ id: locationGroups.id, name: locationGroups.name, address: locationGroups.address, verifiedAt: locationGroups.verifiedAt })
    .from(locationGroups).where(isNull(locationGroups.archivedAt)).orderBy(locationGroups.name);
  return NextResponse.json({ groups }, { headers: NO_STORE });
}

export async function POST(request: NextRequest) {
  const auth = await getAdminAuth(request);
  if (!auth.isAdmin || !auth.actorId) return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: NO_STORE });
  const input = z.object({ name: z.string().trim().min(2).max(120), address: z.string().trim().min(5).max(300), requestId: requestIdSchema })
    .strict().safeParse(await request.json().catch(() => null));
  if (!input.success) return NextResponse.json({ error: "Enter a group name and address." }, { status: 400, headers: NO_STORE });
  try {
    const result = await createLocationGroup(input.data, auth.actorId, input.data.requestId);
    return NextResponse.json(result, { status: result?.created ? 201 : 200, headers: NO_STORE });
  } catch (error) { return portfolioErrorResponse(error, "POST /api/admin/portfolio/location-groups"); }
}
