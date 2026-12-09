import path from "path";

export const VALID_TABS = [
  "Independent schools",
  "Colleges and 16-19",
  "Academies and free schools",
] as const;

export type AssignedTab = (typeof VALID_TABS)[number];

export const VALID_ROLES = ["admin", "intern"] as const;
export type UserRole = (typeof VALID_ROLES)[number];

export const VALID_ACTIONS = [
  "verified",
  "email_1",
  "followup",
  "reply",
  "opt_out",
  "bounce",
] as const;

export type ActivityAction = (typeof VALID_ACTIONS)[number];

export interface AppConfig {
  appSecretKey: string;
  spreadsheetId: string;
  googleCredentialsPath: string;
  geminiApiKey: string;
  geminiModel: string;
  groqApiKey: string;
  groqModel: string;
  timezone: string;
  workStartTime: string;
  workEndTime: string;
  minDelaySeconds: number;
  maxDelaySeconds: number;
  followup1Days: number;
  followup2Days: number;
  imapLookbackDays: number;
  scrapeTimeoutMs: number;
}

export function getAppConfig(): AppConfig {
  const cwd = process.cwd();
  const rawCreds = (process.env.GOOGLE_CREDENTIALS_PATH || "credentials.json").trim();
  const googleCredentialsPath = path.isAbsolute(rawCreds)
    ? rawCreds
    : path.resolve(cwd, rawCreds);

  return {
    appSecretKey: (process.env.APP_SECRET_KEY || "").trim(),
    spreadsheetId: (process.env.SPREADSHEET_ID || "").trim(),
    googleCredentialsPath,
    geminiApiKey: (process.env.GEMINI_API_KEY || "").trim(),
    geminiModel: (process.env.GEMINI_MODEL || "gemini-3.5-flash-lite").trim(),
    groqApiKey: (process.env.GROQ_API_KEY || "").trim(),
    groqModel: (process.env.GROQ_MODEL || "llama-3.3-70b-versatile").trim(),
    timezone: (process.env.TIMEZONE || "Europe/London").trim(),
    workStartTime: (process.env.WORK_START_TIME || "08:30").trim(),
    workEndTime: (process.env.WORK_END_TIME || "15:30").trim(),
    minDelaySeconds: Math.max(0, Number.parseInt(process.env.MIN_DELAY_SECONDS || "180", 10) || 180),
    maxDelaySeconds: Math.max(0, Number.parseInt(process.env.MAX_DELAY_SECONDS || "300", 10) || 300),
    followup1Days: Math.max(1, Number.parseInt(process.env.FOLLOWUP1_DAYS || "5", 10) || 5),
    followup2Days: Math.max(1, Number.parseInt(process.env.FOLLOWUP2_DAYS || "7", 10) || 7),
    imapLookbackDays: Math.max(1, Number.parseInt(process.env.IMAP_LOOKBACK_DAYS || "14", 10) || 14),
    scrapeTimeoutMs: Math.max(2000, (Number.parseInt(process.env.SCRAPE_TIMEOUT_SECONDS || "10", 10) || 10) * 1000),
  };
}
