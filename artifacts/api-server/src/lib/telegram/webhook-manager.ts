/**
 * Automatic Telegram Webhook Management & Health Monitoring Service.
 *
 * Completely decoupled from MTProto — webhook setup, verification, and
 * health monitoring work using Bot API HTTP only (`TELEGRAM_BOT_TOKEN`).
 *
 * Responsibilities:
 * - Persistent webhook secret generation (crypto.randomBytes) & AES-256-GCM
 *   encryption at rest in PostgreSQL (`telegram_integration_state`).
 * - Never regenerates secrets on normal application startup or deployment.
 * - Duplicate-safe `setWebhook` registration with single-flight locking.
 * - Real `getWebhookInfo` & `getMe` health diagnostics (on-demand / short TTL,
 *   no continuous background polling loop).
 * - Hosting / deployment compatibility diagnostics (serverless, dev auth proxy).
 */
import { db } from "@workspace/db";
import { telegramIntegrationStateTable } from "@workspace/db";
import { and, eq, isNull } from "drizzle-orm";
import { logger } from "../logger";
import {
  isTelegramConfigured,
  testBotApi,
  getWebhookInfo,
  setWebhook,
  deleteWebhook,
  type WebhookInfo,
} from "./client";
import {
  assertPublicDnsHost,
  normalizeTelegramWebhookEndpoint,
  resolveWebhookUrlDetails,
  type WebhookUrlSource,
} from "./webhook-url";
import {
  decryptCredential,
  encryptCredential,
  generateWebhookSecret,
  hasExplicitEncryptionKey,
  isValidTelegramSecretToken,
  maskSecret,
  sha256Hex,
} from "./webhook-crypto";

const STATE_ID = "default";
const TELEGRAM_CACHE_TTL_MS = 10_000;

export type RegistrationStatus =
  | "registered"
  | "not_registered"
  | "mismatch"
  | "error"
  | "disconnected"
  | "not_configured";

export interface DeploymentCompatibilityInfo {
  environment: string;
  platform: string;
  isServerless: boolean;
  persistentWorkersSupported: boolean;
  publicHttpsEndpointConfigured: boolean;
  publicEndpointReachable: boolean | null;
  detectedPreviewUrl: string | null;
  warnings: string[];
  alternatives: string[];
}

export interface TelegramIntegrationStatus {
  botConnected: boolean;
  botUsername: string | null;
  configuredBotUsername: string | null;
  usernameMismatch: boolean;
  botTokenConfigured: boolean;
  botTokenMasked: string | null;
  mtprotoCredentialsConfigured: {
    apiId: boolean;
    apiHash: boolean;
    note: string;
  };
  webhookUrl: string | null;
  expectedWebhookUrl: string | null;
  webhookUrlSource: WebhookUrlSource;
  registrationStatus: RegistrationStatus;
  needsRecovery: boolean;
  recoveryReason: string | null;
  webhookSecretConfigured: boolean;
  webhookSecretMasked: string | null;
  webhookSecretSource: "database" | "env" | "not_generated";
  encryptionAtRest: {
    algorithm: "AES-256-GCM";
    explicitKeyConfigured: boolean;
  };
  disconnected: boolean;
  registeredAt: string | null;
  lastVerifiedAt: string | null;
  lastHealthCheckAt: string | null;
  lastErrorMessage: string | null;
  lastErrorAt: string | null;
  telegramWebhookInfo: {
    url: string;
    pendingUpdateCount: number;
    lastErrorDate: number | null;
    lastErrorMessage: string | null;
    maxConnections: number | null;
    allowedUpdates: string[] | null;
    hasCustomCertificate: boolean;
  } | null;
  deployment: DeploymentCompatibilityInfo;
}

// ── In-memory caches & locks ────────────────────────────────────────────────

let inFlightSetup: Promise<AutoSetupResult> | null = null;
let cachedLiveCheck: {
  fetchedAt: number;
  botResult: Awaited<ReturnType<typeof testBotApi>>;
  webhookInfo: WebhookInfo | null;
  webhookInfoError: string | null;
} | null = null;

function sanitizeIntegrationError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return raw
    .replace(/bot\d+:[\w-]+/gi, "[redacted]")
    .replace(/postgres(?:ql)?:\/\/[^\s]+/gi, "[redacted]")
    .replace(/[A-Za-z0-9_-]{32,}/g, "[redacted]")
    .slice(0, 400);
}

function getConfiguredBotUsername(): string | null {
  const raw = process.env.TELEGRAM_BOT_USERNAME?.trim();
  if (!raw) return null;
  return raw.replace(/^@+/, "");
}

async function ensureStateRow(): Promise<typeof telegramIntegrationStateTable.$inferSelect> {
  await db
    .insert(telegramIntegrationStateTable)
    .values({ id: STATE_ID })
    .onConflictDoNothing({ target: telegramIntegrationStateTable.id });

  const [row] = await db
    .select()
    .from(telegramIntegrationStateTable)
    .where(eq(telegramIntegrationStateTable.id, STATE_ID))
    .limit(1);

  if (!row) {
    throw new Error("Failed to initialize telegram_integration_state row");
  }
  return row;
}

/**
 * Retrieve the persistent webhook secret or generate + store one on first run.
 * NEVER regenerates an existing persisted secret during startup or deployment.
 */
export async function ensureWebhookSecret(opts?: {
  allowGenerate?: boolean;
}): Promise<{
  secret: string | null;
  source: "database" | "env" | "not_generated";
}> {
  const allowGenerate = opts?.allowGenerate !== false;
  const envRaw = process.env.TELEGRAM_WEBHOOK_SECRET?.trim() || "";
  const envValid = isValidTelegramSecretToken(envRaw) ? envRaw : null;
  const envHash = envValid ? sha256Hex(envValid) : null;

  const row = await ensureStateRow();

  if (row.encryptedWebhookSecret) {
    try {
      const decrypted = decryptCredential(row.encryptedWebhookSecret);
      // Only adopt a new env secret when the operator explicitly rotated
      // TELEGRAM_WEBHOOK_SECRET to a different value than previously seeded.
      if (envValid && envHash && row.seededEnvSecretHash !== envHash) {
        const encrypted = encryptCredential(envValid);
        await db
          .update(telegramIntegrationStateTable)
          .set({
            encryptedWebhookSecret: encrypted,
            webhookSecretFingerprint: sha256Hex(envValid).slice(0, 16),
            seededEnvSecretHash: envHash,
            updatedAt: new Date(),
          })
          .where(eq(telegramIntegrationStateTable.id, STATE_ID));
        return { secret: envValid, source: "env" };
      }

      const source: "database" | "env" =
        envHash && row.seededEnvSecretHash === envHash && row.webhookSecretFingerprint === envHash.slice(0, 16)
          ? "env"
          : "database";
      return { secret: decrypted, source };
    } catch (err) {
      logger.warn(
        { err: sanitizeIntegrationError(err) },
        "[TELEGRAM] Stored webhook secret could not be decrypted with current key material",
      );
      if (envValid) {
        return { secret: envValid, source: "env" };
      }
      if (!allowGenerate) {
        return { secret: null, source: "not_generated" };
      }
    }
  }

  if (!allowGenerate && !envValid) {
    return { secret: null, source: "not_generated" };
  }

  const initialSecret = envValid ?? generateWebhookSecret();
  const initialSource: "env" | "database" = envValid ? "env" : "database";
  const encrypted = encryptCredential(initialSecret);
  const fingerprint = sha256Hex(initialSecret).slice(0, 16);

  // Atomic conditional write so concurrent startups never overwrite each other.
  const updated = await db
    .update(telegramIntegrationStateTable)
    .set({
      encryptedWebhookSecret: encrypted,
      webhookSecretFingerprint: fingerprint,
      seededEnvSecretHash: envHash,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(telegramIntegrationStateTable.id, STATE_ID),
        isNull(telegramIntegrationStateTable.encryptedWebhookSecret),
      ),
    )
    .returning();

  if (updated.length > 0) {
    logger.info(
      { source: initialSource },
      "[TELEGRAM] Persisted encrypted webhook secret",
    );
    return { secret: initialSecret, source: initialSource };
  }

  // Another worker initialized it concurrently — read the persisted row.
  const latest = await ensureStateRow();
  if (latest.encryptedWebhookSecret) {
    return {
      secret: decryptCredential(latest.encryptedWebhookSecret),
      source: latest.seededEnvSecretHash ? "env" : "database",
    };
  }
  return { secret: initialSecret, source: initialSource };
}

/**
 * Load the active webhook secret for incoming POST /api/telegram/webhook
 * verification without ever generating a secret mid-request.
 */
export async function getActiveWebhookSecretForVerification(): Promise<{
  secret: string | null;
  disconnected: boolean;
}> {
  const row = await ensureStateRow();
  if (row.disconnected) {
    return { secret: null, disconnected: true };
  }
  const { secret } = await ensureWebhookSecret({ allowGenerate: false });
  return { secret, disconnected: false };
}

export async function recordWebhookVerificationResult(params: {
  ok: boolean;
  errorMessage?: string;
}): Promise<void> {
  try {
    await ensureStateRow();
    if (params.ok) {
      await db
        .update(telegramIntegrationStateTable)
        .set({
          lastVerifiedAt: new Date(),
          lastErrorMessage: null,
          lastErrorAt: null,
          updatedAt: new Date(),
        })
        .where(eq(telegramIntegrationStateTable.id, STATE_ID));
    } else if (params.errorMessage) {
      await db
        .update(telegramIntegrationStateTable)
        .set({
          lastErrorMessage: sanitizeIntegrationError(params.errorMessage),
          lastErrorAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(telegramIntegrationStateTable.id, STATE_ID));
    }
  } catch (err) {
    logger.warn(
      { err: sanitizeIntegrationError(err) },
      "[TELEGRAM] Failed to record webhook verification result",
    );
  }
}

async function checkPublicReachability(originOrUrl: string): Promise<boolean | null> {
  try {
    const origin = new URL(originOrUrl).origin;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2_000);
    try {
      const res = await fetch(`${origin}/api/healthz`, {
        method: "GET",
        redirect: "manual",
        signal: controller.signal,
      });
      return res.status >= 200 && res.status < 300;
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return null;
  }
}

export async function getDeploymentCompatibility(opts?: {
  probeReachability?: boolean;
}): Promise<DeploymentCompatibilityInfo> {
  const env = process.env;
  const isNetlify = Boolean(env.NETLIFY || env.AWS_LAMBDA_FUNCTION_NAME);
  const isVercel = Boolean(env.VERCEL);
  const isServerless = isNetlify || isVercel;
  const platform = isNetlify
    ? "Netlify / Serverless Functions"
    : isVercel
      ? "Vercel Serverless"
      : env.REPLIT_DOMAINS || env.REPLIT_DEPLOYMENT
        ? "Replit Container"
        : env.APP_URL
          ? "Cloud Run / Container Preview"
          : "Node.js Persistent Server";

  const urlDetails = resolveWebhookUrlDetails(env);
  const warnings: string[] = [];
  const alternatives: string[] = [];

  let publicEndpointReachable: boolean | null = null;
  if (opts?.probeReachability) {
    const targetToProbe = urlDetails.url ?? urlDetails.detectedPreviewUrl;
    if (targetToProbe) {
      publicEndpointReachable = await checkPublicReachability(targetToProbe);
    }
  }

  if (isServerless) {
    warnings.push(
      "Serverless runtime detected: persistent background intervals (import queue polling) do not stay alive between invocations.",
    );
    alternatives.push(
      "Trigger queue processing synchronously on webhook receipt or run a scheduled cron job against a persistent worker.",
    );
  }

  if (urlDetails.isAuthGatedPreview || publicEndpointReachable === false) {
    warnings.push(
      "Current preview URL sits behind an authentication/redirect proxy (HTTP 302) and cannot receive unauthenticated Telegram webhook POSTs directly.",
    );
    alternatives.push(
      "Deploy to a public HTTPS host without auth interstitials, or set PUBLIC_BASE_URL / TELEGRAM_WEBHOOK_URL to your public HTTPS domain (or tunnel URL for testing).",
    );
  } else if (!urlDetails.url) {
    warnings.push(
      "No public HTTPS webhook URL was auto-detected for this environment (NODE_ENV=" +
        (env.NODE_ENV || "development") +
        ").",
    );
    alternatives.push(
      "Set PUBLIC_BASE_URL or TELEGRAM_WEBHOOK_URL to a public HTTPS domain, or enter your public HTTPS domain in Auto Setup Webhook.",
    );
  }

  return {
    environment: env.NODE_ENV || "development",
    platform,
    isServerless,
    persistentWorkersSupported: !isServerless,
    publicHttpsEndpointConfigured: Boolean(urlDetails.url),
    publicEndpointReachable,
    detectedPreviewUrl: urlDetails.detectedPreviewUrl,
    warnings,
    alternatives,
  };
}

async function fetchLiveTelegramState(forceRefresh: boolean) {
  const now = Date.now();
  if (!forceRefresh && cachedLiveCheck && now - cachedLiveCheck.fetchedAt < TELEGRAM_CACHE_TTL_MS) {
    return cachedLiveCheck;
  }

  if (!isTelegramConfigured()) {
    cachedLiveCheck = {
      fetchedAt: now,
      botResult: { ok: false, error: "TELEGRAM_BOT_TOKEN not configured" },
      webhookInfo: null,
      webhookInfoError: null,
    };
    return cachedLiveCheck;
  }

  const botResult = await testBotApi();
  let webhookInfo: WebhookInfo | null = null;
  let webhookInfoError: string | null = null;
  try {
    webhookInfo = await getWebhookInfo();
  } catch (err) {
    webhookInfoError = sanitizeIntegrationError(err);
  }

  cachedLiveCheck = {
    fetchedAt: now,
    botResult,
    webhookInfo,
    webhookInfoError,
  };
  return cachedLiveCheck;
}

export async function getIntegrationStatus(opts?: {
  forceRefresh?: boolean;
  probeReachability?: boolean;
}): Promise<TelegramIntegrationStatus> {
  const forceRefresh = Boolean(opts?.forceRefresh);
  const row = await ensureStateRow();
  const { secret, source: secretSource } = await ensureWebhookSecret({ allowGenerate: false });
  const urlDetails = resolveWebhookUrlDetails();
  const live = await fetchLiveTelegramState(forceRefresh);
  const deployment = await getDeploymentCompatibility({
    probeReachability: Boolean(opts?.probeReachability),
  });

  const configuredBotUsername = getConfiguredBotUsername();
  const liveBotUsername = live.botResult.ok ? live.botResult.username : row.botUsername;
  const usernameMismatch = Boolean(
    configuredBotUsername &&
      liveBotUsername &&
      configuredBotUsername.toLowerCase() !== liveBotUsername.toLowerCase(),
  );

  const expectedWebhookUrl = urlDetails.url ?? row.webhookUrl ?? null;
  const remoteUrl = live.webhookInfo?.url || "";
  const telegramLastError = live.webhookInfo?.lastErrorMessage || null;
  const telegramLastErrorDate = live.webhookInfo?.lastErrorDate ?? null;

  let registrationStatus: RegistrationStatus = "not_configured";
  let needsRecovery = false;
  let recoveryReason: string | null = null;

  if (!isTelegramConfigured()) {
    registrationStatus = "not_configured";
  } else if (row.disconnected) {
    registrationStatus = "disconnected";
  } else if (!live.botResult.ok || live.webhookInfoError) {
    registrationStatus = "error";
    needsRecovery = Boolean(urlDetails.url);
    recoveryReason = live.webhookInfoError || (!live.botResult.ok ? live.botResult.error : null);
  } else if (!remoteUrl) {
    registrationStatus = "not_registered";
    if (expectedWebhookUrl) {
      needsRecovery = true;
      recoveryReason = "Telegram webhook URL is empty; registration required.";
    }
  } else if (expectedWebhookUrl && remoteUrl !== expectedWebhookUrl) {
    registrationStatus = "mismatch";
    needsRecovery = Boolean(urlDetails.url);
    recoveryReason = `Telegram reports "${remoteUrl}" instead of "${expectedWebhookUrl}".`;
  } else if (telegramLastError) {
    registrationStatus = "error";
    needsRecovery = true;
    recoveryReason = `Telegram reported webhook delivery error: ${telegramLastError}`;
  } else {
    registrationStatus = "registered";
  }

  // Persist refreshed health snapshot without overwriting real delivery errors
  if (forceRefresh && isTelegramConfigured()) {
    const detectedError =
      live.webhookInfoError ||
      (!live.botResult.ok ? live.botResult.error : null) ||
      telegramLastError ||
      null;

    await db
      .update(telegramIntegrationStateTable)
      .set({
        lastHealthCheckAt: new Date(),
        ...(liveBotUsername ? { botUsername: liveBotUsername } : {}),
        ...(detectedError
          ? {
              lastErrorMessage: sanitizeIntegrationError(detectedError),
              lastErrorAt: telegramLastErrorDate
                ? new Date(telegramLastErrorDate * 1000)
                : new Date(),
            }
          : {}),
        updatedAt: new Date(),
      })
      .where(eq(telegramIntegrationStateTable.id, STATE_ID))
      .catch(() => {});
  }

  const effectiveLastError =
    live.webhookInfoError ||
    (!live.botResult.ok && isTelegramConfigured() ? live.botResult.error : null) ||
    telegramLastError ||
    row.lastErrorMessage ||
    null;

  const effectiveLastErrorAt =
    telegramLastErrorDate
      ? new Date(telegramLastErrorDate * 1000).toISOString()
      : row.lastErrorAt
        ? row.lastErrorAt.toISOString()
        : null;

  return {
    botConnected: live.botResult.ok,
    botUsername: liveBotUsername ?? null,
    configuredBotUsername,
    usernameMismatch,
    botTokenConfigured: isTelegramConfigured(),
    botTokenMasked: maskSecret(process.env.TELEGRAM_BOT_TOKEN),
    mtprotoCredentialsConfigured: {
      apiId: Boolean(process.env.TELEGRAM_API_ID?.trim()),
      apiHash: Boolean(process.env.TELEGRAM_API_HASH?.trim()),
      note: "MTProto credentials are optional and kept separate from Bot API webhooks.",
    },
    webhookUrl: remoteUrl || row.webhookUrl || null,
    expectedWebhookUrl,
    webhookUrlSource: urlDetails.source,
    registrationStatus,
    needsRecovery,
    recoveryReason,
    webhookSecretConfigured: Boolean(secret),
    webhookSecretMasked: maskSecret(secret),
    webhookSecretSource: secretSource,
    encryptionAtRest: {
      algorithm: "AES-256-GCM",
      explicitKeyConfigured: hasExplicitEncryptionKey(),
    },
    disconnected: row.disconnected,
    registeredAt: row.registeredAt ? row.registeredAt.toISOString() : null,
    lastVerifiedAt: row.lastVerifiedAt ? row.lastVerifiedAt.toISOString() : null,
    lastHealthCheckAt: forceRefresh
      ? new Date().toISOString()
      : row.lastHealthCheckAt
        ? row.lastHealthCheckAt.toISOString()
        : null,
    lastErrorMessage: effectiveLastError,
    lastErrorAt: effectiveLastErrorAt,
    telegramWebhookInfo: live.webhookInfo
      ? {
          url: live.webhookInfo.url,
          pendingUpdateCount: live.webhookInfo.pendingUpdateCount,
          lastErrorDate: live.webhookInfo.lastErrorDate ?? null,
          lastErrorMessage: live.webhookInfo.lastErrorMessage ?? null,
          maxConnections: live.webhookInfo.maxConnections ?? null,
          allowedUpdates: live.webhookInfo.allowedUpdates ?? null,
          hasCustomCertificate: Boolean(live.webhookInfo.hasCustomCertificate),
        }
      : null,
    deployment,
  };
}

export interface AutoSetupResult {
  ok: boolean;
  alreadyRegistered?: boolean;
  skipped?: boolean;
  webhookUrl?: string | null;
  botUsername?: string | null;
  pendingUpdates?: number;
  warning?: string | null;
  error?: string;
  status?: TelegramIntegrationStatus;
}

/**
 * Automatically register the Telegram webhook with the persistent secret token.
 * Prevents duplicate concurrent registration via single-flight locking, and skips
 * redundant `setWebhook` calls when Telegram already holds the exact URL.
 */
export async function autoSetupWebhook(opts?: {
  requestedUrl?: string;
  force?: boolean;
  userId?: string;
  allowStartupSkip?: boolean;
}): Promise<AutoSetupResult> {
  if (inFlightSetup) {
    return inFlightSetup;
  }

  inFlightSetup = (async (): Promise<AutoSetupResult> => {
    try {
      if (!isTelegramConfigured()) {
        return {
          ok: false,
          error: "TELEGRAM_BOT_TOKEN is not configured on the server.",
        };
      }

      const row = await ensureStateRow();
      if (opts?.allowStartupSkip && row.disconnected) {
        logger.info("[TELEGRAM] Startup webhook auto-setup skipped (integration disconnected by owner)");
        return { ok: true, skipped: true };
      }

      // Ensure a persistent webhook secret exists (NEVER regenerate existing secret).
      const { secret } = await ensureWebhookSecret({ allowGenerate: true });
      if (!secret) {
        return { ok: false, error: "Failed to provision persistent webhook secret." };
      }

      // Resolve & SSRF-validate target URL
      let targetUrl: string | null = null;
      if (opts?.requestedUrl) {
        targetUrl = normalizeTelegramWebhookEndpoint(opts.requestedUrl, { allowBaseOnly: true });
        if (!targetUrl) {
          return {
            ok: false,
            error: "Invalid webhook URL. Provide a valid public HTTPS domain or exact /api/telegram/webhook endpoint.",
          };
        }
      } else {
        targetUrl = resolveWebhookUrlDetails().url;
        if (!targetUrl) {
          return {
            ok: false,
            error:
              "No public HTTPS webhook URL detected. Set TELEGRAM_WEBHOOK_URL / PUBLIC_BASE_URL or provide a public HTTPS domain.",
          };
        }
      }

      await assertPublicDnsHost(targetUrl);

      // Verify bot token works via fresh getMe
      const botCheck = await testBotApi();
      if (!botCheck.ok) {
        await db
          .update(telegramIntegrationStateTable)
          .set({
            lastErrorMessage: sanitizeIntegrationError(botCheck.error),
            lastErrorAt: new Date(),
            updatedAt: new Date(),
          })
          .where(eq(telegramIntegrationStateTable.id, STATE_ID));
        return { ok: false, error: `Telegram Bot API check failed: ${botCheck.error}` };
      }

      const currentInfo = await getWebhookInfo().catch(() => null);

      // Duplicate registration prevention: skip redundant setWebhook when Telegram
      // already has the exact URL, we already registered it with this server, and
      // no force re-registration was requested.
      if (
        !opts?.force &&
        !row.disconnected &&
        currentInfo &&
        currentInfo.url === targetUrl &&
        row.webhookUrl === targetUrl &&
        row.registeredAt &&
        !currentInfo.lastErrorMessage
      ) {
        await db
          .update(telegramIntegrationStateTable)
          .set({
            botUsername: botCheck.username,
            lastHealthCheckAt: new Date(),
            updatedAt: new Date(),
          })
          .where(eq(telegramIntegrationStateTable.id, STATE_ID));
        cachedLiveCheck = null;
        const status = await getIntegrationStatus({ forceRefresh: false });
        return {
          ok: true,
          alreadyRegistered: true,
          webhookUrl: targetUrl,
          botUsername: botCheck.username,
          pendingUpdates: currentInfo.pendingUpdateCount,
          status,
        };
      }

      // Register with Telegram Bot API using secret_token
      const setOk = await setWebhook(targetUrl, secret);
      if (!setOk) {
        throw new Error("Telegram Bot API rejected setWebhook request");
      }

      // Verify registration immediately via getWebhookInfo
      const verified = await getWebhookInfo();
      if (verified.url !== targetUrl) {
        throw new Error(
          `Webhook URL mismatch after setWebhook (expected "${targetUrl}", got "${verified.url || "(empty)"}")`,
        );
      }

      const configuredUsername = getConfiguredBotUsername();
      const warning =
        configuredUsername && configuredUsername.toLowerCase() !== botCheck.username.toLowerCase()
          ? `TELEGRAM_BOT_USERNAME (@${configuredUsername}) does not match live bot (@${botCheck.username}).`
          : verified.lastErrorMessage
            ? `Webhook registered, but Telegram reports: ${verified.lastErrorMessage}`
            : null;

      await db
        .update(telegramIntegrationStateTable)
        .set({
          webhookUrl: targetUrl,
          botUsername: botCheck.username,
          registeredAt: new Date(),
          lastHealthCheckAt: new Date(),
          lastErrorMessage: verified.lastErrorMessage ? sanitizeIntegrationError(verified.lastErrorMessage) : null,
          lastErrorAt: verified.lastErrorMessage ? new Date() : null,
          disconnected: false,
          updatedBy: opts?.userId ?? row.updatedBy ?? null,
          updatedAt: new Date(),
        })
        .where(eq(telegramIntegrationStateTable.id, STATE_ID));

      cachedLiveCheck = null;
      const status = await getIntegrationStatus({ forceRefresh: false });

      logger.info(
        { webhookUrl: targetUrl, botUsername: botCheck.username, pendingUpdates: verified.pendingUpdateCount },
        "[TELEGRAM] Webhook registered",
      );

      return {
        ok: true,
        alreadyRegistered: false,
        webhookUrl: targetUrl,
        botUsername: botCheck.username,
        pendingUpdates: verified.pendingUpdateCount,
        warning,
        status,
      };
    } catch (err) {
      const safeError = sanitizeIntegrationError(err);
      await db
        .update(telegramIntegrationStateTable)
        .set({
          lastErrorMessage: safeError,
          lastErrorAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(telegramIntegrationStateTable.id, STATE_ID))
        .catch(() => {});
      cachedLiveCheck = null;
      logger.warn({ err: safeError }, "[TELEGRAM] Webhook setup failed");
      return { ok: false, error: safeError };
    } finally {
      inFlightSetup = null;
    }
  })();

  return inFlightSetup;
}

/**
 * Regenerate the Telegram webhook secret token (Owner action only) and re-register
 * the webhook with Telegram if connected and a public URL is available.
 */
export async function regenerateWebhookSecret(opts?: {
  userId?: string;
  requestedUrl?: string;
}): Promise<{
  ok: boolean;
  reRegistered: boolean;
  warning?: string | null;
  error?: string;
  status: TelegramIntegrationStatus;
}> {
  const row = await ensureStateRow();
  const envRaw = process.env.TELEGRAM_WEBHOOK_SECRET?.trim() || "";
  const envHash = isValidTelegramSecretToken(envRaw) ? sha256Hex(envRaw) : null;

  const newSecret = generateWebhookSecret();
  const encrypted = encryptCredential(newSecret);
  const fingerprint = sha256Hex(newSecret).slice(0, 16);

  await db
    .update(telegramIntegrationStateTable)
    .set({
      encryptedWebhookSecret: encrypted,
      webhookSecretFingerprint: fingerprint,
      // Preserve current env hash so normal restarts won't revert a manual rotation.
      seededEnvSecretHash: envHash,
      updatedBy: opts?.userId ?? row.updatedBy ?? null,
      updatedAt: new Date(),
    })
    .where(eq(telegramIntegrationStateTable.id, STATE_ID));

  cachedLiveCheck = null;

  let reRegistered = false;
  let warning: string | null = null;

  if (!row.disconnected && isTelegramConfigured()) {
    const candidateUrl = opts?.requestedUrl || row.webhookUrl || resolveWebhookUrlDetails().url;
    if (candidateUrl) {
      const setup = await autoSetupWebhook({
        requestedUrl: candidateUrl,
        force: true,
        userId: opts?.userId,
      });
      if (setup.ok) {
        reRegistered = true;
        warning = setup.warning ?? null;
      } else {
        warning = `Secret rotated locally, but Telegram re-registration failed: ${setup.error}`;
      }
    } else {
      warning = "Secret rotated locally; run Auto Setup Webhook with a public HTTPS URL to push it to Telegram.";
    }
  }

  const status = await getIntegrationStatus({ forceRefresh: true });
  return { ok: true, reRegistered, warning, status };
}

/** Disconnect Telegram webhook cleanly and pause startup auto-registration. */
export async function disconnectTelegramIntegration(opts?: {
  userId?: string;
}): Promise<{ ok: boolean; warning?: string; status: TelegramIntegrationStatus }> {
  await ensureStateRow();
  let warning: string | undefined;

  if (isTelegramConfigured()) {
    try {
      await deleteWebhook();
    } catch (err) {
      warning = `Telegram deleteWebhook failed: ${sanitizeIntegrationError(err)}`;
    }
  }

  await db
    .update(telegramIntegrationStateTable)
    .set({
      disconnected: true,
      webhookUrl: null,
      registeredAt: null,
      lastHealthCheckAt: new Date(),
      ...(warning ? { lastErrorMessage: warning, lastErrorAt: new Date() } : { lastErrorMessage: null, lastErrorAt: null }),
      updatedBy: opts?.userId ?? null,
      updatedAt: new Date(),
    })
    .where(eq(telegramIntegrationStateTable.id, STATE_ID));

  cachedLiveCheck = null;
  const status = await getIntegrationStatus({ forceRefresh: true });
  return { ok: true, ...(warning ? { warning } : {}), status };
}

/** Run live Bot API + Webhook diagnostic test (real Telegram API calls). */
export async function runIntegrationConnectionTest(): Promise<{
  ok: boolean;
  checks: Record<string, { status: "ok" | "warning" | "error"; detail: string }>;
  status: TelegramIntegrationStatus;
}> {
  const status = await getIntegrationStatus({ forceRefresh: true, probeReachability: true });
  const checks: Record<string, { status: "ok" | "warning" | "error"; detail: string }> = {};

  if (!status.botTokenConfigured) {
    checks.botToken = { status: "error", detail: "TELEGRAM_BOT_TOKEN is not configured" };
  } else if (status.botConnected) {
    checks.botToken = { status: "ok", detail: `Connected as @${status.botUsername}` };
  } else {
    checks.botToken = {
      status: "error",
      detail: status.lastErrorMessage || "Bot API getMe failed",
    };
  }

  if (status.configuredBotUsername) {
    checks.botUsername = status.usernameMismatch
      ? {
          status: "warning",
          detail: `Configured @${status.configuredBotUsername} differs from live @${status.botUsername}`,
        }
      : { status: "ok", detail: `Matches @${status.configuredBotUsername}` };
  }

  checks.webhookSecret = status.webhookSecretConfigured
    ? {
        status: "ok",
        detail: `Persisted & AES-256-GCM encrypted (${status.webhookSecretSource})`,
      }
    : {
        status: "warning",
        detail: "No webhook secret generated yet (run Auto Setup Webhook)",
      };

  if (status.registrationStatus === "registered") {
    checks.webhook = { status: "ok", detail: `Registered at ${status.webhookUrl}` };
  } else if (status.registrationStatus === "disconnected") {
    checks.webhook = { status: "warning", detail: "Integration disconnected by owner" };
  } else if (status.registrationStatus === "mismatch") {
    checks.webhook = {
      status: "warning",
      detail: status.recoveryReason || "Registered URL differs from expected URL",
    };
  } else {
    checks.webhook = {
      status: "error",
      detail: status.recoveryReason || status.lastErrorMessage || "Webhook is not registered",
    };
  }

  checks.deployment =
    status.deployment.warnings.length > 0
      ? { status: "warning", detail: status.deployment.warnings[0] }
      : { status: "ok", detail: `${status.deployment.platform} ready for HTTPS webhooks` };

  const ok =
    checks.botToken.status === "ok" &&
    checks.webhook.status === "ok" &&
    checks.webhookSecret.status === "ok";

  return { ok, checks, status };
}
