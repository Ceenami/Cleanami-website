import { NextRequest, NextResponse } from "next/server";
import { getAdminAuth } from "@/lib/admin-auth";
import { csvTemplate } from "@/lib/portfolio/csv-import";
import { NO_STORE } from "@/lib/services/portfolio/http";

/** FR-A3.1: the template's columns are the validator's columns (AC-21). */
export async function GET(request: NextRequest) {
  const auth = await getAdminAuth(request);
  if (!auth.isAdmin) return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: NO_STORE });
  return new NextResponse(csvTemplate(), { headers: { ...NO_STORE, "Content-Type": "text/csv; charset=utf-8",
    "Content-Disposition": 'attachment; filename="cleannami-units-template.csv"' } });
}
