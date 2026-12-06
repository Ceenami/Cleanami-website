import { NextRequest, NextResponse } from "next/server";
import { getAdminAuth } from "@/lib/admin-auth";
import { importResultsCsv } from "@/lib/services/portfolio/csv-import.service";
import { NO_STORE, portfolioErrorResponse } from "@/lib/services/portfolio/http";
import { uuidSchema } from "@/lib/services/calendar/http";

/** FR-A3.5: results as CSV, with no credential columns. */
export async function GET(request: NextRequest, { params }: { params: Promise<{ batchId: string }> }) {
  const auth = await getAdminAuth(request);
  if (!auth.isAdmin) return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: NO_STORE });
  const batchId = uuidSchema.safeParse((await params).batchId);
  if (!batchId.success) return NextResponse.json({ error: "Invalid request." }, { status: 400, headers: NO_STORE });
  try {
    const { csv, createdAt } = await importResultsCsv(batchId.data);
    const day = createdAt.toISOString().slice(0, 10);
    return new NextResponse(csv, { headers: { ...NO_STORE, "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="unit-import-results-${day}.csv"` } });
  } catch (error) { return portfolioErrorResponse(error, "GET /api/admin/portfolio/units/import/[batchId]/results"); }
}
