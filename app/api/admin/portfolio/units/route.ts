import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getAdminAuth } from "@/lib/admin-auth";
import { createUnit } from "@/lib/services/portfolio/units.service";
import { unitFactsSchema, unitLabelsSchema } from "@/lib/services/portfolio/schemas";
import { NO_STORE, portfolioErrorResponse, requestIdSchema } from "@/lib/services/portfolio/http";

/** FR-A2.6/A2.7: admin prepares a unit for a customer; missing facts → needs details. */
const body = unitFactsSchema.merge(unitLabelsSchema).extend({
  customerId: z.string().uuid(),
  address: z.string().trim().min(5).max(300),
  requestId: requestIdSchema,
}).strict();

export async function POST(request: NextRequest) {
  const auth = await getAdminAuth(request);
  if (!auth.isAdmin || !auth.actorId) return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: NO_STORE });
  const input = body.safeParse(await request.json().catch(() => null));
  if (!input.success) return NextResponse.json({ error: "Check the unit details.", issues: input.error.issues }, { status: 400, headers: NO_STORE });
  const { customerId, requestId, ...unit } = input.data;
  try {
    const result = await createUnit(customerId, unit, auth.actorId, requestId);
    return NextResponse.json(result, { status: result?.created ? 201 : 200, headers: NO_STORE });
  } catch (error) { return portfolioErrorResponse(error, "POST /api/admin/portfolio/units"); }
}
