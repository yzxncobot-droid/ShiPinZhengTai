import { describe, expect, it, vi, beforeEach } from "vitest";

vi.mock("../../middlewares/auth", () => ({
  EFFECTIVE_JWT_SECRET: "unit-test-fallback-jwt-secret",
}));

import {
  decryptCredential,
  encryptCredential,
  generateWebhookSecret,
  isValidTelegramSecretToken,
  maskSecret,
  sha256Hex,
  verifyWebhookSecret,
} from "../webhook-crypto";

describe("Telegram webhook & credential cryptography", () => {
  beforeEach(() => {
    vi.stubEnv("SESSION_SECRET", "test-session-secret-for-aes-256-gcm");
  });

  it("generates CSPRNG webhook secrets compliant with Telegram Bot API rules", () => {
    const s1 = generateWebhookSecret();
    const s2 = generateWebhookSecret();
    expect(s1).not.toBe(s2);
    expect(s1.length).toBeGreaterThanOrEqual(40);
    expect(isValidTelegramSecretToken(s1)).toBe(true);
    expect(isValidTelegramSecretToken("bad secret with spaces")).toBe(false);
    expect(isValidTelegramSecretToken("")).toBe(false);
  });

  it("encrypts and decrypts credentials with AES-256-GCM", () => {
    const plaintext = "secret-webhook-token-1234567890";
    const cipher1 = encryptCredential(plaintext);
    const cipher2 = encryptCredential(plaintext);

    expect(cipher1.startsWith("enc:v1:")).toBe(true);
    expect(cipher1).not.toBe(cipher2); // fresh random 96-bit IV each call
    expect(cipher1).not.toContain(plaintext);

    expect(decryptCredential(cipher1)).toBe(plaintext);
    expect(decryptCredential(cipher2)).toBe(plaintext);
  });

  it("rejects tampered ciphertext or invalid authentication tags", () => {
    const encrypted = encryptCredential("sensitive-session");
    const parts = encrypted.split(":");
    // Flip a hex character in the ciphertext
    const tampered = `${parts[0]}:${parts[1]}:${parts[2]}:${parts[3]}:${parts[4].slice(0, -2)}ff`;
    expect(() => decryptCredential(tampered)).toThrow();
    expect(() => decryptCredential("plaintext-unencrypted")).toThrow();
  });

  it("verifies webhook secrets in constant time", () => {
    const secret = generateWebhookSecret();
    expect(verifyWebhookSecret(secret, secret)).toBe(true);
    expect(verifyWebhookSecret(`${secret}x`, secret)).toBe(false);
    expect(verifyWebhookSecret("wrong", secret)).toBe(false);
    expect(verifyWebhookSecret(undefined, secret)).toBe(false);
    expect(verifyWebhookSecret(secret, null)).toBe(false);
  });

  it("masks secrets without exposing leading prefixes and computes deterministic SHA-256", () => {
    expect(maskSecret("abcdef1234567890")).toBe("••••••••••••7890");
    expect(maskSecret("short")).toBe("••••••••");
    expect(maskSecret(null)).toBeNull();
    expect(sha256Hex("hello")).toBe(sha256Hex("hello"));
    expect(sha256Hex("hello")).not.toBe(sha256Hex("world"));
  });
});
