import { NextResponse } from "next/server";
import { AuthError, requireAuth } from "@/lib/auth";
import { VALID_ROLES, VALID_TABS } from "@/lib/config";
import { toPublicUser } from "@/lib/db";

export async function GET() {
  try {
    const user = await requireAuth();
    return NextResponse.json({
      user: toPublicUser(user),
      valid_tabs: VALID_TABS,
      valid_roles: VALID_ROLES,
    });
  } catch (err: unknown) {
    if (err instanceof AuthError) {
      return NextResponse.json({ detail: err.message }, { status: err.status });
    }
    return NextResponse.json({ detail: "Unauthorized" }, { status: 401 });
  }
}
