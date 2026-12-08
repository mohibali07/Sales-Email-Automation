import fs from "fs";
import path from "path";
import { DatabaseSync } from "node:sqlite";
import {
  ActivityAction,
  AssignedTab,
  UserRole,
  VALID_ACTIONS,
  VALID_ROLES,
  VALID_TABS,
} from "./config";
import { decryptSecret, encryptSecret, hashPassword, verifyPassword } from "./crypto";

export interface UserRow {
  id: number;
  username: string;
  password_hash: string;
  display_name: string;
  role: UserRole;
  assigned_tab: AssignedTab;
  sender_name: string;
  sender_email: string;
  smtp_host: string;
  smtp_port: number;
  smtp_use_ssl: number;
  smtp_user: string;
  smtp_password_enc: string;
  imap_host: string;
  imap_port: number;
  imap_user: string;
  imap_password_enc: string;
  gemini_api_key_enc: string;
  groq_api_key_enc: string;
  dry_run: number;
  created_at: string;
}

export interface PublicUser {
  id: number;
  username: string;
  display_name: string;
  role: UserRole;
  assigned_tab: AssignedTab;
  sender_name: string;
  sender_email: string;
  smtp_host: string;
  smtp_port: number;
  smtp_use_ssl: boolean;
  smtp_user: string;
  has_smtp_password: boolean;
  imap_host: string;
  imap_port: number;
  imap_user: string;
  has_imap_password: boolean;
  has_gemini_api_key: boolean;
  has_groq_api_key: boolean;
  dry_run: boolean;
  created_at: string;
}

export function toPublicUser(u: UserRow): PublicUser {
  return {
    id: u.id,
    username: u.username,
    display_name: u.display_name,
    role: u.role,
    assigned_tab: u.assigned_tab,
    sender_name: u.sender_name,
    sender_email: u.sender_email,
    smtp_host: u.smtp_host,
    smtp_port: u.smtp_port,
    smtp_use_ssl: Boolean(u.smtp_use_ssl),
    smtp_user: u.smtp_user,
    has_smtp_password: Boolean(u.smtp_password_enc),
    imap_host: u.imap_host,
    imap_port: u.imap_port,
    imap_user: u.imap_user,
    has_imap_password: Boolean(u.imap_password_enc),
    has_gemini_api_key: Boolean(u.gemini_api_key_enc),
    has_groq_api_key: Boolean(u.groq_api_key_enc),
    dry_run: Boolean(u.dry_run),
    created_at: u.created_at,
  };
}

export function mondayOfWeek(isoDate: string): string {
  const d = new Date(`${isoDate.slice(0, 10)}T12:00:00Z`);
  const day = d.getUTCDay(); // 0=Sun .. 6=Sat
  const diffToMonday = day === 0 ? -6 : 1 - day;
  d.setUTCDate(d.getUTCDate() + diffToMonday);
  return d.toISOString().slice(0, 10);
}

const globalForDb = globalThis as unknown as { __outreachDb?: DatabaseSync };

export function getDb(customPath?: string): DatabaseSync {
  if (!customPath && globalForDb.__outreachDb) {
    return globalForDb.__outreachDb;
  }
  const dbPath = customPath || path.resolve(process.cwd(), "data", "app.db");
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA foreign_keys = ON;");

  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL UNIQUE COLLATE NOCASE,
      password_hash TEXT NOT NULL,
      display_name TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'intern',
      assigned_tab TEXT NOT NULL,
      sender_name TEXT NOT NULL DEFAULT '',
      sender_email TEXT NOT NULL DEFAULT '',
      smtp_host TEXT NOT NULL DEFAULT 'smtp.hostinger.com',
      smtp_port INTEGER NOT NULL DEFAULT 465,
      smtp_use_ssl INTEGER NOT NULL DEFAULT 1,
      smtp_user TEXT NOT NULL DEFAULT '',
      smtp_password_enc TEXT NOT NULL DEFAULT '',
      imap_host TEXT NOT NULL DEFAULT 'imap.hostinger.com',
      imap_port INTEGER NOT NULL DEFAULT 993,
      imap_user TEXT NOT NULL DEFAULT '',
      imap_password_enc TEXT NOT NULL DEFAULT '',
      gemini_api_key_enc TEXT NOT NULL DEFAULT '',
      groq_api_key_enc TEXT NOT NULL DEFAULT '',
      dry_run INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS activity_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      date TEXT NOT NULL,
      week_starting TEXT NOT NULL,
      tab_name TEXT NOT NULL,
      row_num INTEGER NOT NULL,
      action TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_activity_user_week ON activity_logs (user_id, week_starting);
    CREATE INDEX IF NOT EXISTS idx_activity_user_date ON activity_logs (user_id, date);
  `);

  if (!customPath) {
    globalForDb.__outreachDb = db;
  }
  return db;
}

export function getUserById(id: number, db = getDb()): UserRow | null {
  return (db.prepare("SELECT * FROM users WHERE id = ?").get(id) as UserRow | undefined) ?? null;
}

export function getUserByUsername(username: string, db = getDb()): UserRow | null {
  return (
    (db
      .prepare("SELECT * FROM users WHERE username = ? COLLATE NOCASE")
      .get(username.trim().toLowerCase()) as UserRow | undefined) ?? null
  );
}

export function listUsers(db = getDb()): UserRow[] {
  return db.prepare("SELECT * FROM users ORDER BY id ASC").all() as unknown as UserRow[];
}

export function authenticateUser(username: string, password: string, db = getDb()): UserRow | null {
  const user = getUserByUsername(username, db);
  if (!user) return null;
  if (!verifyPassword(password, user.password_hash)) return null;
  return user;
}

export interface CreateUserInput {
  username: string;
  password: string;
  display_name: string;
  role?: UserRole;
  assigned_tab?: AssignedTab;
  sender_name?: string;
  sender_email?: string;
  smtp_host?: string;
  smtp_port?: number;
  smtp_use_ssl?: boolean;
  smtp_user?: string;
  smtp_password?: string;
  imap_host?: string;
  imap_port?: number;
  imap_user?: string;
  imap_password?: string;
  gemini_api_key?: string;
  groq_api_key?: string;
  dry_run?: boolean;
  secretKey: string;
}

export function createUser(input: CreateUserInput, db = getDb()): UserRow {
  const role = input.role || "intern";
  const tab = input.assigned_tab || VALID_TABS[0];
  if (!VALID_ROLES.includes(role)) throw new Error(`Invalid role: ${role}`);
  if (!VALID_TABS.includes(tab)) throw new Error(`Invalid tab: ${tab}`);

  const pwHash = hashPassword(input.password);
  const smtpEnc = input.smtp_password ? encryptSecret(input.smtp_password, input.secretKey) : "";
  const imapEnc = input.imap_password ? encryptSecret(input.imap_password, input.secretKey) : "";
  const geminiEnc = input.gemini_api_key ? encryptSecret(input.gemini_api_key, input.secretKey) : "";
  const groqEnc = input.groq_api_key ? encryptSecret(input.groq_api_key, input.secretKey) : "";
  const createdAt = new Date().toISOString();

  const res = db
    .prepare(
      `INSERT INTO users (
        username, password_hash, display_name, role, assigned_tab,
        sender_name, sender_email, smtp_host, smtp_port, smtp_use_ssl,
        smtp_user, smtp_password_enc, imap_host, imap_port, imap_user,
        imap_password_enc, gemini_api_key_enc, groq_api_key_enc, dry_run, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      input.username.trim().toLowerCase(),
      pwHash,
      input.display_name.trim(),
      role,
      tab,
      (input.sender_name ?? input.display_name).trim(),
      (input.sender_email ?? "").trim(),
      (input.smtp_host ?? "smtp.hostinger.com").trim(),
      input.smtp_port ?? 465,
      input.smtp_use_ssl === false ? 0 : 1,
      (input.smtp_user ?? input.sender_email ?? "").trim(),
      smtpEnc,
      (input.imap_host ?? "imap.hostinger.com").trim(),
      input.imap_port ?? 993,
      (input.imap_user ?? input.sender_email ?? "").trim(),
      imapEnc,
      geminiEnc,
      groqEnc,
      input.dry_run === false ? 0 : 1,
      createdAt
    );

  const created = getUserById(Number(res.lastInsertRowid), db);
  if (!created) throw new Error("Failed to read created user.");
  return created;
}

export interface UpdateUserSettingsInput {
  display_name?: string;
  assigned_tab?: AssignedTab;
  sender_name?: string;
  sender_email?: string;
  smtp_host?: string;
  smtp_port?: number;
  smtp_use_ssl?: boolean;
  smtp_user?: string;
  smtp_password?: string;
  imap_host?: string;
  imap_port?: number;
  imap_user?: string;
  imap_password?: string;
  gemini_api_key?: string;
  groq_api_key?: string;
  dry_run?: boolean;
  new_password?: string;
  secretKey: string;
}

export function updateUserSettings(
  userId: number,
  input: UpdateUserSettingsInput,
  db = getDb()
): UserRow {
  const existing = getUserById(userId, db);
  if (!existing) throw new Error("User not found.");
  if (input.assigned_tab && !VALID_TABS.includes(input.assigned_tab)) {
    throw new Error(`Invalid tab: ${input.assigned_tab}`);
  }

  const updates: Record<string, string | number> = {};
  if (input.display_name?.trim()) updates.display_name = input.display_name.trim();
  if (input.assigned_tab) updates.assigned_tab = input.assigned_tab;
  if (input.sender_name !== undefined) updates.sender_name = input.sender_name.trim();
  if (input.sender_email !== undefined) updates.sender_email = input.sender_email.trim();
  if (input.smtp_host !== undefined) updates.smtp_host = input.smtp_host.trim();
  if (input.smtp_port !== undefined) updates.smtp_port = Number(input.smtp_port);
  if (input.smtp_use_ssl !== undefined) updates.smtp_use_ssl = input.smtp_use_ssl ? 1 : 0;
  if (input.smtp_user !== undefined) updates.smtp_user = input.smtp_user.trim();
  if (input.smtp_password) updates.smtp_password_enc = encryptSecret(input.smtp_password, input.secretKey);
  if (input.imap_host !== undefined) updates.imap_host = input.imap_host.trim();
  if (input.imap_port !== undefined) updates.imap_port = Number(input.imap_port);
  if (input.imap_user !== undefined) updates.imap_user = input.imap_user.trim();
  if (input.imap_password) updates.imap_password_enc = encryptSecret(input.imap_password, input.secretKey);
  if (input.gemini_api_key) updates.gemini_api_key_enc = encryptSecret(input.gemini_api_key, input.secretKey);
  if (input.groq_api_key) updates.groq_api_key_enc = encryptSecret(input.groq_api_key, input.secretKey);
  if (input.dry_run !== undefined) updates.dry_run = input.dry_run ? 1 : 0;
  if (input.new_password?.trim()) updates.password_hash = hashPassword(input.new_password.trim());

  const keys = Object.keys(updates);
  if (keys.length === 0) return existing;

  const setClause = keys.map((k) => `${k} = ?`).join(", ");
  const values = keys.map((k) => updates[k]);
  db.prepare(`UPDATE users SET ${setClause} WHERE id = ?`).run(...values, userId);

  const updated = getUserById(userId, db);
  if (!updated) throw new Error("User not found after update.");
  return updated;
}

export function updateUserAdmin(
  userId: number,
  input: { display_name?: string; role?: UserRole; assigned_tab?: AssignedTab; new_password?: string },
  db = getDb()
): UserRow {
  const existing = getUserById(userId, db);
  if (!existing) throw new Error("User not found.");
  if (input.role && !VALID_ROLES.includes(input.role)) throw new Error(`Invalid role: ${input.role}`);
  if (input.assigned_tab && !VALID_TABS.includes(input.assigned_tab)) {
    throw new Error(`Invalid tab: ${input.assigned_tab}`);
  }

  const updates: Record<string, string> = {};
  if (input.display_name?.trim()) updates.display_name = input.display_name.trim();
  if (input.role) updates.role = input.role;
  if (input.assigned_tab) updates.assigned_tab = input.assigned_tab;
  if (input.new_password?.trim()) updates.password_hash = hashPassword(input.new_password.trim());

  const keys = Object.keys(updates);
  if (keys.length === 0) return existing;

  const setClause = keys.map((k) => `${k} = ?`).join(", ");
  db.prepare(`UPDATE users SET ${setClause} WHERE id = ?`).run(...keys.map((k) => updates[k]), userId);
  return getUserById(userId, db)!;
}

export function deleteUser(userId: number, db = getDb()): boolean {
  const res = db.prepare("DELETE FROM users WHERE id = ?").run(userId);
  return res.changes > 0;
}

export interface DecryptedUserCredentials {
  smtpPassword: string;
  imapPassword: string;
  geminiApiKey: string;
  groqApiKey: string;
}

export function decryptUserCredentials(
  user: UserRow,
  secretKey: string
): DecryptedUserCredentials {
  return {
    smtpPassword: user.smtp_password_enc ? decryptSecret(user.smtp_password_enc, secretKey) : "",
    imapPassword: user.imap_password_enc ? decryptSecret(user.imap_password_enc, secretKey) : "",
    geminiApiKey: user.gemini_api_key_enc ? decryptSecret(user.gemini_api_key_enc, secretKey) : "",
    groqApiKey: user.groq_api_key_enc ? decryptSecret(user.groq_api_key_enc, secretKey) : "",
  };
}

export function logActivity(
  params: {
    userId: number;
    action: ActivityAction;
    tabName: string;
    rowNum: number;
    dateIso?: string;
  },
  db = getDb()
): void {
  if (!VALID_ACTIONS.includes(params.action)) {
    throw new Error(`Invalid action: ${params.action}`);
  }
  const dateIso = params.dateIso || new Date().toISOString().slice(0, 10);
  const weekStarting = mondayOfWeek(dateIso);
  const createdAt = new Date().toISOString();

  db.prepare(
    `INSERT INTO activity_logs (user_id, date, week_starting, tab_name, row_num, action, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(params.userId, dateIso, weekStarting, params.tabName, params.rowNum, params.action, createdAt);
}

export type WeeklyActionCounts = Record<ActivityAction, number>;

export function getWeeklyTotals(
  userId: number,
  weekStarting: string,
  db = getDb()
): WeeklyActionCounts {
  const counts: WeeklyActionCounts = {
    verified: 0,
    email_1: 0,
    followup: 0,
    reply: 0,
    opt_out: 0,
    bounce: 0,
  };
  const rows = db
    .prepare(
      `SELECT action, COUNT(*) as cnt FROM activity_logs
       WHERE user_id = ? AND week_starting = ? GROUP BY action`
    )
    .all(userId, weekStarting) as unknown as Array<{ action: string; cnt: number }>;

  for (const r of rows) {
    if (r.action in counts) {
      counts[r.action as ActivityAction] = Number(r.cnt);
    }
  }
  return counts;
}

export function getDistinctWeeks(userId: number, db = getDb()): string[] {
  const rows = db
    .prepare("SELECT DISTINCT week_starting FROM activity_logs WHERE user_id = ? ORDER BY week_starting DESC")
    .all(userId) as unknown as Array<{ week_starting: string }>;
  return rows.map((r) => r.week_starting);
}

export function getActivitySummary(userId: number | null, days = 14, db = getDb()) {
  const since = new Date();
  since.setUTCDate(since.getUTCDate() - Math.max(days - 1, 0));
  const sinceIso = since.toISOString().slice(0, 10);

  const dailyWhere = userId !== null ? "WHERE a.date >= ? AND a.user_id = ?" : "WHERE a.date >= ?";
  const dailyParams = userId !== null ? [sinceIso, userId] : [sinceIso];
  const dailyRows = db
    .prepare(
      `SELECT a.date, a.week_starting, a.action, COUNT(*) as cnt
       FROM activity_logs a ${dailyWhere}
       GROUP BY a.date, a.week_starting, a.action
       ORDER BY a.date DESC`
    )
    .all(...dailyParams) as unknown as Array<{ date: string; week_starting: string; action: ActivityAction; cnt: number }>;

  const weeklyWhere = userId !== null ? "WHERE a.user_id = ?" : "";
  const weeklyParams = userId !== null ? [userId] : [];
  const weeklyRows = db
    .prepare(
      `SELECT a.week_starting, u.id as user_id, u.display_name, a.action, COUNT(*) as cnt
       FROM activity_logs a JOIN users u ON u.id = a.user_id ${weeklyWhere}
       GROUP BY a.week_starting, u.id, u.display_name, a.action
       ORDER BY a.week_starting DESC, u.display_name ASC`
    )
    .all(...weeklyParams) as unknown as Array<{
      week_starting: string;
      user_id: number;
      display_name: string;
      action: ActivityAction;
      cnt: number;
    }>;

  const blankCounts = (): WeeklyActionCounts => ({
    verified: 0,
    email_1: 0,
    followup: 0,
    reply: 0,
    opt_out: 0,
    bounce: 0,
  });

  const dailyMap = new Map<string, { date: string; week_starting: string } & WeeklyActionCounts>();
  for (const r of dailyRows) {
    if (!dailyMap.has(r.date)) {
      dailyMap.set(r.date, { date: r.date, week_starting: r.week_starting, ...blankCounts() });
    }
    const item = dailyMap.get(r.date)!;
    if (r.action in item) item[r.action] = Number(r.cnt);
  }

  const weeklyMap = new Map<
    string,
    { week_starting: string; user_id: number; display_name: string } & WeeklyActionCounts
  >();
  for (const r of weeklyRows) {
    const key = `${r.week_starting}:${r.user_id}`;
    if (!weeklyMap.has(key)) {
      weeklyMap.set(key, {
        week_starting: r.week_starting,
        user_id: r.user_id,
        display_name: r.display_name,
        ...blankCounts(),
      });
    }
    const item = weeklyMap.get(key)!;
    if (r.action in item) item[r.action] = Number(r.cnt);
  }

  return {
    daily: Array.from(dailyMap.values()),
    weekly: Array.from(weeklyMap.values()),
  };
}
