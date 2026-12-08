import crypto from "crypto";

function deriveAesKey(secretKey: string): Buffer {
  const clean = (secretKey || "").trim();
  if (!clean) {
    throw new Error("APP_SECRET_KEY is required in .env for encryption and session signing.");
  }
  return crypto.createHash("sha256").update(clean, "utf8").digest();
}

export function encryptSecret(plaintext: string, secretKey: string): string {
  if (!plaintext) return "";
  const key = deriveAesKey(secretKey);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString("base64url")}.${tag.toString("base64url")}.${encrypted.toString("base64url")}`;
}

export function decryptSecret(ciphertext: string, secretKey: string): string {
  if (!ciphertext) return "";
  const parts = ciphertext.split(".");
  if (parts.length !== 3) {
    throw new Error("Invalid encrypted secret format.");
  }
  const key = deriveAesKey(secretKey);
  const iv = Buffer.from(parts[0], "base64url");
  const tag = Buffer.from(parts[1], "base64url");
  const encrypted = Buffer.from(parts[2], "base64url");
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString("utf8");
}

export function hashPassword(password: string): string {
  if (!password) throw new Error("Password cannot be empty.");
  const salt = crypto.randomBytes(16);
  const iterations = 210_000;
  const derived = crypto.pbkdf2Sync(password, salt, iterations, 32, "sha256");
  return `pbkdf2_sha256$${iterations}$${salt.toString("base64url")}$${derived.toString("base64url")}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  try {
    const [scheme, iterStr, saltB64, hashB64] = storedHash.split("$");
    if (scheme !== "pbkdf2_sha256") return false;
    const iterations = Number.parseInt(iterStr, 10);
    const salt = Buffer.from(saltB64, "base64url");
    const expected = Buffer.from(hashB64, "base64url");
    const actual = crypto.pbkdf2Sync(password, salt, iterations, 32, "sha256");
    if (actual.length !== expected.length) return false;
    return crypto.timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

function deriveSessionKey(secretKey: string): Buffer {
  const clean = (secretKey || "").trim();
  if (!clean) {
    throw new Error("APP_SECRET_KEY is required in .env for session signing.");
  }
  return crypto.createHash("sha256").update(`session:${clean}`, "utf8").digest();
}

export function createSessionToken(
  userId: number,
  secretKey: string,
  maxAgeSeconds = 7 * 86400
): string {
  const payload = {
    uid: userId,
    exp: Math.floor(Date.now() / 1000) + maxAgeSeconds,
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = crypto
    .createHmac("sha256", deriveSessionKey(secretKey))
    .update(payloadB64, "ascii")
    .digest("base64url");
  return `${payloadB64}.${sig}`;
}

export function verifySessionToken(token: string, secretKey: string): number | null {
  if (!token || !token.includes(".")) return null;
  try {
    const [payloadB64, sig] = token.split(".");
    if (!payloadB64 || !sig) return null;
    const expectedSig = crypto
      .createHmac("sha256", deriveSessionKey(secretKey))
      .update(payloadB64, "ascii")
      .digest("base64url");
    const sigBuf = Buffer.from(sig, "ascii");
    const expBuf = Buffer.from(expectedSig, "ascii");
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
      return null;
    }
    const parsed = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8")) as {
      uid?: number;
      exp?: number;
    };
    if (!parsed.exp || parsed.exp < Math.floor(Date.now() / 1000)) return null;
    return typeof parsed.uid === "number" ? parsed.uid : null;
  } catch {
    return null;
  }
}
