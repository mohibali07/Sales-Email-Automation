import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  authenticateUser,
  createUser,
  decryptUserCredentials,
  deleteUser,
  getActivitySummary,
  getDb,
  getDistinctWeeks,
  getUserByUsername,
  getWeeklyTotals,
  listUsers,
  logActivity,
  mondayOfWeek,
  updateUserAdmin,
  updateUserSettings,
} from "../src/lib/db";

const SECRET = "db-test-secret-key-32-chars-minimum";

function withTempDb(fn: (db: ReturnType<typeof getDb>) => void) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "outreach-db-test-"));
  const db = getDb(path.join(dir, "test.db"));
  try {
    fn(db);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("mondayOfWeek returns Monday YYYY-MM-DD for any weekday", () => {
  assert.equal(mondayOfWeek("2026-12-09"), "2026-12-07"); // Wednesday
  assert.equal(mondayOfWeek("2026-12-07"), "2026-12-07"); // Monday
  assert.equal(mondayOfWeek("2026-12-13"), "2026-12-07"); // Sunday
});

test("user lifecycle, credential encryption, and admin updates", () => {
  withTempDb((db) => {
    const user = createUser(
      {
        username: "Intern1@TechmireSolutions.com",
        password: "Password123!",
        display_name: "Alice",
        role: "intern",
        assigned_tab: "Colleges and 16-19",
        sender_name: "Alice",
        sender_email: "alice@techmiresolutions.com",
        smtp_password: "smtp-password-1",
        imap_password: "imap-password-1",
        gemini_api_key: "gemini-key-1",
        groq_api_key: "groq-key-1",
        secretKey: SECRET,
      },
      db
    );

    assert.equal(user.username, "intern1@techmiresolutions.com");
    assert.equal(listUsers(db).length, 1);
    assert.equal(getUserByUsername("INTERN1@TECHMIRESOLUTIONS.COM", db)?.id, user.id);
    assert.equal(authenticateUser("intern1@techmiresolutions.com", "Password123!", db)?.id, user.id);
    assert.equal(authenticateUser("intern1@techmiresolutions.com", "Wrong!", db), null);

    const creds = decryptUserCredentials(user, SECRET);
    assert.equal(creds.smtpPassword, "smtp-password-1");
    assert.equal(creds.imapPassword, "imap-password-1");
    assert.equal(creds.geminiApiKey, "gemini-key-1");
    assert.equal(creds.groqApiKey, "groq-key-1");

    // Blank smtp_password should preserve existing encrypted password
    const updated = updateUserSettings(
      user.id,
      {
        display_name: "Alice M",
        smtp_password: "",
        dry_run: false,
        secretKey: SECRET,
      },
      db
    );
    assert.equal(updated.display_name, "Alice M");
    assert.equal(updated.dry_run, 0);
    assert.equal(decryptUserCredentials(updated, SECRET).smtpPassword, "smtp-password-1");

    const promoted = updateUserAdmin(user.id, { role: "admin" }, db);
    assert.equal(promoted.role, "admin");

    assert.equal(deleteUser(user.id, db), true);
    assert.equal(listUsers(db).length, 0);
  });
});

test("activity_logs aggregates daily and weekly counts accurately", () => {
  withTempDb((db) => {
    const user = createUser(
      {
        username: "intern2",
        password: "Password123!",
        display_name: "Bob",
        assigned_tab: "Academies and free schools",
        secretKey: SECRET,
      },
      db
    );

    logActivity({ userId: user.id, action: "verified", tabName: user.assigned_tab, rowNum: 2, dateIso: "2026-12-08" }, db);
    logActivity({ userId: user.id, action: "verified", tabName: user.assigned_tab, rowNum: 3, dateIso: "2026-12-09" }, db);
    logActivity({ userId: user.id, action: "email_1", tabName: user.assigned_tab, rowNum: 2, dateIso: "2026-12-09" }, db);
    logActivity({ userId: user.id, action: "reply", tabName: user.assigned_tab, rowNum: 2, dateIso: "2026-12-09" }, db);

    const weeks = getDistinctWeeks(user.id, db);
    assert.deepEqual(weeks, ["2026-12-07"]);

    const totals = getWeeklyTotals(user.id, "2026-12-07", db);
    assert.equal(totals.verified, 2);
    assert.equal(totals.email_1, 1);
    assert.equal(totals.reply, 1);
    assert.equal(totals.followup, 0);

    const summary = getActivitySummary(user.id, 30, db);
    assert.equal(summary.weekly.length, 1);
    assert.equal(summary.daily.length, 2);
  });
});
