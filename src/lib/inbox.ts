import { ImapFlow } from "imapflow";
import { simpleParser } from "mailparser";
import { getAppConfig } from "./config";
import { MailboxConfig } from "./mailer";
import {
  ACTIVE_SENT_STATUSES,
  appendNoteLine,
  LeadRow,
  SharedSheetsClient,
  STATUS_BOUNCED,
  STATUS_OPT_OUT,
  STATUS_REPLIED,
} from "./sheets";

const BOUNCE_SENDERS = [
  "mailer-daemon",
  "mail-daemon",
  "postmaster",
  "mail delivery subsystem",
  "mail delivery system",
  "microsoftexchange",
];

const BOUNCE_SUBJECT_RE =
  /(undeliverable|delivery status notification|mail delivery fail|failure notice|returned mail|delivery has failed|couldn't be delivered|could not be delivered|address not found|user unknown|delivery failure|message not delivered|permanent error)/i;

const AUTO_REPLY_RE =
  /^\s*(automatic reply|out of office|auto[- ]?reply|auto:|autoreply|away from the office)\b/i;

const OPT_OUT_EXACT = new Set([
  "no",
  "no thanks",
  "no thank you",
  "no, thanks",
  "no, thank you",
  "not interested",
  "unsubscribe",
  "opt out",
  "opt-out",
  "remove",
  "stop",
]);

const OPT_OUT_PHRASE_RE =
  /\b(unsubscribe|opt[- ]?out|please remove (?:us|me|our email|this address)|remove (?:us|me) from (?:your|this) list|do not contact|don't contact|stop emailing|take (?:us|me) off)\b/i;

export interface InboxSyncEvent {
  rowNumber: number;
  schoolName: string;
  email: string;
  status: "Replied" | "Opt-Out" | "Bounced";
  snippet: string;
}

export interface InboxSyncSummary {
  scanned: number;
  replied: InboxSyncEvent[];
  optedOut: InboxSyncEvent[];
  bounced: InboxSyncEvent[];
}

function normMsgId(raw: string): string {
  return raw.trim().replace(/^<|>$/g, "").toLowerCase();
}

export async function syncInboxForTab(params: {
  mailbox: MailboxConfig;
  sheets: SharedSheetsClient;
  tabName: string;
  log: (msg: string) => void;
}): Promise<InboxSyncSummary> {
  const cfg = getAppConfig();
  if (!params.mailbox.imapHost || !params.mailbox.imapUser || !params.mailbox.imapPassword) {
    throw new Error("Missing IMAP host, user, or password in My Settings.");
  }

  const leads = await params.sheets.fetchAllLeads(params.tabName);
  const activeLeads = leads.filter((l) => ACTIVE_SENT_STATUSES.has(l.outreachStatus.trim()));
  const msgIdMap = new Map<string, LeadRow>();
  const emailMap = new Map<string, LeadRow>();

  for (const lead of activeLeads) {
    if (lead.targetEmail) {
      emailMap.set(lead.targetEmail.toLowerCase(), lead);
    }
    for (const mid of lead.threadMessageId.split(/[\s,]+/)) {
      const norm = normMsgId(mid);
      if (norm) msgIdMap.set(norm, lead);
    }
  }

  const summary: InboxSyncSummary = {
    scanned: 0,
    replied: [],
    optedOut: [],
    bounced: [],
  };

  if (activeLeads.length === 0) {
    params.log("No active sent leads on this tab to match against INBOX.");
    return summary;
  }

  const sinceDate = new Date();
  sinceDate.setDate(sinceDate.getDate() - cfg.imapLookbackDays);

  const client = new ImapFlow({
    host: params.mailbox.imapHost,
    port: params.mailbox.imapPort,
    secure: params.mailbox.imapPort === 993,
    auth: { user: params.mailbox.imapUser, pass: params.mailbox.imapPassword },
    logger: false,
  });

  const updatedRows = new Set<number>();

  try {
    await client.connect();
    const lock = await client.getMailboxLock("INBOX");
    try {
      const uids = await client.search({ since: sinceDate }, { uid: true });
      const uidList = Array.isArray(uids) ? uids : [];
      summary.scanned = uidList.length;
      params.log(`Scanning ${uidList.length} recent INBOX message(s)...`);

      if (uidList.length > 0) {
        for await (const msg of client.fetch(uidList, { source: true, uid: true }, { uid: true })) {
          if (!msg.source) continue;
          const parsed = await simpleParser(msg.source);
          const subject = String(parsed.subject || "");
          const fromText = String(parsed.from?.text || "").toLowerCase();
          const fromAddr = String(parsed.from?.value?.[0]?.address || "").toLowerCase();
          const bodyText = String(parsed.text || "").replace(/\s+/g, " ").trim();
          const snippet = bodyText.slice(0, 250);

          const refIds: string[] = [];
          if (parsed.inReplyTo) refIds.push(normMsgId(String(parsed.inReplyTo)));
          const refs = Array.isArray(parsed.references)
            ? parsed.references
            : parsed.references
            ? [parsed.references]
            : [];
          for (const r of refs) refIds.push(normMsgId(String(r)));

          const isBounce =
            BOUNCE_SENDERS.some((k) => fromText.includes(k) || fromAddr.includes(k)) ||
            BOUNCE_SUBJECT_RE.test(subject);

          if (isBounce) {
            let matched: LeadRow | undefined;
            for (const id of refIds) {
              if (msgIdMap.has(id)) {
                matched = msgIdMap.get(id);
                break;
              }
            }
            if (!matched) {
              const foundAddrs = bodyText.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g) || [];
              for (const a of foundAddrs) {
                const candidate = emailMap.get(a.toLowerCase());
                if (candidate) {
                  matched = candidate;
                  break;
                }
              }
            }
            if (matched && !updatedRows.has(matched.rowNumber)) {
              updatedRows.add(matched.rowNumber);
              await params.sheets.updateFields(params.tabName, matched.rowNumber, {
                outreach_status: STATUS_BOUNCED,
                next_action_date: "",
                reply_snippet: subject.slice(0, 250),
                notes: appendNoteLine(matched.notes, `CHECK detected bounce (${subject.slice(0, 80)})`),
              });
              summary.bounced.push({
                rowNumber: matched.rowNumber,
                schoolName: matched.schoolName,
                email: matched.targetEmail,
                status: "Bounced",
                snippet: subject.slice(0, 250),
              });
            }
            continue;
          }

          let matched: LeadRow | undefined;
          for (const id of refIds) {
            if (msgIdMap.has(id)) {
              matched = msgIdMap.get(id);
              break;
            }
          }
          if (!matched && fromAddr) {
            matched = emailMap.get(fromAddr);
          }
          if (!matched || updatedRows.has(matched.rowNumber)) continue;

          if (AUTO_REPLY_RE.test(subject) || parsed.headers.has("auto-submitted")) {
            continue;
          }

          const firstLine = bodyText.split(/[\r\n]+/)[0]?.trim().toLowerCase() || "";
          const isOptOut = OPT_OUT_EXACT.has(firstLine) || OPT_OUT_PHRASE_RE.test(snippet);

          updatedRows.add(matched.rowNumber);
          if (isOptOut) {
            await params.sheets.updateFields(params.tabName, matched.rowNumber, {
              outreach_status: STATUS_OPT_OUT,
              next_action_date: "",
              reply_snippet: snippet,
              notes: appendNoteLine(matched.notes, `CHECK detected PECR opt-out from ${fromAddr}`),
            });
            summary.optedOut.push({
              rowNumber: matched.rowNumber,
              schoolName: matched.schoolName,
              email: fromAddr || matched.targetEmail,
              status: "Opt-Out",
              snippet,
            });
          } else {
            await params.sheets.updateFields(params.tabName, matched.rowNumber, {
              outreach_status: STATUS_REPLIED,
              next_action_date: "",
              reply_snippet: snippet,
              notes: appendNoteLine(matched.notes, `CHECK detected reply from ${fromAddr}`),
            });
            summary.replied.push({
              rowNumber: matched.rowNumber,
              schoolName: matched.schoolName,
              email: fromAddr || matched.targetEmail,
              status: "Replied",
              snippet,
            });
          }
        }
      }
    } finally {
      lock.release();
    }
  } finally {
    await client.logout().catch(() => {});
  }

  return summary;
}
