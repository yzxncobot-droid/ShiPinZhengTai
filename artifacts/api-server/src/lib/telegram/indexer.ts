/**
 * Telegram video indexer — webhook-based, Bot API only.
 *
 * No GramJS, no MTProto, no message history scanning. Videos arrive via:
 *   1. Bot is a member of a group/channel → receives new video messages
 *   2. Admin forwards old videos to the bot → import via forward
 *
 * Flow: Webhook → extract metadata → import log (pending) → queue processor
 * → upsert video (duplicate-protected) → update log (completed/failed)
 *
 * The queue processor runs in the background with retry + exponential backoff.
 */
import { db } from "@workspace/db";
import {
  telegramSourcesTable, telegramVideosTable, telegramImportLogsTable,
} from "@workspace/db";
import { eq, and, sql, inArray, isNotNull } from "drizzle-orm";
import { logger } from "../logger";
import { sendMessage, isTelegramConfigured } from "./client";
import { handleBotCommandUpdate, handleCallbackQueryUpdate } from "./bot-commands";
import { isServerlessRuntime } from "./stream-diagnostics";

// ── Types ────────────────────────────────────────────────────────────────────

export interface VideoMetadata {
  fileId: string;
  fileUniqueId: string;
  fileName: string | null;
  mimeType: string;
  fileSize: number;
  duration: number | null;
  width: number | null;
  height: number | null;
  thumbnailFileId: string | null;
  thumbnailWidth: number | null;
  thumbnailHeight: number | null;
  caption: string | null;
  telegramDate: string; // ISO string
  telegramMessageId: string;
  effectiveChatId: string;
  sourceId: string;
  /** Chat ID where the bot received the message — used to reply to the user. */
  replyChatId: string;
  /** Telegram update_id for audit logging. */
  updateId: number | null;
  /** Whether the message was forwarded from another chat. */
  isForwarded: boolean;
  /** Original chat ID from forward_origin, if available. */
  forwardOriginChatId: string | null;
  /** Message type: VIDEO, ANIMATION, or DOCUMENT. */
  videoType: string;
}

export interface QueueStats {
  pending: number;
  processing: number;
  completed: number;
  failed: number;
  total: number;
}

// ── Metadata extraction ─────────────────────────────────────────────────────

/** Check if a Telegram document mime type represents a video. */
function isVideoDocument(mimeType: string | undefined): boolean {
  if (!mimeType) return false;
  return mimeType.startsWith("video/");
}

/**
 * Extract video metadata from a Telegram Bot API update.
 * Returns null for non-video messages.
 *
 * Detects:
 *   - message.video / channel_post.video
 *   - message.animation / channel_post.animation (GIF)
 *   - message.document / channel_post.document IF mime type is video/*
 *   - edited_message / edited_channel_post variants of the above
 */
export function extractVideoMetadata(update: any): Omit<VideoMetadata, "sourceId"> | null {
  const message = update.message || update.channel_post ||
    update.edited_message || update.edited_channel_post;
  if (!message) return null;

  // Check for video, animation (GIF), or document with video mime type.
  const video = message.video || message.animation ||
    (message.document && isVideoDocument(message.document.mime_type) ? message.document : null);
  if (!video) return null;

  const videoType = message.video ? "VIDEO" : message.animation ? "ANIMATION" : "DOCUMENT";

  // Determine the effective chat ID (where the video originally lives).
  let effectiveChatId = "";
  let forwardOriginChatId: string | null = null;

  // For forwarded messages, prefer the forward origin chat ID.
  if (message.forward_origin) {
    const origin = message.forward_origin;
    if ((origin.type === "channel" || origin.type === "chat") && origin.chat) {
      effectiveChatId = String(origin.chat.id);
      forwardOriginChatId = effectiveChatId;
    }
  }

  // Fall back to the message's own chat ID.
  if (!effectiveChatId && message.chat) {
    effectiveChatId = String(message.chat.id);
  }

  if (!effectiveChatId) return null;

  // replyChatId is always the chat where the bot received the message.
  const replyChatId = message.chat ? String(message.chat.id) : effectiveChatId;

  // Extract thumbnail metadata (Telegram uses "thumbnail" in newer API, "thumb" in older).
  const thumb = video.thumbnail || video.thumb;

  return {
    fileId: video.file_id || "",
    fileUniqueId: video.file_unique_id || "",
    fileName: video.file_name || null,
    mimeType: video.mime_type || "video/mp4",
    fileSize: Number(video.file_size) || 0,
    duration: video.duration ? Number(video.duration) : null,
    width: video.width ? Number(video.width) : null,
    height: video.height ? Number(video.height) : null,
    thumbnailFileId: thumb?.file_id || null,
    thumbnailWidth: thumb?.width ? Number(thumb.width) : null,
    thumbnailHeight: thumb?.height ? Number(thumb.height) : null,
    caption: message.caption || null,
    telegramDate: new Date(message.date * 1000).toISOString(),
    telegramMessageId: String(message.message_id),
    effectiveChatId,
    replyChatId,
    updateId: update.update_id ?? null,
    isForwarded: !!message.forward_origin,
    forwardOriginChatId,
    videoType,
  };
}

/**
 * Detect if an update is a text command (e.g. /start) that the bot should
 * respond to. Returns the message + text, or null for non-text updates.
 */
export function extractTextMessage(update: any): { chatId: string; text: string; messageId: string } | null {
  const message = update.message || update.channel_post;
  if (!message?.text && !message?.caption) return null;
  const text = message.text || message.caption || "";
  if (!text.startsWith("/")) return null;
  return {
    chatId: String(message.chat?.id || ""),
    text,
    messageId: String(message.message_id),
  };
}

// ── Source matching ──────────────────────────────────────────────────────────

/**
 * Result of source matching: either a source was found/created, or the chat
 * is not registered (and should be rejected with a clear message).
 */
interface SourceMatchResult {
  sourceId: string | null;
  /** When null, the chat is not registered and `rejectChatId` holds the ID. */
  rejectChatId: string | null;
  /** Whether a new "Manual Import" source was auto-created. */
  autoCreated: boolean;
  /** Whether the matched source is disabled. */
  disabled: boolean;
}

/**
 * Find a registered source by chat ID.
 *
 * - If a registered source is found → use it.
 * - If NOT found and the chat ID is a private chat (positive number, i.e. a
 *   direct send to the bot) → auto-create a "Manual Import" source.
 * - If NOT found and the chat ID is a group/channel (negative number) →
 *   reject: return rejectChatId so the caller can log + reply to the user.
 */
async function matchSource(chatId: string): Promise<SourceMatchResult> {
  // 1. Try to find an existing registered source with this chat ID.
  const [existing] = await db.select().from(telegramSourcesTable)
    .where(eq(telegramSourcesTable.chatId, chatId)).limit(1);

  if (existing) {
    return {
      sourceId: existing.id,
      rejectChatId: existing.enabled ? null : chatId,
      autoCreated: false,
      disabled: !existing.enabled,
    };
  }

  // 2. Private chat (positive number) → auto-create a "Manual Import" source.
  //    This handles direct video sends to the bot (Test 2/3).
  const isPrivateChat = !chatId.startsWith("-");
  if (isPrivateChat) {
    const [source] = await db.insert(telegramSourcesTable).values({
      name: "Manual Import",
      chatId,
      type: "GROUP",
      description: "Auto-created from direct video send to bot",
      enabled: true,
      status: "UNKNOWN",
    }).returning();
    logger.info({ sourceId: source.id, chatId }, "[TELEGRAM] Auto-created Manual Import source");
    return { sourceId: source.id, rejectChatId: null, autoCreated: true, disabled: false };
  }

  // 3. Group/channel not registered → reject.
  return { sourceId: null, rejectChatId: chatId, autoCreated: false, disabled: false };
}

// ── Webhook entry point ───────────────────────────────────────────────────────

/**
 * Process an incoming webhook update from Telegram.
 * Extracts video metadata, creates an import log entry (pending), and returns.
 * The queue processor handles the actual video upsert asynchronously.
 *
 * Deduplication: if a pending/processing/completed entry already exists for the same
 * source + message, skip (Telegram retries updates if 200 is slow).
 */
export async function processIncomingUpdate(update: any): Promise<{ processed: boolean; reason?: string }> {
  // ── Handle inline keyboard callback queries ───────────────────────────────
  if (update?.callback_query) {
    await handleCallbackQueryUpdate(update);
    return { processed: true, reason: "callback_query" };
  }

  // ── Handle text commands (e.g. /start, /help, /profile, /balance, /history, /status) ─
  const cmdResult = await handleBotCommandUpdate(update);
  if (cmdResult.handled) {
    return { processed: true, reason: `command:${cmdResult.command ?? "unknown"}` };
  }

  // ── Handle video messages ──────────────────────────────────────────────────
  let metadata: Omit<VideoMetadata, "sourceId"> | null;
  try {
    metadata = extractVideoMetadata(update);
  } catch (err) {
    logger.error({ err: err instanceof Error ? err.message : String(err) }, "[TELEGRAM] Video metadata extraction failed");
    // Try to send error if we can determine a chat ID.
    const msg = update.message || update.channel_post;
    if (msg?.chat?.id && isTelegramConfigured()) {
      await sendMessage(String(msg.chat.id),
        "❌ VIDEO GAGAL DIPROSES\n\nGagal mengekstrak metadata video.",
      ).catch(() => {});
    }
    return { processed: false, reason: "extraction_error" };
  }
  if (!metadata) return { processed: false, reason: "no_video" };

  logger.info(
    { chatId: metadata.effectiveChatId, messageId: metadata.telegramMessageId, videoType: metadata.videoType, fileSize: metadata.fileSize },
    "[TELEGRAM] Video metadata extracted",
  );

  // ── IMMEDIATE ACKNOWLEDGEMENT (before source matching / DB insert) ────────
  // Proves the webhook itself is working, regardless of source registration
  // or processing outcome. Sent BEFORE any DB operation so the user knows
  // the webhook is alive even if later steps fail.
  if (isTelegramConfigured()) {
    const ackMsg = "📥 VIDEO DITERIMA\n\nWebhook Telegram berhasil menerima video.\n\n🟡 Sedang diproses...";
    await sendMessage(metadata.replyChatId, ackMsg).catch((err) => {
      logger.warn({ err: err instanceof Error ? err.message : String(err) }, "[TELEGRAM] Failed to send acknowledgement");
    });
    logger.info({ chatId: metadata.replyChatId, messageId: metadata.telegramMessageId }, "[TELEGRAM] Video acknowledgement sent");
  }

  try {
    // Match the source by effective chat ID.
    const match = await matchSource(metadata.effectiveChatId);

    // ── Source not registered (group/channel not in admin list) ─────────────
    if (match.sourceId === null && match.rejectChatId) {
      logger.warn(
        { chatId: match.rejectChatId, messageId: metadata.telegramMessageId },
        "[TELEGRAM] ⚠️ Source not registered",
      );

      // Create a failed import log so the admin can see the unregistered chat ID.
      // Set attempts to max so the queue processor does NOT retry this entry.
      await db.insert(telegramImportLogsTable).values({
        telegramSourceId: null,
        telegramMessageId: metadata.telegramMessageId,
        status: "failed",
        errorMessage: `Source not registered (Chat ID: ${match.rejectChatId})`,
        attempts: 999,
        metadata: JSON.stringify({ ...metadata, sourceId: null, rejectChatId: match.rejectChatId }),
      }).catch(() => {});

      // Reply to the user with the unregistered chat ID.
      if (isTelegramConfigured()) {
        await sendMessage(metadata.replyChatId,
          "⚠️ VIDEO DITERIMA\n\n" +
          "Webhook Telegram bekerja dengan normal.\n\n" +
          "Namun sumber video belum terdaftar.\n\n" +
          `Chat ID:\n${match.rejectChatId}\n\n` +
          "Tambahkan Chat ID tersebut melalui:\nTelegram Video Storage -> Add Source"
        ).catch(() => {});
      }
      return { processed: false, reason: "source_not_registered" };
    }

    // ── Source found but disabled ─────────────────────────────────────────────
    if (match.disabled && match.sourceId) {
      logger.warn(
        { sourceId: match.sourceId, chatId: metadata.effectiveChatId },
        "[TELEGRAM] Source disabled",
      );

      await db.insert(telegramImportLogsTable).values({
        telegramSourceId: match.sourceId,
        telegramMessageId: metadata.telegramMessageId,
        status: "failed",
        errorMessage: "Source is disabled",
        attempts: 999,
        metadata: JSON.stringify({ ...metadata, sourceId: match.sourceId }),
      }).catch(() => {});

      if (isTelegramConfigured()) {
        await sendMessage(metadata.replyChatId,
          "❌ Source ini sedang dinonaktifkan oleh admin.");
      }
      return { processed: false, reason: "source_disabled" };
    }

    const sourceId = match.sourceId!;

    logger.info(
      { sourceId, chatId: metadata.effectiveChatId, autoCreated: match.autoCreated },
      "[TELEGRAM] Source matched",
    );

    // ── Duplicate check (Telegram retry protection) ──────────────────────────
    const [existing] = await db.select({ id: telegramImportLogsTable.id })
      .from(telegramImportLogsTable)
      .where(and(
        eq(telegramImportLogsTable.telegramSourceId, sourceId),
        eq(telegramImportLogsTable.telegramMessageId, metadata.telegramMessageId),
        inArray(telegramImportLogsTable.status, ["pending", "processing", "completed"]),
      ))
      .limit(1);

    if (existing) {
      return { processed: false, reason: "duplicate" };
    }

    // ── Create import log entry (pending) ─────────────────────────────────────
    const serverless = isServerlessRuntime();
    const insertBase = db.insert(telegramImportLogsTable).values({
      telegramSourceId: sourceId,
      telegramMessageId: metadata.telegramMessageId,
      status: "pending",
      metadata: JSON.stringify({ ...metadata, sourceId }),
    });
    const createdRows = serverless
      ? await insertBase.returning()
      : (await insertBase, []);
    const createdLog = Array.isArray(createdRows) ? createdRows[0] : undefined;

    logger.info(
      { chatId: metadata.effectiveChatId, messageId: metadata.telegramMessageId, sourceId },
      "[TELEGRAM] Import queued",
    );

    // Serverless runtimes (Netlify Functions) do not run the background 5s polling loop,
    // so process the newly queued entry inline before returning the webhook response.
    if (serverless && createdLog) {
      await processQueueItem(createdLog);
    }

    return { processed: true };
  } catch (err) {
    logger.error(
      getTelegramErrorDiagnostics(err),
      "[TELEGRAM] processIncomingUpdate failed",
    );

    // Send error message to user (initial ack was already sent).
    if (isTelegramConfigured() && metadata.replyChatId) {
      await sendMessage(metadata.replyChatId,
        "❌ VIDEO GAGAL DIPROSES"
      ).catch(() => {});
    }
    return { processed: false, reason: "error" };
  }
}

/** Format bytes into a human-readable string. */
function formatBytes(bytes: number): string {
  if (!bytes) return "Unknown";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

/** Sanitize an error message — never expose tokens, secrets, or DB credentials. */
function sanitizeErrorMessage(message: string): string {
  return message
    .replace(/bot\d+:[\w-]+/gi, "***")              // bot tokens
    .replace(/postgres(?:ql)?:\/\/[^\s]+/gi, "***")  // database URLs
    .replace(/[A-Za-z0-9_-]{30,}/g, "***")           // long secrets
    .substring(0, 300);
}

function redactDiagnosticMessage(message: string): string {
  return message
    .replace(/bot\d+:[\w-]+/gi, "[redacted Telegram token]")
    .replace(/postgres(?:ql)?:\/\/[^\s]+/gi, "[redacted database URL]");
}

/**
 * Extract PostgreSQL's SQLSTATE and server message from Drizzle's nested cause
 * without logging its generated SQL, bound parameters, or connection string.
 */
export function getTelegramErrorDiagnostics(error: unknown): Record<string, string> {
  const visited = new Set<unknown>();
  let current: unknown = error;

  while (current && typeof current === "object" && !visited.has(current)) {
    visited.add(current);
    const candidate = current as { code?: unknown; message?: unknown; cause?: unknown };
    if (typeof candidate.code === "string" && /^[0-9A-Z]{5}$/.test(candidate.code)) {
      return {
        sqlState: candidate.code,
        postgresMessage: redactDiagnosticMessage(
          typeof candidate.message === "string" ? candidate.message : "PostgreSQL error",
        ),
      };
    }
    current = candidate.cause;
  }

  const message = error instanceof Error ? error.message : String(error);
  return {
    errorMessage: /^Failed query:/i.test(message)
      ? "Drizzle query failed; PostgreSQL diagnostic unavailable"
      : redactDiagnosticMessage(message),
  };
}

function getSafeErrorMessage(error: unknown): string {
  const diagnostics = getTelegramErrorDiagnostics(error);
  return (diagnostics.postgresMessage ?? diagnostics.errorMessage ?? "Unknown error").substring(0, 500);
}

// ── Queue processor ──────────────────────────────────────────────────────────

const MAX_ATTEMPTS = 5;
const BATCH_SIZE = 10;
const POLL_INTERVAL_MS = 5000;

function getBackoffMs(attempts: number): number {
  return Math.min(1000 * Math.pow(2, attempts), 60000);
}

/**
 * Process a single import log entry: upsert the video metadata into the DB.
 * Duplicate protection: (telegramSourceId, telegramMessageId) unique index.
 */
export async function processQueueItem(log: typeof telegramImportLogsTable.$inferSelect): Promise<void> {
  let metadata: VideoMetadata | null = null;
  try {
    // Include this transition in the retry/error handler so a DB failure here
    // is diagnosed rather than silently swallowed by the queue poller.
    await db.update(telegramImportLogsTable).set({
      status: "processing",
      attempts: log.attempts + 1,
      processedAt: new Date(),
    }).where(eq(telegramImportLogsTable.id, log.id));

    const videoMetadata = JSON.parse(log.metadata || "{}") as VideoMetadata;
    metadata = videoMetadata;

    // Upsert: if (sourceId, messageId) exists → update, else → insert.
    const [existing] = await db.select({ id: telegramVideosTable.id })
      .from(telegramVideosTable)
      .where(and(
        eq(telegramVideosTable.telegramSourceId, metadata.sourceId),
        eq(telegramVideosTable.telegramMessageId, metadata.telegramMessageId),
      ))
      .limit(1);

    // ── Premium is NO LONGER set at the Telegram Source level ────────────────
    // Telegram Source is just a media source. FREE/PREMIUM is determined by
    // AutoUP configs or the website catalog, NOT by the source.
    // New videos always start with isPremium=false, price=null.

    // Fields updated on BOTH insert and update (metadata that always refreshes).
    // NOTE: isPremium and price are intentionally EXCLUDED — they are managed
    // by AutoUP or the admin via the website catalog, never by the source.
    // status starts as "queued" — the video is NOT accessible until verified.
    const videoData = {
      telegramFileId: metadata.fileId,
      telegramFileUniqueId: metadata.fileUniqueId || null,
      fileName: metadata.fileName,
      title: metadata.caption || metadata.fileName || `Video ${metadata.telegramMessageId}`,
      mimeType: metadata.mimeType,
      fileSize: metadata.fileSize || null,
      duration: metadata.duration,
      width: metadata.width,
      height: metadata.height,
      thumbnailFileId: metadata.thumbnailFileId,
      thumbnailWidth: metadata.thumbnailWidth,
      thumbnailHeight: metadata.thumbnailHeight,
      caption: metadata.caption,
      telegramDate: new Date(metadata.telegramDate),
      status: "queued" as const,
      updatedAt: new Date(),
    };

    let videoId: string;

    if (existing) {
      // Update existing video — do NOT touch isPremium/price.
      await db.update(telegramVideosTable).set(videoData)
        .where(eq(telegramVideosTable.id, existing.id));
      videoId = existing.id;
      logger.info({ videoId: existing.id }, "[TELEGRAM] Video updated (duplicate protection)");
    } else {
      // Insert NEW video — isPremium=false, price=null (source no longer controls premium).
      // DB-level duplicate protection: the unique index on
      // (telegram_source_id, telegram_message_id) is the last line of defense.
      const [created] = await db.insert(telegramVideosTable).values({
        telegramSourceId: metadata.sourceId,
        telegramChatId: metadata.effectiveChatId,
        telegramMessageId: metadata.telegramMessageId,
        isPremium: false,
        price: null,
        ...videoData,
      }).onConflictDoUpdate({
        target: [telegramVideosTable.telegramSourceId, telegramVideosTable.telegramMessageId],
        set: videoData,
      }).returning();
      videoId = created.id;
      logger.info(
        { sourceId: metadata.sourceId, messageId: metadata.telegramMessageId, videoId },
        "[TELEGRAM] Video indexed (status=queued)",
      );
    }

    // ── Storage verification before marking as COMPLETED ─────────────────────
    // The video binary stays in Telegram — "storage verification" means
    // confirming the Telegram file reference is valid and the metadata is sane.
    // Only after verification does the video become accessible to users.
    const verificationPassed =
      !!metadata.fileId &&           // file_id must exist
      metadata.fileSize > 0 &&       // file size must be > 0
      !!metadata.mimeType &&          // mime type must exist
      metadata.mimeType.startsWith("video/");  // must be a video

    if (verificationPassed) {
      const [verifiedVideo] = await db.update(telegramVideosTable).set({
        status: "completed",
        updatedAt: new Date(),
      }).where(eq(telegramVideosTable.id, videoId)).returning({
        id: telegramVideosTable.id,
        status: telegramVideosTable.status,
        telegramSourceId: telegramVideosTable.telegramSourceId,
        telegramMessageId: telegramVideosTable.telegramMessageId,
      });
      if (
        !verifiedVideo ||
        verifiedVideo.status !== "completed" ||
        verifiedVideo.telegramSourceId !== metadata.sourceId ||
        verifiedVideo.telegramMessageId !== metadata.telegramMessageId
      ) {
        throw new Error("Persisted Telegram video verification failed");
      }
      logger.info({ videoId }, "[TELEGRAM] Video verified → status=completed");

      // ── Trigger AutoUP / staged processing ─────────────────────────────────
      if (isServerlessRuntime()) {
        await import("./autoup")
          .then(({ processVideoFromWebhook }) =>
            processVideoFromWebhook(videoMetadata.sourceId, videoId),
          )
          .catch((err) => {
            logger.warn(
              { err: err instanceof Error ? err.message : String(err), videoId },
              "[TELEGRAM] Serverless AutoUP webhook trigger failed (non-fatal)",
            );
          });
      } else {
        // On persistent Node processes, enqueue into the staged background queue
        // so large thumbnail/FFmpeg jobs never block the queue poller.
        import("./video-processing-queue")
          .then(({ enqueueVideo }) => {
            const jobId = enqueueVideo({
              videoId,
              sourceId: videoMetadata.sourceId,
              chatId: videoMetadata.effectiveChatId,
              messageId: videoMetadata.telegramMessageId,
              fileId: videoMetadata.fileId,
              thumbnailFileId: videoMetadata.thumbnailFileId,
              title: videoMetadata.caption || videoMetadata.fileName || `Video ${videoMetadata.telegramMessageId}`,
              fileSize: videoMetadata.fileSize || null,
              duration: videoMetadata.duration,
              mimeType: videoMetadata.mimeType,
              isPremium: false,
              price: null,
              description: null,
              creatorId: null,
            });
            logger.info({ videoId, jobId }, "[TELEGRAM] Video enqueued for staged processing");
          })
          .catch((err) => {
            logger.warn(
              { err: err instanceof Error ? err.message : String(err), videoId },
              "[TELEGRAM] Failed to enqueue staged processing — falling back to AutoUP",
            );
            import("./autoup")
              .then(({ processVideoFromWebhook }) => {
                processVideoFromWebhook(videoMetadata.sourceId, videoId).catch(() => {});
              })
              .catch(() => {});
          });
      }
    } else {
      await db.update(telegramVideosTable).set({
        status: "failed",
        updatedAt: new Date(),
      }).where(eq(telegramVideosTable.id, videoId));
      logger.warn({ videoId, fileId: metadata.fileId, fileSize: metadata.fileSize, mimeType: metadata.mimeType }, "[TELEGRAM] Video verification failed → status=failed");
    }

    // Update video count on the source.
    await db.update(telegramSourcesTable).set({
      videoCount: sql`(SELECT count(*)::int FROM telegram_videos WHERE telegram_source_id = ${metadata.sourceId})`,
      lastSyncAt: new Date(),
      updatedAt: new Date(),
    }).where(eq(telegramSourcesTable.id, metadata.sourceId));

    // Mark as completed.
    await db.update(telegramImportLogsTable).set({
      status: "completed",
      processedAt: new Date(),
    }).where(eq(telegramImportLogsTable.id, log.id));

    logger.info({ logId: log.id, sourceId: metadata.sourceId, messageId: metadata.telegramMessageId }, "[TELEGRAM] Import completed");

    // ── Send success reply to the user ───────────────────────────────────────
    if (isTelegramConfigured() && metadata.replyChatId) {
      const title = metadata.caption || metadata.fileName || `Video ${metadata.telegramMessageId}`;
      const sizeStr = metadata.fileSize > 0 ? formatBytes(metadata.fileSize) : "Unknown";
      await sendMessage(metadata.replyChatId,
        "✅ VIDEO BERHASIL DITAMBAHKAN\n\n" +
        "Video berhasil ditambahkan ke website.\n\n" +
        `Judul: ${title}\n` +
        `Ukuran: ${sizeStr}`
      ).catch(() => {});
    }
  } catch (err) {
    const errMsg = getSafeErrorMessage(err);
    logger.error(
      { ...getTelegramErrorDiagnostics(err), logId: log.id },
      "[TELEGRAM] Queue item failed",
    );

    const attempts = log.attempts + 1;

    // Keep retryable failures in "failed" so the poller can apply exponential
    // backoff; entries at MAX_ATTEMPTS are excluded from subsequent batches.
    try {
      await db.update(telegramImportLogsTable).set({
        status: "failed",
        errorMessage: errMsg,
        processedAt: new Date(),
      }).where(eq(telegramImportLogsTable.id, log.id));
    } catch (retryStateError) {
      logger.error(
        { ...getTelegramErrorDiagnostics(retryStateError), logId: log.id },
        "[TELEGRAM] Failed to persist queue retry state",
      );
    }

    // ── Send failure reply to the user (only on final failure) ────────────────
    if (attempts >= MAX_ATTEMPTS && isTelegramConfigured() && metadata?.replyChatId) {
      const safeError = sanitizeErrorMessage(errMsg);
      await sendMessage(metadata.replyChatId,
        "❌ VIDEO GAGAL DIPROSES\n\n" +
        "Video diterima oleh sistem, tetapi gagal diproses.\n\n" +
        `Error:\n${safeError}`
      ).catch(() => {});
    }
  }
}

let queueTimer: ReturnType<typeof setInterval> | null = null;

/** Start the background queue processor. Call once on module load. */
export function startQueueProcessor(): void {
  if (queueTimer) return;

  queueTimer = setInterval(async () => {
    try {
      // Pick up pending entries + retryable failed entries.
      // Filter at the DB level to avoid filling the batch with entries that
      // would be skipped (null-source rejects, permanently failed entries).
      const now = new Date();
      const entries = await db.select()
        .from(telegramImportLogsTable)
        .where(
          and(
            inArray(telegramImportLogsTable.status, ["pending", "failed"]),
            isNotNull(telegramImportLogsTable.telegramSourceId),
            sql`NOT (${telegramImportLogsTable.status} = 'failed' AND ${telegramImportLogsTable.attempts} >= ${MAX_ATTEMPTS})`,
          ),
        )
        .orderBy(telegramImportLogsTable.createdAt)
        .limit(BATCH_SIZE);

      for (const entry of entries) {
        // For failed entries, check backoff.
        if (entry.status === "failed" && entry.processedAt) {
          const backoff = getBackoffMs(entry.attempts);
          const eligibleAt = new Date(entry.processedAt.getTime() + backoff);
          if (eligibleAt > now) continue;
        }

        try {
          await processQueueItem(entry);
        } catch (err) {
          // Error already logged in processQueueItem — continue with next.
        }
      }
    } catch (err) {
      logger.error({ err }, "[TELEGRAM] Queue processor error");
    }
  }, POLL_INTERVAL_MS);

  logger.info(`[TELEGRAM] Queue processor started (interval: ${POLL_INTERVAL_MS / 1000}s)`);
}

// ── Queue stats ─────────────────────────────────────────────────────────────

export async function getQueueStats(): Promise<QueueStats> {
  const [stats] = await db.select({
    pending: sql<number>`count(*) filter (where ${telegramImportLogsTable.status} = 'pending')::int`,
    processing: sql<number>`count(*) filter (where ${telegramImportLogsTable.status} = 'processing')::int`,
    completed: sql<number>`count(*) filter (where ${telegramImportLogsTable.status} = 'completed')::int`,
    failed: sql<number>`count(*) filter (where ${telegramImportLogsTable.status} = 'failed')::int`,
    total: sql<number>`count(*)::int`,
  }).from(telegramImportLogsTable);
  return stats;
}

// ── Retry a failed import ────────────────────────────────────────────────────

export async function retryImportLog(logId: string): Promise<void> {
  await db.update(telegramImportLogsTable).set({
    status: "pending",
    errorMessage: null,
    processedAt: null,
  }).where(eq(telegramImportLogsTable.id, logId));
}

// ── Sync source (Bot API: just test connection + update status) ──────────────

/**
 * With Bot API only, "sync" means: test the connection and update the
 * source status + video count. There is no message history scanning.
 */
export async function syncSource(sourceId: string): Promise<{ connected: boolean; videoCount: number }> {
  const [source] = await db.select().from(telegramSourcesTable)
    .where(eq(telegramSourcesTable.id, sourceId)).limit(1);
  if (!source) throw new Error("Source not found");

  // Update video count.
  const [{ count: videoCount }] = await db.select({
    count: sql<number>`count(*)::int`,
  }).from(telegramVideosTable)
    .where(eq(telegramVideosTable.telegramSourceId, sourceId));

  await db.update(telegramSourcesTable).set({
    videoCount,
    lastSyncAt: new Date(),
    updatedAt: new Date(),
  }).where(eq(telegramSourcesTable.id, sourceId));

  return { connected: source.status === "CONNECTED", videoCount };
}
