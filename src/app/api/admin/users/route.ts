import { NextRequest, NextResponse } from "next/server";
import { AuthError, requireAdmin } from "@/lib/auth";
import { AssignedTab, getAppConfig, UserRole, VALID_ROLES, VALID_TABS } from "@/lib/config";
import { createUser, getUserByUsername, listUsers, toPublicUser } from "@/lib/db";

export async function GET() {
  try {
    await requireAdmin();
    return NextResponse.json({
      users: listUsers().map(toPublicUser),
      valid_tabs: VALID_TABS,
      valid_roles: VALID_ROLES,
    });
  } catch (err: unknown) {
    if (err instanceof AuthError) {
      return NextResponse.json({ detail: err.message }, { status: err.status });
    }
    return NextResponse.json({ detail: "Forbidden" }, { status: 403 });
  }
}

export async function POST(req: NextRequest) {
  try {
    await requireAdmin();
    const body = (await req.json()) as {
      username?: string;
      password?: string;
      display_name?: string;
      role?: UserRole;
      assigned_tab?: AssignedTab;
    };

    const username = (body.username || "").trim();
    const password = body.password || "";
    const displayName = (body.display_name || "").trim();
    const role = body.role || "intern";
    const assignedTab = body.assigned_tab || VALID_TABS[0];

    if (username.length < 2 || password.length < 6 || !displayName) {
      return NextResponse.json(
        { detail: "Username, display name, and password (min 6 chars) are required." },
        { status: 400 }
      );
    }
    if (!VALID_TABS.includes(assignedTab)) {
      return NextResponse.json({ detail: "Invalid assigned_tab." }, { status: 400 });
    }
    if (!VALID_ROLES.includes(role)) {
      return NextResponse.json({ detail: "Invalid role." }, { status: 400 });
    }
    if (getUserByUsername(username)) {
      return NextResponse.json({ detail: "Username already exists." }, { status: 409 });
    }

    const cfg = getAppConfig();
    const created = createUser({
      username,
      password,
      display_name: displayName,
      role,
      assigned_tab: assignedTab,
      dry_run: true,
      secretKey: cfg.appSecretKey,
    });
    return NextResponse.json({ created: true, user: toPublicUser(created) });
  } catch (err: unknown) {
    if (err instanceof AuthError) {
      return NextResponse.json({ detail: err.message }, { status: err.status });
    }
    const msg = err instanceof Error ? err.message : "Failed to create user";
    return NextResponse.json({ detail: msg }, { status: 400 });
  }
}
