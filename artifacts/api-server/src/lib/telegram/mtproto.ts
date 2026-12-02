/**
 * MTProto client for Telegram file streaming (all sizes, especially > 20 MB).
 *
 * Uses GramJS (`telegram` npm package) with BOT authentication — no phone
 * number, no 2FA, no manual session string. The session is automatically
 * created, encrypted at rest, persisted server-side, and recovered on restart.
 *
 * Implements official Telegram `upload.getFile` rules (core.telegram.org/api/files):
 *   - InputDocumentFileLocation (id, accessHash, fileReference, thumbSize="")
 *   - Strict 1 MB boundary + divisor alignment (512 KB default chunks)
 *   - FILE_MIGRATE_X DC switching + persistence on cached document
 *   - FILE_REFERENCE_EXPIRED / FILE_REFERENCE_INVALID / FILE_ID_INVALID message
 *     re-fetch & seamless resume from exact byte offset
 *   - CDN Redirect (upload.FileCdnRedirect -> GetCdnFile / ReuploadCdnFile + AES-CTR)
 *   - FLOOD_WAIT_X, OFFSET_INVALID, LIMIT_INVALID, AUTH_KEY_UNREGISTERED handling
 */
import { TelegramClient, Api } from "telegram";
import { StringSession } from "telegram/sessions/index.js";
import bigInt from "big-integer";
import crypto, { randomUUID } from "node:crypto";
import nodeFs from "node:fs";
import nodePath from "node:path";
import { logger } from "../logger";
import { db } from "@workspace/db";
import { appSecretsTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import { encryptCredential, decryptCredential } from "./webhook-crypto";
import { isServerlessRuntime, type FileReferenceRecoveryStatus } from "./stream-diagnostics";

// ── Configuration ───────────────────────────────────────────────────────────

const SESSION_DIR = process.env.TELEGRAM_SESSION_DIR || "/data";
// Cloud Run / Replit Autoscale / concurrent serverless instances can run multiple replicas at once.
// Telegram rejects concurrent use of the same MTProto auth key with AUTH_KEY_DUPLICATED,
// so each published/serverless process uses an isolated in-memory session unless
// TELEGRAM_PERSIST_SESSION="1" is explicitly configured.
const IS_PUBLISHED_DEPLOYMENT =
  (process.env.REPLIT_DEPLOYMENT === "1" ||
    isServerlessRuntime() ||
    (process.env.NODE_ENV === "production" && Boolean(process.env.K_SERVICE))) &&
  process.env.TELEGRAM_PERSIST_SESSION !== "1";
const SESSION_SCOPE = process.env.TELEGRAM_SESSION_SCOPE ||
  (IS_PUBLISHED_DEPLOYMENT ? `production-${randomUUID()}` : process.env.NODE_ENV === "production" ? "production" : "development");
const SESSION_FILE = nodePath.join(SESSION_DIR, `telegram-session-${SESSION_SCOPE}.json`);

/** Key used to store the MTProto session in the app_secrets table (Neon). */
const SESSION_DB_KEY = `telegram_mtproto_session_${SESSION_SCOPE}`;

/** Telegram upload.getFile rules (https://core.telegram.org/api/files). */
export const TELEGRAM_MIN_CHUNK_ALIGNMENT = 4096; // 4 KB
export const TELEGRAM_MAX_CHUNK_SIZE = 1048576;   // 1 MB
/** MTProto chunk size — 512 KB (divides 1 MB evenly, max reliable upload.GetFile chunk). */
export const CHUNK_SIZE = 524288;

/** Bot API getFile limit — files above this MUST use MTProto or Local Bot API. */
export const BOT_API_THRESHOLD = 20 * 1024 * 1024;

function getCredentials(): { apiId: number; apiHash: string; botToken: string } {
  const apiId = parseInt(process.env.TELEGRAM_API_ID || "", 10);
  const apiHash = process.env.TELEGRAM_API_HASH || "";
  const botToken = process.env.TELEGRAM_BOT_TOKEN || "";
  return { apiId, apiHash, botToken };
}

/** True when all three MTProto credentials are present and valid. */
export function isMtProtoConfigured(): boolean {
  const { apiId, apiHash, botToken } = getCredentials();
  return !Number.isNaN(apiId) && apiId > 0 && !!apiHash && !!botToken;
}

// ── Chunk Alignment & Range Mapping Helpers ─────────────────────────────────

/**
 * Validate upload.getFile offset & limit according to official Telegram rules:
 * - offset >= 0 integer
 * - limit > 0 and <= 1 MB (1048576)
 * - Normal mode (precise=false): 1 MB % limit === 0 and offset % limit === 0
 * - Precise mode (precise=true): limit % 4096 === 0 and offset % 4096 === 0
 * - Request does not cross a 1 MB boundary
 */
export function validateTelegramChunkParams(offset: number, limit: number, precise = false): void {
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw Object.assign(new Error(`OFFSET_INVALID: invalid offset ${offset}`), { errorMessage: "OFFSET_INVALID" });
  }
  if (!Number.isSafeInteger(limit) || limit <= 0 || limit > TELEGRAM_MAX_CHUNK_SIZE) {
    throw Object.assign(new Error(`LIMIT_INVALID: invalid limit ${limit}`), { errorMessage: "LIMIT_INVALID" });
  }
  if (precise) {
    if (limit % TELEGRAM_MIN_CHUNK_ALIGNMENT !== 0) {
      throw Object.assign(new Error(`LIMIT_INVALID: precise limit ${limit} not 4KB aligned`), { errorMessage: "LIMIT_INVALID" });
    }
    if (offset % TELEGRAM_MIN_CHUNK_ALIGNMENT !== 0) {
      throw Object.assign(new Error(`OFFSET_INVALID: precise offset ${offset} not 4KB aligned`), { errorMessage: "OFFSET_INVALID" });
    }
  } else {
    if (TELEGRAM_MAX_CHUNK_SIZE % limit !== 0) {
      throw Object.assign(new Error(`LIMIT_INVALID: limit ${limit} does not divide 1 MB`), { errorMessage: "LIMIT_INVALID" });
    }
    if (offset % limit !== 0) {
      throw Object.assign(
        new Error(`OFFSET_INVALID: offset ${offset} is not aligned to limit ${limit}`),
        { errorMessage: "OFFSET_INVALID" },
      );
    }
  }
  const startBlock = Math.floor(offset / TELEGRAM_MAX_CHUNK_SIZE);
  const endBlock = Math.floor((offset + limit - 1) / TELEGRAM_MAX_CHUNK_SIZE);
  if (startBlock !== endBlock) {
    throw Object.assign(
      new Error(`LIMIT_INVALID: chunk (${offset}+${limit}) crosses 1 MB boundary`),
      { errorMessage: "LIMIT_INVALID" },
    );
  }
}

export interface AlignedChunkPlan {
  alignedStart: number;
  prefixBytes: number;
  bytesToDownload: number;
  totalChunks: number;
  chunkSize: number;
}

/**
 * Map an arbitrary browser byte range [startByte, endByte] (inclusive) onto
 * Telegram-aligned MTProto chunk boundaries.
 */
export function mapByteRangeToAlignedChunks(
  startByte: number,
  endByte: number,
  fileSize: number,
  chunkSize = CHUNK_SIZE,
): AlignedChunkPlan {
  if (
    !Number.isSafeInteger(startByte) ||
    !Number.isSafeInteger(endByte) ||
    !Number.isSafeInteger(fileSize) ||
    startByte < 0 ||
    endByte < startByte ||
    endByte >= fileSize
  ) {
    throw new Error(`Invalid byte range: start=${startByte}, end=${endByte}, fileSize=${fileSize}`);
  }
  if (chunkSize <= 0 || TELEGRAM_MAX_CHUNK_SIZE % chunkSize !== 0) {
    throw Object.assign(new Error(`LIMIT_INVALID: invalid chunkSize ${chunkSize}`), { errorMessage: "LIMIT_INVALID" });
  }

  const alignedStart = Math.floor(startByte / chunkSize) * chunkSize;
  const prefixBytes = startByte - alignedStart;
  const bytesToDownload = endByte - startByte + 1;
  const totalChunks = Math.ceil((prefixBytes + bytesToDownload) / chunkSize);

  return {
    alignedStart,
    prefixBytes,
    bytesToDownload,
    totalChunks,
    chunkSize,
  };
}

// ── Singleton state ─────────────────────────────────────────────────────────

let client: TelegramClient | null = null;
let connectionState: "disconnected" | "connecting" | "connected" | "error" | "skipped" = "disconnected";
let connectionError: string | null = null;
let initPromise: Promise<void> | null = null;
let reconnectPromise: Promise<TelegramClient> | null = null;
let retryTimer: ReturnType<typeof setTimeout> | null = null;

// ── Session management ──────────────────────────────────────────────────────

let sessionPersistedInStorage = false;

function decodeStoredSession(raw: string): { session: string; wasEncrypted: boolean } {
  if (raw.startsWith("enc:v1:")) {
    return { session: decryptCredential(raw), wasEncrypted: true };
  }
  return { session: raw, wasEncrypted: false };
}

async function loadSession(): Promise<StringSession> {
  if (IS_PUBLISHED_DEPLOYMENT) {
    sessionPersistedInStorage = false;
    logger.info("[TELEGRAM] MTProto: creating an isolated session for this deployment process");
    return new StringSession("");
  }

  // 1. Primary: load from Neon PostgreSQL (app_secrets table)
  try {
    const [row] = await db
      .select({ value: appSecretsTable.value })
      .from(appSecretsTable)
      .where(eq(appSecretsTable.key, SESSION_DB_KEY))
      .limit(1);
    if (row?.value && row.value.length > 0) {
      const decoded = decodeStoredSession(row.value);
      sessionPersistedInStorage = true;
      logger.info(
        { encrypted: decoded.wasEncrypted },
        "[TELEGRAM] MTProto: session loaded from Neon PostgreSQL",
      );
      return new StringSession(decoded.session);
    }
  } catch (err: any) {
    logger.warn(
      { code: typeof err?.code === "string" ? err.code : undefined },
      "[TELEGRAM] MTProto: DB session load failed — trying file fallback",
    );
  }

  // 2. Migration fallback: load from file if it exists
  try {
    const data = await nodeFs.promises.readFile(SESSION_FILE, "utf-8");
    const parsed = JSON.parse(data);
    if (parsed.session && typeof parsed.session === "string") {
      const decoded = decodeStoredSession(parsed.session);
      sessionPersistedInStorage = true;
      logger.info("[TELEGRAM] MTProto: session loaded from file — will migrate to Neon");
      return new StringSession(decoded.session);
    }
  } catch (err: any) {
    if (err?.code !== "ENOENT") {
      logger.warn({ err: sanitizeError(err.message || "") }, "[TELEGRAM] MTProto: session file read error — will re-authenticate");
    }
  }

  return new StringSession("");
}

async function saveSession(sessionString: string): Promise<void> {
  if (IS_PUBLISHED_DEPLOYMENT) {
    logger.info("[TELEGRAM] MTProto: isolated deployment session retained in this process only");
    return;
  }

  if (!sessionString) {
    logger.error("[TELEGRAM] MTProto session serialization returned an empty value; session was not persisted");
    return;
  }

  const encryptedValue = encryptCredential(sessionString);

  // 1. Primary: save encrypted payload to Neon PostgreSQL (upsert)
  try {
    await db
      .insert(appSecretsTable)
      .values({ key: SESSION_DB_KEY, value: encryptedValue })
      .onConflictDoUpdate({
        target: appSecretsTable.key,
        set: { value: encryptedValue, updatedAt: new Date() },
      });
    sessionPersistedInStorage = true;
    logger.info("[TELEGRAM] MTProto: encrypted session saved to Neon PostgreSQL");
  } catch (err: any) {
    logger.warn(
      { code: typeof err?.code === "string" ? err.code : undefined },
      "[TELEGRAM] MTProto: DB session save failed — trying file fallback",
    );
  }

  // 2. Backup: also write encrypted session to file (best-effort)
  try {
    await nodeFs.promises.mkdir(SESSION_DIR, { recursive: true });
    await nodeFs.promises.writeFile(
      SESSION_FILE,
      JSON.stringify({ session: encryptedValue, encrypted: true, savedAt: new Date().toISOString() }),
      { mode: 0o600 },
    );
  } catch {
    // File save is best-effort — Neon is the primary store.
  }
}

async function clearPersistedSession(): Promise<void> {
  sessionPersistedInStorage = false;
  if (IS_PUBLISHED_DEPLOYMENT) return;
  try {
    await db.delete(appSecretsTable).where(eq(appSecretsTable.key, SESSION_DB_KEY));
  } catch { /* ignore */ }
  try {
    await nodeFs.promises.unlink(SESSION_FILE);
  } catch { /* ignore */ }
}

// ── Initialization ───────────────────────────────────────────────────────────

/**
 * Parse the flood-wait duration (in seconds) from a Telegram error or message.
 * Returns null if the error is not a flood-wait error.
 */
export function parseFloodWait(errOrMsg: unknown): number | null {
  if (errOrMsg && typeof errOrMsg === "object") {
    const candidateSeconds = (errOrMsg as { seconds?: unknown }).seconds;
    if (typeof candidateSeconds === "number" && Number.isFinite(candidateSeconds) && candidateSeconds >= 0) {
      return candidateSeconds;
    }
  }
  const msg = errOrMsg instanceof Error ? errOrMsg.message : String(errOrMsg ?? "");
  const match =
    msg.match(/A wait of (\d+) seconds is required/i) ||
    msg.match(/FLOOD_WAIT_(\d+)/i);
  if (match) return parseInt(match[1], 10);
  return null;
}

let forceEphemeralSession = false;

export async function initMtProto(): Promise<void> {
  if (isMtProtoReady()) return;
  if (initPromise) return initPromise;
  initPromise = doInit(false)
    .finally(() => {
      if (!isMtProtoReady()) {
        initPromise = null;
      }
    });
  return initPromise;
}

async function destroyClientSafely(target: TelegramClient | null): Promise<void> {
  if (!target) return;
  try {
    await target.destroy();
  } catch {
    try {
      await target.disconnect();
    } catch {
      // Ignore cleanup errors
    }
  }
}

async function doInit(forceFreshSession: boolean): Promise<void> {
  if (!isMtProtoConfigured()) {
    const { apiId, apiHash, botToken } = getCredentials();
    const missing: string[] = [];
    if (Number.isNaN(apiId) || apiId <= 0) missing.push("TELEGRAM_API_ID");
    if (!apiHash) missing.push("TELEGRAM_API_HASH");
    if (!botToken) missing.push("TELEGRAM_BOT_TOKEN");
    logger.info(
      `[TELEGRAM] MTProto: not configured (${missing.join(", ")} missing). Large-file streaming (>20 MB) requires TELEGRAM_BOT_TOKEN + TELEGRAM_API_ID + TELEGRAM_API_HASH.`,
    );
    return;
  }

  const { apiId, apiHash, botToken } = getCredentials();

  connectionState = "connecting";
  logger.info({ forceFreshSession, ephemeral: forceEphemeralSession }, "[TELEGRAM] MTProto: initializing...");

  let candidateClient: TelegramClient | null = null;
  try {
    const session = (forceFreshSession || forceEphemeralSession)
      ? new StringSession("")
      : await loadSession();

    candidateClient = new TelegramClient(session, apiId, apiHash, {
      connectionRetries: 5,
      retryDelay: 2000,
      autoReconnect: true,
      timeout: 30000,
    });
    client = candidateClient;

    await candidateClient.connect();

    let authorized = false;
    try {
      authorized = await candidateClient.isUserAuthorized();
    } catch {
      authorized = false;
    }

    if (!authorized) {
      logger.info("[TELEGRAM] MTProto: session not authorized, authenticating as bot...");
      await candidateClient.signInBot({ apiId, apiHash }, { botAuthToken: botToken });
      const sessionString = (candidateClient.session as any).save() as string;
      if (!forceEphemeralSession) {
        await saveSession(sessionString);
      }
      logger.info("[TELEGRAM] MTProto: bot authenticated, session saved automatically");
    } else {
      const sessionString = (candidateClient.session as any).save() as string;
      if (!forceEphemeralSession) {
        await saveSession(sessionString);
      }
      logger.info("[TELEGRAM] MTProto: existing session is valid");
    }

    const me = await candidateClient.getMe();
    connectionState = "connected";
    connectionError = null;
    logger.info(
      { botId: (me as any)?.id, username: (me as any)?.username },
      "[TELEGRAM] MTProto: connected",
    );
  } catch (err: any) {
    const rawErrMsg = String(err?.errorMessage || err?.message || err);
    connectionState = "error";
    connectionError = sanitizeError(rawErrMsg);
    logger.error(
      { err: connectionError, forceFreshSession },
      "[TELEGRAM] MTProto: initialization failed",
    );

    if (/AUTH_KEY_DUPLICATED|AUTH_KEY_UNREGISTERED/i.test(rawErrMsg)) {
      logger.warn(
        { err: connectionError, forceFreshSession },
        "[TELEGRAM] MTProto: invalid/duplicated auth key detected — clearing stale session and recovering",
      );
      await destroyClientSafely(candidateClient);
      if (client === candidateClient) client = null;
      await clearPersistedSession().catch(() => {});

      if (!forceFreshSession) {
        if (/AUTH_KEY_DUPLICATED/i.test(rawErrMsg)) {
          // Another process/replica may be racing on the shared persisted session;
          // isolate this process's session in memory so playback succeeds reliably.
          forceEphemeralSession = true;
        }
        await doInit(true);
        return;
      }
      throw err;
    }

    const waitSeconds = parseFloodWait(err);
    if (waitSeconds !== null && !isServerlessRuntime()) {
      const waitMs = (waitSeconds + 5) * 1000;
      logger.info(
        `[TELEGRAM] MTProto: Telegram requires ${waitSeconds}s wait before retry. Scheduling retry in ${waitSeconds}s...`,
      );
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = setTimeout(async () => {
        retryTimer = null;
        initPromise = null;
        try {
          await initMtProto();
        } catch {
          // Error already logged inside doInit
        }
      }, waitMs);
      retryTimer.unref?.();
    }

    throw err;
  }
}

// ── Health & status ─────────────────────────────────────────────────────────

export function markMtProtoSkipped(): void {
  connectionState = "skipped";
  connectionError = null;
}

export function isMtProtoReady(): boolean {
  return connectionState === "connected" && client !== null && client.connected !== false;
}

export interface MtProtoHealth {
  enabled: boolean;
  connected: boolean;
  authenticated: boolean;
  sessionManagedAutomatically: boolean;
  authType: string;
  apiIdConfigured: boolean;
  apiHashConfigured: boolean;
  encryptedSessionStorage: boolean;
  sessionPersisted: boolean;
  isolatedAutoscaleSession: boolean;
  state: "disconnected" | "connecting" | "connected" | "error" | "skipped";
  error: string | null;
}

export function getMtProtoStatus(): MtProtoHealth {
  const creds = getCredentials();
  const liveConnected = connectionState === "connected" && client !== null && client.connected !== false;
  return {
    enabled: isMtProtoConfigured(),
    connected: liveConnected,
    authenticated: liveConnected,
    sessionManagedAutomatically: true,
    authType: "bot",
    apiIdConfigured: !Number.isNaN(creds.apiId) && creds.apiId > 0,
    apiHashConfigured: Boolean(creds.apiHash),
    encryptedSessionStorage: true,
    sessionPersisted: sessionPersistedInStorage,
    isolatedAutoscaleSession: IS_PUBLISHED_DEPLOYMENT,
    state: connectionState,
    error: connectionError,
  };
}

export async function testMtProtoConnection(): Promise<{
  ok: boolean;
  latencyMs: number;
  botUsername: string | null;
  status: MtProtoHealth;
  error?: string;
}> {
  const startedAt = Date.now();
  if (!isMtProtoConfigured()) {
    return {
      ok: false,
      latencyMs: Date.now() - startedAt,
      botUsername: null,
      status: getMtProtoStatus(),
      error: "TELEGRAM_API_ID, TELEGRAM_API_HASH, or TELEGRAM_BOT_TOKEN not configured",
    };
  }

  try {
    const readyClient = await ensureMtProtoReady();
    const me = await readyClient.getMe();
    connectionState = "connected";
    connectionError = null;
    return {
      ok: true,
      latencyMs: Date.now() - startedAt,
      botUsername: (me as any)?.username || null,
      status: getMtProtoStatus(),
    };
  } catch (err: any) {
    const safeErr = sanitizeError(err?.message || String(err));
    connectionError = safeErr;
    if (!client || client.connected === false) {
      connectionState = "error";
    }
    return {
      ok: false,
      latencyMs: Date.now() - startedAt,
      botUsername: null,
      status: getMtProtoStatus(),
      error: safeErr,
    };
  }
}

export async function reconnectMtProto(): Promise<MtProtoHealth> {
  resolvedDocCache.clear();
  resolvedPeerCache.clear();
  await shutdownMtProto();
  connectionError = null;
  if (isMtProtoConfigured()) {
    await initMtProto();
  }
  return getMtProtoStatus();
}

// ── File streaming ──────────────────────────────────────────────────────────

export interface MtProtoStreamStats {
  dcId: number | null;
  retryCount: number;
  downloadedBytes: number;
  fileReferenceRecoveryStatus: FileReferenceRecoveryStatus;
  lastMtprotoErrorType: string | null;
}

export interface MtProtoStreamResult {
  /** Async generator yielding Buffer chunks for the requested byte range. */
  chunks: AsyncGenerator<Buffer>;
  /** Total file size in bytes (from the Telegram document). */
  fileSize: number;
  /** Document MIME type from Telegram. */
  mimeType: string;
  /** Numeric Telegram document ID (for diagnostics). */
  documentId: string | null;
  /** Initial Data Center ID. */
  dcId: number | null;
  /** Snapshot transfer diagnostics after / during consumption. */
  getStats: () => MtProtoStreamStats;
}

async function resetExportedDcSender(readyClient: TelegramClient, dcId?: number): Promise<void> {
  if (!dcId) return;
  try {
    const anyClient = readyClient as any;
    anyClient._exportedSenderPromises?.delete?.(dcId);
    if (typeof anyClient._cleanupExportedSender === "function") {
      await anyClient._cleanupExportedSender(dcId).catch(() => {});
    }
  } catch {
    // Best-effort cleanup of stale DC sender
  }
}

async function invalidateClientSession(targetClient: TelegramClient | null, duplicatedAuth = false): Promise<void> {
  connectionState = "error";
  initPromise = null;
  resolvedPeerCache.clear();
  if (duplicatedAuth) {
    forceEphemeralSession = true;
  }
  if (client === targetClient) {
    client = null;
  }
  await destroyClientSafely(targetClient);
  await clearPersistedSession().catch(() => {});
}

/**
 * Ensure MTProto client is connected and ready using single-flight locking
 * so concurrent video requests never race on connect/signInBot.
 */
async function ensureMtProtoReady(): Promise<TelegramClient> {
  if (isMtProtoReady() && client) {
    return client;
  }
  if (reconnectPromise) {
    return reconnectPromise;
  }
  reconnectPromise = (async () => {
    try {
      if (isMtProtoReady() && client) {
        return client;
      }
      if (connectionState === "connecting" && initPromise) {
        await initPromise.catch(() => {});
        if (isMtProtoReady() && client) {
          return client;
        }
      }
      if (client && client.connected === false && connectionState !== "error") {
        try {
          logger.info("[TELEGRAM] MTProto socket disconnected — attempting reconnect...");
          await client.connect();
          if (client.connected !== false) {
            connectionState = "connected";
            connectionError = null;
            return client;
          }
        } catch (reconnectErr: any) {
          const msg = String(reconnectErr?.errorMessage || reconnectErr?.message || "");
          if (/AUTH_KEY_DUPLICATED|AUTH_KEY_UNREGISTERED/i.test(msg)) {
            await invalidateClientSession(client, /AUTH_KEY_DUPLICATED/i.test(msg));
          } else {
            initPromise = null;
          }
        }
      }
      if (isMtProtoConfigured()) {
        logger.info("[TELEGRAM] MTProto client requested on-demand — initializing/connecting...");
        if (connectionState !== "connecting") {
          initPromise = null;
        }
        await initMtProto();
        if (isMtProtoReady() && client) {
          return client;
        }
      }
      throw new Error(`MTProto client not ready (state: ${connectionState}${connectionError ? `: ${connectionError}` : ""})`);
    } finally {
      reconnectPromise = null;
    }
  })();

  return reconnectPromise;
}

export async function getMtProtoFileStream(
  chatId: string,
  messageId: string,
  startByte: number,
  endByte: number | null,
): Promise<MtProtoStreamResult> {
  const readyClient = await ensureMtProtoReady();
  return doMtProtoDownload(readyClient, chatId, messageId, startByte, endByte, 0);
}

export interface MtProtoFileInfo {
  documentId: string | null;
  dcId: number | null;
  fileSize: number;
  mimeType: string;
  fileName: string | null;
  duration: number | null;
  width: number | null;
  height: number | null;
}

function extractDocumentAttributes(doc: any): {
  duration: number | null;
  width: number | null;
  height: number | null;
  fileName: string | null;
} {
  let duration: number | null = null;
  let width: number | null = null;
  let height: number | null = null;
  let fileName: string | null = null;

  for (const attr of doc?.attributes || []) {
    if (attr instanceof Api.DocumentAttributeVideo || (attr?.w != null && attr?.h != null)) {
      duration = Number(attr.duration) || duration;
      width = Number(attr.w) || width;
      height = Number(attr.h) || height;
    }
    if (attr instanceof Api.DocumentAttributeFilename || typeof attr?.fileName === "string") {
      fileName = attr.fileName || fileName;
    }
  }
  return { duration, width, height, fileName };
}

/**
 * Fetch a message via MTProto and extract rich document metadata.
 */
export async function getMtProtoFileInfo(
  chatId: string,
  messageId: string,
  forceRefresh = false,
): Promise<MtProtoFileInfo> {
  const readyClient = await ensureMtProtoReady();
  const doc = await getCachedDocument(readyClient, chatId, messageId, forceRefresh);
  const attrs = extractDocumentAttributes(doc);
  return {
    documentId: doc?.id != null ? String(doc.id) : null,
    dcId: typeof doc?.dcId === "number" ? doc.dcId : null,
    fileSize: Number(doc.size),
    mimeType: (doc.mimeType as string) || "video/mp4",
    ...attrs,
  };
}

// ── Internal helpers ────────────────────────────────────────────────────────

const resolvedPeerCache = new Map<string, any>();

async function resolvePeer(client: TelegramClient, chatId: string): Promise<any> {
  const cleanStr = chatId.trim();
  const cachedPeer = resolvedPeerCache.get(cleanStr);
  if (cachedPeer) return cachedPeer;

  const chatIdNum = parseInt(cleanStr, 10);

  if (Number.isNaN(chatIdNum)) {
    throw new Error(`Invalid chat ID: ${chatId}`);
  }

  let resolved: any = null;

  // 1. Try passing the numeric ID directly to GramJS if available in session/cache.
  try {
    resolved = await client.getInputEntity(chatIdNum);
  } catch (err) {
    logger.info({ chatId, err: err instanceof Error ? err.message : String(err) }, "[TELEGRAM MTProto] Standard entity resolution failed, attempting fallback resolution");
  }

  // 2. Channels / supergroups (-100 prefix)
  if (!resolved && cleanStr.startsWith("-100")) {
    const rawChannelId = cleanStr.slice(4);
    const channelBigInt = bigInt(rawChannelId);

    try {
      const channelResult = await client.invoke(new Api.channels.GetChannels({
        id: [new Api.InputChannel({ channelId: channelBigInt, accessHash: bigInt.zero })],
      }));
      const chat = (channelResult as any)?.chats?.[0];
      if (chat) {
        resolved = new Api.InputPeerChannel({
          channelId: chat.id,
          accessHash: chat.accessHash,
        });
      }
    } catch (chanErr) {
      logger.warn({ chatId, err: chanErr instanceof Error ? chanErr.message : String(chanErr) }, "[TELEGRAM MTProto] channels.GetChannels failed");
    }

    if (!resolved) {
      try {
        await client.getDialogs({ limit: 50 });
        resolved = await client.getInputEntity(chatIdNum);
      } catch {
        // Continue to fallback
      }
    }

    if (!resolved) {
      resolved = new Api.InputPeerChannel({
        channelId: channelBigInt,
        accessHash: bigInt.zero,
      });
    }
  } else if (!resolved && chatIdNum < 0) {
    // 3. Basic groups (negative ID without -100 prefix)
    resolved = new Api.InputPeerChat({ chatId: bigInt(Math.abs(chatIdNum)) });
  } else if (!resolved) {
    resolved = chatIdNum;
  }

  if (resolved) {
    resolvedPeerCache.set(cleanStr, resolved);
  }
  return resolved;
}

async function fetchMessage(
  client: TelegramClient,
  chatId: string,
  messageId: string,
): Promise<any> {
  const msgIdNum = parseInt(messageId, 10);

  if (Number.isNaN(msgIdNum)) {
    throw new Error(`Invalid message ID: ${messageId}`);
  }

  const peer = await resolvePeer(client, chatId);
  let messages: any[];
  try {
    messages = await client.getMessages(peer, { ids: [msgIdNum] });
  } catch (err: any) {
    resolvedPeerCache.delete(chatId.trim());
    logger.warn({ chatId, messageId, err: err?.message || String(err) }, "[TELEGRAM MTProto] getMessages failed with peer, trying direct integer ID");
    const chatIdNum = parseInt(chatId, 10);
    messages = await client.getMessages(chatIdNum, { ids: [msgIdNum] });
  }

  const message = messages?.[0];

  if (!message) {
    throw new Error("Message not found via MTProto — the bot may not have access to this chat");
  }

  if ((message as any).empty !== undefined && (message as any).empty === true) {
    throw new Error("Message not accessible via MTProto — the bot may not have access to this chat");
  }

  return message;
}

function extractDocument(message: any): any {
  const media = message.media;
  if (!media) {
    throw new Error("Message has no media");
  }

  const doc = media.document;
  if (!doc) {
    throw new Error("Message media has no document — not a file/video");
  }

  return doc;
}

// ── Resolved document cache ──────────────────────────────────────────────────
const DOC_CACHE_TTL_MS = 10 * 60 * 1000;
const DOC_CACHE_MAX = 200;
const resolvedDocCache = new Map<string, { doc: any; expiresAt: number }>();

function getDocCacheKey(chatId: string, messageId: string): string {
  return `${chatId}:${messageId}`;
}

async function getCachedDocument(
  readyClient: TelegramClient,
  chatId: string,
  messageId: string,
  forceRefresh = false,
): Promise<any> {
  const key = getDocCacheKey(chatId, messageId);
  if (!forceRefresh) {
    const cached = resolvedDocCache.get(key);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.doc;
    }
  } else {
    resolvedDocCache.delete(key);
  }

  const message = await fetchMessage(readyClient, chatId, messageId);
  const doc = extractDocument(message);
  if (resolvedDocCache.size >= DOC_CACHE_MAX) {
    const oldest = resolvedDocCache.keys().next().value;
    if (oldest) resolvedDocCache.delete(oldest);
  }
  resolvedDocCache.set(key, { doc, expiresAt: Date.now() + DOC_CACHE_TTL_MS });
  return doc;
}

/** Max concurrent in-flight MTProto 512 KB chunk RPCs per multi-chunk stream (<= 2 MB sliding buffer). */
const MTPROTO_CHUNK_WORKERS = 4;
/** Timeout per individual 512 KB upload.GetFile RPC to prevent hung sockets. */
const MTPROTO_CHUNK_TIMEOUT_MS = 12_000;
const MAX_FILE_REF_RECOVERIES = 2;

function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(Object.assign(new Error("MTProto download aborted"), { name: "AbortError" }));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      cleanup();
      reject(Object.assign(new Error("MTProto download aborted"), { name: "AbortError" }));
    };
    const cleanup = () => {
      signal.removeEventListener("abort", onAbort);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (val) => { cleanup(); resolve(val); },
      (err) => { cleanup(); reject(err); },
    );
  });
}

function getTelegramErrorCode(err: any): string {
  if (err && typeof err === "object" && typeof err.errorMessage === "string" && err.errorMessage) {
    return err.errorMessage;
  }
  const msg = String(err?.message || err || "");
  const rpcMatch = msg.match(/\b([A-Z][A-Z0-9_]{3,})\b/);
  return rpcMatch ? rpcMatch[1] : msg.slice(0, 80);
}

/**
 * Derive AES-256-CTR IV for a Telegram CDN chunk offset (16-byte big-endian block counter).
 */
export function computeCdnChunkCtrIv(baseIv: Buffer, byteOffset: number): Buffer {
  const iv = Buffer.from(baseIv);
  if (iv.length !== 16) {
    throw new Error(`Invalid CDN encryptionIv length: ${iv.length}`);
  }
  const blockOffset = BigInt(Math.floor(byteOffset / 16));
  // Add blockOffset to big-endian 128-bit IV
  let carry = blockOffset;
  for (let i = 15; i >= 0 && carry > 0n; i--) {
    const sum = BigInt(iv[i]) + (carry & 0xffn);
    iv[i] = Number(sum & 0xffn);
    carry = (carry >> 8n) + (sum >> 8n);
  }
  return iv;
}

function verifyCdnFileHashes(
  decryptedBytes: Buffer,
  chunkOffset: number,
  fileHashes?: Array<{ offset?: any; limit?: number; hash?: Buffer }>,
): boolean {
  if (!fileHashes || fileHashes.length === 0) return true;
  for (const h of fileHashes) {
    const hOffset = Number(h.offset ?? 0);
    const hLimit = Number(h.limit ?? 0);
    if (hOffset >= chunkOffset && hOffset + hLimit <= chunkOffset + decryptedBytes.length && h.hash) {
      const start = hOffset - chunkOffset;
      const slice = decryptedBytes.subarray(start, start + hLimit);
      const digest = crypto.createHash("sha256").update(slice).digest();
      if (!digest.equals(Buffer.from(h.hash))) {
        return false;
      }
    }
  }
  return true;
}

/**
 * Download and decrypt a chunk redirected to a Telegram CDN data center
 * (`Api.upload.FileCdnRedirect`) via `upload.getCdnFile` + `upload.reuploadCdnFile`.
 */
async function fetchCdnChunk(
  readyClient: TelegramClient,
  redirect: Api.upload.FileCdnRedirect,
  chunkOffset: number,
  limit: number,
  mainDcSender: any,
  signal: AbortSignal,
): Promise<Buffer> {
  const cdnSender = await raceAbort(readyClient.getSender(redirect.dcId), signal);
  for (let attempt = 0; attempt < 2; attempt++) {
    const cdnReq = new Api.upload.GetCdnFile({
      fileToken: redirect.fileToken,
      offset: bigInt(chunkOffset),
      limit,
    });
    const cdnRes: any = await raceAbort(readyClient.invokeWithSender(cdnReq, cdnSender), signal);
    if (cdnRes instanceof Api.upload.CdnFileReuploadNeeded) {
      await raceAbort(
        readyClient.invokeWithSender(
          new Api.upload.ReuploadCdnFile({
            fileToken: redirect.fileToken,
            requestToken: cdnRes.requestToken,
          }),
          mainDcSender,
        ),
        signal,
      );
      continue;
    }
    const rawBytes = Buffer.isBuffer(cdnRes?.bytes) ? cdnRes.bytes : Buffer.from(cdnRes?.bytes ?? []);
    const iv = computeCdnChunkCtrIv(Buffer.from(redirect.encryptionIv), chunkOffset);
    const decipher = crypto.createDecipheriv("aes-256-ctr", Buffer.from(redirect.encryptionKey), iv);
    const decrypted = Buffer.concat([decipher.update(rawBytes), decipher.final()]);
    if (!verifyCdnFileHashes(decrypted, chunkOffset, redirect.fileHashes as any)) {
      throw new Error("CDN chunk SHA-256 integrity verification failed");
    }
    return decrypted;
  }
  throw new Error("CDN file reupload did not complete after retry");
}

async function fetchMtProtoChunk(
  readyClient: TelegramClient,
  fileLocation: Api.InputDocumentFileLocation,
  chunkOffset: number,
  chunkLimit: number,
  dcState: {
    dcId: number | undefined;
    senderPromise: Promise<any> | null;
    onDcSwitch?: (newDc: number) => void;
    onRetry?: (errType: string) => void;
  },
  signal: AbortSignal,
): Promise<Buffer> {
  validateTelegramChunkParams(chunkOffset, chunkLimit);

  let transientRetries = 0;
  let floodRetries = 0;
  let exportedAuthRetries = 0;

  while (true) {
    if (signal.aborted) {
      throw Object.assign(new Error("MTProto download aborted"), { name: "AbortError" });
    }

    let sender: any;
    try {
      if (!dcState.senderPromise) {
        dcState.senderPromise = readyClient.getSender(dcState.dcId as number);
      }
      sender = await raceAbort(dcState.senderPromise, signal);
      if (
        sender &&
        (sender.userDisconnected === true ||
          (typeof sender.isConnected === "function" && !sender.isConnected()))
      ) {
        await resetExportedDcSender(readyClient, dcState.dcId);
        dcState.senderPromise = readyClient.getSender(dcState.dcId as number);
        sender = await raceAbort(dcState.senderPromise, signal);
      }
    } catch (senderErr: any) {
      dcState.senderPromise = null;
      await resetExportedDcSender(readyClient, dcState.dcId);
      const errType = getTelegramErrorCode(senderErr);
      dcState.onRetry?.(errType);
      if (transientRetries < 1 && !/AUTH_KEY/i.test(errType)) {
        transientRetries += 1;
        await raceAbort(new Promise((r) => setTimeout(r, 400)), signal);
        continue;
      }
      throw senderErr;
    }

    const req = new Api.upload.GetFile({
      location: fileLocation,
      offset: bigInt(chunkOffset),
      limit: chunkLimit,
    });

    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      const rpcPromise = readyClient.invokeWithSender(req, sender);
      const timeoutPromise = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`MTProto chunk timeout after ${MTPROTO_CHUNK_TIMEOUT_MS}ms (offset=${chunkOffset})`));
        }, MTPROTO_CHUNK_TIMEOUT_MS);
      });
      const result: any = await raceAbort(Promise.race([rpcPromise, timeoutPromise]), signal);

      if (result instanceof Api.upload.FileCdnRedirect) {
        logger.info({ dcId: result.dcId, chunkOffset }, "[TELEGRAM MTProto] Handling upload.FileCdnRedirect");
        return await fetchCdnChunk(readyClient, result, chunkOffset, chunkLimit, sender, signal);
      }

      const bytes = result?.bytes;
      return Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes ?? []);
    } catch (err: any) {
      if (err?.name === "AbortError" || signal.aborted) throw err;

      const msg = String(err?.errorMessage || err?.message || "");
      const errType = getTelegramErrorCode(err);

      // 1. File migrated to another DC — switch sender, persist migrated dcId, and retry
      const migrateMatch = msg.match(/FILE_MIGRATE_(\d+)/i);
      const newDc = typeof err?.newDc === "number"
        ? err.newDc
        : migrateMatch ? parseInt(migrateMatch[1], 10) : null;
      if (newDc && newDc !== dcState.dcId) {
        logger.info({ oldDc: dcState.dcId, newDc }, "[TELEGRAM MTProto] Switching DC for file download");
        dcState.dcId = newDc;
        dcState.senderPromise = readyClient.getSender(newDc);
        dcState.onDcSwitch?.(newDc);
        dcState.onRetry?.(`FILE_MIGRATE_${newDc}`);
        continue;
      }

      // 2. Flood wait (bounded retry)
      const floodSeconds = parseFloodWait(err);
      if (floodSeconds !== null && floodSeconds <= 15 && floodRetries < 2) {
        floodRetries += 1;
        dcState.onRetry?.(`FLOOD_WAIT_${floodSeconds}`);
        await raceAbort(new Promise((r) => setTimeout(r, (floodSeconds + 1) * 1000)), signal);
        continue;
      }

      // 3. Transient network / RPC timeout / socket reset (rebuild DC sender)
      const isTransientSocketOrRpc =
        msg === "TIMEOUT" ||
        /MTProto chunk timeout/i.test(msg) ||
        /Cannot send requests while disconnected|RPC_CALL_FAIL|CONNECTION_NOT_INITED|ECONNRESET|ETIMEDOUT|EPIPE|Connection closed/i.test(msg);
      if (isTransientSocketOrRpc && transientRetries < 2) {
        transientRetries += 1;
        await resetExportedDcSender(readyClient, dcState.dcId);
        dcState.senderPromise = null;
        dcState.onRetry?.(errType);
        await raceAbort(new Promise((r) => setTimeout(r, 400 * transientRetries)), signal);
        continue;
      }

      // 4. Exported DC auth invalidation — re-export once before escalating to main session reset
      const mainDcId = (readyClient.session as any)?.dcId;
      if (
        /AUTH_KEY_UNREGISTERED/i.test(msg) &&
        dcState.dcId &&
        mainDcId &&
        dcState.dcId !== mainDcId &&
        exportedAuthRetries < 1
      ) {
        exportedAuthRetries += 1;
        await resetExportedDcSender(readyClient, dcState.dcId);
        dcState.senderPromise = null;
        dcState.onRetry?.("EXPORTED_AUTH_RESET");
        continue;
      }

      // 5. Main auth key invalidation — clear session & invalidate client so caller can recover cleanly
      if (/AUTH_KEY_UNREGISTERED|AUTH_KEY_DUPLICATED/i.test(msg)) {
        dcState.senderPromise = null;
        connectionError = sanitizeError(errType);
        await invalidateClientSession(readyClient, /AUTH_KEY_DUPLICATED/i.test(msg));
      }

      throw err;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}

async function doMtProtoDownload(
  readyClient: TelegramClient,
  chatId: string,
  messageId: string,
  startByte: number,
  endByte: number | null,
  recoveryAttempt: number,
): Promise<MtProtoStreamResult> {
  const doc = await getCachedDocument(readyClient, chatId, messageId, recoveryAttempt > 0);

  const fileSize = Number(doc.size);
  if (!fileSize || fileSize <= 0) {
    throw new Error("Could not determine file size from MTProto document");
  }

  const actualEndByte = endByte !== null ? Math.min(endByte, fileSize - 1) : fileSize - 1;
  const { alignedStart, prefixBytes, bytesToDownload, totalChunks } = mapByteRangeToAlignedChunks(
    startByte,
    actualEndByte,
    fileSize,
    CHUNK_SIZE,
  );
  const concurrency = totalChunks <= 1 ? 1 : Math.min(MTPROTO_CHUNK_WORKERS, totalChunks);

  const stats: MtProtoStreamStats = {
    dcId: typeof doc.dcId === "number" ? doc.dcId : null,
    retryCount: recoveryAttempt,
    downloadedBytes: 0,
    fileReferenceRecoveryStatus: recoveryAttempt > 0 ? "recovered" : "not_needed",
    lastMtprotoErrorType: null,
  };

  const fileLocation = new Api.InputDocumentFileLocation({
    id: doc.id,
    accessHash: doc.accessHash,
    fileReference: doc.fileReference,
    thumbSize: "",
  });

  async function* rangeLimitedStream(): AsyncGenerator<Buffer> {
    const streamAbort = new AbortController();
    const dcState = {
      dcId: doc.dcId as number | undefined,
      senderPromise: null as Promise<any> | null,
      onDcSwitch: (newDc: number) => {
        doc.dcId = newDc;
        stats.dcId = newDc;
      },
      onRetry: (errType: string) => {
        stats.retryCount += 1;
        stats.lastMtprotoErrorType = errType;
      },
    };

    let bytesSent = 0;
    let bytesToSkip = prefixBytes;
    let nextChunkIndex = 0;
    const inFlight: Array<Promise<Buffer>> = [];

    const enqueueNext = () => {
      if (streamAbort.signal.aborted || nextChunkIndex >= totalChunks) return;
      const chunkIdx = nextChunkIndex++;
      const chunkOffset = alignedStart + chunkIdx * CHUNK_SIZE;
      const p = fetchMtProtoChunk(readyClient, fileLocation, chunkOffset, CHUNK_SIZE, dcState, streamAbort.signal);
      p.catch(() => {});
      inFlight.push(p);
    };

    try {
      for (let w = 0; w < concurrency; w++) {
        enqueueNext();
      }

      while (inFlight.length > 0) {
        if (streamAbort.signal.aborted) break;
        const headPromise = inFlight.shift()!;
        const downloadedChunk = await headPromise;

        if (!downloadedChunk.length) break;
        if (
          downloadedChunk.length === CHUNK_SIZE &&
          bytesSent + Math.max(0, downloadedChunk.length - bytesToSkip) < bytesToDownload
        ) {
          enqueueNext();
        }

        const skip = Math.min(bytesToSkip, downloadedChunk.length);
        bytesToSkip -= skip;
        const chunk = downloadedChunk.subarray(skip);
        if (!chunk.length) continue;

        const remaining = bytesToDownload - bytesSent;
        if (remaining <= 0) break;

        if (chunk.length > remaining) {
          const out = chunk.subarray(0, remaining) as Buffer;
          yield out;
          bytesSent += remaining;
          stats.downloadedBytes += remaining;
          break;
        }
        yield chunk;
        bytesSent += chunk.length;
        stats.downloadedBytes += chunk.length;
        if (bytesSent === bytesToDownload) break;
      }

      if (bytesSent !== bytesToDownload && !streamAbort.signal.aborted) {
        throw new Error(`MTProto download ended early: expected ${bytesToDownload} bytes, received ${bytesSent}`);
      }
    } catch (err: any) {
      if (err?.name === "AbortError" || streamAbort.signal.aborted) {
        return;
      }
      stats.lastMtprotoErrorType = getTelegramErrorCode(err);

      const errMsg = String(err?.errorMessage || err?.message || "");
      if (
        recoveryAttempt === 0 &&
        /AUTH_KEY_UNREGISTERED|AUTH_KEY_DUPLICATED|Cannot send requests while disconnected|CONNECTION_NOT_INITED/i.test(errMsg)
      ) {
        streamAbort.abort();
        logger.warn(
          { chatId, messageId, resumeFromByte: startByte + bytesSent, err: stats.lastMtprotoErrorType },
          "[TELEGRAM MTProto] Client session interrupted mid-stream — re-authenticating and resuming",
        );
        await invalidateClientSession(readyClient, /AUTH_KEY_DUPLICATED/i.test(errMsg));
        const freshClient = await ensureMtProtoReady();
        const retryResult = await doMtProtoDownload(
          freshClient,
          chatId,
          messageId,
          startByte + bytesSent,
          endByte,
          recoveryAttempt + 1,
        );
        stats.retryCount += 1;
        try {
          for await (const chunk of retryResult.chunks) {
            stats.downloadedBytes += chunk.length;
            yield chunk;
          }
        } finally {
          const subStats = retryResult.getStats();
          stats.dcId = subStats.dcId;
          stats.retryCount = Math.max(stats.retryCount, subStats.retryCount);
          await retryResult.chunks.return(undefined).catch(() => {});
        }
        return;
      }

      if (recoveryAttempt < MAX_FILE_REF_RECOVERIES && isFileReferenceError(err)) {
        streamAbort.abort();
        resolvedDocCache.delete(getDocCacheKey(chatId, messageId));
        logger.info(
          { chatId, messageId, resumeFromByte: startByte + bytesSent, attempt: recoveryAttempt + 1 },
          "[TELEGRAM MTProto] File reference expired/invalid — refreshing message and resuming at exact offset",
        );
        try {
          const retryResult = await doMtProtoDownload(
            readyClient,
            chatId,
            messageId,
            startByte + bytesSent,
            endByte,
            recoveryAttempt + 1,
          );
          stats.fileReferenceRecoveryStatus = "recovered";
          stats.retryCount += 1;
          try {
            for await (const chunk of retryResult.chunks) {
              stats.downloadedBytes += chunk.length;
              yield chunk;
            }
          } finally {
            const subStats = retryResult.getStats();
            stats.dcId = subStats.dcId;
            stats.retryCount = Math.max(stats.retryCount, subStats.retryCount);
            await retryResult.chunks.return(undefined).catch(() => {});
          }
          return;
        } catch (recoveryErr) {
          stats.fileReferenceRecoveryStatus = "failed";
          throw recoveryErr;
        }
      }
      throw err;
    } finally {
      streamAbort.abort();
    }
  }

  return {
    chunks: rangeLimitedStream(),
    fileSize,
    mimeType: (doc.mimeType as string) || "video/mp4",
    documentId: doc?.id != null ? String(doc.id) : null,
    dcId: typeof doc?.dcId === "number" ? doc.dcId : null,
    getStats: () => ({ ...stats }),
  };
}

/** Check if an error is a Telegram file reference expiration / invalidation error. */
export function isFileReferenceError(err: any): boolean {
  const errorCode = typeof err?.errorMessage === "string" ? err.errorMessage.toUpperCase() : "";
  if (
    errorCode === "FILE_REFERENCE_EXPIRED" ||
    errorCode === "FILE_REFERENCE_INVALID" ||
    errorCode === "FILE_ID_INVALID" ||
    errorCode === "LOCATION_INVALID"
  ) {
    return true;
  }
  const msg = (err?.message || String(err)).toLowerCase();
  return (
    msg.includes("file_reference") ||
    msg.includes("file reference") ||
    msg.includes("filereference") ||
    msg.includes("file_id_invalid") ||
    msg.includes("location_invalid")
  );
}

function sanitizeError(message: string): string {
  return message
    .replace(/bot\d+:[\w-]+/gi, "***")
    .replace(/[A-Za-z0-9_-]{30,}/g, "***")
    .substring(0, 500);
}

// ── Message polling (for AutoUP) ─────────────────────────────────────────────

export interface MtProtoVideoMessage {
  messageId: string;
  caption: string | null;
  date: Date;
  documentId: string;
  fileSize: number;
  mimeType: string;
  duration: number | null;
  width: number | null;
  height: number | null;
  fileName: string | null;
}

export async function getNewVideoMessages(
  chatId: string,
  minMessageId: string,
  limit: number = 50,
): Promise<{ videos: MtProtoVideoMessage[]; maxMessageId: string }> {
  const readyClient = await ensureMtProtoReady();
  const minIdNum = parseInt(minMessageId, 10) || 0;
  const peer = await resolvePeer(readyClient, chatId);

  const messages = await readyClient.getMessages(peer, {
    minId: minIdNum,
    limit,
  });

  const videos: MtProtoVideoMessage[] = [];
  let maxId = minIdNum;

  for (const msg of messages) {
    if (!msg || (msg as any).empty === true) continue;

    const msgId = Number((msg as any).id);
    if (msgId > maxId) maxId = msgId;

    const media = (msg as any).media;
    if (!media || !media.document) continue;

    const doc = media.document;
    const mimeType: string = doc.mimeType || "";
    if (!mimeType.startsWith("video/")) continue;

    const { duration, width, height, fileName } = extractDocumentAttributes(doc);

    videos.push({
      messageId: String(msgId),
      caption: (msg as any).message || null,
      date: new Date(Number((msg as any).date) * 1000),
      documentId: String(doc.id),
      fileSize: Number(doc.size) || 0,
      mimeType,
      duration,
      width,
      height,
      fileName,
    });
  }

  return { videos, maxMessageId: String(maxId) };
}

// ── Graceful shutdown ───────────────────────────────────────────────────────

export async function shutdownMtProto(): Promise<void> {
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
  initPromise = null;
  reconnectPromise = null;
  if (client) {
    try {
      await client.disconnect();
      logger.info("[TELEGRAM] MTProto: disconnected (graceful shutdown)");
    } catch {
      // Ignore
    }
    client = null;
    connectionState = "disconnected";
  }
}
