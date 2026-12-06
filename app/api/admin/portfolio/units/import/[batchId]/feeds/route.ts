import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getAdminAuth } from "@/lib/admin-auth";
import { checkImportFeeds } from "@/lib/services/portfolio/csv-import.service";
import { FEED_CHECK_CHUNK } from "@/lib/portfolio/csv-import";
import { NO_STORE, portfolioErrorResponse } from "@/lib/services/portfolio/http";
import { uuidSchema } from "@/lib/services/calendar/http";

/** FR-A3.6 / AC-25: fetch up to three new calendar links with the shared checks. */
const body = z.object({ csv: z.string().min(1).max(1_100_000), rows: z.array(z.number().int().min(2)).min(1).max(FEED_CHECK_CHUNK) }).strict();

export async function POST(request: NextRequest, { params }: { params: Promise<{ batchId: string }> }) {
  const auth = await getAdminAuth(request);
  if (!auth.isAdmin) return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: NO_STORE });
  const batchId = uuidSchema.safeParse((await params).batchId);
  const input = body.safeParse(await request.json().catch(() => null));
  if (!batchId.success || !input.success) return NextResponse.json({ error: "Invalid request." }, { status: 400, headers: NO_STORE });
  try { return NextResponse.json(await checkImportFeeds({ batchId: batchId.data, ...input.data }), { headers: NO_STORE }); }
  catch (error) { return portfolioErrorResponse(error, "POST /api/admin/portfolio/units/import/[batchId]/feeds"); }
}
