import test from "node:test";
import assert from "node:assert/strict";
import {
  createSessionToken,
  decryptSecret,
  encryptSecret,
  hashPassword,
  verifyPassword,
  verifySessionToken,
} from "../src/lib/crypto";

const SECRET = "unit-test-secret-key-at-least-32-chars";

test("encryptSecret and decryptSecret roundtrip with AES-256-GCM", () => {
  const plain = "SuperSecretSMTP!@#2026";
  const enc1 = encryptSecret(plain, SECRET);
  const enc2 = encryptSecret(plain, SECRET);

  assert.notEqual(enc1, plain);
  assert.notEqual(enc1, enc2, "Random IV should produce distinct ciphertexts");
  assert.equal(decryptSecret(enc1, SECRET), plain);
  assert.equal(decryptSecret(enc2, SECRET), plain);
  assert.equal(encryptSecret("", SECRET), "");
  assert.equal(decryptSecret("", SECRET), "");
});

test("decryptSecret throws with wrong key or malformed input", () => {
  const enc = encryptSecret("secret", SECRET);
  assert.throws(() => decryptSecret(enc, "wrong-secret-key"));
  assert.throws(() => decryptSecret("not.valid", SECRET));
});

test("hashPassword and verifyPassword validate PBKDF2 hashes", () => {
  const hash = hashPassword("Mohib6869##$$");
  assert.ok(hash.startsWith("pbkdf2_sha256$"));
  assert.equal(verifyPassword("Mohib6869##$$", hash), true);
  assert.equal(verifyPassword("wrong-password", hash), false);
  assert.equal(verifyPassword("anything", "bad-hash-format"), false);
});

test("createSessionToken and verifySessionToken validate HMAC & expiry", () => {
  const token = createSessionToken(42, SECRET, 3600);
  assert.equal(verifySessionToken(token, SECRET), 42);
  assert.equal(verifySessionToken(`${token}tampered`, SECRET), null);
  assert.equal(verifySessionToken(token, "different-secret"), null);

  const expired = createSessionToken(42, SECRET, -10);
  assert.equal(verifySessionToken(expired, SECRET), null);
});
