import { NextResponse } from "next/server";
import { AuthError, requireAuth } from "@/lib/auth";
import { getUserJobRunner } from "@/lib/jobs";
import { getUkClockInfo } from "@/lib/mailer";

export async function GET() {
  try {
    const user = await requireAuth();
    return NextResponse.json({
      uk_clock: getUkClockInfo(),
      dry_run: Boolean(user.dry_run),
      job: getUserJobRunner(user.id).status(),
    });
  } catch (err: unknown) {
    if (err instanceof AuthError) {
      return NextResponse.json({ detail: err.message }, { status: err.status });
    }
    return NextResponse.json({ detail: "Unauthorized" }, { status: 401 });
  }
}
