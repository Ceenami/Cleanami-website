import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getAdminAuth } from "@/lib/admin-auth";
import { commitImportChunk } from "@/lib/services/portfolio/csv-import.service";
import { NO_STORE, portfolioErrorResponse } from "@/lib/services/portfolio/http";
import { uuidSchema } from "@/lib/services/calendar/http";

/** FR-A3.4: apply the next 25 rows of a previewed file. The same file must be sent again. */
const body = z.object({ csv: z.string().min(1).max(1_100_000) }).strict();

export async function POST(request: NextRequest, { params }: { params: Promise<{ batchId: string }> }) {
  const auth = await getAdminAuth(request);
  if (!auth.isAdmin || !auth.actorId) return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: NO_STORE });
  const batchId = uuidSchema.safeParse((await params).batchId);
  const input = body.safeParse(await request.json().catch(() => null));
  if (!batchId.success || !input.success) return NextResponse.json({ error: "Invalid request." }, { status: 400, headers: NO_STORE });
  try { return NextResponse.json(await commitImportChunk({ batchId: batchId.data, csv: input.data.csv, actor: auth.actorId }), { headers: NO_STORE }); }
  catch (error) { return portfolioErrorResponse(error, "POST /api/admin/portfolio/units/import/[batchId]/commit"); }
}
