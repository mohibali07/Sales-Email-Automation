import "dotenv/config";
import crypto from "crypto";
import fs from "fs";
import path from "path";
import { VALID_TABS } from "../src/lib/config";
import { createUser, getDb, getUserByUsername } from "../src/lib/db";

function parseArg(flag: string, fallback = ""): string {
  const idx = process.argv.indexOf(flag);
  if (idx !== -1 && idx + 1 < process.argv.length) {
    return process.argv[idx + 1];
  }
  return fallback;
}

function hasFlag(flag: string): boolean {
  return process.argv.includes(flag);
}

function upsertEnvKey(envPath: string, key: string, value: string): void {
  const text = fs.existsSync(envPath) ? fs.readFileSync(envPath, "utf8") : "";
  const re = new RegExp(`^${key}\\s*=.*$`, "m");
  const line = `${key}=${value}`;
  const updated = re.test(text)
    ? text.replace(re, line)
    : `${text}${text && !text.endsWith("\n") ? "\n" : ""}${line}\n`;
  fs.writeFileSync(envPath, updated, "utf8");
}

function main() {
  if (hasFlag("--gen-secret")) {
    console.log(crypto.randomBytes(32).toString("base64url"));
    return;
  }

  const envPath = path.resolve(process.cwd(), ".env");
  let secretKey = (process.env.APP_SECRET_KEY || "").trim();
  if (!secretKey) {
    secretKey = crypto.randomBytes(32).toString("base64url");
    upsertEnvKey(envPath, "APP_SECRET_KEY", secretKey);
    console.log("Generated APP_SECRET_KEY and saved to .env");
  }

  const db = getDb();
  const adminUser = parseArg("--admin-user", process.env.ADMIN_USERNAME || "admin");
  const adminPass = parseArg("--admin-pass", process.env.ADMIN_PASSWORD || "ChangeMe123!");
  const adminName = parseArg("--admin-name", process.env.ADMIN_DISPLAY_NAME || "Admin");

  const existing = getUserByUsername(adminUser, db);
  if (existing) {
    console.log(`Admin user '${adminUser}' already exists (tab: ${existing.assigned_tab}).`);
  } else {
    const created = createUser(
      {
        username: adminUser,
        password: adminPass,
        display_name: adminName,
        role: "admin",
        assigned_tab: VALID_TABS[0],
        dry_run: true,
        secretKey,
      },
      db
    );
    console.log(`Created admin: ${created.username} (${created.display_name}) -> ${created.assigned_tab}`);
  }

  if (hasFlag("--with-interns")) {
    const defaultPass = parseArg("--default-pass", "ChangeMe123!");
    const interns = [
      { username: "intern1", display_name: "Intern 1", tab: VALID_TABS[0] },
      { username: "intern2", display_name: "Intern 2", tab: VALID_TABS[1] },
      { username: "intern3", display_name: "Intern 3", tab: VALID_TABS[2] },
    ];
    for (const item of interns) {
      if (getUserByUsername(item.username, db)) continue;
      const u = createUser(
        {
          username: item.username,
          password: defaultPass,
          display_name: item.display_name,
          role: "intern",
          assigned_tab: item.tab,
          dry_run: true,
          secretKey,
        },
        db
      );
      console.log(`Created intern: ${u.username} -> ${u.assigned_tab}`);
    }
  }
}

main();
