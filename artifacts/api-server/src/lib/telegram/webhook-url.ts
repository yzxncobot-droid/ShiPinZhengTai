/**
 * SSRF-safe public Telegram webhook URL resolution & validation.
 *
 * Security rules:
 * - HTTPS only (no HTTP, no custom userinfo, no non-443 ports, no query/hash).
 * - Exact endpoint path: /api/telegram/webhook.
 * - Rejects localhost, .localhost, .local, .internal, .localdomain, .replit.dev,
 *   raw IP literals, and private/loopback/link-local/CGNAT DNS targets.
 */
import dns from "node:dns/promises";
import net from "node:net";

export const TELEGRAM_WEBHOOK_PATH = "/api/telegram/webhook";

const BLOCKED_HOSTNAME_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".localdomain",
  ".home.arpa",
  ".replit.dev",
];

const BLOCKED_EXACT_HOSTNAMES = new Set([
  "localhost",
  "ip6-localhost",
  "ip6-loopback",
  "metadata",
  "metadata.google.internal",
  "instance-data",
]);

function isBlockedHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/\.+$/, "");
  if (!lower) return true;
  if (BLOCKED_EXACT_HOSTNAMES.has(lower)) return true;
  if (net.isIP(lower) !== 0) return true;
  if (!lower.includes(".")) return true;
  for (const suffix of BLOCKED_HOSTNAME_SUFFIXES) {
    if (lower.endsWith(suffix)) return true;
  }
  return false;
}

function isPrivateOrReservedIpv4(ip: string): boolean {
  const parts = ip.split(".").map((n) => Number(n));
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0) return true;                            // 0.0.0.0/8 ("this network")
  if (a === 10) return true;                           // 10.0.0.0/8 (RFC1918)
  if (a === 100 && b >= 64 && b <= 127) return true;   // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true;                          // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true;             // 169.254.0.0/16 (link-local / metadata)
  if (a === 172 && b >= 16 && b <= 31) return true;    // 172.16.0.0/12 (RFC1918)
  if (a === 192 && b === 0 && parts[2] === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 168) return true;             // 192.168.0.0/16 (RFC1918)
  if (a === 198 && (b === 18 || b === 19)) return true;// 198.18.0.0/15 (benchmark)
  if (a >= 224) return true;                           // multicast & reserved (224.0.0.0/4+)
  return false;
}

export function isPrivateOrReservedIp(ip: string): boolean {
  const normalized = ip.toLowerCase().trim();
  const v = net.isIP(normalized);
  if (v === 4) return isPrivateOrReservedIpv4(normalized);
  if (v === 6) {
    if (normalized === "::" || normalized === "::1") return true;
    if (normalized.startsWith("::ffff:")) {
      const mapped = normalized.slice(7);
      if (net.isIPv4(mapped)) return isPrivateOrReservedIpv4(mapped);
    }
    if (normalized.startsWith("fe80:") || normalized.startsWith("fe9") || normalized.startsWith("fea") || normalized.startsWith("feb")) {
      return true; // fe80::/10 link-local
    }
    if (normalized.startsWith("fc") || normalized.startsWith("fd")) {
      return true; // fc00::/7 ULA
    }
    if (normalized.startsWith("ff")) {
      return true; // multicast
    }
    return false;
  }
  return true;
}

function getPublicOrigin(value: string): string | null {
  try {
    const candidate = value.includes("://") ? value : `https://${value}`;
    const url = new URL(candidate);
    const hostname = url.hostname.toLowerCase();

    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      (url.port && url.port !== "443") ||
      isBlockedHostname(hostname)
    ) {
      return null;
    }

    return url.origin;
  } catch {
    return null;
  }
}

/**
 * Validate an explicit full endpoint or base origin entered by an owner.
 * When a bare origin/base path (`""` or `"/"`) is passed with `allowBaseOnly`,
 * normalizes to `${origin}/api/telegram/webhook`. Otherwise requires exact
 * `/api/telegram/webhook` path.
 */
export function normalizeTelegramWebhookEndpoint(
  value: string,
  opts?: { allowBaseOnly?: boolean },
): string | null {
  try {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const candidate = trimmed.includes("://") ? trimmed : `https://${trimmed}`;
    const url = new URL(candidate);
    const origin = getPublicOrigin(url.origin);
    if (!origin || url.search || url.hash) {
      return null;
    }
    if (url.pathname === TELEGRAM_WEBHOOK_PATH) {
      return `${origin}${TELEGRAM_WEBHOOK_PATH}`;
    }
    if (opts?.allowBaseOnly && (url.pathname === "" || url.pathname === "/")) {
      return `${origin}${TELEGRAM_WEBHOOK_PATH}`;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Resolve DNS for the webhook hostname and ensure it does not resolve to
 * loopback, RFC1918 private, link-local, or reserved IP ranges (SSRF guard).
 */
export async function assertPublicDnsHost(webhookUrl: string): Promise<void> {
  const url = new URL(webhookUrl);
  const hostname = url.hostname.toLowerCase();
  if (isBlockedHostname(hostname)) {
    throw new Error("Webhook hostname is not a valid public domain");
  }
  let records: Array<{ address: string; family: number }>;
  try {
    records = await dns.lookup(hostname, { all: true });
  } catch {
    throw new Error(`Unable to resolve DNS for webhook host "${hostname}"`);
  }
  if (!records.length) {
    throw new Error(`No DNS records found for webhook host "${hostname}"`);
  }
  for (const record of records) {
    if (isPrivateOrReservedIp(record.address)) {
      throw new Error(`Webhook host "${hostname}" resolves to a private or non-public IP address`);
    }
  }
}

export type WebhookUrlSource =
  | "TELEGRAM_WEBHOOK_URL"
  | "PUBLIC_BASE_URL"
  | "REPLIT_DOMAINS"
  | "NETLIFY_URL"
  | "APP_URL"
  | "NONE";

export interface ResolvedWebhookUrlDetails {
  url: string | null;
  source: WebhookUrlSource;
  detectedPreviewUrl: string | null;
  isAuthGatedPreview: boolean;
}

/** Check if a hostname looks like an AI Studio authenticated dev preview host. */
export function isAiStudioDevPreviewHost(urlOrOrigin: string | null | undefined): boolean {
  if (!urlOrOrigin) return false;
  try {
    const host = new URL(urlOrOrigin).hostname.toLowerCase();
    return host.startsWith("ais-dev-") && host.endsWith(".run.app");
  } catch {
    return false;
  }
}

/** Detailed webhook URL resolution with source metadata and preview diagnostics. */
export function resolveWebhookUrlDetails(
  env: Record<string, string | undefined> = process.env,
): ResolvedWebhookUrlDetails {
  const appUrlRaw = env.APP_URL?.trim() || null;
  const appUrlOrigin = appUrlRaw ? getPublicOrigin(appUrlRaw) : null;
  const isAuthPreview = isAiStudioDevPreviewHost(appUrlOrigin);

  // 1. Explicit TELEGRAM_WEBHOOK_URL (full endpoint or base URL)
  const explicitWebhook = env.TELEGRAM_WEBHOOK_URL?.trim();
  if (explicitWebhook) {
    const normalized = normalizeTelegramWebhookEndpoint(explicitWebhook, { allowBaseOnly: true });
    return {
      url: normalized,
      source: normalized ? "TELEGRAM_WEBHOOK_URL" : "NONE",
      detectedPreviewUrl: isAuthPreview ? appUrlOrigin : null,
      isAuthGatedPreview: isAuthPreview,
    };
  }

  // 2. Explicit PUBLIC_BASE_URL
  const explicitBase = env.PUBLIC_BASE_URL?.trim();
  if (explicitBase) {
    const origin = getPublicOrigin(explicitBase);
    return {
      url: origin ? `${origin}${TELEGRAM_WEBHOOK_PATH}` : null,
      source: origin ? "PUBLIC_BASE_URL" : "NONE",
      detectedPreviewUrl: isAuthPreview ? appUrlOrigin : null,
      isAuthGatedPreview: isAuthPreview,
    };
  }

  // 3. Development servers without an explicit public override must never
  //    clobber a published production webhook.
  if (env.NODE_ENV !== "production") {
    return {
      url: null,
      source: "NONE",
      detectedPreviewUrl: appUrlOrigin,
      isAuthGatedPreview: isAuthPreview,
    };
  }

  // 4. Published Replit domains
  for (const domain of (env.REPLIT_DOMAINS || "").split(",")) {
    const origin = getPublicOrigin(domain.trim());
    if (origin) {
      return {
        url: `${origin}${TELEGRAM_WEBHOOK_PATH}`,
        source: "REPLIT_DOMAINS",
        detectedPreviewUrl: null,
        isAuthGatedPreview: false,
      };
    }
  }

  // 5. Netlify production / deploy prime URL
  for (const netlifyCandidate of [env.URL, env.DEPLOY_PRIME_URL]) {
    if (netlifyCandidate?.trim()) {
      const origin = getPublicOrigin(netlifyCandidate.trim());
      if (origin) {
        return {
          url: `${origin}${TELEGRAM_WEBHOOK_PATH}`,
          source: "NETLIFY_URL",
          detectedPreviewUrl: null,
          isAuthGatedPreview: false,
        };
      }
    }
  }

  // 6. Production APP_URL (excluding auth-gated ais-dev-* dev preview hosts)
  if (appUrlOrigin && !isAuthPreview) {
    return {
      url: `${appUrlOrigin}${TELEGRAM_WEBHOOK_PATH}`,
      source: "APP_URL",
      detectedPreviewUrl: null,
      isAuthGatedPreview: false,
    };
  }

  return {
    url: null,
    source: "NONE",
    detectedPreviewUrl: isAuthPreview ? appUrlOrigin : null,
    isAuthGatedPreview: isAuthPreview,
  };
}

/**
 * Resolve a stable, public Telegram webhook endpoint.
 */
export function resolveTelegramWebhookUrl(
  env: Record<string, string | undefined> = process.env,
): string | null {
  return resolveWebhookUrlDetails(env).url;
}
