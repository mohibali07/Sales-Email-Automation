import { NextRequest, NextResponse } from "next/server";
import { AuthError, requireAdmin } from "@/lib/auth";
import { AssignedTab, UserRole } from "@/lib/config";
import { deleteUser, toPublicUser, updateUserAdmin } from "@/lib/db";

export async function PUT(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    await requireAdmin();
    const { id } = await context.params;
    const targetId = Number.parseInt(id, 10);
    if (!Number.isFinite(targetId)) {
      return NextResponse.json({ detail: "Invalid user ID." }, { status: 400 });
    }
    const body = (await req.json()) as {
      display_name?: string;
      role?: UserRole;
      assigned_tab?: AssignedTab;
      new_password?: string;
    };
    const updated = updateUserAdmin(targetId, body);
    return NextResponse.json({ updated: true, user: toPublicUser(updated) });
  } catch (err: unknown) {
    if (err instanceof AuthError) {
      return NextResponse.json({ detail: err.message }, { status: err.status });
    }
    const msg = err instanceof Error ? err.message : "Failed to update user";
    return NextResponse.json({ detail: msg }, { status: 400 });
  }
}

export async function DELETE(
  _req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const admin = await requireAdmin();
    const { id } = await context.params;
    const targetId = Number.parseInt(id, 10);
    if (targetId === admin.id) {
      return NextResponse.json({ detail: "Cannot delete your own admin account." }, { status: 400 });
    }
    const deleted = deleteUser(targetId);
    if (!deleted) {
      return NextResponse.json({ detail: "User not found." }, { status: 404 });
    }
    return NextResponse.json({ deleted: true });
  } catch (err: unknown) {
    if (err instanceof AuthError) {
      return NextResponse.json({ detail: err.message }, { status: err.status });
    }
    return NextResponse.json({ detail: "Failed to delete user" }, { status: 400 });
  }
}
