import { describe, expect, it } from "vitest";
import {
  isAiStudioDevPreviewHost,
  isPrivateOrReservedIp,
  normalizeTelegramWebhookEndpoint,
  resolveTelegramWebhookUrl,
  resolveWebhookUrlDetails,
} from "../webhook-url";

describe("Telegram webhook URL resolution", () => {
  it("uses the published Replit domain and ignores development preview domains", () => {
    expect(resolveTelegramWebhookUrl({
      NODE_ENV: "production",
      REPLIT_DOMAINS: "preview.pike.replit.dev,x--app.replit.app",
    })).toBe("https://x--app.replit.app/api/telegram/webhook");
  });

  it("does not let a development server replace the published webhook", () => {
    expect(resolveTelegramWebhookUrl({
      NODE_ENV: "development",
      REPLIT_DOMAINS: "preview.pike.replit.dev",
    })).toBeNull();
  });

  it("prefers an explicit public base URL", () => {
    expect(resolveTelegramWebhookUrl({
      NODE_ENV: "development",
      PUBLIC_BASE_URL: "https://videos.example.com/",
      REPLIT_DOMAINS: "preview.pike.replit.dev",
    })).toBe("https://videos.example.com/api/telegram/webhook");
  });

  it("normalizes base origin URLs when allowBaseOnly is enabled", () => {
    expect(normalizeTelegramWebhookEndpoint(
      "https://videos.example.com/",
      { allowBaseOnly: true },
    )).toBe("https://videos.example.com/api/telegram/webhook");
  });

  it("rejects insecure or development preview URLs", () => {
    expect(resolveTelegramWebhookUrl({
      NODE_ENV: "production",
      PUBLIC_BASE_URL: "http://x--app.replit.app",
    })).toBeNull();
    expect(normalizeTelegramWebhookEndpoint(
      "https://preview.pike.replit.dev/api/telegram/webhook",
    )).toBeNull();
    expect(normalizeTelegramWebhookEndpoint(
      "https://x--app.replit.app/not-the-webhook",
    )).toBeNull();
    expect(normalizeTelegramWebhookEndpoint(
      "https://127.0.0.1/api/telegram/webhook",
    )).toBeNull();
    expect(normalizeTelegramWebhookEndpoint(
      "https://localhost/api/telegram/webhook",
    )).toBeNull();
  });

  it("accepts only the HTTPS public webhook endpoint", () => {
    expect(normalizeTelegramWebhookEndpoint(
      "https://x--app.replit.app/api/telegram/webhook",
    )).toBe("https://x--app.replit.app/api/telegram/webhook");
  });

  it("identifies AI Studio authenticated preview hosts and avoids auto-registering them", () => {
    const previewOrigin = "https://ais-dev-abc123-123456.us-west1.run.app";
    expect(isAiStudioDevPreviewHost(previewOrigin)).toBe(true);
    const details = resolveWebhookUrlDetails({
      NODE_ENV: "production",
      APP_URL: previewOrigin,
    });
    expect(details.url).toBeNull();
    expect(details.isAuthGatedPreview).toBe(true);
    expect(details.detectedPreviewUrl).toBe(previewOrigin);
  });

  it("blocks private, loopback, link-local, and CGNAT IP addresses (SSRF defense)", () => {
    expect(isPrivateOrReservedIp("127.0.0.1")).toBe(true);
    expect(isPrivateOrReservedIp("10.0.0.5")).toBe(true);
    expect(isPrivateOrReservedIp("172.16.12.1")).toBe(true);
    expect(isPrivateOrReservedIp("192.168.1.10")).toBe(true);
    expect(isPrivateOrReservedIp("169.254.169.254")).toBe(true);
    expect(isPrivateOrReservedIp("100.64.0.1")).toBe(true);
    expect(isPrivateOrReservedIp("::1")).toBe(true);
    expect(isPrivateOrReservedIp("fe80::1")).toBe(true);
    expect(isPrivateOrReservedIp("::ffff:127.0.0.1")).toBe(true);
    expect(isPrivateOrReservedIp("149.154.167.220")).toBe(false);
    expect(isPrivateOrReservedIp("8.8.8.8")).toBe(false);
  });
});

