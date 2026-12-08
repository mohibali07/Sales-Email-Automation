import { NextRequest, NextResponse } from "next/server";
import { AuthError, requireAuth } from "@/lib/auth";
import { AssignedTab, getAppConfig, VALID_TABS } from "@/lib/config";
import { toPublicUser, updateUserSettings } from "@/lib/db";
import { getUserJobRunner } from "@/lib/jobs";

export async function GET() {
  try {
    const user = await requireAuth();
    return NextResponse.json({
      settings: toPublicUser(user),
      valid_tabs: VALID_TABS,
    });
  } catch (err: unknown) {
    if (err instanceof AuthError) {
      return NextResponse.json({ detail: err.message }, { status: err.status });
    }
    return NextResponse.json({ detail: "Unauthorized" }, { status: 401 });
  }
}

export async function PUT(req: NextRequest) {
  try {
    const user = await requireAuth();
    const body = (await req.json()) as {
      display_name?: string;
      assigned_tab?: AssignedTab;
      sender_name?: string;
      sender_email?: string;
      smtp_host?: string;
      smtp_port?: number;
      smtp_use_ssl?: boolean;
      smtp_user?: string;
      smtp_password?: string;
      imap_host?: string;
      imap_port?: number;
      imap_user?: string;
      imap_password?: string;
      gemini_api_key?: string;
      groq_api_key?: string;
      dry_run?: boolean;
      new_password?: string;
    };

    if (body.assigned_tab && !VALID_TABS.includes(body.assigned_tab)) {
      return NextResponse.json({ detail: "Invalid assigned tab." }, { status: 400 });
    }

    const runner = getUserJobRunner(user.id);
    if (
      runner.status().running &&
      ((body.assigned_tab && body.assigned_tab !== user.assigned_tab) ||
        (body.dry_run !== undefined && body.dry_run !== Boolean(user.dry_run)))
    ) {
      return NextResponse.json(
        { detail: "Cannot change Assigned Tab or DRY_RUN while your job is running." },
        { status: 409 }
      );
    }

    const cfg = getAppConfig();
    const updated = updateUserSettings(user.id, {
      ...body,
      secretKey: cfg.appSecretKey,
    });
    return NextResponse.json({ saved: true, settings: toPublicUser(updated) });
  } catch (err: unknown) {
    if (err instanceof AuthError) {
      return NextResponse.json({ detail: err.message }, { status: err.status });
    }
    const msg = err instanceof Error ? err.message : "Failed to save settings";
    return NextResponse.json({ detail: msg }, { status: 400 });
  }
}
