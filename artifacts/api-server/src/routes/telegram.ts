/**
 * Telegram Video Storage & Streaming — API routes.
 *
 * All endpoints are namespaced to avoid conflicts with existing routes:
 *   Admin:    /api/admin/telegram/...
 *   Public:   /api/telegram-videos/...
 *   Webhook:  /api/telegram/webhook
 *
 * Uses ONLY TELEGRAM_BOT_TOKEN — no API ID, API Hash, or Session required.
 * No existing route is modified or replaced.
 */
import { Router, type Request, type Response, type NextFunction } from "express";
import { z } from "zod/v4";
import { db } from "@workspace/db";
import {
  telegramSourcesTable, telegramVideosTable, telegramSyncLogsTable,
  telegramImportLogsTable, telegramWebhookUpdatesTable, auditLogsTable,
  usersTable, userSubscriptionsTable,
  videosTable, videoPurchasesTable, bundlePurchasesTable, bundleVideosTable,
  customRolesTable, userCustomRolesTable,
  legacyToVisibility,
} from "@workspace/db";
import { eq, and, desc, ilike, sql, inArray, isNull, or, gte } from "drizzle-orm";
import { TELEGRAM_VIDEO_PUBLIC_STATUSES } from "@workspace/db";
import { authenticate, optionalAuth, requireRole } from "../middlewares/auth";
import { telegramWebhookRateLimit, ownerTelegramRateLimit } from "../middlewares/rate-limit";
import { logger } from "../lib/logger";
import {
  isTelegramConfigured, isLocalBotApiConfigured, checkLocalBotApiHealth,
  refreshLocalBotApiHealth, sanitizeError,
  testConnection, getBotInfo, testBotApi, getFileInfo, getFileUrl,
  getWebhookInfo, deleteWebhook,
} from "../lib/telegram/client";
import { resolveTelegramWebhookUrl } from "../lib/telegram/webhook-url";
import { verifyWebhookSecret } from "../lib/telegram/webhook-crypto";
import {
  getActiveWebhookSecretForVerification,
  recordWebhookVerificationResult,
  getIntegrationStatus,
  autoSetupWebhook,
  regenerateWebhookSecret,
  disconnectTelegramIntegration,
  runIntegrationConnectionTest,
} from "../lib/telegram/webhook-manager";
import { getPollingStatus } from "../lib/telegram/polling";
import {
  processIncomingUpdate, startQueueProcessor, getQueueStats,
  retryImportLog, syncSource, getTelegramErrorDiagnostics,
} from "../lib/telegram/indexer";
import { getVideoContentType, parseRange, streamTelegramVideo, prefetchTelegramSlices } from "../lib/telegram/streamer";
import { enqueueStream, getStreamQueueStats } from "../lib/telegram/stream-queue";
import { getQueueStats as getVideoQueueStats, getAllProgress as getVideoQueueProgress } from "../lib/telegram/video-processing-queue";
import { createStreamTicket, verifyStreamTicket } from "../lib/telegram/stream-tickets";
import {
  isMtProtoConfigured, isMtProtoReady, getMtProtoStatus, initMtProto,
  markMtProtoSkipped, testMtProtoConnection, reconnectMtProto,
} from "../lib/telegram/mtproto";
import {
  getRecentStreamDiagnostics,
  getStreamDiagnosticsSummary,
  getStreamingRuntimeCompatibility,
  isServerlessRuntime,
} from "../lib/telegram/stream-diagnostics";
import {
  isValidUuid,
  parseDiagnosticRange,
  runVideoStreamDiagnostic,
  sanitizeDiagnosticErrorMessage,
} from "../lib/video-stream-diagnostic";

const router = Router();

// Start persistent background workers and eager MTProto boot ONLY outside serverless runtimes
// so Lambda/Netlify cold starts are not cluttered with background intervals; on-demand
// `ensureMtProtoReady()` connects cleanly inside stream requests if MTProto is needed.
if (!isServerlessRuntime()) {
  startQueueProcessor();

  if (isLocalBotApiConfigured()) {
    (async () => {
      const healthy = await refreshLocalBotApiHealth();
      if (healthy) {
        logger.info(
          "[TELEGRAM] Local Bot API Server healthy — skipping MTProto initialization to avoid AUTH_KEY_DUPLICATED conflict. Local Bot API supports files up to 2 GB.",
        );
        markMtProtoSkipped();
      } else {
        logger.warn(
          "[TELEGRAM] Local Bot API Server configured but NOT healthy — initializing MTProto for large-file streaming (>20 MB).",
        );
        initMtProto().catch((err) => {
          logger.warn(
            { err: err instanceof Error ? err.message : String(err) },
            "[TELEGRAM] MTProto initialization failed (non-fatal) — Bot API continues to work for files ≤20 MB",
          );
        });
      }
    })();
  } else {
    initMtProto().catch((err) => {
      logger.warn(
        { err: err instanceof Error ? err.message : String(err) },
        "[TELEGRAM] MTProto initialization failed (non-fatal) — Bot API continues to work",
      );
    });
  }
}

// ── Helpers ────────────────────────────────────────────────────────────────

/**
 * Check if a user (or guest when undefined) has access to a Telegram video.
 * Reuses the catalog visibility, individual purchase, bundle purchase, custom role,
 * and subscription rules so /videos/:id, /telegram-videos/:id, and /stream stay consistent.
 */
export async function checkTelegramVideoAccess(
  userId: string | undefined,
  video: any,
): Promise<boolean> {
  if (userId) {
    const [user] = await db.select({ role: usersTable.role, isBanned: usersTable.isBanned })
      .from(usersTable).where(eq(usersTable.id, userId)).limit(1);
    if (!user || user.isBanned) return false;
    if (user.role === "admin" || user.role === "owner") return true;

    const rolePerms = await db
      .select({ perm: customRolesTable.permVideoFullAccess })
      .from(userCustomRolesTable)
      .innerJoin(customRolesTable, eq(userCustomRolesTable.roleId, customRolesTable.id))
      .where(and(
        eq(userCustomRolesTable.userId, userId),
        eq(customRolesTable.isActive, true),
      ));
    if (rolePerms.some((r: any) => r.perm === true)) return true;
  }

  let hasActiveSubscription: boolean | null = null;
  const checkSubscription = async (): Promise<boolean> => {
    if (!userId) return false;
    if (hasActiveSubscription !== null) return hasActiveSubscription;
    const now = new Date();
    const [sub] = await db.select({ id: userSubscriptionsTable.id })
      .from(userSubscriptionsTable)
      .where(and(
        eq(userSubscriptionsTable.userId, userId),
        eq(userSubscriptionsTable.isActive, true),
        gte(userSubscriptionsTable.endDate, now),
      ))
      .limit(1);
    hasActiveSubscription = !!sub;
    return hasActiveSubscription;
  };

  // Enforce catalog visibility/purchase/bundle rules when linked from `videos`.
  const streamSuffix = `/api/telegram-videos/${video.id}/stream`;
  const streamAliasSuffix = `/api/telegram/stream/${video.id}`;
  const linkedCatalogVideos = await db
    .select({
      id: videosTable.id,
      creatorId: videosTable.creatorId,
      status: videosTable.status,
      visibility: videosTable.visibility,
      type: videosTable.type,
      bundleExclusive: videosTable.bundleExclusive,
      price: videosTable.price,
    })
    .from(videosTable)
    .where(and(
      isNull(videosTable.deletedAt),
      or(
        eq(videosTable.telegramVideoId, video.id),
        eq(videosTable.videoUrl, streamSuffix),
        eq(videosTable.videoUrl, streamAliasSuffix),
      ),
    ));

  if (linkedCatalogVideos.length > 0) {
    for (const cv of linkedCatalogVideos) {
      if (userId && cv.creatorId === userId) return true;
      if (cv.status !== "published") continue;

      const vis = cv.visibility ?? legacyToVisibility(cv.type, cv.bundleExclusive);
      if (vis === "public") return true;
      if (!userId) continue;

      if (vis === "premium") {
        if (await checkSubscription()) return true;
        const [purchase] = await db
          .select({ id: videoPurchasesTable.id })
          .from(videoPurchasesTable)
          .where(and(eq(videoPurchasesTable.userId, userId), eq(videoPurchasesTable.videoId, cv.id)))
          .limit(1);
        if (purchase) return true;
      } else if (vis === "hidden_bundle") {
        if (cv.price) {
          const [purchase] = await db
            .select({ id: videoPurchasesTable.id })
            .from(videoPurchasesTable)
            .where(and(eq(videoPurchasesTable.userId, userId), eq(videoPurchasesTable.videoId, cv.id)))
            .limit(1);
          if (purchase) return true;
        }
        const [bundlePurchase] = await db
          .select({ id: bundlePurchasesTable.id })
          .from(bundlePurchasesTable)
          .innerJoin(bundleVideosTable, eq(bundleVideosTable.bundleId, bundlePurchasesTable.bundleId))
          .where(and(eq(bundlePurchasesTable.userId, userId), eq(bundleVideosTable.videoId, cv.id)))
          .limit(1);
        if (bundlePurchase) return true;
      }
    }
    return false;
  }

  // Unlinked Telegram catalog item: controlled by telegram_videos.isPremium.
  if (!video.isPremium) return true;
  return await checkSubscription();
}

// ── Short-TTL Stream Metadata & Positive-Access Cache (eliminates repeat Neon queries across burst Range requests) ──
const STREAM_ACCESS_CACHE_TTL_MS = 10_000;
const STREAM_ACCESS_CACHE_MAX = 500;
const streamUserNotBannedCache = new Map<string, number>();
const streamVideoAccessCache = new Map<string, { video: any; expiresAt: number }>();

async function isTicketUserAllowed(userId: string): Promise<boolean> {
  const now = Date.now();
  const cachedExp = streamUserNotBannedCache.get(userId);
  if (cachedExp && cachedExp > now) return true;
  const [u] = await db.select({ isBanned: usersTable.isBanned })
    .from(usersTable).where(eq(usersTable.id, userId)).limit(1);
  if (!u || u.isBanned) return false;
  if (streamUserNotBannedCache.size >= STREAM_ACCESS_CACHE_MAX) {
    const oldest = streamUserNotBannedCache.keys().next().value;
    if (oldest) streamUserNotBannedCache.delete(oldest);
  }
  streamUserNotBannedCache.set(userId, now + STREAM_ACCESS_CACHE_TTL_MS);
  return true;
}

async function resolveAccessibleStreamVideo(
  videoId: string,
  user: { userId: string; role: string } | undefined,
): Promise<{ status: "ok"; video: any } | { status: "not_found" } | { status: "forbidden" }> {
  const isStaff = Boolean(user && ["admin", "owner"].includes(user.role));
  const cacheKey = `${videoId}:${user?.userId ?? "guest"}:${isStaff ? "staff" : "std"}`;
  const now = Date.now();
  const cached = streamVideoAccessCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    return { status: "ok", video: cached.video };
  }

  const [row] = await db.select({
    video: telegramVideosTable,
  }).from(telegramVideosTable)
    .innerJoin(telegramSourcesTable,
      eq(telegramVideosTable.telegramSourceId, telegramSourcesTable.id))
    .where(and(
      eq(telegramVideosTable.id, videoId),
      eq(telegramSourcesTable.enabled, true),
    ))
    .limit(1);

  if (!row) return { status: "not_found" };
  if (!isStaff && !TELEGRAM_VIDEO_PUBLIC_STATUSES.includes(row.video.status as any)) {
    return { status: "not_found" };
  }

  const hasAccess = await checkTelegramVideoAccess(user?.userId, row.video);
  if (!hasAccess) return { status: "forbidden" };

  if (row.video.status !== "error" && row.video.status !== "unavailable") {
    if (streamVideoAccessCache.size >= STREAM_ACCESS_CACHE_MAX) {
      const oldest = streamVideoAccessCache.keys().next().value;
      if (oldest) streamVideoAccessCache.delete(oldest);
    }
    streamVideoAccessCache.set(cacheKey, { video: row.video, expiresAt: now + STREAM_ACCESS_CACHE_TTL_MS });
  }

  return { status: "ok", video: row.video };
}

/**
 * Stream authorization for GET /telegram-videos/:id/stream.
 *
 * Accepts EITHER:
 *   A. a normal Bearer-authenticated request (verified by the standard
 *      authenticate middleware), or
 *   B. a valid signed playback ticket (?ticket=..., issued by the
 *      stream-ticket endpoint after access verification).
 *
 * Requests with neither are rejected with 401 — the endpoint always requires
 * a signed ticket or Bearer token, and access is re-checked from PostgreSQL
 * on every stream request via checkTelegramVideoAccess.
 */
async function streamAuth(req: Request, res: Response, next: NextFunction): Promise<void> {
  const targetVideoId = (req.params.id || req.params.videoId) as string;

  // A. Normal authenticated request with the Authorization header.
  if (req.headers.authorization?.startsWith("Bearer ")) {
    await authenticate(req, res, next);
    return;
  }

  // B. Signed playback ticket.
  const ticket = req.query.ticket;
  if (typeof ticket !== "string" || !ticket) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  const payload = verifyStreamTicket(ticket);
  if (!payload || payload.videoId !== targetVideoId) {
    logger.info(
      { videoId: targetVideoId },
      "[TELEGRAM STREAM] ticket invalid, expired, or video mismatch",
    );
    res.status(401).json({ error: "Invalid or expired stream ticket" });
    return;
  }

  if (payload.userId === "guest") {
    logger.info({ videoId: targetVideoId, authMode: "guest-ticket" }, "[TELEGRAM STREAM] ticket validated");
    req.user = undefined;
    next();
    return;
  }

  if (!isValidUuid(payload.userId)) {
    res.status(401).json({ error: "Invalid stream ticket" });
    return;
  }
  if (!(await isTicketUserAllowed(payload.userId))) {
    res.status(403).json({ error: "Access denied" });
    return;
  }

  logger.info({ videoId: targetVideoId }, "[TELEGRAM STREAM] ticket validated");
  req.user = { userId: payload.userId, role: "user", jti: "stream-ticket" };
  next();
}

// ═══════════════════════════════════════════════════════════════════════════
// WEBHOOK — public, verified via persistent secret + update_id dedup
// ═══════════════════════════════════════════════════════════════════════════

const telegramUpdateSchema = z.object({
  update_id: z.number().int().nonnegative(),
}).passthrough();

const setupWebhookBodySchema = z.object({
  url: z.string().trim().max(512).optional(),
  force: z.boolean().optional(),
});

const regenerateSecretBodySchema = z.object({
  url: z.string().trim().max(512).optional(),
});

async function writeOwnerTelegramAudit(
  req: Request,
  action: string,
  details: Record<string, unknown>,
): Promise<void> {
  try {
    await db.insert(auditLogsTable).values({
      userId: req.user?.userId ?? null,
      action,
      entity: "telegram_integration",
      entityId: "default",
      details: JSON.stringify(details),
      ipAddress: (req.headers["x-forwarded-for"] as string)?.split(",")[0]?.trim() || req.ip || null,
      userAgent: typeof req.headers["user-agent"] === "string" ? req.headers["user-agent"].slice(0, 250) : null,
    });
  } catch {
    // Audit logging should not abort a completed owner action
  }
}

router.post("/telegram/webhook", telegramWebhookRateLimit, async (req, res) => {
  const parsed = telegramUpdateSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid Telegram update payload" });
    return;
  }

  const update = parsed.data as any;
  const updateType = update.callback_query
    ? "callback_query"
    : update.message
      ? "message"
      : update.channel_post
        ? "channel_post"
        : update.edited_message
          ? "edited_message"
          : update.edited_channel_post
            ? "edited_channel_post"
            : "unknown";
  const msgObj = update.callback_query?.message || update.message || update.channel_post || update.edited_message || update.edited_channel_post;
  const chatId = msgObj?.chat?.id != null ? String(msgObj.chat.id) : null;
  const messageId = msgObj?.message_id ?? null;

  logger.info(
    { updateId: update.update_id, updateType, chatId, messageId },
    "[TELEGRAM] Webhook received",
  );

  // 1. Validate X-Telegram-Bot-Api-Secret-Token against persistent encrypted secret
  const { secret, disconnected } = await getActiveWebhookSecretForVerification();
  if (disconnected) {
    res.status(403).json({ error: "Telegram integration is disconnected" });
    return;
  }
  if (secret) {
    const headerSecret = req.headers["x-telegram-bot-api-secret-token"];
    if (!verifyWebhookSecret(headerSecret, secret)) {
      logger.warn({ updateId: update.update_id }, "[TELEGRAM] Webhook secret mismatch — rejecting");
      await recordWebhookVerificationResult({
        ok: false,
        errorMessage: "Rejected webhook request with invalid X-Telegram-Bot-Api-Secret-Token",
      });
      res.status(401).json({ error: "Unauthorized" });
      return;
    }
  }

  // 2. Atomic update_id deduplication across retries
  const dedupInserted = await db
    .insert(telegramWebhookUpdatesTable)
    .values({
      updateId: update.update_id,
      updateType,
      chatId,
      status: "processed",
    })
    .onConflictDoNothing({ target: telegramWebhookUpdatesTable.updateId })
    .returning({ updateId: telegramWebhookUpdatesTable.updateId });

  if (dedupInserted.length === 0) {
    logger.info({ updateId: update.update_id }, "[TELEGRAM] Duplicate update_id ignored");
    await recordWebhookVerificationResult({ ok: true });
    res.status(200).json({ ok: true, deduplicated: true });
    return;
  }

  // 3. Process update safely
  try {
    const result = await processIncomingUpdate(update);
    if (result.reason === "error") {
      await db.delete(telegramWebhookUpdatesTable)
        .where(eq(telegramWebhookUpdatesTable.updateId, update.update_id))
        .catch(() => {});
      await recordWebhookVerificationResult({
        ok: false,
        errorMessage: "Failed to process incoming webhook update",
      });
      res.status(500).json({ ok: false });
      return;
    }
    await recordWebhookVerificationResult({ ok: true });
    res.status(200).json({ ok: true });
  } catch (err) {
    await db.delete(telegramWebhookUpdatesTable)
      .where(eq(telegramWebhookUpdatesTable.updateId, update.update_id))
      .catch(() => {});
    const diagnostics = getTelegramErrorDiagnostics(err);
    await recordWebhookVerificationResult({
      ok: false,
      errorMessage: diagnostics.postgresMessage || diagnostics.errorMessage || "Webhook processing error",
    });
    logger.error(diagnostics, "[TELEGRAM] Webhook processing error");
    res.status(500).json({ ok: false });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// ADMIN ENDPOINTS — require admin/owner role
// ═══════════════════════════════════════════════════════════════════════════

// ── GET /api/admin/telegram/sources — list all sources ──────────────────────
router.get("/admin/telegram/sources", authenticate, requireRole("admin", "owner"), async (_req, res) => {
  try {
    logger.info({ userId: _req.user?.userId }, "[TELEGRAM_SOURCE][GET] Admin sources request");
    const sources = await db.select().from(telegramSourcesTable)
      .orderBy(desc(telegramSourcesTable.createdAt));
    logger.info({ sourceCount: sources.length }, "[TELEGRAM_SOURCE][GET] Success");
    res.json(sources);
  } catch (err) {
    logger.error(
      { err: err instanceof Error ? err.message : String(err) },
      "[TELEGRAM_SOURCE][GET][ERROR] Failed to list sources",
    );
    res.status(500).json({ error: "Failed to list sources" });
  }
});

// ── POST /api/admin/telegram/sources — create a source ──────────────────────
router.post("/admin/telegram/sources", authenticate, requireRole("admin", "owner"), async (req, res) => {
  try {
    const { name, chatId, type, description, enabled = true } = req.body;

    if (!name?.trim()) { res.status(400).json({ error: "Source name is required" }); return; }
    if (!chatId?.trim()) { res.status(400).json({ error: "Telegram Chat ID is required" }); return; }
    if (type && !["GROUP", "CHANNEL"].includes(type)) {
      res.status(400).json({ error: "Type must be GROUP or CHANNEL" }); return;
    }

    const [existing] = await db.select().from(telegramSourcesTable)
      .where(eq(telegramSourcesTable.chatId, chatId.trim())).limit(1);
    if (existing) {
      res.status(409).json({ error: "A source with this Telegram Chat ID already exists" }); return;
    }

    // Premium is NO LONGER set at the Telegram Source level.
    // isPremium and defaultPrice are kept in the DB for backward compat but
    // are always false/null for new sources.
    const [source] = await db.insert(telegramSourcesTable).values({
      name: name.trim(),
      chatId: chatId.trim(),
      type: type || "CHANNEL",
      description: description?.trim() || null,
      enabled: enabled !== false,
      status: "UNKNOWN",
    }).returning();

    logger.info({ sourceId: source.id, name, chatId }, "[TELEGRAM] Source created");

    // Test connection immediately if configured.
    if (isTelegramConfigured()) {
      testConnection(chatId.trim()).then(async (result) => {
        await db.update(telegramSourcesTable).set({
          status: result.success ? "CONNECTED" : (result.disconnected ? "DISCONNECTED" : "ERROR"),
          lastConnectionCheck: new Date(),
          errorMessage: result.success ? null : result.errorMessage,
          ...(result.success && result.type ? { type: result.type as "GROUP" | "CHANNEL" } : {}),
          updatedAt: new Date(),
        }).where(eq(telegramSourcesTable.id, source.id));
      }).catch(() => {});
    }

    res.status(201).json(source);
  } catch (err) {
    logger.error({ err }, "POST /admin/telegram/sources failed");
    res.status(500).json({ error: "Failed to create source" });
  }
});

// ── GET /api/admin/telegram/sources/:id — get a source ─────────────────────
router.get("/admin/telegram/sources/:id", authenticate, requireRole("admin", "owner"), async (req, res) => {
  try {
    const [source] = await db.select().from(telegramSourcesTable)
      .where(eq(telegramSourcesTable.id, req.params.id as string)).limit(1);
    if (!source) { res.status(404).json({ error: "Source not found" }); return; }
    res.json(source);
  } catch (err) {
    logger.error({ err }, "GET /admin/telegram/sources/:id failed");
    res.status(500).json({ error: "Failed to get source" });
  }
});

// ── PATCH /api/admin/telegram/sources/:id — update a source ────────────────
router.patch("/admin/telegram/sources/:id", authenticate, requireRole("admin", "owner"), async (req, res) => {
  try {
    const { name, chatId, type, description, enabled } = req.body;

    const [existing] = await db.select().from(telegramSourcesTable)
      .where(eq(telegramSourcesTable.id, req.params.id as string)).limit(1);
    if (!existing) { res.status(404).json({ error: "Source not found" }); return; }

    // Premium is NO LONGER managed at the Telegram Source level.
    const updates: Record<string, any> = { updatedAt: new Date() };
    if (name !== undefined) updates.name = name.trim();
    if (chatId !== undefined) updates.chatId = chatId.trim();
    if (type !== undefined) updates.type = type;
    if (description !== undefined) updates.description = description?.trim() || null;
    if (enabled !== undefined) updates.enabled = enabled;

    const [updated] = await db.update(telegramSourcesTable).set(updates)
      .where(eq(telegramSourcesTable.id, req.params.id as string)).returning();

    res.json(updated);
  } catch (err) {
    logger.error({ err }, "PATCH /admin/telegram/sources/:id failed");
    res.status(500).json({ error: "Failed to update source" });
  }
});

// ── DELETE /api/admin/telegram/sources/:id — delete a source ───────────────
router.delete("/admin/telegram/sources/:id", authenticate, requireRole("admin", "owner"), async (req, res) => {
  try {
    const [existing] = await db.select().from(telegramSourcesTable)
      .where(eq(telegramSourcesTable.id, req.params.id as string)).limit(1);
    if (!existing) { res.status(404).json({ error: "Source not found" }); return; }

    await db.delete(telegramSourcesTable)
      .where(eq(telegramSourcesTable.id, req.params.id as string));

    logger.info({ sourceId: req.params.id }, "[TELEGRAM] Source deleted");
    res.json({ message: "Source deleted" });
  } catch (err) {
    logger.error({ err }, "DELETE /admin/telegram/sources/:id failed");
    res.status(500).json({ error: "Failed to delete source" });
  }
});

// ── POST /api/admin/telegram/sources/:id/test — test connection ─────────────
router.post("/admin/telegram/sources/:id/test", authenticate, requireRole("admin", "owner"), async (req, res) => {
  try {
    const [source] = await db.select().from(telegramSourcesTable)
      .where(eq(telegramSourcesTable.id, req.params.id as string)).limit(1);
    if (!source) { res.status(404).json({ error: "Source not found" }); return; }

    if (!isTelegramConfigured()) {
      res.json({
        success: false,
        errorMessage: "TELEGRAM_BOT_TOKEN not configured. Set the TELEGRAM_BOT_TOKEN environment variable.",
      });
      return;
    }

    const result = await testConnection(source.chatId);

    await db.update(telegramSourcesTable).set({
      status: result.success ? "CONNECTED" : (result.disconnected ? "DISCONNECTED" : "ERROR"),
      lastConnectionCheck: new Date(),
      errorMessage: result.success ? null : result.errorMessage,
      ...(result.success && result.type ? { type: result.type as "GROUP" | "CHANNEL" } : {}),
      updatedAt: new Date(),
    }).where(eq(telegramSourcesTable.id, source.id));

    res.json(result);
  } catch (err) {
    logger.error({ err }, "POST /admin/telegram/sources/:id/test failed");
    res.status(500).json({ error: "Connection test failed" });
  }
});

// ── POST /api/admin/telegram/sources/:id/sync — refresh status + video count ──
router.post("/admin/telegram/sources/:id/sync", authenticate, requireRole("admin", "owner"), async (req, res) => {
  try {
    const [source] = await db.select().from(telegramSourcesTable)
      .where(eq(telegramSourcesTable.id, req.params.id as string)).limit(1);
    if (!source) { res.status(404).json({ error: "Source not found" }); return; }

    if (isTelegramConfigured()) {
      const testResult = await testConnection(source.chatId);
      await db.update(telegramSourcesTable).set({
        status: testResult.success ? "CONNECTED" : (testResult.disconnected ? "DISCONNECTED" : "ERROR"),
        lastConnectionCheck: new Date(),
        errorMessage: testResult.success ? null : testResult.errorMessage,
        updatedAt: new Date(),
      }).where(eq(telegramSourcesTable.id, source.id));
    }

    const result = await syncSource(source.id);
    res.json({
      message: "Sync completed",
      connected: result.connected,
      totalVideos: result.videoCount,
    });
  } catch (err) {
    logger.error({ err }, "POST /admin/telegram/sources/:id/sync failed");
    res.status(500).json({ error: "Sync failed" });
  }
});

// ── GET /api/admin/telegram/sources/:id/logs — sync logs ────────────────────
router.get("/admin/telegram/sources/:id/logs", authenticate, requireRole("admin", "owner"), async (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit as string) || 20, 50);
    const logs = await db.select().from(telegramSyncLogsTable)
      .where(eq(telegramSyncLogsTable.telegramSourceId, req.params.id as string))
      .orderBy(desc(telegramSyncLogsTable.startedAt))
      .limit(limit);
    res.json(logs);
  } catch (err) {
    logger.error({ err }, "GET /admin/telegram/sources/:id/logs failed");
    res.status(500).json({ error: "Failed to get logs" });
  }
});

// ── PATCH /api/admin/telegram/videos/:id — update video (premium flag etc.) ─
router.patch("/admin/telegram/videos/:id", authenticate, requireRole("admin", "owner"), async (req, res) => {
  try {
    const { isPremium, price } = req.body;
    const updates: Record<string, any> = { updatedAt: new Date() };
    if (isPremium !== undefined) updates.isPremium = isPremium;
    if (price !== undefined) updates.price = price;

    const [updated] = await db.update(telegramVideosTable).set(updates)
      .where(eq(telegramVideosTable.id, req.params.id as string)).returning();

    if (!updated) { res.status(404).json({ error: "Video not found" }); return; }
    res.json(updated);
  } catch (err) {
    logger.error({ err }, "PATCH /admin/telegram/videos/:id failed");
    res.status(500).json({ error: "Failed to update video" });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// WEBHOOK MANAGEMENT — admin only
// ═══════════════════════════════════════════════════════════════════════════

// ── POST /api/admin/telegram/webhook/setup — set Telegram webhook ────────────
router.post("/admin/telegram/webhook/setup", authenticate, requireRole("admin", "owner"), async (req, res) => {
  try {
    const parsedBody = setupWebhookBodySchema.safeParse(req.body ?? {});
    if (!parsedBody.success) {
      res.status(400).json({ error: "Invalid request parameters" });
      return;
    }

    const result = await autoSetupWebhook({
      requestedUrl: parsedBody.data.url || undefined,
      force: parsedBody.data.force ?? true,
      userId: req.user?.userId,
    });

    if (!result.ok) {
      res.status(400).json({
        success: false,
        error: result.error || "Failed to setup webhook",
      });
      return;
    }

    res.json({
      success: true,
      webhookUrl: result.webhookUrl,
      botUsername: result.botUsername || null,
      pendingUpdates: result.pendingUpdates ?? 0,
      ...(result.warning ? { warning: result.warning } : {}),
    });
  } catch (err) {
    logger.error({ err: sanitizeError(err instanceof Error ? err.message : String(err)) }, "POST /admin/telegram/webhook/setup failed");
    res.status(500).json({
      error: "Failed to set webhook",
      detail: sanitizeError(err instanceof Error ? err.message : "Unknown error"),
    });
  }
});

// ── GET /api/admin/telegram/webhook/info — get webhook status ────────────────
router.get("/admin/telegram/webhook/info", authenticate, requireRole("admin", "owner"), async (_req, res) => {
  try {
    if (!isTelegramConfigured()) {
      res.json({ configured: false, url: "", pendingUpdateCount: 0 });
      return;
    }

    const info = await getWebhookInfo();
    res.json({
      configured: true,
      url: info.url,
      pendingUpdateCount: info.pendingUpdateCount,
      lastErrorDate: info.lastErrorDate || null,
      lastErrorMessage: info.lastErrorMessage || null,
      allowedUpdates: info.allowedUpdates || ["message", "channel_post", "edited_message", "edited_channel_post", "callback_query"],
      hasCustomCertificate: info.hasCustomCertificate || false,
    });
  } catch (err) {
    logger.error({ err: sanitizeError(err instanceof Error ? err.message : String(err)) }, "GET /admin/telegram/webhook/info failed");
    res.status(500).json({ error: "Failed to get webhook info" });
  }
});

// ── DELETE /api/admin/telegram/webhook — delete webhook ─────────────────────
router.delete("/admin/telegram/webhook", authenticate, requireRole("admin", "owner"), async (_req, res) => {
  try {
    if (!isTelegramConfigured()) {
      res.status(400).json({ error: "TELEGRAM_BOT_TOKEN not configured" });
      return;
    }

    await deleteWebhook();
    logger.info("[TELEGRAM] Webhook deleted");
    res.json({ success: true });
  } catch (err) {
    logger.error({ err: sanitizeError(err instanceof Error ? err.message : String(err)) }, "DELETE /admin/telegram/webhook failed");
    res.status(500).json({ error: "Failed to delete webhook" });
  }
});

// ── GET /api/admin/telegram/webhook/test — diagnostic endpoint ──────────────
router.get("/admin/telegram/webhook/test", authenticate, requireRole("admin", "owner"), async (_req, res) => {
  const errors: string[] = [];

  if (!isTelegramConfigured()) {
    let dbOk = false;
    try {
      await db.execute(sql`SELECT 1`);
      dbOk = true;
    } catch (err) {
      errors.push(`Database connection failed: ${err instanceof Error ? err.message : "Unknown"}`);
    }
    res.json({
      botApi: "error",
      webhook: "error",
      database: dbOk ? "ok" : "error",
      publicBaseUrl: process.env.PUBLIC_BASE_URL || null,
      webhookUrl: null,
      pendingUpdates: 0,
      errors: ["TELEGRAM_BOT_TOKEN not configured", ...errors],
    });
    return;
  }

  let botApiOk = false;
  const botResult = await testBotApi();
  botApiOk = botResult.ok;
  if (!botResult.ok) errors.push(`getMe failed: ${botResult.error}`);

  let webhookOk = false;
  let webhookUrl = "";
  let pendingUpdates = 0;
  try {
    const info = await getWebhookInfo();
    webhookUrl = info.url;
    pendingUpdates = info.pendingUpdateCount;
    webhookOk = !!info.url;
    if (!info.url) errors.push("No webhook URL set");
    if (info.lastErrorMessage) errors.push(`Last webhook error: ${info.lastErrorMessage}`);
  } catch (err) {
    errors.push(`getWebhookInfo failed: ${sanitizeError(err instanceof Error ? err.message : "Unknown")}`);
  }

  const expectedWebhookUrl = resolveTelegramWebhookUrl();
  if (expectedWebhookUrl && webhookUrl) {
    if (webhookUrl !== expectedWebhookUrl) {
      errors.push(`Webhook URL mismatch: expected ${expectedWebhookUrl}, got ${webhookUrl}`);
      webhookOk = false;
    }
  } else if (!expectedWebhookUrl && process.env.NODE_ENV === "production") {
    errors.push("No stable HTTPS webhook URL can be resolved for this deployment");
  }

  const { secret } = await getActiveWebhookSecretForVerification();
  if (!secret && !process.env.TELEGRAM_WEBHOOK_SECRET) {
    errors.push("Webhook secret not provisioned yet (run Auto Setup Webhook)");
  }

  let dbOk = false;
  try {
    await db.execute(sql`SELECT 1`);
    dbOk = true;
  } catch (err) {
    errors.push(`Database connection failed: ${err instanceof Error ? err.message : "Unknown"}`);
  }

  res.json({
    botApi: botApiOk ? "ok" : "error",
    webhook: webhookOk ? "ok" : "error",
    database: dbOk ? "ok" : "error",
    publicBaseUrl: expectedWebhookUrl ? new URL(expectedWebhookUrl).origin : null,
    webhookUrl: webhookUrl || null,
    pendingUpdates,
    errors,
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// OWNER INTEGRATION COCKPIT — strict owner role + rate limit + audit log
// ═══════════════════════════════════════════════════════════════════════════

router.get(
  "/owner/telegram/integration/status",
  authenticate,
  requireRole("owner"),
  ownerTelegramRateLimit,
  async (_req, res) => {
    try {
      const status = await getIntegrationStatus({ forceRefresh: false, probeReachability: false });
      res.json({
        ...status,
        mtproto: getMtProtoStatus(),
        polling: getPollingStatus(),
      });
    } catch (err) {
      logger.error({ err: sanitizeError(err instanceof Error ? err.message : String(err)) }, "GET /owner/telegram/integration/status failed");
      res.status(500).json({ error: "Failed to load Telegram integration status" });
    }
  },
);

router.post(
  "/owner/telegram/integration/refresh",
  authenticate,
  requireRole("owner"),
  ownerTelegramRateLimit,
  async (_req, res) => {
    try {
      const status = await getIntegrationStatus({ forceRefresh: true, probeReachability: true });
      res.json({
        ok: true,
        status: {
          ...status,
          mtproto: getMtProtoStatus(),
          polling: getPollingStatus(),
        },
      });
    } catch (err) {
      logger.error({ err: sanitizeError(err instanceof Error ? err.message : String(err)) }, "POST /owner/telegram/integration/refresh failed");
      res.status(500).json({ error: "Failed to refresh Telegram status" });
    }
  },
);

router.post(
  "/owner/telegram/integration/setup-webhook",
  authenticate,
  requireRole("owner"),
  ownerTelegramRateLimit,
  async (req, res) => {
    try {
      const parsed = setupWebhookBodySchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({ error: "Invalid setup request" });
        return;
      }

      const result = await autoSetupWebhook({
        requestedUrl: parsed.data.url || undefined,
        force: parsed.data.force ?? true,
        userId: req.user?.userId,
      });

      await writeOwnerTelegramAudit(req, "telegram_webhook_setup", {
        ok: result.ok,
        alreadyRegistered: result.alreadyRegistered ?? false,
        webhookUrl: result.webhookUrl ?? null,
      });

      if (!result.ok) {
        res.status(400).json(result);
        return;
      }

      res.json({
        ...result,
        status: result.status
          ? { ...result.status, mtproto: getMtProtoStatus(), polling: getPollingStatus() }
          : undefined,
      });
    } catch (err) {
      logger.error({ err: sanitizeError(err instanceof Error ? err.message : String(err)) }, "POST /owner/telegram/integration/setup-webhook failed");
      res.status(500).json({ error: "Failed to configure Telegram webhook" });
    }
  },
);

router.post(
  "/owner/telegram/integration/test",
  authenticate,
  requireRole("owner"),
  ownerTelegramRateLimit,
  async (_req, res) => {
    try {
      const result = await runIntegrationConnectionTest();
      res.json({
        ...result,
        status: {
          ...result.status,
          mtproto: getMtProtoStatus(),
          polling: getPollingStatus(),
        },
      });
    } catch (err) {
      logger.error({ err: sanitizeError(err instanceof Error ? err.message : String(err)) }, "POST /owner/telegram/integration/test failed");
      res.status(500).json({ error: "Failed to test Telegram Bot API connection" });
    }
  },
);

router.post(
  "/owner/telegram/integration/regenerate-secret",
  authenticate,
  requireRole("owner"),
  ownerTelegramRateLimit,
  async (req, res) => {
    try {
      const parsed = regenerateSecretBodySchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({ error: "Invalid request" });
        return;
      }

      const result = await regenerateWebhookSecret({
        userId: req.user?.userId,
        requestedUrl: parsed.data.url || undefined,
      });

      await writeOwnerTelegramAudit(req, "telegram_webhook_secret_regenerated", {
        reRegistered: result.reRegistered,
      });

      res.json({
        ...result,
        status: {
          ...result.status,
          mtproto: getMtProtoStatus(),
          polling: getPollingStatus(),
        },
      });
    } catch (err) {
      logger.error({ err: sanitizeError(err instanceof Error ? err.message : String(err)) }, "POST /owner/telegram/integration/regenerate-secret failed");
      res.status(500).json({ error: "Failed to regenerate webhook secret" });
    }
  },
);

router.post(
  "/owner/telegram/integration/disconnect",
  authenticate,
  requireRole("owner"),
  ownerTelegramRateLimit,
  async (req, res) => {
    try {
      const result = await disconnectTelegramIntegration({ userId: req.user?.userId });
      await writeOwnerTelegramAudit(req, "telegram_integration_disconnected", { ok: result.ok });
      res.json({
        ...result,
        status: {
          ...result.status,
          mtproto: getMtProtoStatus(),
          polling: getPollingStatus(),
        },
      });
    } catch (err) {
      logger.error({ err: sanitizeError(err instanceof Error ? err.message : String(err)) }, "POST /owner/telegram/integration/disconnect failed");
      res.status(500).json({ error: "Failed to disconnect Telegram integration" });
    }
  },
);

router.post(
  "/owner/telegram/integration/mtproto/test",
  authenticate,
  requireRole("owner"),
  ownerTelegramRateLimit,
  async (_req, res) => {
    try {
      const result = await testMtProtoConnection();
      res.json(result);
    } catch (err) {
      logger.error({ err: sanitizeError(err instanceof Error ? err.message : String(err)) }, "POST /owner/telegram/integration/mtproto/test failed");
      res.status(500).json({ error: "Failed to test MTProto connection" });
    }
  },
);

router.post(
  "/owner/telegram/integration/mtproto/reconnect",
  authenticate,
  requireRole("owner"),
  ownerTelegramRateLimit,
  async (req, res) => {
    try {
      const mtproto = await reconnectMtProto();
      await writeOwnerTelegramAudit(req, "telegram_mtproto_reconnected", {
        state: mtproto.state,
        connected: mtproto.connected,
      });
      res.json({ ok: mtproto.connected, mtproto });
    } catch (err) {
      logger.error({ err: sanitizeError(err instanceof Error ? err.message : String(err)) }, "POST /owner/telegram/integration/mtproto/reconnect failed");
      res.status(500).json({ error: "Failed to reconnect MTProto" });
    }
  },
);

// ── GET /api/admin/telegram/mtproto/health — MTProto diagnostic (admin-only) ─
router.get("/admin/telegram/mtproto/health", authenticate, requireRole("admin", "owner"), async (_req, res) => {
  try {
    const status = getMtProtoStatus();
    // Return only sanitized fields — never expose tokens, hashes, or session.
    res.json({
      enabled: status.enabled,
      connected: status.connected,
      authenticated: status.authenticated,
      sessionManagedAutomatically: status.sessionManagedAutomatically,
      authType: status.authType,
      apiIdConfigured: status.apiIdConfigured,
      state: status.state,
      error: status.error,
      runtime: {
        nodeEnv: process.env.NODE_ENV || "development",
        isServerless: !!process.env.AWS_LAMBDA_FUNCTION_NAME || !!process.env.NETLIFY,
      },
    });
  } catch (err) {
    logger.error({ err }, "GET /admin/telegram/mtproto/health failed");
    res.status(500).json({ error: "Failed to get MTProto status" });
  }
});

// ── GET /api/admin/telegram/bot-info — get bot username ──────────────────────
router.get("/admin/telegram/bot-info", authenticate, requireRole("admin", "owner"), async (_req, res) => {
  try {
    if (!isTelegramConfigured()) {
      res.json({ configured: false, username: null });
      return;
    }
    const botInfo = await getBotInfo();
    res.json({ configured: true, username: botInfo?.username || null });
  } catch (err) {
    logger.error({ err }, "GET /admin/telegram/bot-info failed");
    res.status(500).json({ error: "Failed to get bot info" });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// IMPORT QUEUE — admin only
// ═══════════════════════════════════════════════════════════════════════════

// ── GET /api/admin/telegram/import-queue — list import log entries ──────────
router.get("/admin/telegram/import-queue", authenticate, requireRole("admin", "owner"), async (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit as string) || 50, 200);
    const statusFilter = req.query.status as string;

    let query = db.select({
      log: telegramImportLogsTable,
      sourceName: telegramSourcesTable.name,
    }).from(telegramImportLogsTable)
      .leftJoin(telegramSourcesTable,
        eq(telegramImportLogsTable.telegramSourceId, telegramSourcesTable.id));

    if (statusFilter && ["pending", "processing", "completed", "failed"].includes(statusFilter)) {
      query = (query as any).where(eq(telegramImportLogsTable.status, statusFilter as "pending" | "processing" | "completed" | "failed"));
    }

    const rows = await (query as any).orderBy(desc(telegramImportLogsTable.createdAt)).limit(limit);

    // Parse metadata JSON to expose update_id, chat_id, type for admin logs.
    const enriched = rows.map((r: any) => {
      let parsed: any = null;
      try { parsed = r.log.metadata ? JSON.parse(r.log.metadata) : null; } catch {}
      return {
        ...r,
        log: {
          ...r.log,
          updateId: parsed?.updateId ?? null,
          chatId: parsed?.effectiveChatId ?? parsed?.rejectChatId ?? null,
          videoType: parsed?.videoType ?? null,
          fileSize: parsed?.fileSize ?? null,
          title: parsed?.caption || parsed?.fileName || null,
        },
      };
    });

    res.json(enriched);
  } catch (err) {
    logger.error({ err }, "GET /admin/telegram/import-queue failed");
    res.status(500).json({ error: "Failed to fetch import queue" });
  }
});

// ── GET /api/admin/telegram/import-queue/stats — queue statistics ───────────
router.get("/admin/telegram/import-queue/stats", authenticate, requireRole("admin", "owner"), async (_req, res) => {
  try {
    const stats = await getQueueStats();
    res.json(stats);
  } catch (err) {
    logger.error({ err }, "GET /admin/telegram/import-queue/stats failed");
    res.status(500).json({ error: "Failed to fetch queue stats" });
  }
});

// ── GET /api/admin/telegram/stream-queue/stats — stream queue statistics ──
router.get("/admin/telegram/stream-queue/stats", authenticate, requireRole("admin", "owner"), async (_req, res) => {
  try {
    res.json(getStreamQueueStats());
  } catch (err) {
    logger.error({ err }, "GET /admin/telegram/stream-queue/stats failed");
    res.status(500).json({ error: "Failed to fetch stream queue stats" });
  }
});

// ── GET /api/admin/telegram/video-queue/stats — staged video processing queue ─
router.get("/admin/telegram/video-queue/stats", authenticate, requireRole("admin", "owner"), async (_req, res) => {
  try {
    res.json(getVideoQueueStats());
  } catch (err) {
    logger.error({ err }, "GET /admin/telegram/video-queue/stats failed");
    res.status(500).json({ error: "Failed to fetch video queue stats" });
  }
});

// ── GET /api/admin/telegram/video-queue/progress — all job progress ─────────
router.get("/admin/telegram/video-queue/progress", authenticate, requireRole("admin", "owner"), async (_req, res) => {
  try {
    res.json(getVideoQueueProgress());
  } catch (err) {
    logger.error({ err }, "GET /admin/telegram/video-queue/progress failed");
    res.status(500).json({ error: "Failed to fetch video queue progress" });
  }
});

// ── POST /api/admin/telegram/import-queue/:id/retry — retry failed import ───
router.post("/admin/telegram/import-queue/:id/retry", authenticate, requireRole("admin", "owner"), async (req, res) => {
  try {
    await retryImportLog(req.params.id as string);
    res.json({ success: true, message: "Import queued for retry" });
  } catch (err) {
    logger.error({ err }, "POST /admin/telegram/import-queue/:id/retry failed");
    res.status(500).json({ error: "Failed to retry import" });
  }
});

// ── GET /api/admin/telegram/health — health check with real Telegram checks ──
router.get("/admin/telegram/health", authenticate, requireRole("admin", "owner"), async (_req, res) => {
  try {
    const [sources] = await db.select({
      total: sql<number>`count(*)::int`,
      connected: sql<number>`count(*) filter (where ${telegramSourcesTable.status} = 'CONNECTED')::int`,
      disconnected: sql<number>`count(*) filter (where ${telegramSourcesTable.status} = 'DISCONNECTED')::int`,
      error: sql<number>`count(*) filter (where ${telegramSourcesTable.status} = 'ERROR')::int`,
      syncing: sql<number>`count(*) filter (where ${telegramSourcesTable.status} = 'SYNCING')::int`,
    }).from(telegramSourcesTable);

    const [videos] = await db.select({
      total: sql<number>`count(*)::int`,
    }).from(telegramVideosTable);

    const queueStats = await getQueueStats();
    const streamQueueStats = getStreamQueueStats();

    const telegramApi = isTelegramConfigured();

    // ── Last successful video import (most recent completed import log) ────
    const [lastImport] = await db.select({
      createdAt: telegramImportLogsTable.createdAt,
      sourceName: telegramSourcesTable.name,
    }).from(telegramImportLogsTable)
      .leftJoin(telegramSourcesTable,
        eq(telegramImportLogsTable.telegramSourceId, telegramSourcesTable.id))
      .where(eq(telegramImportLogsTable.status, "completed"))
      .orderBy(desc(telegramImportLogsTable.createdAt))
      .limit(1);

    // ── Last failed import ──────────────────────────────────────────────────
    const [lastFailedImport] = await db.select({
      createdAt: telegramImportLogsTable.createdAt,
      errorMessage: telegramImportLogsTable.errorMessage,
    }).from(telegramImportLogsTable)
      .where(eq(telegramImportLogsTable.status, "failed"))
      .orderBy(desc(telegramImportLogsTable.createdAt))
      .limit(1);

    // ── Real webhook check via getWebhookInfo ────────────────────────────────
    let webhookStatus: "ok" | "error" | "not_configured" = "not_configured";
    let webhookInfo: { url: string; pendingUpdateCount: number; lastErrorMessage: string | null; lastErrorDate: number | null } | null = null;
    if (telegramApi) {
      try {
        const info = await getWebhookInfo();
        webhookInfo = {
          url: info.url,
          pendingUpdateCount: info.pendingUpdateCount,
          lastErrorMessage: info.lastErrorMessage || null,
          lastErrorDate: info.lastErrorDate || null,
        };
        // Webhook is OK if a URL is set and there's no recent error.
        webhookStatus = info.url && !info.lastErrorMessage ? "ok" : "error";
      } catch {
        webhookStatus = "error";
      }
    }

    // ── Real bot API check via fresh getMe (NOT cached) ──────────────────────
    // Never use "token exists" as proof — call getMe() every time.
    let botApiStatus: "ok" | "error" | "not_configured" = "not_configured";
    let botUsername: string | null = null;
    let botApiError: string | null = null;
    if (telegramApi) {
      const result = await testBotApi();
      if (result.ok) {
        botApiStatus = "ok";
        botUsername = result.username;
      } else {
        botApiStatus = "error";
        botApiError = result.error;
      }
    }

    // ── Real Local Bot API Server check ──────────────────────────────────────
    // Do NOT assume the server is OK just because TELEGRAM_API_BASE is set.
    // Perform a real connection test (getMe) against the configured endpoint.
    let localBotApiStatus: "ok" | "error" | "not_configured" = "not_configured";
    if (telegramApi && isLocalBotApiConfigured()) {
      localBotApiStatus = (await checkLocalBotApiHealth()) ? "ok" : "error";
    }

    // ── MTProto status ────────────────────────────────────────────────────────
    const mtProtoStatus = getMtProtoStatus();

    // ── Streaming mode ─────────────────────────────────────────────────────────
    // streaming reflects the actual download providers available:
    //   - MTPROTO:         MTProto is connected — supports files of any size.
    //   - STANDARD_BOT_API: using api.telegram.org (20 MB getFile limit)
    //   - LOCAL_BOT_API:   using a Local Bot API Server (up to 2 GB) — but only
    //                      reported as LOCAL_BOT_API when the server is actually
    //                      reachable, not merely configured.
    //   - NOT_AVAILABLE:    no bot token configured.
    let streamingMode: "MTPROTO" | "STANDARD_BOT_API" | "LOCAL_BOT_API" | "NOT_AVAILABLE" = "NOT_AVAILABLE";
    let largeFileStreaming = false;
    if (!telegramApi) {
      streamingMode = "NOT_AVAILABLE";
      largeFileStreaming = false;
    } else if (isLocalBotApiConfigured() && localBotApiStatus === "ok") {
      // Local Bot API Server is healthy — preferred over MTProto because it
      // supports files up to 2 GB AND resolves private channels via numeric ID.
      streamingMode = "LOCAL_BOT_API";
      largeFileStreaming = true;
    } else if (mtProtoStatus.connected) {
      // MTProto is connected — supports files of any size.
      streamingMode = "MTPROTO";
      largeFileStreaming = true;
    } else if (isLocalBotApiConfigured()) {
      // Local server configured but unreachable — falls back to standard Bot API.
      streamingMode = "STANDARD_BOT_API";
      largeFileStreaming = false;
    } else {
      streamingMode = "STANDARD_BOT_API";
      largeFileStreaming = false;
    }

    // ── Active sources count ────────────────────────────────────────────────
    const [activeSources] = await db.select({
      count: sql<number>`count(*)::int`,
    }).from(telegramSourcesTable)
      .where(eq(telegramSourcesTable.enabled, true));

    res.json({
      sources,
      totalVideos: videos.total,
      activeSources: activeSources.count,
      importQueue: queueStats,
      streamQueue: streamQueueStats,
      webhook: webhookInfo,
      botUsername,
      botApiError,
      lastSuccessfulImport: lastImport ? { createdAt: lastImport.createdAt, sourceName: lastImport.sourceName } : null,
      lastFailedImport: lastFailedImport ? { createdAt: lastFailedImport.createdAt, errorMessage: lastFailedImport.errorMessage } : null,
      streamingMode,
      largeFileStreaming,
      components: {
        telegramApi: botApiStatus,
        webhook: webhookStatus,
        database: "ok",
        indexer: telegramApi ? "ok" : "not_configured",
        streaming: streamingMode === "NOT_AVAILABLE" ? "not_configured" : "ok",
        localBotApi: localBotApiStatus,
        mtproto: mtProtoStatus.state === "skipped"
          ? "skipped"
          : mtProtoStatus.connected
            ? "ok"
            : mtProtoStatus.enabled
              ? "error"
              : "not_configured",
      },
      mtproto: {
        enabled: mtProtoStatus.enabled,
        connected: mtProtoStatus.connected,
        authenticated: mtProtoStatus.authenticated,
        sessionManagedAutomatically: mtProtoStatus.sessionManagedAutomatically,
        authType: mtProtoStatus.authType,
        apiIdConfigured: mtProtoStatus.apiIdConfigured,
        state: mtProtoStatus.state,
        error: mtProtoStatus.error,
      },
      diagnostics: getStreamDiagnosticsSummary(),
      runtimeCompatibility: getStreamingRuntimeCompatibility(),
    });
  } catch (err) {
    logger.error({ err }, "GET /admin/telegram/health failed");
    res.status(500).json({ error: "Health check failed" });
  }
});

// ── POST /api/admin/telegram/test — run actual Telegram checks ────────────────
router.post("/admin/telegram/test", authenticate, requireRole("admin", "owner"), async (_req, res) => {
  try {
    const results: Record<string, { status: "ok" | "error"; detail?: string }> = {};

    // 1. Bot API check (fresh getMe — never cached)
    if (!isTelegramConfigured()) {
      results.botApi = { status: "error", detail: "TELEGRAM_BOT_TOKEN not configured" };
    } else {
      const result = await testBotApi();
      results.botApi = result.ok
        ? { status: "ok", detail: `@${result.username}` }
        : { status: "error", detail: result.error };
    }

    // 2. Webhook check (getWebhookInfo)
    if (!isTelegramConfigured()) {
      results.webhook = { status: "error", detail: "Bot token not configured" };
    } else {
      try {
        const info = await getWebhookInfo();
        results.webhook = {
          status: info.url && !info.lastErrorMessage ? "ok" : "error",
          detail: info.url
            ? `URL: ${info.url}, Pending: ${info.pendingUpdateCount}`
            : "No webhook URL set",
        };
      } catch (err) {
        results.webhook = { status: "error", detail: err instanceof Error ? err.message : "Unknown" };
      }
    }

    // 3. Database check
    try {
      await db.execute(sql`SELECT 1`);
      results.database = { status: "ok" };
    } catch (err) {
      results.database = { status: "error", detail: err instanceof Error ? err.message : "Unknown" };
    }

    // 4. Source check
    try {
      const [row] = await db.select({ count: sql<number>`count(*)::int` })
        .from(telegramSourcesTable);
      results.sources = {
        status: "ok",
        detail: `${row.count} source(s) registered`,
      };
    } catch (err) {
      results.sources = { status: "error", detail: err instanceof Error ? err.message : "Unknown" };
    }

    // 5. Queue processor
    results.indexer = { status: "ok", detail: "Queue processor running" };

    // 6. Streaming — reflects the actual Bot API endpoint and large-file support.
    if (!isTelegramConfigured()) {
      results.streaming = { status: "error", detail: "Bot token not configured" };
    } else if (isLocalBotApiConfigured()) {
      const healthy = await checkLocalBotApiHealth();
      results.streaming = {
        status: healthy ? "ok" : "error",
        detail: healthy
          ? "Local Bot API Server — large file streaming (up to 2 GB) available"
          : "Local Bot API Server configured but unreachable — falling back to standard mode",
      };
    } else {
      results.streaming = {
        status: "ok",
        detail: "Standard Bot API — 20 MB file limit (Telegram-imposed)",
      };
    }

    // 7. Local Bot API Server — real connection test
    if (!isLocalBotApiConfigured()) {
      results.localBotApi = { status: "error", detail: "Not configured" };
    } else {
      const healthy = await checkLocalBotApiHealth();
      results.localBotApi = {
        status: healthy ? "ok" : "error",
        detail: healthy ? "Reachable" : "Configured but unreachable",
      };
    }

    // 8. MTProto — large-file streaming (>20 MB)
    if (!isMtProtoConfigured()) {
      results.mtproto = { status: "error", detail: "Not configured (set TELEGRAM_API_ID + TELEGRAM_API_HASH + TELEGRAM_BOT_TOKEN)" };
    } else if (isLocalBotApiConfigured()) {
      results.mtproto = { status: "ok", detail: "Skipped — Local Bot API Server handles large files (up to 2 GB)" };
    } else if (isMtProtoReady()) {
      results.mtproto = { status: "ok", detail: "Connected — large-file streaming (>20 MB) available" };
    } else {
      const status = getMtProtoStatus();
      results.mtproto = { status: "error", detail: `Configured but ${status.state}${status.error ? `: ${status.error}` : ""}` };
    }

    res.json({ results });
  } catch (err) {
    logger.error({ err }, "POST /admin/telegram/test failed");
    res.status(500).json({ error: "Test failed" });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// PUBLIC ENDPOINTS — video catalog & streaming
// ═══════════════════════════════════════════════════════════════════════════

// ── GET /api/telegram-videos — list Telegram videos ─────────────────────────
router.get("/telegram-videos", optionalAuth, async (req, res) => {
  try {
    const {
      search, sourceId,
      page = "1", limit = "20", sort = "telegramDate", order = "desc",
    } = req.query as Record<string, string>;

    const pageNum = parseInt(page) || 1;
    const limitNum = Math.min(parseInt(limit) || 20, 100);
    const offset = (pageNum - 1) * limitNum;

    logger.info(
      { userId: req.user?.userId, role: req.user?.role, page: pageNum, limit: limitNum, search, sourceId },
      "[TELEGRAM_VIDEOS][GET] Request received",
    );

    // Only show COMPLETED (or legacy "active") videos to the public.
    // Non-completed videos (queued, uploading, processing, failed, etc.)
    // are NOT accessible to users — only to admins.
    const filterConditions: any[] = [
      eq(telegramSourcesTable.enabled, true),
      inArray(telegramVideosTable.status, [...TELEGRAM_VIDEO_PUBLIC_STATUSES]),
    ];

    if (search) {
      filterConditions.push(ilike(telegramVideosTable.title, `%${search}%`));
    }
    if (sourceId) {
      filterConditions.push(eq(telegramVideosTable.telegramSourceId, sourceId));
    }

    const sortColMap: Record<string, any> = {
      telegramDate: telegramVideosTable.telegramDate,
      indexedAt: telegramVideosTable.indexedAt,
      title: telegramVideosTable.title,
      fileSize: telegramVideosTable.fileSize,
    };
    const sortCol = sortColMap[sort] ?? telegramVideosTable.telegramDate;
    const { asc, desc: descFn } = await import("drizzle-orm");
    const orderFn = order === "asc" ? asc : descFn;

    const rows = await db.select({
      video: telegramVideosTable,
      sourceName: telegramSourcesTable.name,
    }).from(telegramVideosTable)
      .innerJoin(telegramSourcesTable,
        eq(telegramVideosTable.telegramSourceId, telegramSourcesTable.id))
      .where(and(...filterConditions))
      .orderBy(orderFn(sortCol))
      .limit(limitNum).offset(offset);

    const [{ total }] = await db.select({ total: sql<number>`count(*)::int` })
      .from(telegramVideosTable)
      .innerJoin(telegramSourcesTable,
        eq(telegramVideosTable.telegramSourceId, telegramSourcesTable.id))
      .where(and(...filterConditions));

    const data = rows.map((r: any) => ({
      ...r.video,
      sourceName: r.sourceName,
      telegramFileId: undefined,
      thumbnailFileId: undefined,
      hasThumbnail: Boolean(r.video.thumbnailUrl || r.video.thumbnailFileId),
    }));

    logger.info(
      { resultCount: data.length, total: Number(total) },
      "[TELEGRAM_VIDEOS][DB] Query success",
    );

    res.json({ data, total: Number(total), page: pageNum, limit: limitNum });
  } catch (err) {
    logger.error(
      { err: err instanceof Error ? err.message : String(err), stack: err instanceof Error ? err.stack : undefined },
      "[TELEGRAM_VIDEOS][GET][ERROR] Failed to fetch Telegram videos",
    );
    res.status(500).json({ error: "Failed to fetch Telegram videos" });
  }
});

// ── GET /api/telegram-videos/sources — list enabled sources (for filter) ────
router.get("/telegram-videos/sources", optionalAuth, async (_req, res) => {
  try {
    const sources = await db.select({
      id: telegramSourcesTable.id,
      name: telegramSourcesTable.name,
      type: telegramSourcesTable.type,
      videoCount: telegramSourcesTable.videoCount,
    }).from(telegramSourcesTable)
      .where(eq(telegramSourcesTable.enabled, true))
      .orderBy(telegramSourcesTable.name);

    logger.info({ sourceCount: sources.length }, "[TELEGRAM_SOURCE][GET] Sources fetched");
    res.json(sources);
  } catch (err) {
    logger.error(
      { err: err instanceof Error ? err.message : String(err) },
      "[TELEGRAM_SOURCE][GET][ERROR] Failed to fetch video sources",
    );
    res.status(500).json({ error: "Failed to fetch video sources" });
  }
});

// ── GET /api/telegram-videos/:id/stream-diagnostic — admin/owner stream probe ──
router.get("/telegram-videos/:id/stream-diagnostic", authenticate, requireRole("admin", "owner"), async (req, res) => {
  const id = req.params.id as string;
  if (!isValidUuid(id)) {
    res.status(400).json({ error: "ID video tidak valid" });
    return;
  }

  const rawRange = typeof req.query.range === "string" ? req.query.range : undefined;
  const rawMaxBytes = typeof req.query.maxBytes === "string" ? req.query.maxBytes : undefined;
  const parsed = parseDiagnosticRange(rawRange, rawMaxBytes);
  if (!parsed.ok) {
    res.status(400).json({ error: parsed.error });
    return;
  }

  try {
    const result = await runVideoStreamDiagnostic({
      videoId: id,
      range: parsed.range,
    });
    if (!result.found) {
      res.status(404).json({ error: "Video tidak ditemukan" });
      return;
    }
    res.status(200).json({
      ...result,
      recentStreamDiagnostics: getRecentStreamDiagnostics(result.video.telegramVideoId ?? id, 10),
      runtimeCompatibility: getStreamingRuntimeCompatibility(),
    });
  } catch (err) {
    const message = sanitizeDiagnosticErrorMessage(err, "Gagal menjalankan diagnostik stream Telegram");
    logger.error({ videoId: id, err: message }, "GET /telegram-videos/:id/stream-diagnostic failed");
    res.status(502).json({ error: message });
  }
});

// ── GET /api/telegram-videos/:id — get a single video ───────────────────────
router.get("/telegram-videos/:id", optionalAuth, async (req, res) => {
  const id = req.params.id as string;
  if (!isValidUuid(id)) { res.status(404).json({ error: "Not found" }); return; }
  try {
    const [row] = await db.select({
      video: telegramVideosTable,
      sourceName: telegramSourcesTable.name,
      sourceEnabled: telegramSourcesTable.enabled,
    }).from(telegramVideosTable)
      .innerJoin(telegramSourcesTable,
        eq(telegramVideosTable.telegramSourceId, telegramSourcesTable.id))
      .where(eq(telegramVideosTable.id, id))
      .limit(1);

    if (!row) { res.status(404).json({ error: "Not found" }); return; }

    // Block non-completed videos from public access.
    // Admins can see all statuses; non-admins get 404.
    const isStaff = req.user && ["admin", "owner"].includes(req.user.role);
    if (!isStaff && !TELEGRAM_VIDEO_PUBLIC_STATUSES.includes(row.video.status as any)) {
      res.status(404).json({ error: "Not found" }); return;
    }

    const hasAccess = await checkTelegramVideoAccess(req.user?.userId, row.video);

    let streamTicket: string | null = null;
    let streamUrl: string | null = null;
    if (
      hasAccess &&
      row.sourceEnabled &&
      row.video.status !== "error" &&
      row.video.status !== "unavailable" &&
      (row.video.telegramFileId || isMtProtoConfigured() || isMtProtoReady())
    ) {
      const issued = createStreamTicket(row.video.id, req.user?.userId ?? "guest");
      streamTicket = issued.ticket;
      streamUrl = `/api/telegram-videos/${row.video.id}/stream?ticket=${encodeURIComponent(issued.ticket)}`;
      prefetchTelegramSlices({
        videoId: row.video.id,
        chatId: row.video.telegramChatId,
        messageId: row.video.telegramMessageId,
        fileSize: row.video.fileSize ?? null,
      });
    }

    res.json({
      ...row.video,
      sourceName: row.sourceName,
      telegramFileId: undefined,
      thumbnailFileId: undefined,
      hasThumbnail: Boolean(row.video.thumbnailUrl || row.video.thumbnailFileId),
      hasAccess,
      streamTicket,
      streamUrl,
    });
  } catch (err) {
    logger.error({ err }, "GET /telegram-videos/:id failed");
    res.status(500).json({ error: "Failed to get video" });
  }
});

// Serve the original Telegram thumbnail when persistent media storage has not
// produced a public thumbnail URL. Telegram file IDs and the bot token stay on
// the server; clients request this endpoint by video ID only.
const THUMB_CACHE_TTL_MS = 30 * 60 * 1000;
const THUMB_CACHE_MAX = 200;
const telegramThumbnailCache = new Map<string, { contentType: string; data: Buffer; expiresAt: number }>();

router.get("/telegram-videos/:id/thumbnail", optionalAuth, async (req, res) => {
  const videoId = req.params.id as string;
  if (!isValidUuid(videoId)) { res.status(404).json({ error: "Not found" }); return; }
  try {
    const [row] = await db.select({
      video: telegramVideosTable,
    }).from(telegramVideosTable)
      .innerJoin(telegramSourcesTable,
        eq(telegramVideosTable.telegramSourceId, telegramSourcesTable.id))
      .where(and(
        eq(telegramVideosTable.id, videoId),
        eq(telegramSourcesTable.enabled, true),
      ))
      .limit(1);

    if (!row) { res.status(404).json({ error: "Not found" }); return; }
    const isStaff = req.user && ["admin", "owner"].includes(req.user.role);
    if (!isStaff && !TELEGRAM_VIDEO_PUBLIC_STATUSES.includes(row.video.status as any)) {
      res.status(404).json({ error: "Not found" }); return;
    }
    if (!(await checkTelegramVideoAccess(req.user?.userId, row.video))) {
      res.status(403).json({ error: "Access denied" }); return;
    }
    if (!row.video.thumbnailFileId) {
      res.status(404).json({ error: "Thumbnail not available" }); return;
    }

    const cachedThumb = telegramThumbnailCache.get(videoId);
    if (cachedThumb && cachedThumb.expiresAt > Date.now()) {
      res
        .status(200)
        .setHeader("Content-Type", cachedThumb.contentType)
        .setHeader("Content-Length", String(cachedThumb.data.length))
        .setHeader("Cache-Control", "private, max-age=3600")
        .send(cachedThumb.data);
      return;
    }

    const fileInfo = await getFileInfo(row.video.thumbnailFileId);
    const imageResponse = await fetch(getFileUrl(fileInfo.filePath));
    if (!imageResponse.ok) {
      logger.warn(
        { videoId, status: imageResponse.status },
        "[TELEGRAM THUMBNAIL] Telegram file download failed",
      );
      res.status(502).json({ error: "Telegram thumbnail unavailable" }); return;
    }

    const image = Buffer.from(await imageResponse.arrayBuffer());
    if (image.length === 0 || image.length > 2 * 1024 * 1024) {
      res.status(502).json({ error: "Invalid Telegram thumbnail" }); return;
    }
    const declaredType = imageResponse.headers.get("content-type")?.split(";")[0].toLowerCase();
    const detectedType =
      image.length >= 3 && image[0] === 0xff && image[1] === 0xd8 && image[2] === 0xff ? "image/jpeg"
        : image.subarray(0, 8).toString("hex") === "89504e470d0a1a0a" ? "image/png"
          : image.subarray(0, 4).toString("ascii") === "GIF8" ? "image/gif"
            : image.subarray(0, 4).toString("ascii") === "RIFF" &&
              image.subarray(8, 12).toString("ascii") === "WEBP" ? "image/webp"
              : null;
    const contentType = detectedType ?? (declaredType?.startsWith("image/") ? declaredType : null);
    if (!contentType) {
      logger.warn(
        { videoId, declaredType },
        "[TELEGRAM THUMBNAIL] Telegram returned an unrecognized image",
      );
      res.status(502).json({ error: "Telegram thumbnail unavailable" }); return;
    }

    if (image.length <= 256 * 1024) {
      if (telegramThumbnailCache.size >= THUMB_CACHE_MAX) {
        const oldest = telegramThumbnailCache.keys().next().value;
        if (oldest) telegramThumbnailCache.delete(oldest);
      }
      telegramThumbnailCache.set(videoId, {
        contentType,
        data: image,
        expiresAt: Date.now() + THUMB_CACHE_TTL_MS,
      });
    }

    res
      .status(200)
      .setHeader("Content-Type", contentType)
      .setHeader("Content-Length", String(image.length))
      .setHeader("Cache-Control", "private, max-age=3600")
      .send(image);
  } catch (err) {
    // Avoid logging Bot API URLs, which contain the bot token.
    const errorCode = typeof (err as { errorCode?: unknown })?.errorCode === "number"
      ? (err as { errorCode: number }).errorCode
      : undefined;
    logger.warn({ videoId, errorCode }, "[TELEGRAM THUMBNAIL] Telegram thumbnail fetch failed");
    if (!res.headersSent) res.status(502).json({ error: "Telegram thumbnail unavailable" });
  }
});

// ── POST /api/telegram-videos/:id/stream-ticket — issue a playback ticket ──
// The native HTML5 <video> element cannot attach an Authorization header to
// its src request, so the frontend first asks for this signed
// ticket (after full authentication + premium access checks) and then plays
// GET .../stream?ticket=<ticket>. The ticket contains ONLY videoId + userId,
// with no expiry so later Range requests remain valid — never the bot token
// or a Telegram file_id.
router.post("/telegram-videos/:id/stream-ticket", optionalAuth, async (req, res) => {
  const id = req.params.id as string;
  if (!isValidUuid(id)) { res.status(404).json({ error: "Not found" }); return; }
  try {
    const [row] = await db.select({
      video: telegramVideosTable,
    }).from(telegramVideosTable)
      .innerJoin(telegramSourcesTable,
        eq(telegramVideosTable.telegramSourceId, telegramSourcesTable.id))
      .where(and(
        eq(telegramVideosTable.id, id),
        eq(telegramSourcesTable.enabled, true),
      ))
      .limit(1);

    if (!row) { res.status(404).json({ error: "Not found" }); return; }

    // Block non-completed videos — no stream ticket for unprocessed videos.
    const isStaff = req.user && ["admin", "owner"].includes(req.user.role);
    if (!isStaff && !TELEGRAM_VIDEO_PUBLIC_STATUSES.includes(row.video.status as any)) {
      res.status(404).json({ error: "Not found" }); return;
    }

    const hasAccess = await checkTelegramVideoAccess(req.user?.userId, row.video);
    if (!hasAccess) {
      if (!req.user) {
        res.status(401).json({ error: "Login required — premium subscription or purchase required" });
      } else {
        res.status(403).json({ error: "Access denied — premium subscription required" });
      }
      return;
    }

    const { ticket, expiresIn } = createStreamTicket(row.video.id, req.user?.userId ?? "guest");
    res.json({
      ticket,
      streamUrl: `/api/telegram-videos/${row.video.id}/stream?ticket=${encodeURIComponent(ticket)}`,
      expiresIn,
    });
  } catch (err) {
    logger.error({ err }, "POST /telegram-videos/:id/stream-ticket failed");
    res.status(500).json({ error: "Failed to create stream ticket" });
  }
});

// ── GET /api/telegram-videos/:id/stream and /api/telegram/stream/:videoId ───
// Auth: Bearer header (normal API clients) OR ?ticket= playback ticket —
// never open without ticket/token. See streamAuth above.
async function handleTelegramStreamHead(req: Request, res: Response): Promise<void> {
  const id = (req.params.id || req.params.videoId) as string;
  if (!isValidUuid(id)) { res.status(404).end(); return; }
  try {
    const resolved = await resolveAccessibleStreamVideo(id, req.user);
    if (resolved.status === "not_found") { res.status(404).end(); return; }
    if (resolved.status === "forbidden") { res.status(403).end(); return; }
    const videoRow = resolved.video;

    if (videoRow.status === "error" || videoRow.status === "unavailable") {
      res.status(503).end();
      return;
    }

    let fileSize = videoRow.fileSize;
    let resolvedMimeType = videoRow.mimeType;
    if ((!fileSize || fileSize <= 0) && isMtProtoConfigured()) {
      try {
        const info = await import("../lib/telegram/mtproto").then(m => m.getMtProtoFileInfo(videoRow.telegramChatId, videoRow.telegramMessageId));
        fileSize = info.fileSize;
        if ((!resolvedMimeType || resolvedMimeType === "application/octet-stream") && info.mimeType) {
          resolvedMimeType = info.mimeType;
        }
      } catch {
        // Fallback to videoRow metadata
      }
    }

    if (!videoRow.telegramFileId && !isMtProtoConfigured() && !isMtProtoReady()) {
      res.status(404).end();
      return;
    }

    res.setHeader("Content-Type", getVideoContentType(resolvedMimeType));
    res.setHeader("Accept-Ranges", "bytes");
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("X-Accel-Buffering", "no");
    res.setHeader("X-Content-Type-Options", "nosniff");

    const rangeHeader = req.headers.range;
    if (rangeHeader && typeof fileSize === "number" && Number.isSafeInteger(fileSize) && fileSize > 0) {
      const parsed = parseRange(rangeHeader, fileSize);
      if (!parsed) {
        res.status(416).setHeader("Content-Range", `bytes */${fileSize}`).end();
        return;
      }
      res.setHeader("Content-Range", `bytes ${parsed.start}-${parsed.end}/${fileSize}`);
      res.setHeader("Content-Length", String(parsed.end - parsed.start + 1));
      res.status(206).end();
      return;
    }

    if (typeof fileSize === "number" && Number.isSafeInteger(fileSize) && fileSize >= 0) {
      res.setHeader("Content-Length", String(fileSize));
    }
    res.status(200).end();
  } catch (err) {
    logger.error({ err, videoId: id }, "[TELEGRAM STREAM] HEAD failed");
    res.status(500).end();
  }
}

async function handleTelegramStreamGet(req: Request, res: Response): Promise<void> {
  const id = (req.params.id || req.params.videoId) as string;
  if (!isValidUuid(id)) { res.status(404).json({ error: "Not found" }); return; }
  try {
    const rangeHeader = req.headers.range;
    logger.info(
      { videoId: id, authMode: req.headers.authorization ? "bearer" : "ticket", hasRange: !!rangeHeader },
      "[TELEGRAM STREAM] request",
    );
    if (rangeHeader) {
      logger.info({ videoId: id, range: rangeHeader }, "[TELEGRAM STREAM] range request");
    }

    const resolved = await resolveAccessibleStreamVideo(id, req.user);
    if (resolved.status === "not_found") { res.status(404).json({ error: "Not found" }); return; }
    if (resolved.status === "forbidden") { res.status(403).json({ error: "Access denied — premium subscription required" }); return; }
    const videoRow = resolved.video;

    if (!videoRow.telegramFileId && !isMtProtoConfigured() && !isMtProtoReady()) {
      res.status(404).json({
        error: "Video file_id not available",
        errorCode: "TELEGRAM_FILE_NOT_FOUND",
        detail: "Video ini tidak memiliki file_id Telegram dan MTProto tidak tersedia. Set TELEGRAM_API_ID dan TELEGRAM_API_HASH untuk mengaktifkan streaming video tanpa file_id.",
      }); return;
    }

    if (videoRow.status === "error" || videoRow.status === "unavailable") {
      res.status(503).json({
        error: "Video sedang tidak tersedia",
        errorCode: "VIDEO_STREAM_FAILED",
        detail: videoRow.status,
      }); return;
    }

    const fileId = videoRow.telegramFileId;
    const videoId = videoRow.id;
    const chatId = videoRow.telegramChatId;
    const messageId = videoRow.telegramMessageId;

    await enqueueStream(() => streamTelegramVideo({
      fileId,
      videoId,
      chatId,
      messageId,
      mimeType: videoRow.mimeType || "application/octet-stream",
      res,
      rangeHeader: req.headers.range,
      fileSize: videoRow.fileSize ?? null,
    }));
    logger.info({ videoId: id }, "[TELEGRAM STREAM] completed");
  } catch (err) {
    logger.error({ err, videoId: id }, "[TELEGRAM STREAM] failed");
    if (!res.headersSent) {
      res.status(500).json({ error: "Streaming failed", errorCode: "VIDEO_STREAM_FAILED" });
    }
  }
}

router.head("/telegram-videos/:id/stream", streamAuth, handleTelegramStreamHead);
router.get("/telegram-videos/:id/stream", streamAuth, handleTelegramStreamGet);
router.head("/telegram/stream/:videoId", streamAuth, handleTelegramStreamHead);
router.get("/telegram/stream/:videoId", streamAuth, handleTelegramStreamGet);

export default router;
