import crypto from "crypto";
import nodemailer from "nodemailer";
import { ImapFlow } from "imapflow";
import { getAppConfig } from "./config";
import { LeadRow } from "./sheets";

export interface UkClockPayload {
  timeStr: string;
  dateIso: string;
  withinHours: boolean;
  window: string;
  reason: string;
}

export function getUkClockInfo(): UkClockPayload {
  const cfg = getAppConfig();
  const now = new Date();
  const fmt = new Intl.DateTimeFormat("en-GB", {
    timeZone: cfg.timezone,
    weekday: "short",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
    timeZoneName: "short",
  });
  const parts = Object.fromEntries(fmt.formatToParts(now).map((p) => [p.type, p.value]));
  const dateIso = `${parts.year}-${parts.month}-${parts.day}`;
  const hm = `${parts.hour}:${parts.minute}`;
  const isWeekday = !["Sat", "Sun"].includes(parts.weekday);
  const withinHours = isWeekday && hm >= cfg.workStartTime && hm <= cfg.workEndTime;
  const timeStr = `${parts.weekday} ${parts.day}/${parts.month}/${parts.year}, ${parts.hour}:${parts.minute}:${parts.second} ${parts.timeZoneName || "UK"}`;
  const windowStr = `Mon–Fri ${cfg.workStartTime}–${cfg.workEndTime} ${cfg.timezone}`;

  return {
    timeStr,
    dateIso,
    withinHours,
    window: windowStr,
    reason: withinHours
      ? `Within UK working hours (${timeStr})`
      : `Outside UK working hours (${timeStr}; allowed: ${windowStr})`,
  };
}

export function ensureUkWorkingHours(force: boolean): void {
  const info = getUkClockInfo();
  if (info.withinHours || force) return;
  throw new Error(`[BLOCKED] ${info.reason}. Enable Override UK hours (--force) to test.`);
}

export function addCalendarDays(dateIso: string, days: number): string {
  const d = new Date(`${dateIso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function validateNoPlaceholders(subject: string, body: string): void {
  for (const [label, content] of [
    ["Subject", subject],
    ["Body", body],
  ] as const) {
    if (content.includes("[") || content.includes("]")) {
      const m = content.match(/\[[^\]]*\]|[\[\]]/);
      throw new Error(`Aborted send: ${label} contains unfilled bracket placeholder ${m?.[0] || "["}`);
    }
  }
}

export function formatReplySubject(originalSubject: string): string {
  const subj = originalSubject.trim();
  if (!subj) return "Re: Quick question";
  return /^re:/i.test(subj) ? subj : `Re: ${subj}`;
}

export function mergeThreadIds(existing: string, newId: string): string {
  const tokens = existing
    .split(/[\s,]+/)
    .map((t) => t.trim())
    .filter(Boolean);
  if (!tokens.includes(newId)) tokens.push(newId);
  return tokens.join(" ");
}

export function buildFollowup1Body(lead: LeadRow, senderName: string): string {
  const greeting = lead.firstName ? `Hi ${lead.firstName},` : "Hi Headteacher,";
  const notes = (lead.notes || "").toLowerCase();
  let commonIssue = "hard-to-use mobile admissions";
  let trueResult = "spotted a few practical improvements around mobile usability and the admissions journey";

  if (notes.includes("accessibility: missing")) {
    commonIssue = "no accessibility statement";
    trueResult = "couldn't find an accessibility statement linked on the site";
  } else if (notes.includes("pdf admissions: yes")) {
    commonIssue = "hard-to-use mobile admissions forms";
    trueResult = "noticed the admissions form relies on a downloadable PDF rather than a mobile-friendly page";
  } else if (notes.includes("http 4") || notes.includes("http 5") || notes.includes("unreachable") || notes.includes("no website")) {
    commonIssue = "outdated or hard-to-reach directory pages";
    trueResult = "saw your listed web link is currently unavailable";
  }

  return [
    greeting,
    "",
    `Quick follow-up. One thing we see on many school sites is ${commonIssue}. I checked yours and ${trueResult}.`,
    "",
    "The free health check is still on offer if it would help. I can send it within 48 hours.",
    "",
    senderName.trim() || "Techmire Team",
  ].join("\n");
}

export function buildFollowup2Body(lead: LeadRow, senderName: string): string {
  const greeting = lead.firstName ? `Hi ${lead.firstName},` : "Hi Headteacher,";
  return [
    greeting,
    "",
    "I won't keep emailing. If a website or admissions review would be useful later in the year, just reply to this email and I'll pick it up.",
    "",
    "Best wishes for the term,",
    senderName.trim() || "Techmire Team",
  ].join("\n");
}

export interface MailboxConfig {
  senderName: string;
  senderEmail: string;
  smtpHost: string;
  smtpPort: number;
  smtpUseSsl: boolean;
  smtpUser: string;
  smtpPassword: string;
  imapHost: string;
  imapPort: number;
  imapUser: string;
  imapPassword: string;
}

export interface SendMailResult {
  messageId: string;
  sentAtDate: string;
  dryRun: boolean;
}

function buildRfc822Raw(params: {
  from: string;
  to: string;
  subject: string;
  body: string;
  messageId: string;
  inReplyTo?: string;
  references?: string[];
}): string {
  const lines = [
    `From: ${params.from}`,
    `To: ${params.to}`,
    `Subject: ${params.subject}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: ${params.messageId}`,
    ...(params.inReplyTo ? [`In-Reply-To: ${params.inReplyTo}`] : []),
    ...(params.references?.length ? [`References: ${params.references.join(" ")}`] : []),
    `MIME-Version: 1.0`,
    `Content-Type: text/plain; charset=utf-8`,
    `Content-Transfer-Encoding: 8bit`,
    "",
    params.body.trim(),
    "",
  ];
  return lines.join("\r\n");
}

async function appendToImapSent(
  mailbox: MailboxConfig,
  rawMessage: string,
  log: (msg: string) => void
): Promise<void> {
  if (!mailbox.imapHost || !mailbox.imapUser || !mailbox.imapPassword) {
    log("Skipping IMAP Sent append: IMAP credentials not configured.");
    return;
  }
  const client = new ImapFlow({
    host: mailbox.imapHost,
    port: mailbox.imapPort,
    secure: mailbox.imapPort === 993,
    auth: { user: mailbox.imapUser, pass: mailbox.imapPassword },
    logger: false,
  });

  try {
    await client.connect();
    const boxes = await client.list();
    let sentPath = boxes.find((b) => b.specialUse === "\\Sent")?.path;
    if (!sentPath) {
      const lowerMap = new Map(boxes.map((b) => [b.path.toLowerCase(), b.path]));
      sentPath = lowerMap.get("inbox.sent") || lowerMap.get("sent") || lowerMap.get("sent items") || "INBOX.Sent";
    }
    await client.append(sentPath, Buffer.from(rawMessage, "utf8"), ["\\Seen"]);
    log(`Saved sent copy to IMAP folder '${sentPath}'.`);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    log(`[WARN] Non-fatal IMAP Sent append failed: ${msg}`);
  } finally {
    await client.logout().catch(() => {});
  }
}

export async function sendOutreachEmail(params: {
  mailbox: MailboxConfig;
  toEmail: string;
  subject: string;
  body: string;
  dryRun: boolean;
  inReplyTo?: string;
  references?: string[];
  log: (msg: string) => void;
}): Promise<SendMailResult> {
  validateNoPlaceholders(params.subject, params.body);
  const domain = params.mailbox.senderEmail.split("@")[1] || "techmiresolutions.com";
  const messageId = `<${Date.now()}.${crypto.randomBytes(6).toString("hex")}@${domain}>`;
  const sentAtDate = getUkClockInfo().dateIso;
  const fromHeader = params.mailbox.senderName
    ? `"${params.mailbox.senderName.replace(/"/g, "")}" <${params.mailbox.senderEmail}>`
    : params.mailbox.senderEmail;

  if (params.dryRun) {
    params.log(`[DRY RUN] To=${params.toEmail} | Subject=${params.subject} | MsgID=${messageId}`);
    return { messageId, sentAtDate, dryRun: true };
  }

  if (!params.mailbox.smtpHost || !params.mailbox.smtpUser || !params.mailbox.smtpPassword) {
    throw new Error("Missing SMTP host, user, or password in My Settings.");
  }

  const transporter = nodemailer.createTransport({
    host: params.mailbox.smtpHost,
    port: params.mailbox.smtpPort,
    secure: params.mailbox.smtpUseSsl,
    auth: {
      user: params.mailbox.smtpUser,
      pass: params.mailbox.smtpPassword,
    },
    connectionTimeout: 25000,
    greetingTimeout: 25000,
  });

  // 3-attempt retry with exponential backoff on DNS / connection errors
  let delayMs = 2000;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      await transporter.sendMail({
        from: fromHeader,
        to: params.toEmail.trim(),
        subject: params.subject.trim(),
        text: `${params.body.trim()}\n`,
        messageId,
        inReplyTo: params.inReplyTo,
        references: params.references,
      });
      break;
    } catch (err: unknown) {
      const code = (err as { code?: string })?.code || "";
      const transient = ["ENOTFOUND", "EAI_AGAIN", "ECONNRESET", "ETIMEDOUT", "ECONNREFUSED", "ESOCKET"].includes(code);
      if (!transient || attempt === 3) throw err;
      params.log(`[WARN] Transient SMTP error (${code}); retrying in ${delayMs / 1000}s...`);
      await new Promise((r) => setTimeout(r, delayMs));
      delayMs *= 2;
    }
  }

  const rawMsg = buildRfc822Raw({
    from: fromHeader,
    to: params.toEmail.trim(),
    subject: params.subject.trim(),
    body: params.body,
    messageId,
    inReplyTo: params.inReplyTo,
    references: params.references,
  });
  await appendToImapSent(params.mailbox, rawMsg, params.log);

  return { messageId, sentAtDate, dryRun: false };
}
