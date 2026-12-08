import { NextRequest, NextResponse } from "next/server";
import { AuthError, requireAuth } from "@/lib/auth";
import { getAppConfig } from "@/lib/config";
import { updateUserSettings } from "@/lib/db";
import { getUserJobRunner } from "@/lib/jobs";

export async function POST(req: NextRequest) {
  try {
    const user = await requireAuth();
    if (getUserJobRunner(user.id).status().running) {
      return NextResponse.json(
        { detail: "Cannot toggle DRY_RUN while your background job is running." },
        { status: 409 }
      );
    }
    const body = (await req.json()) as { dry_run?: boolean };
    const cfg = getAppConfig();
    const updated = updateUserSettings(user.id, {
      dry_run: Boolean(body.dry_run),
      secretKey: cfg.appSecretKey,
    });
    return NextResponse.json({ dry_run: Boolean(updated.dry_run) });
  } catch (err: unknown) {
    if (err instanceof AuthError) {
      return NextResponse.json({ detail: err.message }, { status: err.status });
    }
    return NextResponse.json({ detail: "Failed to toggle DRY_RUN" }, { status: 400 });
  }
}
