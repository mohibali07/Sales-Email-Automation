import { cookies } from "next/headers";
import { getAppConfig } from "./config";
import { verifySessionToken } from "./crypto";
import { getUserById, UserRow } from "./db";

export const SESSION_COOKIE_NAME = "uk_outreach_session";

export async function getAuthenticatedUser(): Promise<UserRow | null> {
  const cfg = getAppConfig();
  if (!cfg.appSecretKey) return null;
  const cookieStore = await cookies();
  const token = cookieStore.get(SESSION_COOKIE_NAME)?.value || "";
  if (!token) return null;
  const userId = verifySessionToken(token, cfg.appSecretKey);
  if (userId === null) return null;
  return getUserById(userId);
}

export async function requireAuth(): Promise<UserRow> {
  const user = await getAuthenticatedUser();
  if (!user) {
    throw new AuthError("Not authenticated.", 401);
  }
  return user;
}

export async function requireAdmin(): Promise<UserRow> {
  const user = await requireAuth();
  if (user.role !== "admin") {
    throw new AuthError("Admin privileges required.", 403);
  }
  return user;
}

export class AuthError extends Error {
  status: number;
  constructor(message: string, status = 401) {
    super(message);
    this.status = status;
  }
}
