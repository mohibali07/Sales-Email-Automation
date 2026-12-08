import { ActivityAction, getAppConfig } from "./config";
import {
  decryptUserCredentials,
  getUserById,
  getWeeklyTotals,
  logActivity,
  mondayOfWeek,
  UserRow,
} from "./db";
import { syncInboxForTab } from "./inbox";
import {
  addCalendarDays,
  buildFollowup1Body,
  buildFollowup2Body,
  ensureUkWorkingHours,
  formatReplySubject,
  getUkClockInfo,
  MailboxConfig,
  mergeThreadIds,
  sendOutreachEmail,
} from "./mailer";
import { researchAndDraftLead } from "./researcher";
import {
  appendNoteLine,
  isDueForFollowup,
  isReadyForResearch,
  isReadyForSend,
  SharedSheetsClient,
  STATUS_FOLLOWUP_1,
  STATUS_FOLLOWUP_2,
  STATUS_PENDING,
  STATUS_SENT,
} from "./sheets";

export type JobCommand = "RESEARCH" | "SEND" | "CHECK" | "FOLLOWUP";

export interface JobLogEntry {
  id: number;
  ts: string;
  kind: "output" | "info" | "warn" | "error" | "success" | "system";
  text: string;
}

export interface JobStatus {
  userId: number;
  running: boolean;
  stopping: boolean;
  command: string;
  startedAt: string | null;
  finishedAt: string | null;
  exitCode: number | null;
}

type Subscriber = (event: string, data: unknown) => void;

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function recordAndSyncScorecard(
  user: UserRow,
  sheets: SharedSheetsClient,
  events: Array<{ action: ActivityAction; rowNum: number }>,
  log: (text: string, kind?: JobLogEntry["kind"]) => void
): Promise<void> {
  if (events.length === 0) return;
  const todayIso = getUkClockInfo().dateIso;
  const weekStarting = mondayOfWeek(todayIso);

  for (const ev of events) {
    logActivity({
      userId: user.id,
      action: ev.action,
      tabName: user.assigned_tab,
      rowNum: ev.rowNum,
      dateIso: todayIso,
    });
  }

  try {
    const counts = getWeeklyTotals(user.id, weekStarting);
    const rowIdx = await sheets.syncWeeklyScorecard({
      displayName: user.display_name,
      weekStarting,
      counts,
    });
    log(`Synced Weekly scorecard row #${rowIdx} for ${user.display_name} (${weekStarting}).`, "info");
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    log(`[WARN] Weekly scorecard sync failed (non-fatal): ${msg}`, "warn");
  }
}

function userToMailbox(user: UserRow, secretKey: string): MailboxConfig {
  const creds = decryptUserCredentials(user, secretKey);
  return {
    senderName: user.sender_name || user.display_name,
    senderEmail: user.sender_email,
    smtpHost: user.smtp_host,
    smtpPort: user.smtp_port,
    smtpUseSsl: Boolean(user.smtp_use_ssl),
    smtpUser: user.smtp_user || user.sender_email,
    smtpPassword: creds.smtpPassword,
    imapHost: user.imap_host,
    imapPort: user.imap_port,
    imapUser: user.imap_user || user.sender_email,
    imapPassword: creds.imapPassword,
  };
}

export class UserJobRunner {
  readonly userId: number;
  private running = false;
  private stopping = false;
  private command = "";
  private startedAt: string | null = null;
  private finishedAt: string | null = null;
  private exitCode: number | null = null;
  private seq = 0;
  private logs: JobLogEntry[] = [];
  private subscribers = new Set<Subscriber>();
  private abortController: AbortController | null = null;

  constructor(userId: number) {
    this.userId = userId;
  }

  status(): JobStatus {
    return {
      userId: this.userId,
      running: this.running,
      stopping: this.stopping,
      command: this.command,
      startedAt: this.startedAt,
      finishedAt: this.finishedAt,
      exitCode: this.exitCode,
    };
  }

  snapshotLogs(): JobLogEntry[] {
    return [...this.logs];
  }

  clearLogs(): void {
    this.logs = [];
    this.broadcast("clear", {});
  }

  subscribe(fn: Subscriber): () => void {
    this.subscribers.add(fn);
    fn("status", this.status());
    for (const entry of this.logs) {
      fn("log", entry);
    }
    return () => {
      this.subscribers.delete(fn);
    };
  }

  private broadcast(event: string, data: unknown): void {
    for (const fn of this.subscribers) {
      try {
        fn(event, data);
      } catch {
        // Ignore dead listener
      }
    }
  }

  private log(text: string, kind: JobLogEntry["kind"] = "output"): void {
    const entry: JobLogEntry = {
      id: ++this.seq,
      ts: new Date().toTimeString().slice(0, 8),
      kind,
      text,
    };
    this.logs.push(entry);
    if (this.logs.length > 1200) {
      this.logs.shift();
    }
    this.broadcast("log", entry);
  }

  stop(): { stopped: boolean; message: string } {
    if (!this.running || !this.abortController) {
      return { stopped: false, message: "No job is currently running." };
    }
    this.stopping = true;
    this.abortController.abort();
    this.log(`Stopping ${this.command}...`, "warn");
    this.broadcast("status", this.status());
    return { stopped: true, message: `Stop signal sent to ${this.command}.` };
  }

  start(params: { command: JobCommand; limit?: number; force?: boolean }): JobStatus {
    if (this.running) {
      throw new Error(`A job is already running (${this.command}). Stop it first.`);
    }
    const limit = Math.max(1, Math.min(200, params.limit || 15));
    const force = Boolean(params.force);
    const label =
      params.command === "CHECK"
        ? "CHECK"
        : `${params.command} ${limit}${force && params.command !== "RESEARCH" ? " --force" : ""}`;

    this.running = true;
    this.stopping = false;
    this.command = label;
    this.startedAt = new Date().toISOString();
    this.finishedAt = null;
    this.exitCode = null;
    this.abortController = new AbortController();

    this.log(`Started: ${label}`, "system");
    this.broadcast("status", this.status());

    void this.execute(params.command, limit, force, this.abortController.signal);
    return this.status();
  }

  private async execute(
    command: JobCommand,
    limit: number,
    force: boolean,
    signal: AbortSignal
  ): Promise<void> {
    let code = 0;
    try {
      const cfg = getAppConfig();
      const user = getUserById(this.userId);
      if (!user) throw new Error("User record not found.");
      const creds = decryptUserCredentials(user, cfg.appSecretKey);
      const mailbox = userToMailbox(user, cfg.appSecretKey);
      const sheets = new SharedSheetsClient();
      const tab = user.assigned_tab;
      const dryRun = Boolean(user.dry_run);

      if (command === "RESEARCH") {
        const leads = await sheets.fetchAllLeads(tab);
        const candidates = leads.filter(isReadyForResearch).slice(0, limit);
        if (candidates.length === 0) {
          this.log(`No eligible rows found on '${tab}' (need Status='Pending'/blank and empty Draft Body).`, "info");
        } else {
          this.log(`Researching ${candidates.length} lead(s) on '${tab}'...`, "info");
          const events: Array<{ action: ActivityAction; rowNum: number }> = [];
          let ok = 0;
          let fail = 0;

          for (let i = 0; i < candidates.length; i++) {
            if (signal.aborted) break;
            const lead = candidates[i];
            this.log(`[${i + 1}/${candidates.length}] Row #${lead.rowNumber} | ${lead.schoolName}`);
            try {
              const { scrape, draft } = await researchAndDraftLead({
                lead,
                senderName: mailbox.senderName,
                userGeminiKey: creds.geminiApiKey,
                userGroqKey: creds.groqApiKey,
              });
              await sheets.updateFields(tab, lead.rowNumber, {
                outreach_status: lead.outreachStatus.trim() || STATUS_PENDING,
                assigned_to: lead.assignedTo.trim() || user.display_name,
                notes: appendNoteLine(
                  draft.researchNotes,
                  `RESEARCH ok | ${draft.usedAi ? "AI" : "Zero-AI"} | HTTP=${scrape.statusCode ?? "N/A"}`
                ),
                subject_line_used: draft.subjectLineUsed,
                draft_subject: draft.draftSubject,
                draft_body: draft.draftBody,
              });
              events.push({ action: "verified", rowNum: lead.rowNumber });
              ok++;
              this.log(`  -> Offer=${draft.recommendedOffer} | Subject="${draft.draftSubject}" (${draft.usedAi ? "AI" : "Zero-AI"})`, "success");
            } catch (err: unknown) {
              fail++;
              const msg = err instanceof Error ? err.message : String(err);
              this.log(`  -> Failed: ${msg}`, "error");
              await sheets
                .updateFields(tab, lead.rowNumber, {
                  notes: appendNoteLine(lead.notes, `RESEARCH failed: ${msg}`),
                })
                .catch(() => {});
            }
          }
          await recordAndSyncScorecard(user, sheets, events, (m, k) => this.log(m, k));
          this.log(`RESEARCH complete: ${ok} drafted, ${fail} failed.`, fail ? "warn" : "success");
          if (fail > 0) code = 1;
        }
      } else if (command === "SEND") {
        ensureUkWorkingHours(force);
        const leads = await sheets.fetchAllLeads(tab);
        const candidates = leads.filter(isReadyForSend).slice(0, limit);
        if (candidates.length === 0) {
          this.log(`No researched drafts ready to send on '${tab}'.`, "info");
        } else {
          this.log(`Starting SEND (${dryRun ? "DRY RUN" : "LIVE SMTP"}) on '${tab}' for ${candidates.length} lead(s)...`, "info");
          const events: Array<{ action: ActivityAction; rowNum: number }> = [];
          let sent = 0;
          let fail = 0;

          for (let i = 0; i < candidates.length; i++) {
            if (signal.aborted) break;
            ensureUkWorkingHours(force);
            const lead = candidates[i];
            this.log(`[${i + 1}/${candidates.length}] Row #${lead.rowNumber} | ${lead.schoolName} -> ${lead.targetEmail}`);
            try {
              const res = await sendOutreachEmail({
                mailbox,
                toEmail: lead.targetEmail,
                subject: lead.draftSubject,
                body: lead.draftBody,
                dryRun,
                log: (m) => this.log(`  ${m}`, dryRun ? "warn" : "info"),
              });
              const fuDue = addCalendarDays(res.sentAtDate, cfg.followup1Days);
              if (!res.dryRun) {
                await sheets.updateFields(tab, lead.rowNumber, {
                  outreach_status: STATUS_SENT,
                  assigned_to: lead.assignedTo.trim() || user.display_name,
                  last_contact_date: res.sentAtDate,
                  next_action_date: fuDue,
                  thread_message_id: res.messageId,
                  notes: appendNoteLine(lead.notes, `SEND ok | NextFU=${fuDue}`),
                });
                events.push({ action: "email_1", rowNum: lead.rowNumber });
                this.log(`  -> Sent! Next follow-up due ${fuDue}`, "success");
              }
              sent++;
            } catch (err: unknown) {
              fail++;
              const msg = err instanceof Error ? err.message : String(err);
              this.log(`  -> Send failed: ${msg}`, "error");
              if (!dryRun) {
                await sheets
                  .updateFields(tab, lead.rowNumber, {
                    notes: appendNoteLine(lead.notes, `SEND failed: ${msg}`),
                  })
                  .catch(() => {});
              }
            }
            if (i < candidates.length - 1 && !signal.aborted) {
              const delaySec =
                cfg.minDelaySeconds +
                Math.floor(Math.random() * Math.max(1, cfg.maxDelaySeconds - cfg.minDelaySeconds + 1));
              if (dryRun) {
                this.log(`  [DRY RUN] Would sleep ${delaySec}s before next email (skipped).`, "warn");
              } else {
                this.log(`  Sleeping ${delaySec}s before next send...`, "info");
                await sleepAbortable(delaySec * 1000, signal);
              }
            }
          }
          await recordAndSyncScorecard(user, sheets, events, (m, k) => this.log(m, k));
          this.log(`SEND complete: ${sent} processed, ${fail} failed.`, fail ? "warn" : "success");
          if (fail > 0) code = 1;
        }
      } else if (command === "CHECK") {
        const summary = await syncInboxForTab({
          mailbox,
          sheets,
          tabName: tab,
          log: (m) => this.log(m, "info"),
        });
        const events: Array<{ action: ActivityAction; rowNum: number }> = [
          ...summary.replied.map((e) => ({ action: "reply" as const, rowNum: e.rowNumber })),
          ...summary.optedOut.map((e) => ({ action: "opt_out" as const, rowNum: e.rowNumber })),
          ...summary.bounced.map((e) => ({ action: "bounce" as const, rowNum: e.rowNumber })),
        ];
        await recordAndSyncScorecard(user, sheets, events, (m, k) => this.log(m, k));
        this.log(
          `CHECK complete: ${summary.replied.length} replies, ${summary.optedOut.length} opt-outs, ${summary.bounced.length} bounces.`,
          "success"
        );
      } else if (command === "FOLLOWUP") {
        this.log("Step 1/2: Running mandatory IMAP CHECK before follow-ups...", "info");
        const summary = await syncInboxForTab({
          mailbox,
          sheets,
          tabName: tab,
          log: (m) => this.log(m, "info"),
        });
        const checkEvents: Array<{ action: ActivityAction; rowNum: number }> = [
          ...summary.replied.map((e) => ({ action: "reply" as const, rowNum: e.rowNumber })),
          ...summary.optedOut.map((e) => ({ action: "opt_out" as const, rowNum: e.rowNumber })),
          ...summary.bounced.map((e) => ({ action: "bounce" as const, rowNum: e.rowNumber })),
        ];
        await recordAndSyncScorecard(user, sheets, checkEvents, (m, k) => this.log(m, k));

        ensureUkWorkingHours(force);
        const todayIso = getUkClockInfo().dateIso;
        const leads = await sheets.fetchAllLeads(tab);
        const due = leads.filter((l) => isDueForFollowup(l, todayIso)).slice(0, limit);

        if (due.length === 0) {
          this.log(`No follow-ups due on or before ${todayIso}.`, "info");
        } else {
          this.log(`Step 2/2: Sending ${due.length} due follow-up(s) (${dryRun ? "DRY RUN" : "LIVE SMTP"})...`, "info");
          const fuEvents: Array<{ action: ActivityAction; rowNum: number }> = [];
          let sent = 0;
          let fail = 0;

          for (let i = 0; i < due.length; i++) {
            if (signal.aborted) break;
            ensureUkWorkingHours(force);
            const lead = due[i];
            const isFu1 = lead.outreachStatus.trim() === STATUS_SENT;
            const stepLabel = isFu1 ? "Follow-up 1 (Day 5)" : "Follow-up 2 (Day 12 Breakup)";
            const body = isFu1
              ? buildFollowup1Body(lead, mailbox.senderName)
              : buildFollowup2Body(lead, mailbox.senderName);
            const nextStatus = isFu1 ? STATUS_FOLLOWUP_1 : STATUS_FOLLOWUP_2;
            const nextDue = isFu1 ? addCalendarDays(todayIso, cfg.followup2Days) : "";
            const replySubject = formatReplySubject(lead.draftSubject);
            const existingIds = lead.threadMessageId
              .split(/[\s,]+/)
              .map((t) => t.trim())
              .filter(Boolean);

            this.log(`[${i + 1}/${due.length}] Row #${lead.rowNumber} | ${lead.schoolName} (${stepLabel})`);
            try {
              const res = await sendOutreachEmail({
                mailbox,
                toEmail: lead.targetEmail,
                subject: replySubject,
                body,
                dryRun,
                inReplyTo: existingIds[existingIds.length - 1],
                references: existingIds.length ? existingIds : undefined,
                log: (m) => this.log(`  ${m}`, dryRun ? "warn" : "info"),
              });
              if (!res.dryRun) {
                await sheets.updateFields(tab, lead.rowNumber, {
                  outreach_status: nextStatus,
                  last_contact_date: res.sentAtDate,
                  next_action_date: nextDue,
                  thread_message_id: mergeThreadIds(lead.threadMessageId, res.messageId),
                  notes: appendNoteLine(lead.notes, `${stepLabel} sent | NextFU=${nextDue || "Done"}`),
                });
                fuEvents.push({ action: "followup", rowNum: lead.rowNumber });
                this.log(`  -> ${stepLabel} sent! Status=${nextStatus}`, "success");
              }
              sent++;
            } catch (err: unknown) {
              fail++;
              const msg = err instanceof Error ? err.message : String(err);
              this.log(`  -> Follow-up failed: ${msg}`, "error");
            }
            if (i < due.length - 1 && !signal.aborted) {
              const delaySec =
                cfg.minDelaySeconds +
                Math.floor(Math.random() * Math.max(1, cfg.maxDelaySeconds - cfg.minDelaySeconds + 1));
              if (dryRun) {
                this.log(`  [DRY RUN] Would sleep ${delaySec}s (skipped).`, "warn");
              } else {
                this.log(`  Sleeping ${delaySec}s before next send...`, "info");
                await sleepAbortable(delaySec * 1000, signal);
              }
            }
          }
          await recordAndSyncScorecard(user, sheets, fuEvents, (m, k) => this.log(m, k));
          this.log(`FOLLOWUP complete: ${sent} processed, ${fail} failed.`, fail ? "warn" : "success");
          if (fail > 0) code = 1;
        }
      }
    } catch (err: unknown) {
      code = 1;
      const msg = err instanceof Error ? err.message : String(err);
      this.log(`[ERROR] ${msg}`, "error");
    } finally {
      const wasStopping = this.stopping;
      this.running = false;
      this.stopping = false;
      this.exitCode = code;
      this.finishedAt = new Date().toISOString();
      this.abortController = null;
      this.log(
        wasStopping ? `Stopped: ${this.command}` : `Finished: ${this.command} (exit ${code})`,
        wasStopping ? "warn" : code === 0 ? "success" : "error"
      );
      this.broadcast("status", this.status());
    }
  }
}

const globalForJobs = globalThis as unknown as { __outreachJobs?: Map<number, UserJobRunner> };
const jobMap = globalForJobs.__outreachJobs || new Map<number, UserJobRunner>();
globalForJobs.__outreachJobs = jobMap;

export function getUserJobRunner(userId: number): UserJobRunner {
  let runner = jobMap.get(userId);
  if (!runner) {
    runner = new UserJobRunner(userId);
    jobMap.set(userId, runner);
  }
  return runner;
}
