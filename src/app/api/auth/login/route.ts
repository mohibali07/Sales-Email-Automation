import { NextRequest, NextResponse } from "next/server";
import { SESSION_COOKIE_NAME } from "@/lib/auth";
import { getAppConfig, VALID_TABS } from "@/lib/config";
import { createSessionToken } from "@/lib/crypto";
import { authenticateUser, toPublicUser } from "@/lib/db";

export async function POST(req: NextRequest) {
  try {
    const cfg = getAppConfig();
    if (!cfg.appSecretKey) {
      return NextResponse.json({ detail: "APP_SECRET_KEY is not configured in .env." }, { status: 500 });
    }
    const body = (await req.json()) as { username?: string; password?: string };
    const username = (body.username || "").trim();
    const password = body.password || "";
    if (!username || !password) {
      return NextResponse.json({ detail: "Username and password are required." }, { status: 400 });
    }

    const user = authenticateUser(username, password);
    if (!user) {
      return NextResponse.json({ detail: "Invalid username or password." }, { status: 401 });
    }

    const token = createSessionToken(user.id, cfg.appSecretKey);
    const res = NextResponse.json({ user: toPublicUser(user), valid_tabs: VALID_TABS });
    res.cookies.set(SESSION_COOKIE_NAME, token, {
      httpOnly: true,
      sameSite: "lax",
      path: "/",
      maxAge: 7 * 86400,
    });
    return res;
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : "Login failed";
    return NextResponse.json({ detail: msg }, { status: 500 });
  }
}
