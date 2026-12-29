import { NextResponse } from "next/server";
import { getDbOrNull } from "@/db";
import { isPromoCodesEnabled } from "@/lib/services/promo-code.service";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    if (!getDbOrNull()) {
      console.error("[GET /api/promo/status] database unavailable");
      return NextResponse.json(
        { enabled: false },
        { status: 503, headers: { "Cache-Control": "no-store" } }
      );
    }

    const enabled = await isPromoCodesEnabled();
    return NextResponse.json(
      { enabled },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (err) {
    console.error("[GET /api/promo/status]", err);
    return NextResponse.json(
      { enabled: false },
      { status: 503, headers: { "Cache-Control": "no-store" } }
    );
  }
}
