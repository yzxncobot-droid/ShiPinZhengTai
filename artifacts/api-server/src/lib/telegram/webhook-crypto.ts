/**
 * Cryptographic helpers for Telegram webhook secret generation, encryption at
 * rest, timing-safe verification, and display masking.
 *
 * Security notes:
 * - Uses Node's crypto.randomBytes(32) encoded as base64url (43 chars matching
 *   Telegram's [A-Za-z0-9_-]{1,256} secret_token requirement).
 * - Encrypts secrets at rest with AES-256-GCM before storing in PostgreSQL.
 * - Never returns or logs raw secrets.
 */
import crypto from "node:crypto";
import { EFFECTIVE_JWT_SECRET } from "../../middlewares/auth";

const ENCRYPTED_PREFIX = "enc:v1:";
const KEY_DOMAIN = "yzu-video:telegram-credentials:v1";
const TELEGRAM_SECRET_TOKEN_REGEX = /^[A-Za-z0-9_-]{1,256}$/;

/** Returns true when an explicit encryption key / SESSION_SECRET / JWT_SECRET is set. */
export function hasExplicitEncryptionKey(): boolean {
  return Boolean(
    process.env.TELEGRAM_CREDENTIALS_ENCRYPTION_KEY?.trim() ||
    process.env.SESSION_SECRET?.trim() ||
    process.env.JWT_SECRET?.trim(),
  );
}

/** Derive a 32-byte AES-256 key from server-side key material. */
function deriveAesKey(): Buffer {
  const keyMaterial =
    process.env.TELEGRAM_CREDENTIALS_ENCRYPTION_KEY?.trim() ||
    process.env.SESSION_SECRET?.trim() ||
    process.env.JWT_SECRET?.trim() ||
    EFFECTIVE_JWT_SECRET;

  return crypto
    .createHash("sha256")
    .update(`${KEY_DOMAIN}:${keyMaterial}`, "utf8")
    .digest();
}

/**
 * Generate a cryptographically secure Telegram webhook secret token.
 * Output matches [A-Za-z0-9_-]{43} (256 bits of CSPRNG entropy).
 */
export function generateWebhookSecret(): string {
  return crypto.randomBytes(32).toString("base64url");
}

/** Validate Telegram Bot API `secret_token` character & length rules. */
export function isValidTelegramSecretToken(value: unknown): value is string {
  return typeof value === "string" && TELEGRAM_SECRET_TOKEN_REGEX.test(value);
}

/** Deterministic SHA-256 hex digest (for non-reversible fingerprints/env change detection). */
export function sha256Hex(value: string): string {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

/** Encrypt a sensitive credential string using AES-256-GCM. */
export function encryptCredential(plaintext: string): string {
  const key = deriveAesKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `${ENCRYPTED_PREFIX}${iv.toString("hex")}:${authTag.toString("hex")}:${ciphertext.toString("hex")}`;
}

/**
 * Decrypt an AES-256-GCM encrypted credential stored at rest.
 * Throws if ciphertext has been tampered with or key material changed.
 */
export function decryptCredential(stored: string): string {
  if (!stored.startsWith(ENCRYPTED_PREFIX)) {
    throw new Error("Unsupported encrypted credential format");
  }
  const rest = stored.slice(ENCRYPTED_PREFIX.length);
  const parts = rest.split(":");
  if (parts.length !== 3) {
    throw new Error("Malformed encrypted credential payload");
  }
  const [ivHex, tagHex, dataHex] = parts;
  const iv = Buffer.from(ivHex, "hex");
  const authTag = Buffer.from(tagHex, "hex");
  const ciphertext = Buffer.from(dataHex, "hex");

  if (iv.length !== 12 || authTag.length !== 16) {
    throw new Error("Invalid encrypted credential parameters");
  }

  const key = deriveAesKey();
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(authTag);
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return plaintext.toString("utf8");
}

/**
 * Constant-time verification for X-Telegram-Bot-Api-Secret-Token.
 * Compares SHA-256 digests so timing never leaks secret length.
 */
export function verifyWebhookSecret(
  providedToken: unknown,
  expectedSecret: string | null | undefined,
): boolean {
  if (typeof providedToken !== "string" || !providedToken || !expectedSecret) {
    return false;
  }
  const providedDigest = crypto.createHash("sha256").update(providedToken, "utf8").digest();
  const expectedDigest = crypto.createHash("sha256").update(expectedSecret, "utf8").digest();
  return crypto.timingSafeEqual(providedDigest, expectedDigest);
}

/** Mask a sensitive credential for safe Owner Dashboard display (never exposes prefix). */
export function maskSecret(value: string | null | undefined): string | null {
  if (!value) return null;
  if (value.length < 10) return "••••••••";
  return `••••••••••••${value.slice(-4)}`;
}
