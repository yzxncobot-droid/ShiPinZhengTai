import { Router } from "express";
import { db } from "@workspace/db";
import {
  videosTable, usersTable, categoriesTable, likesTable, viewsTable,
  commentsTable, userSubscriptionsTable,
  videoPurchasesTable, transactionsTable, notificationsTable,
  bundlesTable, bundleVideosTable, bundlePurchasesTable,
  walletTransactionsTable, walletsTable, revenueSharesTable,
  customRolesTable, userCustomRolesTable,
  telegramVideosTable, telegramSourcesTable,
} from "@workspace/db";
import { legacyToVisibility, visibilityToLegacy, TELEGRAM_VIDEO_PUBLIC_STATUSES } from "@workspace/db";
import { eq, and, desc, asc, ilike, gte, ne, or, sql, count, isNull } from "drizzle-orm";
import { authenticate, optionalAuth, requireRole } from "../middlewares/auth";
import { incrementVideoViews, resetVideoViewBuffer, invalidateCache, keys, TTL } from "../lib/redis";
import { logger } from "../lib/logger";
import { normalizeUploaderType, resolveStorageType } from "../lib/storage";
import {
  isValidUuid,
  parseDiagnosticRange,
  runVideoStreamDiagnostic,
  sanitizeDiagnosticErrorMessage,
} from "../lib/video-stream-diagnostic";
import { createStreamTicket } from "../lib/telegram/stream-tickets";
import { prefetchTelegramSlices } from "../lib/telegram/streamer";
import { isMtProtoConfigured, isMtProtoReady } from "../lib/telegram/mtproto";

const router = Router();

// ── Helpers ───────────────────────────────────────────────────────────────────

async function formatVideo(v: any, userId?: string) {
  const [creator] = await db
    .select({
      id: usersTable.id, username: usersTable.username, avatar: usersTable.avatar,
      email: usersTable.email, role: usersTable.role, isBanned: usersTable.isBanned,
      walletBalance: usersTable.walletBalance, totalTopup: usersTable.totalTopup,
      totalSpent: usersTable.totalSpent, createdAt: usersTable.createdAt,
    })
    .from(usersTable).where(eq(usersTable.id, v.creatorId)).limit(1);

  let category = null;
  if (v.categoryId) {
    const [cat] = await db.select().from(categoriesTable).where(eq(categoriesTable.id, v.categoryId)).limit(1);
    category = cat || null;
  }

  let isLiked = false;
  if (userId) {
    const [like] = await db.select().from(likesTable)
      .where(and(eq(likesTable.videoId, v.id), eq(likesTable.userId, userId))).limit(1);
    isLiked = !!like;
  }

  return { ...v, creator: creator || null, category, isLiked };
}

/**
 * Check if a user has the `video_full_access` permission.
 * Admin/owner always have it. Custom roles with permVideoFullAccess grant it.
 */
async function hasVideoFullAccess(userId: string): Promise<boolean> {
  // Admin/owner always have full access
  const [user] = await db.select({ role: usersTable.role })
    .from(usersTable).where(eq(usersTable.id, userId)).limit(1);
  if (!user) return false;
  if (user.role === "admin" || user.role === "owner") return true;

  // Check custom roles for permVideoFullAccess
  const rows = await db
    .select({ perm: customRolesTable.permVideoFullAccess })
    .from(userCustomRolesTable)
    .innerJoin(customRolesTable, eq(userCustomRolesTable.roleId, customRolesTable.id))
    .where(and(
      eq(userCustomRolesTable.userId, userId),
      eq(customRolesTable.isActive, true),
    ));
  return rows.some((r: any) => r.perm === true);
}

/**
 * Determine if a user has access to a given video.
 */
async function checkAccess(userId: string | undefined, video: any): Promise<boolean> {
  const visibility: string = video.visibility ?? legacyToVisibility(video.type, video.bundleExclusive);

  if (visibility === "public") return true;
  if (!userId) return false;

  // ── video_full_access permission: grants access to ALL videos including premium ──
  if (await hasVideoFullAccess(userId)) return true;

  if (visibility === "premium") {
    const now = new Date();
    const [sub] = await db
      .select()
      .from(userSubscriptionsTable)
      .where(and(
        eq(userSubscriptionsTable.userId, userId),
        eq(userSubscriptionsTable.isActive, true),
        gte(userSubscriptionsTable.endDate, now),
      ))
      .limit(1);
    if (sub) return true;

    const [purchase] = await db
      .select({ id: videoPurchasesTable.id })
      .from(videoPurchasesTable)
      .where(and(eq(videoPurchasesTable.userId, userId), eq(videoPurchasesTable.videoId, video.id)))
      .limit(1);
    return !!purchase;
  }

  if (visibility === "hidden_bundle") {
    if (video.price) {
      const [purchase] = await db
        .select({ id: videoPurchasesTable.id })
        .from(videoPurchasesTable)
        .where(and(eq(videoPurchasesTable.userId, userId), eq(videoPurchasesTable.videoId, video.id)))
        .limit(1);
      if (purchase) return true;
    }
    const [bundlePurchase] = await db
      .select({ id: bundlePurchasesTable.id })
      .from(bundlePurchasesTable)
      .innerJoin(bundleVideosTable, eq(bundleVideosTable.bundleId, bundlePurchasesTable.bundleId))
      .where(and(eq(bundlePurchasesTable.userId, userId), eq(bundleVideosTable.videoId, video.id)))
      .limit(1);
    return !!bundlePurchase;
  }

  return false;
}

/** Derive and sync visibility ↔ legacy fields on the incoming request body. */
function normalizeVisibility(body: any): Record<string, any> {
  const updates: Record<string, any> = {};
  if (body.visibility) {
    updates.visibility = body.visibility;
    const legacy = visibilityToLegacy(body.visibility);
    updates.type = legacy.type;
    updates.bundleExclusive = legacy.bundleExclusive;
  } else if (body.type !== undefined || body.bundleExclusive !== undefined) {
    const resolved = legacyToVisibility(body.type, body.bundleExclusive);
    updates.visibility = resolved;
    updates.type = body.type ?? (resolved === "public" ? "free" : "premium");
    updates.bundleExclusive = body.bundleExclusive ?? (resolved === "hidden_bundle");
  }
  return updates;
}

// ── GET /videos — list/search videos ─────────────────────────────────────────
router.get("/videos", optionalAuth, async (req, res) => {
  try {
    const {
      search, categoryId, visibility, type, status, creatorId, isFeatured, displayOn,
      page = "1", limit = "20", sort = "createdAt", order = "desc",
    } = req.query as Record<string, string>;

    const pageNum = parseInt(page) || 1;
    const limitNum = Math.min(parseInt(limit) || 20, 100);
    const offset = (pageNum - 1) * limitNum;
    const userId = req.user?.userId;
    const isStaff = req.user && ["admin", "owner"].includes(req.user.role);

    const conditions: any[] = [isNull(videosTable.deletedAt)];

    // Non-staff only see published, non-hidden-bundle videos
    if (!isStaff) {
      conditions.push(eq(videosTable.status, "published"));
      conditions.push(ne(videosTable.visibility, "hidden_bundle"));
    } else {
      if (status && ["published", "draft", "hidden", "scheduled"].includes(status)) {
        conditions.push(eq(videosTable.status, status as any));
      }
      if (creatorId && isValidUuid(creatorId)) {
        conditions.push(eq(videosTable.creatorId, creatorId));
      }
    }

    // Exclude telegram-sourced videos that are NOT completed/active.
    // Only COMPLETED telegram videos should appear in the public catalog.
    conditions.push(
      sql`(${videosTable.videoSourceType} != 'telegram' OR ${videosTable.telegramVideoId} IS NULL OR EXISTS (
        SELECT 1 FROM ${telegramVideosTable} WHERE ${telegramVideosTable.id} = ${videosTable.telegramVideoId}
        AND ${telegramVideosTable.status} IN ('completed', 'active')
      ))`
    );

    if (search) conditions.push(ilike(videosTable.title, `%${search}%`));
    if (categoryId && isValidUuid(categoryId)) conditions.push(eq(videosTable.categoryId, categoryId));
    if (displayOn && displayOn !== "all") conditions.push(eq(videosTable.displayOn, displayOn));
    if (visibility && ["public", "premium", "hidden_bundle"].includes(visibility)) {
      conditions.push(eq(videosTable.visibility, visibility as any));
    }
    if (type && ["free", "premium"].includes(type)) conditions.push(eq(videosTable.type, type as any));
    if (isFeatured === "true") conditions.push(eq(videosTable.isFeatured, true));

    const where = and(...conditions);

    const [countRow] = await db.select({ total: count() }).from(videosTable).where(where);
    const total = Number(countRow?.total ?? 0);

    // Map friendly sort names to actual columns
    const sortColMap: Record<string, any> = {
      newest: videosTable.createdAt,
      popular: videosTable.views,
      trending: videosTable.views,
      createdAt: videosTable.createdAt,
      views: videosTable.views,
      likes: videosTable.likes,
      price: videosTable.price,
    };
    const sortCol = sortColMap[sort] ?? videosTable.createdAt;
    const orderFn = order === "asc" ? asc : desc;

    const rows = await db.select().from(videosTable)
      .where(where)
      .orderBy(orderFn(sortCol))
      .limit(limitNum)
      .offset(offset);

    const data = await Promise.all(rows.map((v: any) => formatVideo(v, userId)));
    res.json({ data, total, page: pageNum, limit: limitNum });
  } catch (err) {
    logger.error({ err }, "GET /videos failed");
    res.json({ data: [], total: 0, page: 1, limit: 20 });
  }
});

// ── GET /videos/featured ──────────────────────────────────────────────────────
router.get("/videos/featured", optionalAuth, async (req, res) => {
  try {
    const userId = req.user?.userId;
    const rows = await db.select().from(videosTable)
      .where(and(
        eq(videosTable.isFeatured, true),
        eq(videosTable.status, "published"),
        ne(videosTable.visibility, "hidden_bundle"),
        isNull(videosTable.deletedAt),
        // Exclude non-completed telegram videos from featured
        sql`(${videosTable.videoSourceType} != 'telegram' OR ${videosTable.telegramVideoId} IS NULL OR EXISTS (
          SELECT 1 FROM ${telegramVideosTable} WHERE ${telegramVideosTable.id} = ${videosTable.telegramVideoId}
          AND ${telegramVideosTable.status} IN ('completed', 'active')
        ))`,
      ))
      .orderBy(desc(videosTable.createdAt))
      .limit(10);
    const data = await Promise.all(rows.map((v: any) => formatVideo(v, userId)));
    res.json(data);
  } catch (err) {
    logger.error({ err }, "GET /videos/featured failed");
    res.json([]);
  }
});

// ── GET /videos/:id/related ───────────────────────────────────────────────────
router.get("/videos/:id/related", optionalAuth, async (req, res) => {
  try {
    const id = req.params.id as string;
    const userId = req.user?.userId;
    if (!isValidUuid(id)) {
      res.json([]);
      return;
    }

    const [current] = await db.select({ id: videosTable.id, categoryId: videosTable.categoryId })
      .from(videosTable)
      .where(and(eq(videosTable.id, id), isNull(videosTable.deletedAt)))
      .limit(1);

    const conditions: any[] = [
      isNull(videosTable.deletedAt),
      eq(videosTable.status, "published"),
      ne(videosTable.visibility, "hidden_bundle"),
      ne(videosTable.id, id),
      sql`(${videosTable.videoSourceType} != 'telegram' OR ${videosTable.telegramVideoId} IS NULL OR EXISTS (
        SELECT 1 FROM ${telegramVideosTable} WHERE ${telegramVideosTable.id} = ${videosTable.telegramVideoId}
        AND ${telegramVideosTable.status} IN ('completed', 'active')
      ))`,
    ];

    const sameCategoryRows = current?.categoryId
      ? await db.select().from(videosTable)
          .where(and(...conditions, eq(videosTable.categoryId, current.categoryId)))
          .orderBy(desc(videosTable.views), desc(videosTable.createdAt))
          .limit(8)
      : [];

    let rows = sameCategoryRows;
    if (rows.length < 8) {
      const existingIds = new Set(rows.map((r: any) => r.id));
      const fallbackRows = await db.select().from(videosTable)
        .where(and(...conditions))
        .orderBy(desc(videosTable.createdAt))
        .limit(12);
      for (const item of fallbackRows) {
        if (!existingIds.has(item.id) && rows.length < 8) {
          rows.push(item);
          existingIds.add(item.id);
        }
      }
    }

    const data = await Promise.all(rows.map((v: any) => formatVideo(v, userId)));
    res.json(data);
  } catch (err) {
    logger.error({ err }, "GET /videos/:id/related failed");
    res.json([]);
  }
});

// ── GET /videos/:id ───────────────────────────────────────────────────────────
router.get("/videos/:id", optionalAuth, async (req, res) => {
  const id = req.params.id as string;
  if (!isValidUuid(id)) { res.status(404).json({ error: "Not found" }); return; }
  const userId = req.user?.userId;

  const [video] = await db.select().from(videosTable)
    .where(and(eq(videosTable.id, id), isNull(videosTable.deletedAt))).limit(1);
  if (!video) { res.status(404).json({ error: "Not found" }); return; }

  const isStaff = req.user && ["admin", "owner"].includes(req.user.role);
  const isCreator = userId === video.creatorId;

  if (!isStaff && !isCreator && video.status !== "published") {
    res.status(404).json({ error: "Not found" }); return;
  }

  // Block non-completed telegram videos from public access.
  // Only COMPLETED (or legacy "active") telegram videos are accessible.
  if (video.videoSourceType === "telegram" && video.telegramVideoId) {
    const [tgVideo] = await db.select({ status: telegramVideosTable.status })
      .from(telegramVideosTable)
      .where(eq(telegramVideosTable.id, video.telegramVideoId))
      .limit(1);
    if (tgVideo && !TELEGRAM_VIDEO_PUBLIC_STATUSES.includes(tgVideo.status as any)) {
      if (!isStaff && !isCreator) {
        res.status(404).json({ error: "Not found" }); return;
      }
    }
  }

  const hasAccess = await checkAccess(userId, video);
  const formatted = await formatVideo(video, userId);

  let streamTicket: string | null = null;
  let streamUrl: string | null = null;
  if (hasAccess) {
    const urlMatch = video.videoUrl?.match(/\/api\/(?:telegram-videos\/([0-9a-f-]+)\/stream|telegram\/stream\/([0-9a-f-]+))/i);
    const resolvedTgId = video.telegramVideoId || urlMatch?.[1] || urlMatch?.[2] || null;
    if (resolvedTgId && (video.videoSourceType === "telegram" || !!urlMatch)) {
      const [tgRow] = await db.select({
        id: telegramVideosTable.id,
        chatId: telegramVideosTable.telegramChatId,
        messageId: telegramVideosTable.telegramMessageId,
        fileId: telegramVideosTable.telegramFileId,
        fileSize: telegramVideosTable.fileSize,
        status: telegramVideosTable.status,
        sourceEnabled: telegramSourcesTable.enabled,
      }).from(telegramVideosTable)
        .innerJoin(telegramSourcesTable, eq(telegramVideosTable.telegramSourceId, telegramSourcesTable.id))
        .where(eq(telegramVideosTable.id, resolvedTgId))
        .limit(1);

      if (
        tgRow &&
        tgRow.sourceEnabled &&
        tgRow.status !== "error" &&
        tgRow.status !== "unavailable" &&
        (isStaff || TELEGRAM_VIDEO_PUBLIC_STATUSES.includes(tgRow.status as any)) &&
        (tgRow.fileId || isMtProtoConfigured() || isMtProtoReady())
      ) {
        const issued = createStreamTicket(tgRow.id, userId ?? "guest");
        streamTicket = issued.ticket;
        streamUrl = `/api/telegram-videos/${tgRow.id}/stream?ticket=${encodeURIComponent(issued.ticket)}`;
        prefetchTelegramSlices({
          videoId: tgRow.id,
          chatId: tgRow.chatId,
          messageId: tgRow.messageId,
          fileSize: tgRow.fileSize ?? null,
        });
      }
    }
  }

  res.json({ ...formatted, hasAccess, streamTicket, streamUrl });
});

// ── GET /videos/:id/playback-info — lightweight source verification ──────────
router.get("/videos/:id/playback-info", optionalAuth, async (req, res) => {
  try {
    const id = req.params.id as string;
    if (!isValidUuid(id)) { res.status(404).json({ error: "Not found" }); return; }
    const userId = req.user?.userId;

    const [video] = await db.select().from(videosTable)
      .where(and(eq(videosTable.id, id), isNull(videosTable.deletedAt))).limit(1);
    if (!video) { res.status(404).json({ error: "Not found" }); return; }

    const isStaff = req.user && ["admin", "owner"].includes(req.user.role);
    const isCreator = userId === video.creatorId;
    if (!isStaff && !isCreator && video.status !== "published") {
      res.status(404).json({ error: "Not found" }); return;
    }

    const hasAccess = await checkAccess(userId, video);
    if (!hasAccess) {
      res.status(403).json({ available: false, reason: "access_denied", message: "Akses premium diperlukan." });
      return;
    }

    const urlMatch = video.videoUrl?.match(/\/api\/(?:telegram-videos\/([0-9a-f-]+)\/stream|telegram\/stream\/([0-9a-f-]+))/i);
    const resolvedTgId = video.telegramVideoId || urlMatch?.[1] || urlMatch?.[2] || null;
    const isTelegram = video.videoSourceType === "telegram" || !!resolvedTgId;

    if (isTelegram) {
      if (!resolvedTgId) {
        res.json({
          available: false,
          sourceType: "telegram",
          reason: "missing_telegram_id",
          message: "Referensi video Telegram tidak ditemukan pada rekaman ini.",
        });
        return;
      }

      const [tgRow] = await db.select({
        video: telegramVideosTable,
        sourceEnabled: telegramSourcesTable.enabled,
      }).from(telegramVideosTable)
        .innerJoin(telegramSourcesTable, eq(telegramVideosTable.telegramSourceId, telegramSourcesTable.id))
        .where(eq(telegramVideosTable.id, resolvedTgId))
        .limit(1);

      if (!tgRow) {
        res.json({
          available: false,
          sourceType: "telegram",
          telegramVideoId: resolvedTgId,
          reason: "orphaned_telegram_reference",
          message: "Sumber video Telegram sudah dihapus atau tidak ditemukan di database.",
        });
        return;
      }
      if (!tgRow.sourceEnabled) {
        res.json({
          available: false,
          sourceType: "telegram",
          telegramVideoId: resolvedTgId,
          reason: "source_disabled",
          message: "Channel/Group sumber Telegram video ini sedang dinonaktifkan.",
        });
        return;
      }
      if (!isStaff && !TELEGRAM_VIDEO_PUBLIC_STATUSES.includes(tgRow.video.status as any)) {
        res.json({
          available: false,
          sourceType: "telegram",
          telegramVideoId: resolvedTgId,
          reason: "not_ready",
          message: `Video Telegram belum siap diputar (status: ${tgRow.video.status}).`,
        });
        return;
      }
      if (tgRow.video.status === "error" || tgRow.video.status === "unavailable") {
        res.json({
          available: false,
          sourceType: "telegram",
          telegramVideoId: resolvedTgId,
          reason: "unavailable",
          message: "File video Telegram sedang tidak tersedia.",
        });
        return;
      }

      const mimeType = tgRow.video.mimeType || "video/mp4";
      const isHls = mimeType === "application/vnd.apple.mpegurl" || mimeType === "application/x-mpegurl";
      res.json({
        available: true,
        sourceType: "telegram",
        telegramVideoId: resolvedTgId,
        requiresStreamTicket: true,
        isHls,
        mimeType,
        fileSize: tgRow.video.fileSize ?? null,
        supportsRange: true,
      });
      return;
    }

    // External or uploaded storage URL
    const directUrl = video.videoUrl?.trim() || "";
    if (!directUrl) {
      res.json({
        available: false,
        sourceType: video.videoSourceType || "external",
        reason: "empty_url",
        message: "URL video tidak tersedia di database.",
      });
      return;
    }

    const looksLikeHls = /\.m3u8(\?|$)/i.test(directUrl);
    if (directUrl.startsWith("http://") || directUrl.startsWith("https://")) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 5_000);
      try {
        let probeRes = await fetch(directUrl, {
          method: "HEAD",
          redirect: "follow",
          signal: controller.signal,
        });
        if (probeRes.status === 405 || probeRes.status === 501) {
          probeRes = await fetch(directUrl, {
            method: "GET",
            headers: { Range: "bytes=0-63" },
            redirect: "follow",
            signal: controller.signal,
          });
          await probeRes.body?.cancel().catch(() => {});
        }
        const contentType = probeRes.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() || null;
        const acceptRanges = probeRes.headers.get("accept-ranges") || null;
        const contentLength = probeRes.headers.get("content-length");

        if (probeRes.status === 404 || probeRes.status === 410) {
          res.json({
            available: false,
            sourceType: video.videoSourceType || "external",
            reason: "upstream_not_found",
            upstreamStatus: probeRes.status,
            message: "File video tidak ditemukan di storage/CDN (HTTP " + probeRes.status + ").",
          });
          return;
        }
        if (probeRes.status === 401 || probeRes.status === 403) {
          res.json({
            available: false,
            sourceType: video.videoSourceType || "external",
            reason: "upstream_unauthorized",
            upstreamStatus: probeRes.status,
            message: "URL storage kedaluwarsa atau akses ditolak (HTTP " + probeRes.status + ").",
          });
          return;
        }
        if (contentType && (contentType.startsWith("text/html") || contentType === "application/json")) {
          res.json({
            available: false,
            sourceType: video.videoSourceType || "external",
            reason: "non_media_response",
            contentType,
            message: "Server sumber mengembalikan halaman HTML/JSON, bukan stream media video.",
          });
          return;
        }
        res.json({
          available: true,
          sourceType: video.videoSourceType || "external",
          requiresStreamTicket: false,
          isHls: looksLikeHls || contentType === "application/vnd.apple.mpegurl" || contentType === "application/x-mpegurl",
          mimeType: contentType,
          fileSize: contentLength ? Number(contentLength) : null,
          supportsRange: acceptRanges === "bytes" || probeRes.status === 206,
        });
        return;
      } catch {
        // Remote host timed out or rejected probe — let browser player attempt direct load
      } finally {
        clearTimeout(timeout);
      }
    }

    res.json({
      available: true,
      sourceType: video.videoSourceType || "external",
      requiresStreamTicket: false,
      isHls: looksLikeHls,
      mimeType: looksLikeHls ? "application/vnd.apple.mpegurl" : "video/mp4",
      supportsRange: true,
    });
  } catch (err) {
    logger.error({ err }, "GET /videos/:id/playback-info failed");
    res.status(500).json({ error: "Failed to inspect video playback info" });
  }
});

// ── GET /videos/:id/stream-diagnostic — inspect HTTP Range, headers & MP4 bytes ─
router.get("/videos/:id/stream-diagnostic", authenticate, requireRole("admin", "owner"), async (req, res) => {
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
    res.status(200).json(result);
  } catch (err) {
    const message = sanitizeDiagnosticErrorMessage(err, "Gagal menjalankan diagnostik stream video");
    logger.error({ videoId: id, err: message }, "GET /videos/:id/stream-diagnostic failed");
    res.status(502).json({ error: message });
  }
});

// ── POST /videos/:id/view — record a view ─────────────────────────────────────
router.post("/videos/:id/view", optionalAuth, async (req, res) => {
  const id = req.params.id as string;
  if (!isValidUuid(id)) { res.status(404).json({ error: "Not found" }); return; }
  const userId = req.user?.userId;

  const [video] = await db.select({ id: videosTable.id, visibility: videosTable.visibility })
    .from(videosTable).where(and(eq(videosTable.id, id), isNull(videosTable.deletedAt))).limit(1);
  if (!video) { res.status(404).json({ error: "Not found" }); return; }

  // Increment Redis counter for real-time view tracking
  const bufferedCount = await incrementVideoViews(id);

  // Flush to DB every 10 views (or on first view), then reset the counter so
  // the next flush only adds the delta instead of double-counting.
  if (bufferedCount === 1 || bufferedCount % 10 === 0) {
    await db.update(videosTable)
      .set({ views: sql`${videosTable.views} + ${bufferedCount}` })
      .where(eq(videosTable.id, id));
    await resetVideoViewBuffer(id);
  }

  // Record individual view in DB
  await db.insert(viewsTable).values({ videoId: id, userId: userId ?? null });

  // ── Gamification: award watch EXP (idempotent per video, daily-limited) ─────
  if (userId) {
    import("../lib/gamification").then(({ awardExp }) =>
      awardExp(userId, "watch_video", `watch_${id}`, undefined, { videoId: id }).catch(() => {}),
    );
  }

  res.json({ message: "View recorded", bufferedViews: bufferedCount });
});

// ── POST /videos — create video (admin/owner) ─────────────────────────────────
router.post("/videos", authenticate, requireRole("admin", "owner"), async (req, res) => {
  const userId = req.user!.userId;
  try {
    const {
      title, description, thumbnail, videoUrl, videoSourceType, videoFilePath,
      price, downloadable, isFeatured, categoryId, tags, duration, scheduledAt, status = "published",
      uploaderType, thumbnailPath, storageFolder, bucketName,
      // Multi-storage provider tracking
      videoStorageProvider, bunnyVideoId, bunnyPlaybackUrl, bunnyLibraryId,
      // Telegram video reference
      telegramVideoId,
      // Display destination
      displayOn,
    } = req.body;

    // ── Required field guards ─────────────────────────────────────────────────
    if (!title?.trim()) {
      res.status(400).json({ error: "Judul video wajib diisi" }); return;
    }

    // ── Type coercion & validation ────────────────────────────────────────────
    const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

    // ── Telegram video source validation ──────────────────────────────────────
    // When videoSourceType is "telegram", the admin selects an existing
    // telegram_videos record — no file upload or external link needed.
    // The video binary stays in Telegram; we store only the reference.
    let resolvedVideoUrl = videoUrl?.trim() || "";
    let resolvedDuration = duration ? Number(duration) : null;
    let resolvedTelegramVideoId: string | null = null;

    if (videoSourceType === "telegram") {
      if (!telegramVideoId || typeof telegramVideoId !== "string" || !uuidPattern.test(telegramVideoId)) {
        res.status(400).json({ error: "Telegram Video ID tidak valid" }); return;
      }

      // Verify the telegram_videos record exists and is active
      const [tgVideo] = await db.select({
        video: telegramVideosTable,
        sourceEnabled: telegramSourcesTable.enabled,
      }).from(telegramVideosTable)
        .innerJoin(telegramSourcesTable,
          eq(telegramVideosTable.telegramSourceId, telegramSourcesTable.id))
        .where(eq(telegramVideosTable.id, telegramVideoId))
        .limit(1);

      if (!tgVideo) {
        res.status(400).json({ error: "Video Telegram tidak ditemukan" }); return;
      }
      if (!tgVideo.sourceEnabled) {
        res.status(400).json({ error: "Source Telegram video ini sudah dinonaktifkan" }); return;
      }
      // Only COMPLETED (or legacy "active") telegram videos can be linked to
      // the website catalog. Non-completed videos are not accessible.
      if (!TELEGRAM_VIDEO_PUBLIC_STATUSES.includes(tgVideo.video.status as any)) {
        res.status(400).json({ error: "Video Telegram belum selesai diproses (status: " + tgVideo.video.status + ")" }); return;
      }

      // Prevent duplicate: check if this telegram video is already linked to another video
      const [existing] = await db.select({ id: videosTable.id, title: videosTable.title })
        .from(videosTable)
        .where(and(
          eq(videosTable.telegramVideoId, telegramVideoId),
          isNull(videosTable.deletedAt),
        ))
        .limit(1);
      if (existing) {
        res.status(409).json({
          error: `Video Telegram ini sudah digunakan oleh video "${existing.title}"`,
        }); return;
      }

      resolvedTelegramVideoId = telegramVideoId;
      // Store the stream endpoint as the videoUrl reference
      resolvedVideoUrl = `/api/telegram-videos/${telegramVideoId}/stream`;
      // Copy duration from the telegram video metadata if available
      if (tgVideo.video.duration && !resolvedDuration) {
        resolvedDuration = tgVideo.video.duration;
      }
    } else if (!resolvedVideoUrl) {
      res.status(400).json({ error: "Video wajib diupload atau link video wajib diisi" }); return;
    }

    // creator_id: must be a valid UUID (comes from JWT — guard against token corruption)
    if (!userId || !uuidPattern.test(userId)) {
      logger.error({ userId }, "POST /videos — creator_id is not a valid UUID");
      res.status(401).json({ error: "Sesi tidak valid, silakan login ulang" }); return;
    }

    // category_id: must be a non-empty UUID string or null
    const safeCategoryId: string | null =
      categoryId && typeof categoryId === "string" && categoryId.trim() !== ""
        ? categoryId.trim()
        : null;
    if (safeCategoryId && !uuidPattern.test(safeCategoryId)) {
      res.status(400).json({ error: "Format category_id tidak valid" }); return;
    }

    // price: must be a finite non-negative number when provided
    const safePrice: number | null = price !== undefined && price !== null && price !== ""
      ? Number(price)
      : null;
    if (safePrice !== null && (!Number.isFinite(safePrice) || safePrice < 0)) {
      res.status(400).json({ error: "Harga tidak valid" }); return;
    }

    // boolean fields: coerce from string "true"/"false" that forms may send
    const safeDownloadable = downloadable === true || downloadable === "true";
    const safeIsFeatured   = isFeatured   === true || isFeatured   === "true";

    // ── FK existence checks ───────────────────────────────────────────────────

    // Verify creator exists in DB (shouldn't fail in practice but confirms FK)
    const [creatorRow] = await db.select({ id: usersTable.id })
      .from(usersTable).where(eq(usersTable.id, userId)).limit(1);
    if (!creatorRow) {
      logger.error({ userId }, "POST /videos — creator_id not found in users table");
      res.status(401).json({ error: "Akun tidak ditemukan, silakan login ulang" }); return;
    }

    // Verify category exists if provided
    if (safeCategoryId) {
      const [cat] = await db.select({ id: categoriesTable.id })
        .from(categoriesTable).where(eq(categoriesTable.id, safeCategoryId)).limit(1);
      if (!cat) {
        res.status(400).json({ error: "Kategori tidak ditemukan" }); return;
      }
    }

    const visUpdates = normalizeVisibility(req.body);

    // ── Log every insert value before hitting the DB ──────────────────────────
    const insertPayload = {
      title:           title.trim(),
      description:     description?.trim() || null,
      thumbnail:       thumbnail || null,
      videoUrl:        resolvedVideoUrl,
      price:           safePrice,
      downloadable:    safeDownloadable,
      isFeatured:      safeIsFeatured,
      categoryId:      safeCategoryId,
      videoSourceType: videoSourceType ?? "upload",
      videoFilePath:   videoFilePath || null,
      telegramVideoId: resolvedTelegramVideoId,
      tags:            tags ? JSON.stringify(tags) : null,
      duration:        resolvedDuration,
      scheduledAt:     scheduledAt ? new Date(scheduledAt) : null,
      status,
      creatorId:       userId,
      visibility:      visUpdates.visibility ?? "public",
      type:            visUpdates.type ?? "free",
      bundleExclusive: visUpdates.bundleExclusive ?? false,
      displayOn:       displayOn === "Shop" ? "Shop" : "Home",
      // Multi-storage metadata (optional — only set when uploaderType is provided)
      uploaderType:         uploaderType         || null,
      thumbnailPath:        thumbnailPath        || null,
      storageFolder:        storageFolder        || null,
      bucketName:           bucketName           || null,
      // Derive storage_type server-side from uploaderType — never trust client-supplied value
      storageType: (() => {
        const normalized = normalizeUploaderType(uploaderType);
        return normalized ? resolveStorageType(normalized) : null;
      })(),
      // Storage provider tracking (set by upload route before calling POST /videos)
      videoStorageProvider: videoStorageProvider || null,
      bunnyVideoId:         bunnyVideoId         || null,
      bunnyPlaybackUrl:     bunnyPlaybackUrl     || null,
      bunnyLibraryId:       bunnyLibraryId       || null,
    };

    logger.info({ insertPayload }, "POST /videos — about to INSERT");

    const [video] = await db.insert(videosTable).values(insertPayload).returning();

    logger.info({ videoId: video.id }, "POST /videos — INSERT succeeded");

    // Invalidate analytics cache (best-effort — Redis may be unavailable)
    await invalidateCache(keys.analytics("overview")).catch(() => {});

    // ── Gamification: award upload EXP (idempotent per video, daily-limited) ──
    import("../lib/gamification").then(({ awardExp }) =>
      awardExp(userId, "upload_video", `upload_${video.id}`, undefined, { videoId: video.id }).catch(() => {}),
    );

    res.status(201).json(await formatVideo(video, userId));
  } catch (err: any) {
    // ── Log full PG error detail for debugging ────────────────────────────────
    const pgCode      = err?.code      ?? err?.cause?.code;
    const pgDetail    = err?.detail    ?? err?.cause?.detail;
    const pgHint      = err?.hint      ?? err?.cause?.hint;
    const pgColumn    = err?.column    ?? err?.cause?.column;
    const pgConstraint = err?.constraint ?? err?.cause?.constraint;
    const pgTable     = err?.table     ?? err?.cause?.table;

    logger.error({
      err,
      userId,
      body: req.body,
      pg: { code: pgCode, detail: pgDetail, hint: pgHint, column: pgColumn, constraint: pgConstraint, table: pgTable },
    }, "POST /videos INSERT failed");

    // ── Sanitized, user-friendly error responses (never expose raw SQL) ───────
    if (pgCode === "23503") {
      // Foreign key violation — which FK?
      if (pgConstraint?.includes("category")) {
        res.status(400).json({ error: "Kategori tidak ditemukan" }); return;
      }
      if (pgConstraint?.includes("creator") || pgConstraint?.includes("user")) {
        res.status(400).json({ error: "Akun tidak ditemukan" }); return;
      }
      res.status(400).json({ error: "Data referensi tidak ditemukan" }); return;
    }
    if (pgCode === "23502") {
      // NOT NULL violation
      res.status(400).json({ error: `Data video tidak lengkap: field '${pgColumn ?? "unknown"}' wajib diisi` }); return;
    }
    if (pgCode === "22P02") {
      // Invalid text representation (e.g. bad UUID or enum value)
      res.status(400).json({ error: "Format data tidak valid (tipe data salah)" }); return;
    }
    if (pgCode === "23514") {
      // Check constraint violation
      res.status(400).json({ error: "Data video tidak memenuhi syarat validasi" }); return;
    }
    if (pgCode === "42703") {
      // Undefined column — schema mismatch
      res.status(500).json({ error: "Skema database tidak sinkron. Hubungi administrator." }); return;
    }
    // Generic fallback — never expose err.message which may contain raw SQL
    res.status(500).json({ error: "Gagal menyimpan video ke database. Coba lagi atau hubungi administrator." });
  }
});

// ── PATCH /videos/:id — update video ─────────────────────────────────────────
router.patch("/videos/:id", authenticate, requireRole("admin", "owner"), async (req, res) => {
  const id = req.params.id as string;
  if (!isValidUuid(id)) { res.status(404).json({ error: "Video tidak ditemukan" }); return; }
  const userId = req.user!.userId;

  try {
    const [existing] = await db.select().from(videosTable)
      .where(and(eq(videosTable.id, id), isNull(videosTable.deletedAt))).limit(1);
    if (!existing) { res.status(404).json({ error: "Video tidak ditemukan" }); return; }

    const updates: any = { updatedAt: new Date() };
    const scalarFields = [
      "title","description","thumbnail","videoUrl","price","downloadable","isFeatured","tags","duration","status",
      "displayOn",
      // Multi-storage metadata
      "thumbnailPath","storageFolder","bucketName",
      "videoStorageProvider","bunnyVideoId","bunnyPlaybackUrl","bunnyLibraryId",
    ] as const;
    for (const f of scalarFields) {
      if (req.body[f] !== undefined) updates[f] = req.body[f];
    }
    // uploaderType + storageType: derive storage_type server-side when uploaderType changes
    if (req.body.uploaderType !== undefined) {
      updates.uploaderType = req.body.uploaderType || null;
      const normalized = normalizeUploaderType(req.body.uploaderType);
      updates.storageType = normalized ? resolveStorageType(normalized) : null;
    }
    if (req.body.scheduledAt !== undefined) {
      updates.scheduledAt = req.body.scheduledAt ? new Date(req.body.scheduledAt) : null;
    }

    // categoryId: must be a valid UUID string or null — never parseInt (UUIDs are not integers)
    if (req.body.categoryId !== undefined) {
      const catId = req.body.categoryId;
      const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      if (!catId || catId === "" || catId === "null") {
        updates.categoryId = null;
      } else if (typeof catId === "string" && uuidRe.test(catId.trim())) {
        updates.categoryId = catId.trim();
      } else {
        logger.warn({ videoId: id, categoryId: catId }, "VIDEO UPDATE: invalid categoryId rejected");
        res.status(400).json({ error: "Format category_id tidak valid. Harus berupa UUID." }); return;
      }
    }

    const visUpdates = normalizeVisibility(req.body);
    Object.assign(updates, visUpdates);

    logger.info({ videoId: id, userId, updates: { ...updates, updatedAt: undefined } }, "VIDEO UPDATE");

    const [updated] = await db.update(videosTable).set(updates).where(eq(videosTable.id, id)).returning();
    res.json(await formatVideo(updated, userId));
  } catch (err: any) {
    const pgCode = err?.code ?? err?.cause?.code;
    logger.error({ err, videoId: id, body: req.body }, "VIDEO UPDATE FAILED");
    if (pgCode === "23503") {
      res.status(400).json({ error: "Kategori tidak ditemukan atau sudah dihapus." }); return;
    }
    if (pgCode === "42703") {
      res.status(500).json({ error: "Skema database tidak sinkron. Hubungi administrator." }); return;
    }
    res.status(500).json({ error: "Gagal memperbarui video. Coba lagi atau hubungi administrator." });
  }
});

// ── DELETE /videos/:id (soft delete) ─────────────────────────────────────────
router.delete("/videos/:id", authenticate, requireRole("admin", "owner"), async (req, res) => {
  const id = req.params.id as string;
  if (!isValidUuid(id)) { res.status(404).json({ error: "Video tidak ditemukan" }); return; }
  await db.update(videosTable).set({ deletedAt: new Date(), updatedAt: new Date() }).where(eq(videosTable.id, id));
  await invalidateCache(keys.analytics("overview")).catch(() => {});
  res.json({ message: "Deleted" });
});

// ── POST /videos/:id/like ─────────────────────────────────────────────────────
router.post("/videos/:id/like", authenticate, async (req, res) => {
  const id = req.params.id as string;
  if (!isValidUuid(id)) { res.status(404).json({ error: "Not found" }); return; }
  const userId = req.user!.userId;

  // Fetch video to get creatorId for gamification (creator achievement check)
  const [video] = await db.select({ id: videosTable.id, creatorId: videosTable.creatorId })
    .from(videosTable).where(eq(videosTable.id, id)).limit(1);
  if (!video) { res.status(404).json({ error: "Not found" }); return; }

  try {
    await db.insert(likesTable).values({ videoId: id, userId });
    await db.update(videosTable).set({ likes: sql`${videosTable.likes} + 1` }).where(eq(videosTable.id, id));

    // ── Gamification: award like EXP (idempotent per video, daily-limited) ───
    import("../lib/gamification").then(({ awardExp, checkAchievements }) => {
      awardExp(userId, "like_video", `like_${id}`, undefined, { videoId: id }).catch(() => {});
      // Also check creator achievements for the video's creator (e.g. Rising Creator)
      if (video.creatorId && video.creatorId !== userId) {
        checkAchievements(video.creatorId, "video_liked").catch(() => {});
      }
    });

    res.json({ liked: true });
  } catch (err: any) {
    const pgCode = err?.code ?? err?.cause?.code;
    if (pgCode === "23505") {
      await db.delete(likesTable).where(and(eq(likesTable.videoId, id), eq(likesTable.userId, userId)));
      await db.update(videosTable).set({ likes: sql`GREATEST(${videosTable.likes} - 1, 0)` }).where(eq(videosTable.id, id));
      res.json({ liked: false });
    } else {
      logger.error({ err }, "Like failed");
      res.status(500).json({ error: "Like failed" });
    }
  }
});

// ── POST /videos/:id/purchase — buy a premium video ──────────────────────────
//
// Tax / premium rates (deducted from creator earnings):
//   Verified Creator  → 25% tax  (creator earns 75% of price)
//   Creator           → 50% tax  (creator earns 50% of price)
//   Admin / Owner     → no tax applied (platform upload)
//
router.post("/videos/:id/purchase", authenticate, async (req, res) => {
  const id = req.params.id as string;
  if (!isValidUuid(id)) { res.status(404).json({ error: "Not found" }); return; }
  const userId = req.user!.userId;

  const [video] = await db.select().from(videosTable)
    .where(and(eq(videosTable.id, id), eq(videosTable.status, "published"), isNull(videosTable.deletedAt))).limit(1);
  if (!video) { res.status(404).json({ error: "Not found" }); return; }
  if (!video.price) { res.status(400).json({ error: "Video is not for individual purchase" }); return; }

  const [user] = await db.select().from(usersTable).where(eq(usersTable.id, userId)).limit(1);
  if (!user) { res.status(404).json({ error: "User not found" }); return; }
  if (user.walletBalance < video.price) { res.status(400).json({ error: "Insufficient wallet balance" }); return; }

  const [existingPurchase] = await db.select({ id: videoPurchasesTable.id })
    .from(videoPurchasesTable)
    .where(and(eq(videoPurchasesTable.userId, userId), eq(videoPurchasesTable.videoId, id))).limit(1);
  if (existingPurchase) { res.status(400).json({ error: "Already purchased" }); return; }

  // Fetch creator info to calculate tax-based earnings
  const [creator] = video.creatorId
    ? await db.select({
        id: usersTable.id,
        role: usersTable.role,
        creatorBadge: usersTable.creatorBadge,
        verifiedCreator: usersTable.verifiedCreator,
        walletBalance: usersTable.walletBalance,
      }).from(usersTable).where(eq(usersTable.id, video.creatorId!)).limit(1)
    : [null];

  // Check if creator has an active custom role with a configured revenue share.
  // The highest-priority custom role wins; falls back to hardcoded tier rates.
  let customShareRate: number | null = null;
  let customRoleLabel: string | null = null;
  if (creator) {
    const [topCustomRole] = await db
      .select({ creatorSharePercent: customRolesTable.creatorSharePercent, name: customRolesTable.name })
      .from(userCustomRolesTable)
      .innerJoin(customRolesTable, eq(userCustomRolesTable.roleId, customRolesTable.id))
      .where(
        and(
          eq(userCustomRolesTable.userId, creator.id),
          eq(customRolesTable.isActive, true),
        ),
      )
      .orderBy(desc(customRolesTable.priority))
      .limit(1);
    if (topCustomRole) {
      customShareRate = topCustomRole.creatorSharePercent / 100;
      customRoleLabel = topCustomRole.name;
    }
  }

  // Determine creator earnings after platform tax.
  // Any non-admin/owner uploader is a "creator upload" eligible for revenue
  // share (base roles user/meril, creator, verified_creator, moderator).
  // Admin/owner uploads are platform uploads — no creator share.
  const isCreatorUpload = creator && video.creatorId !== userId &&
    !["admin", "owner"].includes(creator.role);
  const TAX_VERIFIED_CREATOR = 0.25; // 25% platform tax for Verified Creator
  const TAX_CREATOR          = 0.50; // 50% platform tax for Creator
  const defaultTaxRate = creator?.verifiedCreator ? TAX_VERIFIED_CREATOR : TAX_CREATOR;
  // Custom role rate overrides the default tier rate when set
  const taxRate = customShareRate !== null ? (1 - customShareRate) : defaultTaxRate;
  const creatorEarnings = isCreatorUpload
    ? Math.floor(video.price! * (1 - taxRate))
    : 0;

  const newBalance = user.walletBalance - video.price;

  try {
    const result = await db.transaction(async (tx: any) => {
      // Deduct from buyer
      await tx.update(usersTable).set({
        walletBalance: newBalance,
        totalSpent: sql`${usersTable.totalSpent} + ${video.price}`,
        updatedAt: new Date(),
      }).where(eq(usersTable.id, userId));

      await tx.update(walletsTable).set({
        balance: newBalance,
        totalSpent: sql`${walletsTable.totalSpent} + ${video.price}`,
        updatedAt: new Date(),
        lastTransactionAt: new Date(),
      }).where(eq(walletsTable.userId, userId));

      const [purchase] = await tx.insert(videoPurchasesTable).values({
        userId, videoId: id, price: video.price!,
      }).returning();

      await tx.insert(transactionsTable).values({
        userId, type: "purchase", amount: -video.price!,
        description: `Video purchase: ${video.title}`,
        referenceId: purchase.id,
      });

      await tx.insert(walletTransactionsTable).values({
        userId, type: "purchase", amount: -video.price!,
        balanceAfter: newBalance,
        description: `Video purchase: ${video.title}`,
        referenceType: "video",
        referenceId: purchase.id,
      });

      await tx.insert(notificationsTable).values({
        userId, title: "Video Purchased",
        message: `You now have permanent access to "${video.title}".`,
        type: "purchase",
      });

      // ── Insert revenue_share record ─────────────────────────────────────────
      // Always record the split so admin/creator can see history.
      // For admin/owner uploads (no creator) creatorShare = 0, platformShare = price.
      const platformEarnings = video.price! - creatorEarnings;
      const shareRate = isCreatorUpload ? (1 - taxRate) : 0;
      const uploaderRoleLabel = isCreatorUpload
        ? (customRoleLabel ?? (creator!.verifiedCreator ? "verified_creator" : "creator"))
        : "platform";

      // Creator wallet is credited atomically inside this same transaction,
      // so the row is immediately settled — mark it paid with a timestamp.
      await tx.insert(revenueSharesTable).values({
        purchaseId: purchase.id,
        videoId: id,
        creatorId: isCreatorUpload ? video.creatorId! : null,
        buyerId: userId,
        videoPrice: video.price!,
        creatorShare: creatorEarnings,
        platformShare: platformEarnings,
        shareRate,
        creatorRole: uploaderRoleLabel,
        payoutStatus: "paid",
        payoutDate: new Date(),
      });

      // Credit creator earnings (after platform tax)
      if (isCreatorUpload && creatorEarnings > 0) {
        const taxPercent = Math.round(taxRate * 100);
        const creatorNewBalance = (creator!.walletBalance ?? 0) + creatorEarnings;

        await tx.update(usersTable).set({
          walletBalance: creatorNewBalance,
          updatedAt: new Date(),
        }).where(eq(usersTable.id, video.creatorId!));

        await tx.update(walletsTable).set({
          balance: creatorNewBalance,
          totalEarned: sql`${walletsTable.totalEarned} + ${creatorEarnings}`,
          updatedAt: new Date(),
          lastTransactionAt: new Date(),
        }).where(eq(walletsTable.userId, video.creatorId!));

        await tx.insert(walletTransactionsTable).values({
          userId: video.creatorId!,
          type: "revenue_share",
          amount: creatorEarnings,
          balanceAfter: creatorNewBalance,
          description: `Pendapatan video: ${video.title} (tarif premium ${taxPercent}%)`,
          referenceType: "video",
          referenceId: purchase.id,
        });

        await tx.insert(transactionsTable).values({
          userId: video.creatorId!,
          type: "revenue_share",
          amount: creatorEarnings,
          description: `Pendapatan video: ${video.title} (tarif premium ${taxPercent}%)`,
          referenceId: purchase.id,
        });

        await tx.insert(notificationsTable).values({
          userId: video.creatorId!,
          title: "Video Terjual 🎉",
          message: `Video "${video.title}" dibeli. Kamu mendapat Rp ${creatorEarnings.toLocaleString("id-ID")} (tarif premium ${taxPercent}%).`,
          type: "purchase",
        });
      }

      return purchase;
    });

    // ── Gamification: check creator achievements (premium sale, revenue) ────
    if (isCreatorUpload && video.creatorId) {
      import("../lib/gamification").then(({ checkAchievements }) =>
        checkAchievements(video.creatorId!, "video_purchased").catch(() => {}),
      );
    }

    res.json({ purchase: result, hasAccess: true, newBalance });
  } catch (err: any) {
    const pgCode = err?.code ?? err?.cause?.code;
    if (pgCode === "23505") { res.status(400).json({ error: "Already purchased" }); return; }
    logger.error({ err, userId, videoId: id }, "Video purchase failed");
    res.status(500).json({ error: "Purchase failed" });
  }
});

// ── GET /videos/:id/comments ──────────────────────────────────────────────────
router.get("/videos/:id/comments", async (req, res) => {
  const id = req.params.id as string;
  if (!isValidUuid(id)) { res.json({ data: [], total: 0 }); return; }
  const rows = await db.select().from(commentsTable)
    .where(eq(commentsTable.videoId, id))
    .orderBy(desc(commentsTable.createdAt))
    .limit(50);

  const data = await Promise.all(rows.map(async (c: any) => {
    const [user] = await db.select({
      id: usersTable.id, username: usersTable.username, avatar: usersTable.avatar,
    }).from(usersTable).where(eq(usersTable.id, c.userId)).limit(1);
    return { ...c, user };
  }));

  res.json({ data, total: data.length });
});

// ── POST /videos/:id/comments ─────────────────────────────────────────────────
router.post("/videos/:id/comments", authenticate, async (req, res) => {
  const id = req.params.id as string;
  if (!isValidUuid(id)) { res.status(404).json({ error: "Not found" }); return; }
  const userId = req.user!.userId;
  const { content } = req.body;
  if (!content?.trim()) { res.status(400).json({ error: "Content required" }); return; }

  const [comment] = await db.insert(commentsTable).values({ videoId: id, userId, content: content.trim() }).returning();

  const [user] = await db.select({
    id: usersTable.id, username: usersTable.username, avatar: usersTable.avatar,
  }).from(usersTable).where(eq(usersTable.id, userId)).limit(1);

  // ── Gamification: award comment EXP (idempotent per comment, daily-limited) ─
  import("../lib/gamification").then(({ awardExp }) =>
    awardExp(userId, "comment", `comment_${comment.id}`, undefined, { videoId: id, commentId: comment.id }).catch(() => {}),
  );

  res.status(201).json({ ...comment, user });
});

// ── DELETE /videos/:id/comments/:commentId ────────────────────────────────────
router.delete("/videos/:id/comments/:commentId", authenticate, async (req, res) => {
  const commentId = req.params.commentId as string;
  if (!isValidUuid(commentId)) { res.status(404).json({ error: "Not found" }); return; }
  const userId = req.user!.userId;
  const role = req.user!.role;

  const [comment] = await db.select().from(commentsTable).where(eq(commentsTable.id, commentId)).limit(1);
  if (!comment) { res.status(404).json({ error: "Not found" }); return; }
  if (comment.userId !== userId && role !== "admin" && role !== "owner") {
    res.status(403).json({ error: "Forbidden" }); return;
  }
  await db.delete(commentsTable).where(eq(commentsTable.id, commentId));
  res.json({ message: "Deleted" });
});

// ── GET /history ──────────────────────────────────────────────────────────────
router.get("/history", authenticate, async (req, res) => {
  const userId = req.user!.userId;
  const { page = "1", limit = "20" } = req.query as Record<string, string>;
  const pageNum = parseInt(page) || 1;
  const limitNum = Math.min(parseInt(limit) || 20, 50);
  const offset = (pageNum - 1) * limitNum;

  const viewedRows = await db.execute(
    sql`SELECT video_id, MAX(created_at) as last_viewed FROM views WHERE user_id = ${userId}::uuid AND video_id IS NOT NULL GROUP BY video_id ORDER BY last_viewed DESC LIMIT ${limitNum} OFFSET ${offset}`,
  );
  const totalRows = await db.execute(
    sql`SELECT COUNT(DISTINCT video_id) as cnt FROM views WHERE user_id = ${userId}::uuid AND video_id IS NOT NULL`,
  );

  const rows = viewedRows.rows as Array<{ video_id: string }>;
  const videos = await Promise.all(
    rows.map(async (row) => {
      const [v] = await db.select().from(videosTable)
        .where(and(eq(videosTable.id, row.video_id), isNull(videosTable.deletedAt))).limit(1);
      return v ? formatVideo(v, userId) : null;
    }),
  );

  const total = Number((totalRows.rows[0] as any)?.cnt) || 0;
  res.json({ data: videos.filter(Boolean), total, page: pageNum, limit: limitNum });
});

export default router;
