import { NextResponse } from "next/server";
import { AuthError, requireAuth } from "@/lib/auth";
import { toPublicUser } from "@/lib/db";
import { getUserJobRunner } from "@/lib/jobs";
import { getUkClockInfo } from "@/lib/mailer";
import {
  isDueForFollowup,
  isReadyForSend,
  SharedSheetsClient,
  STATUS_BOUNCED,
  STATUS_CLOSED_NO_REPLY,
  STATUS_FOLLOWUP_1,
  STATUS_FOLLOWUP_2,
  STATUS_OPT_OUT,
  STATUS_PENDING,
  STATUS_REPLIED,
  STATUS_SENT,
  STATUS_SKIPPED,
} from "@/lib/sheets";

export async function GET() {
  try {
    const user = await requireAuth();
    const runner = getUserJobRunner(user.id);
    const sheets = new SharedSheetsClient();
    const leads = await sheets.fetchAllLeads(user.assigned_tab);
    const clock = getUkClockInfo();

    const counts = new Map<string, number>();
    for (const l of leads) {
      const key = l.outreachStatus.trim() || "(Blank)";
      counts.set(key, (counts.get(key) || 0) + 1);
    }

    const readyDrafts = leads.filter(isReadyForSend);
    const dueToday = leads.filter((l) => isDueForFollowup(l, clock.dateIso));
    const activityStatuses = new Set([STATUS_REPLIED, STATUS_OPT_OUT, STATUS_BOUNCED]);
    const activityLeads = leads
      .filter((l) => activityStatuses.has(l.outreachStatus.trim()))
      .sort((a, b) => {
        const order: Record<string, number> = {
          [STATUS_REPLIED]: 0,
          [STATUS_OPT_OUT]: 1,
          [STATUS_BOUNCED]: 2,
        };
        const diff = (order[a.outreachStatus.trim()] ?? 9) - (order[b.outreachStatus.trim()] ?? 9);
        return diff !== 0 ? diff : a.rowNumber - b.rowNumber;
      });

    return NextResponse.json({
      user: toPublicUser(user),
      kpis: {
        total_rows: leads.length,
        pending: (counts.get(STATUS_PENDING) || 0) + (counts.get("(Blank)") || 0),
        researched_ready: readyDrafts.length,
        sent: counts.get(STATUS_SENT) || 0,
        followup1: counts.get(STATUS_FOLLOWUP_1) || 0,
        followup2: counts.get(STATUS_FOLLOWUP_2) || 0,
        replied: counts.get(STATUS_REPLIED) || 0,
        bounced: counts.get(STATUS_BOUNCED) || 0,
        opt_out: counts.get(STATUS_OPT_OUT) || 0,
        closed_no_reply: counts.get(STATUS_CLOSED_NO_REPLY) || 0,
        skipped: counts.get(STATUS_SKIPPED) || 0,
        due_today: dueToday.length,
      },
      uk_clock: clock,
      dry_run: Boolean(user.dry_run),
      ready_drafts: readyDrafts.map((l) => ({
        row_number: l.rowNumber,
        school_name: l.schoolName,
        assigned_to: l.assignedTo || user.display_name,
        email: l.targetEmail,
        website_address: l.websiteAddress,
        recommended_offer: l.recommendedOffer,
        notes: l.notes,
        draft_subject: l.draftSubject,
        draft_body: l.draftBody,
      })),
      activity: activityLeads.map((l) => ({
        row_number: l.rowNumber,
        school_name: l.schoolName,
        email: l.targetEmail,
        recommended_offer: l.recommendedOffer || "—",
        outreach_status: l.outreachStatus.trim(),
        reply_snippet: l.replySnippet,
        last_contact_date: l.lastContactDate,
      })),
      job: runner.status(),
    });
  } catch (err: unknown) {
    if (err instanceof AuthError) {
      return NextResponse.json({ detail: err.message }, { status: err.status });
    }
    const msg = err instanceof Error ? err.message : "Failed to load dashboard";
    return NextResponse.json({ detail: msg }, { status: 502 });
  }
}
