import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getAdminAuth } from "@/lib/admin-auth";
import { updateUnit } from "@/lib/services/portfolio/units.service";
import { unitFactsSchema, unitLabelsSchema } from "@/lib/services/portfolio/schemas";
import { NO_STORE, portfolioErrorResponse, requestIdSchema } from "@/lib/services/portfolio/http";

type Context = { params: Promise<{ id: string }> };
const body = unitFactsSchema.merge(unitLabelsSchema).extend({ requestId: requestIdSchema }).strict();

/** Edit a unit before it is live, or only the labels/group of a live unit. */
export async function PATCH(request: NextRequest, { params }: Context) {
  const auth = await getAdminAuth(request);
  if (!auth.isAdmin || !auth.actorId) return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: NO_STORE });
  const { id } = await params;
  const input = body.safeParse(await request.json().catch(() => null));
  if (!z.string().uuid().safeParse(id).success || !input.success) return NextResponse.json({ error: "Check the unit details." }, { status: 400, headers: NO_STORE });
  const { requestId, ...patch } = input.data;
  try {
    return NextResponse.json(await updateUnit(id, patch, auth.actorId, requestId), { headers: NO_STORE });
  } catch (error) { return portfolioErrorResponse(error, "PATCH /api/admin/portfolio/units/[id]"); }
}
