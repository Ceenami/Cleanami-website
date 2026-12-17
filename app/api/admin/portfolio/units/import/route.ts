import { NextRequest, NextResponse } from "next/server";
import { getAdminAuth } from "@/lib/admin-auth";
import { recentImports } from "@/lib/services/portfolio/csv-import.service";
import { NO_STORE, portfolioErrorResponse } from "@/lib/services/portfolio/http";
import { uuidSchema } from "@/lib/services/calendar/http";

/** The customer's last ten imports (results stay downloadable). */
export async function GET(request: NextRequest) {
  const auth = await getAdminAuth(request);
  if (!auth.isAdmin) return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: NO_STORE });
  const customerId = uuidSchema.safeParse(request.nextUrl.searchParams.get("customerId"));
  if (!customerId.success) return NextResponse.json({ error: "Choose a customer." }, { status: 400, headers: NO_STORE });
  try { return NextResponse.json({ imports: await recentImports(customerId.data) }, { headers: NO_STORE }); }
  catch (error) { return portfolioErrorResponse(error, "GET /api/admin/portfolio/units/import"); }
}
