import fs from "fs";
import { NextResponse } from "next/server";
import { getAppConfig } from "@/lib/config";
import { getDb } from "@/lib/db";

export const dynamic = "force-dynamic";

export async function GET() {
  const cfg = getAppConfig();
  let dbOk = false;
  try {
    const db = getDb();
    const row = db.prepare("SELECT 1 AS ok").get() as { ok?: number } | undefined;
    dbOk = row?.ok === 1;
  } catch {
    dbOk = false;
  }

  const checks = {
    database: dbOk,
    app_secret_key: Boolean(cfg.appSecretKey),
    spreadsheet_id: Boolean(cfg.spreadsheetId),
    google_credentials: fs.existsSync(cfg.googleCredentialsPath),
  };

  const healthy = checks.database && checks.app_secret_key;
  return NextResponse.json(
    {
      status: healthy ? "ok" : "degraded",
      timestamp: new Date().toISOString(),
      checks,
    },
    { status: healthy ? 200 : 503 }
  );
}
