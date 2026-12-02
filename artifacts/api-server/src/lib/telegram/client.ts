/**
 * Telegram Bot API client — HTTP-based, uses ONLY TELEGRAM_BOT_TOKEN.
 *
 * No MTProto, no GramJS, no API ID / API Hash / String Session.
 * All calls go to the Bot API endpoint (default: https://api.telegram.org).
 *
 * To support files larger than 20 MB, set TELEGRAM_API_BASE to a Telegram
 * Local Bot API Server URL (e.g. http://localhost:8081). This is a drop-in
 * replacement — same bot token, no extra credentials needed — and lifts the
 * getFile limit from 20 MB to 2 GB.
 *
 * The bot token is NEVER sent to the frontend, logged, or exposed in API
 * responses. It stays server-side in process.env.
 */
import { logger } from "../logger";

const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
/**
 * Configurable API base. Defaults to the public Telegram Bot API.
 * Set TELEGRAM_API_BASE to a Local Bot API Server URL for large-file support.
 */
const TELEGRAM_API_BASE = (process.env.TELEGRAM_API_BASE || "https://api.telegram.org").replace(/\/+$/, "");
const FALLBACK_API_BASE = "https://api.telegram.org";

/**
 * Set to true when the local Bot API server is unreachable — all subsequent
 * Bot API calls fall back to api.telegram.org until the process restarts.
 * This prevents a broken local server from breaking webhook/indexing/streaming
 * that would otherwise work via the public Bot API.
 */
let usingFallback = false;

/** Returns the effective API base URL (local server or fallback). */
function getApiBase(): string {
  return usingFallback ? FALLBACK_API_BASE : TELEGRAM_API_BASE;
}

/** Returns the effective file download base URL. */
function getFileBase(): string {
  return `${getApiBase()}/file/bot${BOT_TOKEN}`;
}

export function isTelegramConfigured(): boolean {
  return !!process.env.TELEGRAM_BOT_TOKEN;
}

/**
 * Returns true when a Local Bot API Server is *configured* (TELEGRAM_API_BASE
 * is set). This only checks configuration — it does NOT prove the server is
 * actually reachable. Use checkLocalBotApiHealth() for a real connection test.
 */
export function isLocalBotApiConfigured(): boolean {
  return !!process.env.TELEGRAM_API_BASE;
}

/**
 * Performs a real connection test against the configured Local Bot API Server
 * via a lightweight getMe call. Returns true only if the server responds with a
 * valid Bot API result. Never logs the bot token.
 *
 * Do NOT use ENV existence as proof the server is active — the server may be
 * configured but down, misconfigured, or unreachable.
 */
export async function checkLocalBotApiHealth(): Promise<boolean> {
  if (!isLocalBotApiConfigured()) return false;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 2_000);
  try {
    // Direct call to the configured local server — no fallback to api.telegram.org.
    const res = await fetch(`${TELEGRAM_API_BASE}/bot${BOT_TOKEN}/getMe`, {
      signal: controller.signal,
    });
    const data = await res.json() as { ok?: boolean };
    const healthy = data.ok === true;
    usingFallback = !healthy;
    return healthy;
  } catch (err) {
    usingFallback = true;
    logger.warn(
      { err: err instanceof Error ? err.message : String(err) },
      "[TELEGRAM] Local Bot API Server health check failed",
    );
    return false;
  } finally {
    clearTimeout(timeout);
  }
}

// ── Cached health status ────────────────────────────────────────────────────
// The health check involves a network round-trip. Cache the result so sync
// callers (e.g. shouldUseMtProto) can use it without making the function async.
// Refreshed on startup and periodically by the API server.
let cachedLocalBotApiHealthy: boolean | null = null;
let refreshHealthPromise: Promise<boolean> | null = null;

/**
 * Perform a fresh health check and cache the result.
 * Call this on startup and periodically to keep the cached value current.
 */
export async function refreshLocalBotApiHealth(): Promise<boolean> {
  if (refreshHealthPromise) return refreshHealthPromise;
  refreshHealthPromise = checkLocalBotApiHealth()
    .then((healthy) => {
      cachedLocalBotApiHealthy = healthy;
      return healthy;
    })
    .finally(() => {
      refreshHealthPromise = null;
    });
  return refreshHealthPromise;
}

/**
 * Return the cached health status of the Local Bot API Server.
 * Returns null if no health check has been performed yet.
 */
export function getCachedLocalBotApiHealth(): boolean | null {
  return cachedLocalBotApiHealthy;
}

/** @deprecated Use isLocalBotApiConfigured() (config) or checkLocalBotApiHealth() (reachable). */
export function isLocalBotApiServer(): boolean {
  return isLocalBotApiConfigured();
}

/** Telegram Bot API error. */
export class TelegramBotApiError extends Error {
  errorCode: number;
  constructor(description: string, errorCode: number) {
    super(description);
    this.name = "TelegramBotApiError";
    this.errorCode = errorCode;
  }
}

/**
 * Generic Bot API call. Returns `result` on success, throws on error.
 * Never logs the bot token or request body (may contain file_id).
 */
export async function botApiCall<T = any>(
  method: string,
  params?: Record<string, any>,
  options?: { timeoutMs?: number; noFallback?: boolean },
): Promise<T> {
  if (!isTelegramConfigured()) {
    throw new Error("Telegram bot token not configured");
  }

  const base = getApiBase();
  const url = `${base}/bot${BOT_TOKEN}/${method}`;
  let res: Response;

  // Timeout — prevents indefinite hang when the local Bot API server is
  // unresponsive (e.g. AUTH_KEY_DUPLICATED causes it to stall).
  // For large-file operations (getFile on files >20 MB), the local server
  // needs to download the file from Telegram first — use a longer timeout.
  const timeoutMs = options?.timeoutMs ?? 30_000;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(params ?? {}),
      signal: controller.signal,
    });
  } catch (fetchErr: any) {
    // If the local Bot API server is unreachable, fall back to api.telegram.org.
    // But DON'T fall back on timeout (AbortError) — the local server is just
    // slow downloading a large file, and api.telegram.org can't handle files
    // >20 MB anyway. Also respect the noFallback option for callers that
    // know the file is too big for the standard API.
    const isAbort = fetchErr?.name === "AbortError";
    const shouldFallback = !options?.noFallback && !isAbort && isLocalBotApiConfigured() && !usingFallback;
    if (shouldFallback) {
      usingFallback = true;
      logger.warn("[TELEGRAM] Local Bot API Server unreachable, falling back to api.telegram.org");
      const fallbackUrl = `${FALLBACK_API_BASE}/bot${BOT_TOKEN}/${method}`;
      res = await fetch(fallbackUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(params ?? {}),
      });
    } else {
      clearTimeout(timeout);
      throw fetchErr;
    }
  }
  clearTimeout(timeout);

  const data: any = await res.json().catch(() => null);
  if (!data) {
    throw new Error(`Telegram API returned non-JSON (HTTP ${res.status})`);
  }

  if (!data.ok) {
    throw new TelegramBotApiError(
      data.description || `Telegram API error: ${data.error_code}`,
      data.error_code || res.status,
    );
  }

  return data.result as T;
}

// ── Bot info ─────────────────────────────────────────────────────────────────

interface BotInfo {
  id: number;
  username: string;
  firstName: string;
}

let cachedBotInfo: BotInfo | null = null;

export async function getBotInfo(): Promise<BotInfo | null> {
  if (cachedBotInfo) return cachedBotInfo;
  if (!isTelegramConfigured()) return null;
  try {
    const me = await botApiCall<BotInfo>("getMe");
    cachedBotInfo = me;
    logger.info({ username: me.username }, "[TELEGRAM] Bot info retrieved");
    return me;
  } catch (err) {
    logger.warn({ err: err instanceof Error ? err.message : String(err) }, "[TELEGRAM] getMe failed");
    return null;
  }
}

// ── Real Bot API test (fresh getMe, no cache) ──────────────────────────────

/**
 * Performs a FRESH getMe call — never uses the cached bot info.
 * Use this for health checks where you need to detect if the token is
 * currently valid. Returns a sanitized error string on failure.
 *
 * Updates the cache on success so subsequent getBotInfo() calls benefit.
 */
export async function testBotApi(): Promise<
  { ok: true; username: string } | { ok: false; error: string }
> {
  if (!isTelegramConfigured()) {
    return { ok: false, error: "TELEGRAM_BOT_TOKEN not configured" };
  }
  try {
    const me = await botApiCall<BotInfo>("getMe");
    cachedBotInfo = me; // refresh cache
    return { ok: true, username: me.username };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: sanitizeError(message) };
  }
}

// ── Connection test ─────────────────────────────────────────────────────────

export interface ConnectionTestResult {
  success: boolean;
  title?: string;
  type?: string;
  chatId?: string;
  errorMessage?: string;
  /** true when the bot cannot access the chat (400/403) → caller sets DISCONNECTED. */
  disconnected?: boolean;
}

/** Sanitize an error message — never expose tokens, hashes, or secrets. */
export function sanitizeError(message: string): string {
  return message
    .replace(/bot\d+:[\w-]+/gi, "***") // bot tokens
    .replace(/postgres(?:ql)?:\/\/[^\s]+/gi, "***") // database URLs
    .replace(/[A-Za-z0-9_-]{30,}/g, "***") // long secrets
    .substring(0, 500);
}

/**
 * Test whether the bot can access a given chat via Bot API `getChat`.
 * Returns the chat title and type on success, or a sanitized error message.
 */
export async function testConnection(chatId: string): Promise<ConnectionTestResult> {
  try {
    if (!isTelegramConfigured()) {
      return { success: false, errorMessage: "TELEGRAM_BOT_TOKEN not configured" };
    }

    const chat = await botApiCall<{
      id: number;
      title?: string;
      type: string;
      username?: string;
      first_name?: string;
    }>("getChat", { chat_id: chatId });

    const title = chat.title || chat.first_name || chat.username || "Unknown";
    const type = chat.type === "channel" ? "CHANNEL" : "GROUP";

    logger.info({ chatId, title, type }, "[TELEGRAM] Connection test succeeded");
    return { success: true, title, type, chatId: String(chat.id) };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const safe = sanitizeError(message);
    // 403 Forbidden / 400 Bad Request = bot can't access the chat → DISCONNECTED.
    // Other errors (network, 5xx, etc.) = unexpected → ERROR.
    const errorCode = err instanceof TelegramBotApiError ? err.errorCode : 0;
    const disconnected = errorCode === 403 || errorCode === 400;
    logger.warn({ chatId, err: safe, errorCode, disconnected }, "[TELEGRAM] Connection test failed");
    return { success: false, errorMessage: safe || "Bot does not have access to this chat", disconnected };
  }
}

// ── File download ───────────────────────────────────────────────────────────

export interface TelegramFileInfo {
  fileId: string;
  fileUniqueId: string;
  fileSize: number;
  filePath: string;
}

/**
 * Get the file path for a file_id via Bot API `getFile`.
 *
 * With the standard Bot API (api.telegram.org): 20 MB limit (Telegram-imposed).
 * With a Local Bot API Server (TELEGRAM_API_BASE set): up to 2 GB.
 * The limit is determined by Telegram/infrastructure, not by this code.
 */
export async function getFileInfo(fileId: string): Promise<TelegramFileInfo> {
  // For large files, the local Bot API server downloads the entire file from
  // Telegram before returning the file_path. This can take a while for files
  // >20 MB. Use a generous timeout (120 s) and disable fallback to
  // api.telegram.org (which can't handle files >20 MB anyway).
  const GETFILE_TIMEOUT_MS = 120_000;

  const result = await botApiCall<{
    file_id: string;
    file_unique_id: string;
    file_size: number;
    file_path: string;
  }>("getFile", { file_id: fileId }, { timeoutMs: GETFILE_TIMEOUT_MS, noFallback: true });

  return {
    fileId: result.file_id,
    fileUniqueId: result.file_unique_id,
    fileSize: result.file_size,
    filePath: result.file_path,
  };
}

/** Construct the download URL for a file_path returned by getFile. */
export function getFileUrl(filePath: string): string {
  return `${getFileBase()}/${filePath}`;
}

// ── Webhook management ──────────────────────────────────────────────────────

export interface WebhookInfo {
  url: string;
  pendingUpdateCount: number;
  lastErrorDate?: number;
  lastErrorMessage?: string;
  maxConnections?: number;
  allowedUpdates?: string[];
  hasCustomCertificate?: boolean;
}

export async function setWebhook(url: string, secretToken?: string): Promise<boolean> {
  return botApiCall<boolean>("setWebhook", {
    url,
    ...(secretToken ? { secret_token: secretToken } : {}),
    allowed_updates: [
      "message",
      "channel_post",
      "edited_message",
      "edited_channel_post",
      "callback_query",
    ],
  });
}

export async function getWebhookInfo(): Promise<WebhookInfo> {
  const raw = await botApiCall<Record<string, any>>("getWebhookInfo");
  // Telegram returns snake_case — map to our camelCase interface.
  return {
    url: raw.url ?? "",
    pendingUpdateCount: raw.pending_update_count ?? 0,
    lastErrorDate: raw.last_error_date,
    lastErrorMessage: raw.last_error_message,
    maxConnections: raw.max_connections,
    allowedUpdates: raw.allowed_updates,
    hasCustomCertificate: raw.has_custom_certificate,
  };
}

export async function deleteWebhook(dropPendingUpdates = true): Promise<boolean> {
  return botApiCall<boolean>("deleteWebhook", { drop_pending_updates: dropPendingUpdates });
}

export async function getUpdates(params?: {
  offset?: number;
  limit?: number;
  timeout?: number;
  allowedUpdates?: string[];
}): Promise<any[]> {
  const timeoutSec = params?.timeout ?? 25;
  return botApiCall<any[]>(
    "getUpdates",
    {
      ...(params?.offset !== undefined ? { offset: params.offset } : {}),
      limit: params?.limit ?? 50,
      timeout: timeoutSec,
      allowed_updates: params?.allowedUpdates ?? [
        "message",
        "channel_post",
        "edited_message",
        "edited_channel_post",
        "callback_query",
      ],
    },
    { timeoutMs: (timeoutSec + 10) * 1000 },
  );
}

// ── Send & interactive Bot API helpers ──────────────────────────────────────

/**
 * Send a text message to a chat. Never logs the bot token.
 */
export async function sendMessage(
  chatId: string | number,
  text: string,
  params?: Record<string, any>,
): Promise<boolean> {
  try {
    await botApiCall("sendMessage", {
      chat_id: chatId,
      text,
      ...params,
    });
    return true;
  } catch (err) {
    logger.warn(
      { err: sanitizeError(err instanceof Error ? err.message : String(err)), chatId },
      "[TELEGRAM] sendMessage failed",
    );
    return false;
  }
}

export async function editMessageText(
  chatId: string | number,
  messageId: number,
  text: string,
  params?: Record<string, any>,
): Promise<boolean> {
  try {
    await botApiCall("editMessageText", {
      chat_id: chatId,
      message_id: messageId,
      text,
      ...params,
    });
    return true;
  } catch (err) {
    logger.warn(
      { err: sanitizeError(err instanceof Error ? err.message : String(err)), chatId, messageId },
      "[TELEGRAM] editMessageText failed",
    );
    return false;
  }
}

export async function answerCallbackQuery(
  callbackQueryId: string,
  options?: { text?: string; showAlert?: boolean },
): Promise<boolean> {
  try {
    await botApiCall("answerCallbackQuery", {
      callback_query_id: callbackQueryId,
      ...(options?.text ? { text: options.text } : {}),
      ...(options?.showAlert !== undefined ? { show_alert: options.showAlert } : {}),
    });
    return true;
  } catch (err) {
    logger.warn(
      { err: sanitizeError(err instanceof Error ? err.message : String(err)) },
      "[TELEGRAM] answerCallbackQuery failed",
    );
    return false;
  }
}

export async function setMyCommands(
  commands: Array<{ command: string; description: string }>,
): Promise<boolean> {
  try {
    return await botApiCall<boolean>("setMyCommands", { commands });
  } catch (err) {
    logger.warn(
      { err: sanitizeError(err instanceof Error ? err.message : String(err)) },
      "[TELEGRAM] setMyCommands failed",
    );
    return false;
  }
}

// ── Message forwarding (for file_id refresh) ────────────────────────────────

/**
 * Forward a message to the bot's own chat to get a fresh file_id.
 * Returns the new file_id from the forwarded message.
 *
 * The caller is responsible for updating the correct database record
 * (by video ID), NOT by chat ID alone — refreshing one video's file_id
 * must not affect other videos from the same chat.
 */
export async function refreshFileId(
  fromChatId: string,
  messageId: string,
): Promise<string | null> {
  try {
    const botInfo = await getBotInfo();
    if (!botInfo) return null;

    const forwarded = await botApiCall<{
      message_id: number;
      video?: { file_id: string };
      animation?: { file_id: string };
      document?: { file_id: string };
    }>("forwardMessage", {
      chat_id: botInfo.id,
      from_chat_id: fromChatId,
      message_id: Number(messageId),
    });

    const fileId = forwarded.video?.file_id || forwarded.animation?.file_id || forwarded.document?.file_id;
    return fileId ?? null;
  } catch (err) {
    logger.warn(
      { err: err instanceof Error ? err.message : String(err), fromChatId, messageId },
      "[TELEGRAM] refreshFileId failed",
    );
    return null;
  }
}
