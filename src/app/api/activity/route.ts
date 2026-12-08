import { NextRequest, NextResponse } from "next/server";
import { AuthError, requireAuth } from "@/lib/auth";
import { getActivitySummary } from "@/lib/db";

export async function GET(req: NextRequest) {
  try {
    const user = await requireAuth();
    const daysParam = req.nextUrl.searchParams.get("days");
    const days = Math.max(1, Math.min(90, Number.parseInt(daysParam || "14", 10) || 14));
    const myStats = getActivitySummary(user.id, days);
    const weekly = user.role === "admin" ? getActivitySummary(null, days).weekly : myStats.weekly;
    return NextResponse.json({
      daily: myStats.daily,
      weekly,
    });
  } catch (err: unknown) {
    if (err instanceof AuthError) {
      return NextResponse.json({ detail: err.message }, { status: err.status });
    }
    return NextResponse.json({ detail: "Unauthorized" }, { status: 401 });
  }
}
