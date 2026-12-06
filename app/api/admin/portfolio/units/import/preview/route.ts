import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getAdminAuth } from "@/lib/admin-auth";
import { previewImport } from "@/lib/services/portfolio/csv-import.service";
import { NO_STORE, portfolioErrorResponse } from "@/lib/services/portfolio/http";

/** FR-A3.2/A3.3: validate and classify; writes nothing but the batch record. */
const body = z.object({ customerId: z.string().uuid(), csv: z.string().min(1).max(1_100_000) }).strict();

export async function POST(request: NextRequest) {
  const auth = await getAdminAuth(request);
  if (!auth.isAdmin || !auth.actorId) return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: NO_STORE });
  const input = body.safeParse(await request.json().catch(() => null));
  if (!input.success) return NextResponse.json({ error: "Choose a customer and a CSV file (1 MB at most)." }, { status: 400, headers: NO_STORE });
  try {
    const result = await previewImport({ ...input.data, actor: auth.actorId });
    return NextResponse.json(result, { status: result.batchId ? 201 : 422, headers: NO_STORE });
  } catch (error) { return portfolioErrorResponse(error, "POST /api/admin/portfolio/units/import/preview"); }
}
