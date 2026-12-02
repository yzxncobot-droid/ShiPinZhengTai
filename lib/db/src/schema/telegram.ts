import {
  pgTable, uuid, text, integer, boolean, timestamp,
  bigint, doublePrecision, pgEnum, uniqueIndex, index,
} from "drizzle-orm/pg-core";

// ── Enums ────────────────────────────────────────────────────────────────────

export const telegramSourceTypeEnum = pgEnum("telegram_source_type", ["GROUP", "CHANNEL"]);

export const telegramSourceStatusEnum = pgEnum("telegram_source_status", [
  "CONNECTED", "DISCONNECTED", "ERROR", "SYNCING", "UNKNOWN",
]);

export const telegramSyncTypeEnum = pgEnum("telegram_sync_type", [
  "initial", "incremental", "manual",
]);

export const telegramSyncStatusEnum = pgEnum("telegram_sync_status", [
  "success", "error", "in_progress",
]);

/**
 * Video processing lifecycle.
 *
 * New videos from Telegram go through a processing pipeline before they
 * are accessible to users:
 *
 *   DETECTED → QUEUED → UPLOADING → PROCESSING → COMPLETED
 *                                          ↘ FAILED (retryable)
 *
 * Only COMPLETED videos are shown in the public catalog / streamable.
 * Legacy "active" is treated as equivalent to "completed" for backward
 * compatibility with data created before the pipeline existed.
 */
export const telegramVideoStatusEnum = pgEnum("telegram_video_status", [
  "active", "error", "unavailable",           // legacy — active ≈ completed
  "detected", "queued", "uploading", "processing", "completed", "failed",
]);

/** Statuses that mean "fully processed and accessible to users". */
export const TELEGRAM_VIDEO_PUBLIC_STATUSES = ["completed", "active"] as const;

// ── telegram_sources ─────────────────────────────────────────────────────────
// Admin-registered Telegram channels/groups. Relational — no limit on count.

export const telegramSourcesTable = pgTable(
  "telegram_sources",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    name: text("name").notNull(),
    /** Telegram chat ID (e.g. -100123456789). Never hardcoded — admin-supplied. */
    chatId: text("chat_id").notNull(),
    type: telegramSourceTypeEnum("type").notNull().default("CHANNEL"),
    description: text("description"),
    enabled: boolean("enabled").notNull().default(true),
    status: telegramSourceStatusEnum("status").notNull().default("UNKNOWN"),
    lastConnectionCheck: timestamp("last_connection_check"),
    lastSyncAt: timestamp("last_sync_at"),
    videoCount: integer("video_count").notNull().default(0),
    errorMessage: text("error_message"),
    /**
     * @deprecated Premium is NO LONGER determined at the Telegram Source level.
     * Use AutoUP configs (autoup_configs.isPremium / price) to control
     * FREE/PREMIUM status. This column is kept for backward compatibility
     * with existing data but is ignored by all new logic.
     */
    isPremium: boolean("is_premium").notNull().default(false),
    /** @deprecated See isPremium above. Kept for backward compatibility. */
    defaultPrice: doublePrecision("default_price"),
    /** Highest Telegram message ID processed — used for incremental sync. */
    lastSyncedMessageId: text("last_synced_message_id"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => ({
    chatIdIdx: index("telegram_sources_chat_id_idx").on(t.chatId),
  }),
);

// ── telegram_videos ──────────────────────────────────────────────────────────
// Metadata-only records for videos found in Telegram sources.
// Video binary stays in Telegram — the website is a streaming proxy + player.

export const telegramVideosTable = pgTable(
  "telegram_videos",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    telegramSourceId: uuid("telegram_source_id").notNull().references(
      () => telegramSourcesTable.id, { onDelete: "cascade" },
    ),
    telegramChatId: text("telegram_chat_id").notNull(),
    telegramMessageId: text("telegram_message_id").notNull(),
    /** Telegram document ID — reference only; the message is re-fetched for streaming. */
    telegramFileId: text("telegram_file_id"),
    /** Stable Telegram file identifier — survives file_id expiry, used for dedup. */
    telegramFileUniqueId: text("telegram_file_unique_id"),
    fileName: text("file_name"),
    title: text("title"),
    mimeType: text("mime_type"),
    fileSize: bigint("file_size", { mode: "number" }),
    duration: integer("duration"), // seconds
    width: integer("width"),
    height: integer("height"),
    thumbnailFileId: text("thumbnail_file_id"),
    thumbnailWidth: integer("thumbnail_width"),
    thumbnailHeight: integer("thumbnail_height"),
    /** URL of the processed thumbnail (uploaded to media storage by the THUMBNAIL stage). */
    thumbnailUrl: text("thumbnail_url"),
    caption: text("caption"),
    telegramDate: timestamp("telegram_date"),
    /** Video availability: active (default), error, unavailable. */
    status: telegramVideoStatusEnum("status").notNull().default("active"),
    isPremium: boolean("is_premium").notNull().default(false),
    price: doublePrecision("price"),
    indexedAt: timestamp("indexed_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => ({
    sourceMsgUniq: uniqueIndex("telegram_videos_source_msg_uniq").on(
      t.telegramSourceId, t.telegramMessageId,
    ),
    sourceIdx: index("telegram_videos_source_idx").on(t.telegramSourceId),
    chatIdx: index("telegram_videos_chat_idx").on(t.telegramChatId),
    messageIdx: index("telegram_videos_message_idx").on(t.telegramMessageId),
    fileUniqueIdIdx: index("telegram_videos_file_unique_id_idx").on(t.telegramFileUniqueId),
  }),
);

// ── telegram_sync_logs ────────────────────────────────────────────────────────
// Audit trail for every sync operation (initial / incremental / manual).

export const telegramSyncLogsTable = pgTable(
  "telegram_sync_logs",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    telegramSourceId: uuid("telegram_source_id").notNull().references(
      () => telegramSourcesTable.id, { onDelete: "cascade" },
    ),
    syncType: telegramSyncTypeEnum("sync_type").notNull(),
    status: telegramSyncStatusEnum("status").notNull().default("in_progress"),
    newVideos: integer("new_videos").notNull().default(0),
    updatedVideos: integer("updated_videos").notNull().default(0),
    skippedVideos: integer("skipped_videos").notNull().default(0),
    errorsCount: integer("errors_count").notNull().default(0),
    errorMessage: text("error_message"),
    startedAt: timestamp("started_at").notNull().defaultNow(),
    completedAt: timestamp("completed_at"),
  },
  (t) => ({
    sourceIdx: index("telegram_sync_logs_source_idx").on(t.telegramSourceId),
  }),
);

// ── telegram_import_logs ──────────────────────────────────────────────────────
// Import queue entries — one per video received via webhook/forward.
// The queue processor picks up "pending" entries, upserts the video, and
// updates the status. Failed entries are retried with exponential backoff.

export const telegramImportStatusEnum = pgEnum("telegram_import_status", [
  "pending", "processing", "completed", "failed",
]);

export const telegramImportLogsTable = pgTable(
  "telegram_import_logs",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    telegramSourceId: uuid("telegram_source_id").references(
      () => telegramSourcesTable.id, { onDelete: "cascade" },
    ),
    telegramMessageId: text("telegram_message_id").notNull(),
    status: telegramImportStatusEnum("status").notNull().default("pending"),
    errorMessage: text("error_message"),
    /** Extracted video metadata stored as JSON — consumed by the queue processor. */
    metadata: text("metadata"),
    attempts: integer("attempts").notNull().default(0),
    processedAt: timestamp("processed_at"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => ({
    sourceIdx: index("telegram_import_logs_source_idx").on(t.telegramSourceId),
    statusIdx: index("telegram_import_logs_status_idx").on(t.status),
  }),
);

// ── telegram_integration_state ────────────────────────────────────────────────
// Persistent singleton configuration & health state for automatic Telegram
// webhook management. Stores encrypted webhook secrets so they survive server
// restarts and are never regenerated on normal boot.

export const telegramIntegrationStateTable = pgTable("telegram_integration_state", {
  id: text("id").primaryKey().default("default"),
  encryptedWebhookSecret: text("encrypted_webhook_secret"),
  webhookSecretFingerprint: text("webhook_secret_fingerprint"),
  seededEnvSecretHash: text("seeded_env_secret_hash"),
  webhookUrl: text("webhook_url"),
  botUsername: text("bot_username"),
  registeredAt: timestamp("registered_at"),
  lastVerifiedAt: timestamp("last_verified_at"),
  lastHealthCheckAt: timestamp("last_health_check_at"),
  lastErrorMessage: text("last_error_message"),
  lastErrorAt: timestamp("last_error_at"),
  disconnected: boolean("disconnected").notNull().default(false),
  updatedBy: uuid("updated_by"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

// ── telegram_webhook_updates ──────────────────────────────────────────────────
// Atomic deduplication log by Telegram update_id so retried webhook deliveries
// are never processed more than once across any update type.

export const telegramWebhookUpdatesTable = pgTable(
  "telegram_webhook_updates",
  {
    updateId: bigint("update_id", { mode: "number" }).primaryKey(),
    updateType: text("update_type").notNull(),
    chatId: text("chat_id"),
    status: text("status").notNull().default("processed"),
    processedAt: timestamp("processed_at").notNull().defaultNow(),
  },
  (t) => ({
    processedAtIdx: index("telegram_webhook_updates_processed_idx").on(t.processedAt),
  }),
);

export type TelegramSource = typeof telegramSourcesTable.$inferSelect;
export type TelegramVideo = typeof telegramVideosTable.$inferSelect;
export type TelegramSyncLog = typeof telegramSyncLogsTable.$inferSelect;
export type TelegramImportLog = typeof telegramImportLogsTable.$inferSelect;
export type TelegramIntegrationState = typeof telegramIntegrationStateTable.$inferSelect;
export type TelegramWebhookUpdate = typeof telegramWebhookUpdatesTable.$inferSelect;

