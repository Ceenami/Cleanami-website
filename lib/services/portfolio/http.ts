import "server-only";
import { NextResponse } from "next/server";
import { z } from "zod";
import { PortfolioError } from "./audit";
import { PropertyNotServiceableError } from "@/lib/properties/serviceable";

export const requestIdSchema = z.string().uuid();
export const NO_STORE = { "Cache-Control": "private, no-store" } as const;

/** Refusals carry their own message and status; anything else stays generic
 * (no internal detail reaches the browser) and is logged server-side. */
export function portfolioErrorResponse(error: unknown, context: string) {
  if (error instanceof PortfolioError) {
    const extra = (error as PortfolioError & { existingCustomerId?: string }).existingCustomerId;
    return NextResponse.json({ error: error.message, ...(extra ? { existingCustomerId: extra } : {}) }, { status: error.status, headers: NO_STORE });
  }
  if (error instanceof PropertyNotServiceableError) return NextResponse.json({ error: error.message }, { status: 409, headers: NO_STORE });
  console.error(`[${context}]`, error);
  return NextResponse.json({ error: "Something went wrong. Reload to see the current state before retrying, or contact support." }, { status: 500, headers: NO_STORE });
}
