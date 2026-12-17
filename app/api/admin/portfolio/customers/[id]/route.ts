import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getAdminAuth } from "@/lib/admin-auth";
import { adminPortfolio } from "@/lib/services/portfolio/overview.service";
import { NO_STORE, portfolioErrorResponse } from "@/lib/services/portfolio/http";

type Context = { params: Promise<{ id: string }> };

export async function GET(request: NextRequest, { params }: Context) {
  const auth = await getAdminAuth(request);
  if (!auth.isAdmin) return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: NO_STORE });
  const { id } = await params;
  if (!z.string().uuid().safeParse(id).success) return NextResponse.json({ error: "Invalid customer" }, { status: 400, headers: NO_STORE });
  try { return NextResponse.json(await adminPortfolio(id), { headers: NO_STORE }); }
  catch (error) { return portfolioErrorResponse(error, "GET /api/admin/portfolio/customers/[id]"); }
}
