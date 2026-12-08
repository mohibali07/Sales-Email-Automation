import { NextResponse } from "next/server";
import { AuthError, requireAuth } from "@/lib/auth";
import { getDistinctWeeks, getWeeklyTotals, listUsers, mondayOfWeek } from "@/lib/db";
import { getUkClockInfo } from "@/lib/mailer";
import { SharedSheetsClient } from "@/lib/sheets";

export async function POST() {
  try {
    const user = await requireAuth();
    const todayWeek = mondayOfWeek(getUkClockInfo().dateIso);
    const targets = user.role === "admin" ? listUsers() : [user];
    const sheets = new SharedSheetsClient();

    const synced: Array<{
      display_name: string;
      week_starting: string;
      row_number: number;
      counts: ReturnType<typeof getWeeklyTotals>;
    }> = [];

    for (const u of targets) {
      const weeks = getDistinctWeeks(u.id);
      if (!weeks.includes(todayWeek)) weeks.push(todayWeek);
      for (const wk of weeks) {
        const counts = getWeeklyTotals(u.id, wk);
        const rowNumber = await sheets.syncWeeklyScorecard({
          displayName: u.display_name,
          weekStarting: wk,
          counts,
        });
        synced.push({
          display_name: u.display_name,
          week_starting: wk,
          row_number: rowNumber,
          counts,
        });
      }
    }

    return NextResponse.json({ synced: true, rows: synced });
  } catch (err: unknown) {
    if (err instanceof AuthError) {
      return NextResponse.json({ detail: err.message }, { status: err.status });
    }
    const msg = err instanceof Error ? err.message : "Scorecard sync failed";
    return NextResponse.json({ detail: msg }, { status: 502 });
  }
}
