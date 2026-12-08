import { google, sheets_v4 } from "googleapis";
import { getAppConfig } from "./config";
import { WeeklyActionCounts } from "./db";

export const COL_LETTERS = {
  school_name: "B",
  website_address: "J",
  email_2015: "K",
  assigned_to: "O",
  outreach_status: "P",
  notes: "Q",
  contact_name: "R",
  contact_role: "S",
  contact_email: "T",
  last_contact_date: "U",
  next_action_date: "V",
  subject_line_used: "W",
  call_notes_link: "X",
  draft_subject: "Y",
  draft_body: "Z",
  thread_message_id: "AA",
  reply_snippet: "AB",
} as const;

export type SheetField = keyof typeof COL_LETTERS;

const HELPER_HEADERS: Array<[string, string]> = [
  ["Y", "Draft Subject"],
  ["Z", "Draft Body"],
  ["AA", "Thread / Message ID"],
  ["AB", "Reply Snippet"],
];

export const SCORECARD_TAB_NAME = "Weekly scorecard";

export const STATUS_PENDING = "Pending";
export const STATUS_VERIFIED = "Verified";
export const STATUS_SENT = "Sent";
export const STATUS_FOLLOWUP_1 = "FollowUp1";
export const STATUS_FOLLOWUP_2 = "FollowUp2";
export const STATUS_REPLIED = "Replied";
export const STATUS_BOUNCED = "Bounced";
export const STATUS_OPT_OUT = "Opt-Out";
export const STATUS_CLOSED_NO_REPLY = "Closed - No Reply";
export const STATUS_SKIPPED = "Skipped";

export const ACTIVE_SENT_STATUSES = new Set([STATUS_SENT, STATUS_FOLLOWUP_1, STATUS_FOLLOWUP_2]);
export const FOLLOWUP_ELIGIBLE_STATUSES = new Set([STATUS_SENT, STATUS_FOLLOWUP_1]);

const HONORIFICS = new Set([
  "mr", "mrs", "ms", "miss", "mx", "dr", "prof",
  "professor", "rev", "reverend", "sir", "dame",
]);

function colLetterToIndex(letter: string): number {
  let idx = 0;
  for (const ch of letter.toUpperCase()) {
    idx = idx * 26 + (ch.charCodeAt(0) - 64);
  }
  return idx - 1;
}

function indexToColLetter(idxZeroBased: number): string {
  let n = idxZeroBased + 1;
  let out = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

const COL_INDICES: Record<SheetField, number> = Object.fromEntries(
  Object.entries(COL_LETTERS).map(([k, v]) => [k, colLetterToIndex(v)])
) as Record<SheetField, number>;

export interface LeadRow {
  rowNumber: number;
  schoolName: string;
  websiteAddress: string;
  email2015: string;
  assignedTo: string;
  outreachStatus: string;
  notes: string;
  contactName: string;
  contactRole: string;
  contactEmail: string;
  lastContactDate: string;
  nextActionDate: string;
  subjectLineUsed: string;
  callNotesLink: string;
  draftSubject: string;
  draftBody: string;
  threadMessageId: string;
  replySnippet: string;
  targetEmail: string;
  recommendedOffer: string;
  firstName: string | null;
}

export function extractFirstName(contactName: string): string | null {
  const cleaned = contactName.trim().replace(/[\[\]]/g, "");
  if (!cleaned) return null;
  const tokens = cleaned
    .split(/\s+/)
    .map((t) => t.replace(/^[.,]+|[.,]+$/g, ""))
    .filter(Boolean);
  if (!tokens.length) return null;

  const firstLower = tokens[0].toLowerCase();
  if (HONORIFICS.has(firstLower)) {
    if (tokens.length >= 3) return tokens[1];
    if (tokens.length === 2) return `${tokens[0]} ${tokens[1]}`;
    return null;
  }
  if (tokens[0].length >= 2 && /^[a-zA-Z'-]+$/.test(tokens[0])) {
    return tokens[0];
  }
  return null;
}

function cell(row: string[], field: SheetField): string {
  const idx = COL_INDICES[field];
  return idx < row.length ? String(row[idx] ?? "").trim() : "";
}

export function rowToLead(rowNumber: number, row: string[]): LeadRow {
  const contactEmail = cell(row, "contact_email");
  const email2015 = cell(row, "email_2015");
  const contactName = cell(row, "contact_name");
  const notes = cell(row, "notes");
  const offerMatch = notes.match(/Offer\s*[:=]\s*(Website|Gradewise AI|IMS)/i);

  return {
    rowNumber,
    schoolName: cell(row, "school_name"),
    websiteAddress: cell(row, "website_address"),
    email2015,
    assignedTo: cell(row, "assigned_to"),
    outreachStatus: cell(row, "outreach_status"),
    notes,
    contactName,
    contactRole: cell(row, "contact_role"),
    contactEmail,
    lastContactDate: cell(row, "last_contact_date"),
    nextActionDate: cell(row, "next_action_date"),
    subjectLineUsed: cell(row, "subject_line_used"),
    callNotesLink: cell(row, "call_notes_link"),
    draftSubject: cell(row, "draft_subject"),
    draftBody: cell(row, "draft_body"),
    threadMessageId: cell(row, "thread_message_id"),
    replySnippet: cell(row, "reply_snippet"),
    targetEmail: (contactEmail || email2015).trim(),
    recommendedOffer: offerMatch ? offerMatch[1] : "",
    firstName: extractFirstName(contactName),
  };
}

export function isReadyForResearch(lead: LeadRow): boolean {
  const st = lead.outreachStatus.trim().toLowerCase();
  return (
    (st === "" || st === "pending" || st === "verified") &&
    !lead.draftBody.trim() &&
    Boolean(lead.schoolName.trim())
  );
}

export function isReadyForSend(lead: LeadRow): boolean {
  const st = lead.outreachStatus.trim().toLowerCase();
  return (
    (st === "" || st === "pending" || st === "verified") &&
    Boolean(lead.draftBody.trim()) &&
    Boolean(lead.draftSubject.trim()) &&
    Boolean(lead.targetEmail.trim())
  );
}

export function isDueForFollowup(lead: LeadRow, todayIso: string): boolean {
  if (!FOLLOWUP_ELIGIBLE_STATUSES.has(lead.outreachStatus.trim())) return false;
  if (!lead.targetEmail.trim()) return false;
  const due = lead.nextActionDate.trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(due)) return false;
  return due <= todayIso;
}

export function appendNoteLine(existing: string, message: string, maxChars = 1500): string {
  const stamp = new Date().toISOString().slice(0, 16).replace("T", " ");
  const entry = `[${stamp}] ${message.trim()}`;
  const combined = existing.trim() ? `${existing.trim()}\n${entry}` : entry;
  return combined.length > maxChars ? "..." + combined.slice(-(maxChars - 3)) : combined;
}

// Global concurrency mutex across all users writing to the shared Google Sheet
class AsyncMutex {
  private chain: Promise<void> = Promise.resolve();

  async run<T>(fn: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const next = new Promise<void>((res) => {
      release = res;
    });
    const prev = this.chain;
    this.chain = this.chain.then(() => next);
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }
}

const globalForSheets = globalThis as unknown as { __sheetsMutex?: AsyncMutex };
const sheetsMutex = globalForSheets.__sheetsMutex || new AsyncMutex();
globalForSheets.__sheetsMutex = sheetsMutex;

async function withSheetsRetry<T>(fn: () => Promise<T>, maxAttempts = 5): Promise<T> {
  let delayMs = 2000;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await sheetsMutex.run(fn);
    } catch (err: unknown) {
      const status =
        (err as { code?: number; status?: number; response?: { status?: number } })?.code ||
        (err as { status?: number })?.status ||
        (err as { response?: { status?: number } })?.response?.status;
      const retryable = status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
      if (!retryable || attempt === maxAttempts) {
        throw err;
      }
      await new Promise((r) => setTimeout(r, delayMs));
      delayMs = Math.min(delayMs * 2, 32000);
    }
  }
  throw new Error("Unreachable Google Sheets retry state");
}

function escapeSheetTitle(tabName: string): string {
  return `'${tabName.replace(/'/g, "''")}'`;
}

export class SharedSheetsClient {
  private sheetsApi: sheets_v4.Sheets;
  private spreadsheetId: string;

  constructor() {
    const cfg = getAppConfig();
    if (!cfg.spreadsheetId) {
      throw new Error("SPREADSHEET_ID is required in .env.");
    }
    this.spreadsheetId = cfg.spreadsheetId;
    const auth = new google.auth.GoogleAuth({
      keyFile: cfg.googleCredentialsPath,
      scopes: ["https://www.googleapis.com/auth/spreadsheets"],
    });
    this.sheetsApi = google.sheets({ version: "v4", auth });
  }

  async ensureHelperColumns(tabName: string): Promise<void> {
    await withSheetsRetry(async () => {
      const meta = await this.sheetsApi.spreadsheets.get({
        spreadsheetId: this.spreadsheetId,
        fields: "sheets.properties(sheetId,title,gridProperties.columnCount)",
      });
      const sheetProps = (meta.data.sheets || []).find(
        (s) => s.properties?.title === tabName
      )?.properties;
      const currentCols = sheetProps?.gridProperties?.columnCount ?? 26;
      if (sheetProps?.sheetId !== undefined && sheetProps.sheetId !== null && currentCols < 28) {
        await this.sheetsApi.spreadsheets.batchUpdate({
          spreadsheetId: this.spreadsheetId,
          requestBody: {
            requests: [
              {
                appendDimension: {
                  sheetId: sheetProps.sheetId,
                  dimension: "COLUMNS",
                  length: 28 - currentCols,
                },
              },
            ],
          },
        });
      }

      const range = `${escapeSheetTitle(tabName)}!A1:AB1`;
      const res = await this.sheetsApi.spreadsheets.values.get({
        spreadsheetId: this.spreadsheetId,
        range,
      });
      const headerRow = (res.data.values?.[0] || []) as string[];
      const updates: Array<{ range: string; values: string[][] }> = [];
      for (const [colLetter, title] of HELPER_HEADERS) {
        const idx = colLetterToIndex(colLetter);
        const current = idx < headerRow.length ? String(headerRow[idx] || "").trim() : "";
        if (!current) {
          updates.push({
            range: `${escapeSheetTitle(tabName)}!${colLetter}1`,
            values: [[title]],
          });
        }
      }
      if (updates.length > 0) {
        await this.sheetsApi.spreadsheets.values.batchUpdate({
          spreadsheetId: this.spreadsheetId,
          requestBody: {
            valueInputOption: "RAW",
            data: updates,
          },
        });
      }
    });
  }

  async fetchAllLeads(tabName: string): Promise<LeadRow[]> {
    await this.ensureHelperColumns(tabName);
    const rows = await withSheetsRetry(async () => {
      const res = await this.sheetsApi.spreadsheets.values.get({
        spreadsheetId: this.spreadsheetId,
        range: `${escapeSheetTitle(tabName)}!A:AB`,
      });
      return (res.data.values || []) as string[][];
    });

    const leads: LeadRow[] = [];
    for (let i = 1; i < rows.length; i++) {
      const raw = rows[i];
      if (!raw || !raw.some((c) => String(c || "").trim() !== "")) continue;
      leads.push(rowToLead(i + 1, raw.map((c) => String(c ?? ""))));
    }
    return leads;
  }

  async updateFields(
    tabName: string,
    rowNumber: number,
    fields: Partial<Record<SheetField, string>>
  ): Promise<void> {
    const entries = Object.entries(fields) as Array<[SheetField, string | undefined]>;
    if (entries.length === 0) return;
    const data = entries.map(([field, val]) => ({
      range: `${escapeSheetTitle(tabName)}!${COL_LETTERS[field]}${rowNumber}`,
      values: [[val ?? ""]],
    }));

    await withSheetsRetry(async () => {
      await this.sheetsApi.spreadsheets.values.batchUpdate({
        spreadsheetId: this.spreadsheetId,
        requestBody: {
          valueInputOption: "RAW",
          data,
        },
      });
    });
  }

  async syncWeeklyScorecard(params: {
    displayName: string;
    weekStarting: string;
    counts: WeeklyActionCounts;
  }): Promise<number> {
    return withSheetsRetry(async () => {
      // Ensure Weekly scorecard tab exists
      const meta = await this.sheetsApi.spreadsheets.get({
        spreadsheetId: this.spreadsheetId,
        fields: "sheets.properties.title",
      });
      const titles = (meta.data.sheets || []).map((s) => s.properties?.title || "");
      if (!titles.includes(SCORECARD_TAB_NAME)) {
        await this.sheetsApi.spreadsheets.batchUpdate({
          spreadsheetId: this.spreadsheetId,
          requestBody: {
            requests: [{ addSheet: { properties: { title: SCORECARD_TAB_NAME } } }],
          },
        });
      }

      const tabRange = `${escapeSheetTitle(SCORECARD_TAB_NAME)}!A:Z`;
      const res = await this.sheetsApi.spreadsheets.values.get({
        spreadsheetId: this.spreadsheetId,
        range: tabRange,
      });
      let allRows = (res.data.values || []) as string[][];
      if (allRows.length === 0) {
        const defaultHeaders = [
          "Week starting",
          "Intern",
          "Verified",
          "Email 1 sent",
          "Follow-ups sent",
          "Replies",
          "Opt-outs",
          "Bounces",
        ];
        await this.sheetsApi.spreadsheets.values.update({
          spreadsheetId: this.spreadsheetId,
          range: `${escapeSheetTitle(SCORECARD_TAB_NAME)}!A1:H1`,
          valueInputOption: "RAW",
          requestBody: { values: [defaultHeaders] },
        });
        allRows = [defaultHeaders];
      }

      const headers = allRows[0].map((h) => String(h || "").trim().toLowerCase());
      const colMap = new Map<number, keyof WeeklyActionCounts>();
      headers.forEach((h, idx) => {
        if (!h) return;
        if (h.includes("verified")) colMap.set(idx, "verified");
        else if (h.includes("follow")) colMap.set(idx, "followup");
        else if (h.includes("email") || h.includes("sent")) colMap.set(idx, "email_1");
        else if (h.includes("repl")) colMap.set(idx, "reply");
        else if (h.includes("opt")) colMap.set(idx, "opt_out");
        else if (h.includes("bounc")) colMap.set(idx, "bounce");
      });

      let targetRow: number | null = null;
      for (let i = 1; i < allRows.length; i++) {
        const wk = String(allRows[i][0] || "").trim();
        const intern = String(allRows[i][1] || "").trim();
        if (wk === params.weekStarting && intern.toLowerCase() === params.displayName.trim().toLowerCase()) {
          targetRow = i + 1;
          break;
        }
      }

      if (targetRow === null) {
        for (let i = 1; i < allRows.length; i++) {
          if (!allRows[i].some((c) => String(c || "").trim() !== "")) {
            targetRow = i + 1;
            break;
          }
        }
        if (targetRow === null) targetRow = allRows.length + 1;
      }

      const data: Array<{ range: string; values: Array<Array<string | number>> }> = [
        { range: `${escapeSheetTitle(SCORECARD_TAB_NAME)}!A${targetRow}`, values: [[params.weekStarting]] },
        { range: `${escapeSheetTitle(SCORECARD_TAB_NAME)}!B${targetRow}`, values: [[params.displayName.trim()]] },
      ];
      for (const [idx, key] of colMap.entries()) {
        const colLetter = indexToColLetter(idx);
        data.push({
          range: `${escapeSheetTitle(SCORECARD_TAB_NAME)}!${colLetter}${targetRow}`,
          values: [[params.counts[key] ?? 0]],
        });
      }

      await this.sheetsApi.spreadsheets.values.batchUpdate({
        spreadsheetId: this.spreadsheetId,
        requestBody: {
          valueInputOption: "USER_ENTERED",
          data,
        },
      });
      return targetRow;
    });
  }
}
