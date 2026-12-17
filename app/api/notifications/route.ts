import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { createClient } from "@/lib/supabase/server";
import { getUserNotificationsBySupabaseId, markAllUserNotificationsRead } from "@/lib/queries/user-notifications";
import { isAdminRole } from "@/lib/auth/roles";
import { resolveRoleFromDatabase } from "@/lib/auth/server-roles";

export async function GET() {
  try {
    const supabase = await createClient();
    const { data } = await supabase.auth.getClaims();
    const claims = data?.claims as Record<string, unknown> | undefined;

    if (!claims?.sub || typeof claims.sub !== "string") {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const email =
      typeof claims.email === "string" ? claims.email : undefined;
    const userRole = await resolveRoleFromDatabase(claims.sub, email);
    if (!isAdminRole(userRole)) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const result = await getUserNotificationsBySupabaseId(claims.sub, {
      email,
      role: userRole,
    });
    return NextResponse.json(result);
  } catch (error) {
    console.error("Error fetching notifications:", error);
    return NextResponse.json(
      { error: "Failed to fetch notifications", notifications: [], unreadCount: 0 },
      { status: 500 }
    );
  }
}

// Optional body: `{ ids }` limits the write to the items the admin saw when the
// bell opened. No body keeps the original "mark all read" behaviour.
const markReadBody = z.object({ ids: z.array(z.guid()).max(200) }).strict();

export async function PATCH(request: NextRequest) {
  try {
    const supabase = await createClient();
    const { data } = await supabase.auth.getClaims();
    const claims = data?.claims as Record<string, unknown> | undefined;

    if (!claims?.sub || typeof claims.sub !== "string") {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const email =
      typeof claims.email === "string" ? claims.email : undefined;
    const userRole = await resolveRoleFromDatabase(claims.sub, email);
    if (!isAdminRole(userRole)) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    let notificationIds: string[] | undefined;
    const raw = await request.text();
    if (raw.trim()) {
      let json: unknown;
      try {
        json = JSON.parse(raw);
      } catch {
        return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
      }
      const parsed = markReadBody.safeParse(json);
      if (!parsed.success) {
        return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
      }
      notificationIds = [...new Set(parsed.data.ids)];
    }

    await markAllUserNotificationsRead(claims.sub, { email, role: userRole, notificationIds });

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error("Error marking notifications read:", error);
    return NextResponse.json(
      { error: "Failed to mark notifications read" },
      { status: 500 }
    );
  }
}
