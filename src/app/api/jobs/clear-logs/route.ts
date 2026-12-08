import { NextResponse } from "next/server";
import { AuthError, requireAuth } from "@/lib/auth";
import { getUserJobRunner } from "@/lib/jobs";

export async function POST() {
  try {
    const user = await requireAuth();
    getUserJobRunner(user.id).clearLogs();
    return NextResponse.json({ cleared: true });
  } catch (err: unknown) {
    if (err instanceof AuthError) {
      return NextResponse.json({ detail: err.message }, { status: err.status });
    }
    return NextResponse.json({ detail: "Unauthorized" }, { status: 401 });
  }
}
