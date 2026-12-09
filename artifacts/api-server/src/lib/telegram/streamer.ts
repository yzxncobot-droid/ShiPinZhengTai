/**
 * Telegram video streaming proxy with HTTP Range / 206 Partial Content support.
 *
 * Two file download providers:
 *   - MTProto (iterDownload): used when MTProto is connected. Supports files
 *     of any size (no 20 MB limit). Handles Range via offset-based chunked
 *     download — the browser's Range is mapped directly to an MTProto offset.
 *   - Bot API (getFile + HTTP fetch): fallback when MTProto is not available.
 *     Limited to 20 MB by Telegram infrastructure.
 *
 * Both paths:
 *   - NEVER load the entire file into RAM — chunks are piped with backpressure.
 *   - Support HTTP Range requests (206 Partial Content) for video seeking.
 *   - Use Cache-Control: private, no-store (videos may be premium/private).
 *
 * File size limits:
 *   - MTProto: no limit (determined by server capacity, not Telegram).
 *   - Standard Bot API (api.telegram.org): 20 MB (Telegram-imposed).
 *   - Local Bot API Server (TELEGRAM_API_BASE set): up to 2 GB.
 *
 * If getFile fails with an expired/invalid file_id, the streamer attempts
 * a file_id refresh via forwardMessage — updating ONLY this specific video's
 * record (by primary key), never all videos from the same chat.
 */
import type { Response } from "express";
import { createReadStream } from "fs";
import { statSync } from "fs";
import { logger } from "../logger";
import { getFileInfo, getFileUrl, refreshFileId, isLocalBotApiConfigured } from "./client";
import type { TelegramFileInfo } from "./client";
import {
  isMtProtoReady, isMtProtoConfigured, getMtProtoFileStream, getMtProtoFileInfo, BOT_API_THRESHOLD,
} from "./mtproto";
import {
  classifyStreamError, inspectMediaContainerAndCodecs, isServerlessRuntime, recordStreamDiagnostic,
  type FileReferenceRecoveryStatus, type StreamErrorCode,
} from "./stream-diagnostics";
import { shouldUseMtProto } from "./file-provider";
import { getCachedLocalBotApiHealth } from "./client";
import { db } from "@workspace/db";
import { telegramVideosTable } from "@workspace/db";
import { eq } from "drizzle-orm";

/**
 * Check if a file path returned by getFile is a local absolute path (from the
 * local Bot API server with --local flag). The local server stores files on
 * disk and returns absolute paths like /var/lib/telegram-bot-api/<token>/...
 * — these can't be fetched via HTTP, so we read them from the filesystem.
 */
function isLocalFilePath(filePath: string): boolean {
  return filePath.startsWith("/");
}

/** Only advertise a video/HLS MIME type when the source metadata identifies one. */
export function getVideoContentType(mimeType?: string | null): string {
  const normalized = mimeType?.trim().split(";")[0].toLowerCase();
  if (!normalized) return "application/octet-stream";
  if (/^video\/[a-z0-9.+-]+$/.test(normalized)) return normalized;
  if (normalized === "application/vnd.apple.mpegurl" || normalized === "application/x-mpegurl") {
    return normalized;
  }
  return "application/octet-stream";
}

/**
 * Resolve the authoritative HTTP Content-Type from declared MIME + initial media bytes.
 * Rejects HTML/JSON error responses before streaming headers are committed and avoids
 * mislabeling non-MP4 containers (Matroska/AVI) as video/mp4.
 */
export function resolveStreamContentType(
  declaredMimeType: string | null | undefined,
  firstBytes?: Buffer | null,
  startOffset = 0,
): {
  contentType: string;
  rejectedReason?: string;
  errorCode?: StreamErrorCode;
  hasUnsupportedCodec?: boolean;
  unsupportedCodecs?: string[];
} {
  let contentType = getVideoContentType(declaredMimeType);
  if (!firstBytes || firstBytes.length === 0) {
    return { contentType };
  }

  const inspection = inspectMediaContainerAndCodecs(firstBytes);
  if (startOffset === 0 && inspection.isTextErrorPayload) {
    return {
      contentType: "application/octet-stream",
      rejectedReason: `Upstream returned ${inspection.textErrorKind ?? "non-media"} payload instead of binary video`,
      errorCode: "VIDEO_METADATA_INVALID",
    };
  }

  if (startOffset === 0 && inspection.detectedMimeType) {
    if (contentType === "application/octet-stream") {
      contentType = inspection.detectedMimeType;
    } else if (
      contentType === "video/mp4" &&
      (inspection.detectedMimeType === "video/x-matroska" ||
        inspection.detectedMimeType === "video/x-msvideo" ||
        inspection.detectedMimeType === "video/webm" ||
        inspection.detectedMimeType === "video/ogg")
    ) {
      contentType = inspection.detectedMimeType;
    }
  }

  return {
    contentType,
    hasUnsupportedCodec: inspection.hasUnsupportedCodec,
    unsupportedCodecs: inspection.unsupportedCodecs,
  };
}

// ── getFile result cache (Bot API) ──────────────────────────────────────────
// A browser playing a video sends many Range requests in quick succession
// (initial load + seeks). Each Range request previously made a separate Bot API
// getFile call to obtain the file_path — but the path is stable for a given
// file_id (until it expires). Caching eliminates redundant Bot API round-trips,
// cutting latency from ~200ms (network) to ~0ms (memory) on cache hit.
const FILE_INFO_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes
const FILE_INFO_CACHE_MAX = 200;

const fileInfoCache = new Map<string, { info: TelegramFileInfo; expiresAt: number }>();

async function getCachedFileInfo(fileId: string): Promise<TelegramFileInfo> {
  const cached = fileInfoCache.get(fileId);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.info;
  }
  const info = await getFileInfo(fileId);
  if (fileInfoCache.size >= FILE_INFO_CACHE_MAX) {
    const oldest = fileInfoCache.keys().next().value;
    if (oldest) fileInfoCache.delete(oldest);
  }
  fileInfoCache.set(fileId, { info, expiresAt: Date.now() + FILE_INFO_CACHE_TTL_MS });
  return info;
}

function invalidateFileInfoCache(fileId: string): void {
  fileInfoCache.delete(fileId);
}

const STREAM_CHUNK_TIMEOUT_MS = 45_000;

/**
 * Open-ended browser Range requests (`bytes=0-`, `bytes=8388608-`) on large MP4s
 * would otherwise attempt to send tens or hundreds of megabytes in a single HTTP/1.1
 * response, exceeding Cloud Run's 32 MiB HTTP/1.1 response limit and causing proxy
 * truncation / MEDIA_ERR_SRC_NOT_SUPPORTED. Capping open-ended responses to an
 * 8 MiB window (4 MiB on serverless) ensures every 206 segment completes reliably
 * while Content-Range reports the authoritative total file size so browsers seek
 * and fetch subsequent windows seamlessly.
 */
export const OPEN_RANGE_WINDOW_BYTES = 8 * 1024 * 1024;
export const SERVERLESS_MAX_RANGE_BYTES = 4 * 1024 * 1024;
export const CLOUD_RUN_MAX_RANGE_BYTES = 16 * 1024 * 1024;

function raceStreamTimeout<T>(promise: Promise<T>, signal: AbortSignal | undefined, timeoutMs: number, label: string): Promise<T> {
  if (signal?.aborted) {
    return Promise.reject(Object.assign(new Error(`${label} aborted`), { name: "AbortError" }));
  }
  return new Promise<T>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
      cleanup();
      reject(new Error(`${label} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    const onAbort = () => {
      cleanup();
      reject(Object.assign(new Error(`${label} aborted`), { name: "AbortError" }));
    };
    const cleanup = () => {
      if (timer) { clearTimeout(timer); timer = null; }
      signal?.removeEventListener("abort", onAbort);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (val) => { cleanup(); resolve(val); },
      (err) => { cleanup(); reject(err); },
    );
  });
}

function attachAbortTracker(res: Response, onAbort?: () => void): {
  isAborted: () => boolean;
  signal: AbortSignal;
  cleanup: () => void;
} {
  const controller = new AbortController();
  const markAborted = () => {
    if (!controller.signal.aborted && !res.writableFinished) {
      controller.abort();
      onAbort?.();
    }
  };
  const onResClose = () => {
    if (!res.writableFinished) markAborted();
  };
  const req = (res as any).req;
  const onReqAborted = () => markAborted();
  const onReqClose = () => {
    if (!res.writableFinished && !res.writableEnded && (!req?.complete || res.socket?.destroyed)) {
      markAborted();
    }
  };

  res.on("close", onResClose);
  req?.on?.("aborted", onReqAborted);
  req?.on?.("close", onReqClose);

  return {
    isAborted: () => controller.signal.aborted,
    signal: controller.signal,
    cleanup: () => {
      res.off("close", onResClose);
      req?.off?.("aborted", onReqAborted);
      req?.off?.("close", onReqClose);
    },
  };
}

function setStreamingResponseHeaders(
  res: Response,
  opts: {
    contentType: string;
    contentLength: number;
    fileSize: number;
    start: number;
    end: number;
    isPartial: boolean;
  },
): void {
  res.setHeader("Content-Type", opts.contentType);
  res.setHeader("Accept-Ranges", "bytes");
  res.setHeader("Content-Length", opts.contentLength.toString());
  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("X-Accel-Buffering", "no");
  res.setHeader("X-Content-Type-Options", "nosniff");
  if (opts.isPartial) {
    res.status(206);
    res.setHeader("Content-Range", `bytes ${opts.start}-${opts.end}/${opts.fileSize}`);
  } else {
    res.status(200);
  }
}

// ── Backpressure pipe (Bot API ReadableStream) ──────────────────────────────

async function pipeWithBackpressure(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  res: Response,
  isAborted: () => boolean,
  signal?: AbortSignal,
  prefetchedFirst?: Uint8Array,
  onBytesWritten?: (bytes: number) => void,
): Promise<void> {
  try {
    if (prefetchedFirst && prefetchedFirst.length > 0 && !isAborted()) {
      onBytesWritten?.(prefetchedFirst.length);
      if (!res.write(prefetchedFirst)) {
        await new Promise<void>(resolve => {
          const finish = () => { res.off("close", finish); res.off("drain", finish); resolve(); };
          res.once("drain", finish);
          res.once("close", finish);
        });
      }
    }
    while (!isAborted()) {
      const { done, value } = await raceStreamTimeout(
        reader.read(),
        signal,
        STREAM_CHUNK_TIMEOUT_MS,
        "Bot API stream read",
      );
      if (done) break;
      if (value) {
        onBytesWritten?.(value.length);
        if (!res.write(value)) {
          await new Promise<void>(resolve => {
            const finish = () => { res.off("close", finish); res.off("drain", finish); resolve(); };
            res.once("drain", finish);
            res.once("close", finish);
          });
        }
      }
    }
  } catch (err: any) {
    if (err?.name !== "AbortError" && !isAborted()) throw err;
  } finally {
    if (isAborted()) {
      reader.cancel().catch(() => {});
    }
  }
}

// ── Backpressure pipe (MTProto AsyncGenerator) ───────────────────────────────

async function pipeGeneratorWithBackpressure(
  iter: AsyncGenerator<Buffer>,
  res: Response,
  isAborted: () => boolean,
  signal?: AbortSignal,
  onBytesWritten?: (bytes: number) => void,
): Promise<void> {
  try {
    while (!isAborted()) {
      const next = await raceStreamTimeout(
        iter.next(),
        signal,
        STREAM_CHUNK_TIMEOUT_MS,
        "MTProto stream chunk",
      );
      if (next.done) break;
      const chunk = next.value;
      if (!chunk || isAborted()) break;
      onBytesWritten?.(chunk.length);
      if (!res.write(chunk)) {
        await new Promise<void>(resolve => {
          const finish = () => { res.off("close", finish); res.off("drain", finish); resolve(); };
          res.once("drain", finish);
          res.once("close", finish);
        });
      }
    }
  } catch (err: any) {
    if (err?.name !== "AbortError" && !isAborted()) throw err;
  } finally {
    if (isAborted()) {
      await iter.return(undefined).catch(() => {});
    }
  }
}

// ── Types ────────────────────────────────────────────────────────────────────

interface StreamDiagContext {
  startedAt: number;
  videoId: string;
  telegramDocumentId: string | null;
  dcId: number | null;
  provider: "mtproto" | "local_bot_api" | "bot_api" | "unknown";
  requestedByteRange: string;
  downloadedChunkSize: number;
  streamStatus: number;
  contentType: string | null;
  retryCount: number;
  mtprotoErrorType: string | null;
  errorCategory: StreamErrorCode | null;
  fileReferenceRecoveryStatus: FileReferenceRecoveryStatus;
  recorded: boolean;
}

function createDiagContext(params: StreamParams): StreamDiagContext {
  return {
    startedAt: Date.now(),
    videoId: params.videoId,
    telegramDocumentId: null,
    dcId: null,
    provider: "unknown",
    requestedByteRange: params.rangeHeader || "full",
    downloadedChunkSize: 0,
    streamStatus: 200,
    contentType: getVideoContentType(params.mimeType),
    retryCount: 0,
    mtprotoErrorType: null,
    errorCategory: null,
    fileReferenceRecoveryStatus: "not_needed",
    recorded: false,
  };
}

function flushStreamDiag(diag: StreamDiagContext): void {
  if (diag.recorded) return;
  diag.recorded = true;
  recordStreamDiagnostic({
    timestamp: new Date().toISOString(),
    videoId: diag.videoId,
    telegramDocumentId: diag.telegramDocumentId,
    dcId: diag.dcId,
    provider: diag.provider,
    requestedByteRange: diag.requestedByteRange,
    downloadedChunkSize: diag.downloadedChunkSize,
    streamStatus: diag.streamStatus,
    contentType: diag.contentType,
    downloadDurationMs: Math.max(0, Date.now() - diag.startedAt),
    retryCount: diag.retryCount,
    mtprotoErrorType: diag.mtprotoErrorType,
    errorCategory: diag.errorCategory,
    fileReferenceRecoveryStatus: diag.fileReferenceRecoveryStatus,
  });
}

interface StreamParams {
  fileId: string | null;
  /** Primary key of the telegram_videos row — used for targeted file_id refresh. */
  videoId: string;
  chatId: string;
  messageId: string;
  mimeType: string;
  res: Response;
  rangeHeader?: string;
  /** File size from the database (may be null/0 if unknown). */
  fileSize?: number | null;
  diag?: StreamDiagContext;
}

/**
 * Parse a Range header into a { start, end } byte range (inclusive).
 * Returns null for an unsatisfiable range.
 */
export function parseRange(rangeHeader: string, fileSize: number): { start: number; end: number } | null {
  if (rangeHeader.includes(",")) return null; // multi-range not supported
  const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
  if (!match) return null;
  const [, startText, endText] = match;

  // RFC 9110 also permits suffix ranges such as bytes=-500, which browsers
  // may use when probing media near the end of a file.
  if (!startText) {
    const suffixLength = Number(endText);
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0 || fileSize <= 0) return null;
    return { start: Math.max(0, fileSize - suffixLength), end: fileSize - 1 };
  }

  const start = Number(startText);
  const end = endText ? Number(endText) : fileSize - 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= fileSize || start > end) return null;
  return { start, end: Math.min(end, fileSize - 1) };
}

/**
 * Resolve a browser HTTP Range header into a safe bounded byte window that stays
 * comfortably under Cloud Run HTTP/1.1 (32 MiB) and serverless (~6 MB) response caps.
 */
export function resolveStreamByteRange(
  rangeHeader: string,
  fileSize: number,
): { start: number; end: number } | null {
  const parsed = parseRange(rangeHeader, fileSize);
  if (!parsed) return null;

  const isOpenEnded = /^bytes=\d+-$/i.test(rangeHeader.trim());
  const serverless = isServerlessRuntime();
  const cappedProxy = serverless || Boolean(process.env.K_SERVICE) || process.env.REPLIT_DEPLOYMENT === "1";

  let maxWindow: number | null = null;
  if (serverless) {
    maxWindow = SERVERLESS_MAX_RANGE_BYTES;
  } else if (isOpenEnded) {
    maxWindow = OPEN_RANGE_WINDOW_BYTES;
  } else if (cappedProxy) {
    maxWindow = CLOUD_RUN_MAX_RANGE_BYTES;
  }

  if (maxWindow !== null && parsed.end - parsed.start + 1 > maxWindow) {
    return {
      start: parsed.start,
      end: Math.min(parsed.end, parsed.start + maxWindow - 1),
    };
  }
  return parsed;
}

/**
 * Resolve either an explicit Range header OR an unbounded full GET request.
 * On serverless runtimes (Netlify Functions / AWS Lambda), unbounded full GET
 * requests for files > 4 MiB exceed the 6 MB buffered payload cap; serving an
 * initial 4 MiB 206 Partial Content slice keeps every response safely below
 * the limit while signaling `Accept-Ranges: bytes` so browsers fetch the rest.
 */
export function resolveEffectiveStreamRange(
  rangeHeader: string | undefined,
  fileSize: number,
): { ok: true; range: { start: number; end: number } | null } | { ok: false } {
  if (rangeHeader) {
    const range = resolveStreamByteRange(rangeHeader, fileSize);
    return range ? { ok: true, range } : { ok: false };
  }
  if (isServerlessRuntime() && fileSize > SERVERLESS_MAX_RANGE_BYTES) {
    return {
      ok: true,
      range: { start: 0, end: SERVERLESS_MAX_RANGE_BYTES - 1 },
    };
  }
  return { ok: true, range: null };
}

// ═══════════════════════════════════════════════════════════════════════════
// MAIN ENTRY POINT
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Stream a Telegram video to the HTTP response.
 *
 * Dispatches to the MTProto path or Bot API path based on provider selection.
 * If the selected provider fails, falls back to the other (when applicable).
 */
export async function streamTelegramVideo(params: StreamParams): Promise<void> {
  const diag = params.diag ?? createDiagContext(params);
  let resolvedParams: StreamParams = { ...params, diag };
  let dbFileSize = resolvedParams.fileSize;
  const { videoId } = resolvedParams;

  try {
    // If fileSize is missing/0 in DB and MTProto is available/configured, resolve authoritative
    // Telegram document metadata FIRST so >20 MB files route properly to streamLargeFile.
    if ((dbFileSize == null || dbFileSize <= 0) && (isMtProtoReady() || isMtProtoConfigured())) {
      try {
        const info = await getMtProtoFileInfo(resolvedParams.chatId, resolvedParams.messageId);
        dbFileSize = info.fileSize;
        diag.telegramDocumentId = info.documentId;
        diag.dcId = info.dcId;
        const resolvedMime =
          resolvedParams.mimeType && resolvedParams.mimeType !== "application/octet-stream"
            ? resolvedParams.mimeType
            : info.mimeType;
        resolvedParams = {
          ...resolvedParams,
          fileSize: info.fileSize,
          mimeType: resolvedMime,
        };
        if (info.fileSize > 0) {
          db.update(telegramVideosTable)
            .set({
              fileSize: info.fileSize,
              ...(info.mimeType ? { mimeType: resolvedMime } : {}),
              updatedAt: new Date(),
            })
            .where(eq(telegramVideosTable.id, videoId))
            .catch(() => {});
        }
      } catch (metaErr) {
        logger.debug(
          { videoId, err: metaErr instanceof Error ? metaErr.message : String(metaErr) },
          "[TELEGRAM] Pre-stream MTProto metadata lookup skipped",
        );
      }
    }

    // ═════════════════════════════════════════════════════════════════════════
    // NEW: Dedicated large-file path (>20 MB)
    // ═════════════════════════════════════════════════════════════════════════
    if (dbFileSize != null && dbFileSize > BOT_API_THRESHOLD) {
      await streamLargeFile(resolvedParams);
      return;
    }

    // ── MTProto path (preferred when available) ──────────────────────────────
    if (shouldUseMtProto(dbFileSize ?? null)) {
      try {
        await streamViaMtProto(resolvedParams);
        return;
      } catch (err) {
        if (
          !resolvedParams.res.headersSent &&
          resolvedParams.fileId &&
          (dbFileSize == null || dbFileSize <= BOT_API_THRESHOLD)
        ) {
          diag.retryCount += 1;
          logger.warn(
            { err: err instanceof Error ? err.message : String(err), videoId },
            "[TELEGRAM] MTProto failed, falling back to Bot API",
          );
        } else {
          if (!resolvedParams.res.headersSent) handleStreamError(err, resolvedParams.res, diag);
          return;
        }
      }
    }

    // ── Bot API path ──────────────────────────────────────────────────────────
    if (!resolvedParams.fileId) {
      if (isMtProtoReady() || isMtProtoConfigured()) {
        try {
          await streamViaMtProto(resolvedParams);
          return;
        } catch (err) {
          if (!resolvedParams.res.headersSent) handleStreamError(err, resolvedParams.res, diag);
          return;
        }
      }
      if (!resolvedParams.res.headersSent) {
        diag.streamStatus = 503;
        diag.errorCategory = "MTPROTO_CONNECTION_FAILED";
        resolvedParams.res.status(503).json({
          error: "MTProto tidak tersedia dan video tidak memiliki file_id",
          errorCode: "MTPROTO_CONNECTION_FAILED",
          detail: "Video ini diimpor via AutoUP (tanpa file_id). Streaming memerlukan MTProto yang aktif. Pastikan TELEGRAM_API_ID dan TELEGRAM_API_HASH telah dikonfigurasi.",
        });
      }
      return;
    }

    try {
      await streamViaBotApi(resolvedParams);
    } catch (err) {
      if (!resolvedParams.res.headersSent && isMtProtoConfigured()) {
        diag.retryCount += 1;
        logger.warn(
          { err: err instanceof Error ? err.message : String(err), videoId },
          "[TELEGRAM] Bot API failed, attempting MTProto fallback",
        );
        try {
          await streamViaMtProto(resolvedParams);
          return;
        } catch (mtErr) {
          if (!resolvedParams.res.headersSent) handleStreamError(mtErr, resolvedParams.res, diag);
          return;
        }
      }
      if (!resolvedParams.res.headersSent) handleStreamError(err, resolvedParams.res, diag);
    }
  } finally {
    flushStreamDiag(diag);
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// LARGE-FILE STREAMING PATH (>20 MB) — COMPLETELY SEPARATE FROM ≤20 MB PATH
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Dedicated streaming path for files above the Bot API 20 MB threshold.
 *
 * This path is COMPLETELY SEPARATE from the ≤20 MB Bot API path — it has its
 * own getFile logic, its own local-file streaming, and its own HTTP streaming.
 * It does NOT call streamViaBotApi, streamViaBotApiHttp, or streamLocalFile
 * used by the small-file path. This ensures changes to large-file streaming
 * never affect the working small-file path, and vice versa.
 *
 * Strategy (in priority order):
 *   1. MTProto (iterDownload with offset) — no file size limit. Used when
 *      MTProto is connected and ready, regardless of Local Bot API config.
 *   2. Local Bot API Server — supports files up to 2 GB. Used when MTProto is
 *      not available and the local server is healthy. Uses a 120 s timeout
 *      for getFile (the local server downloads the file from Telegram first,
 *      which can take time for large files) and NEVER falls back to
 *      api.telegram.org (which can't handle files >20 MB).
 *   3. Clear error — neither provider can handle the large file.
 */
async function streamLargeFile(params: StreamParams): Promise<void> {
  const { videoId, fileId, res, diag } = params;

  // ── 1. Try MTProto first (no size limit) ──────────────────────────────────
  if (isMtProtoReady() || isMtProtoConfigured()) {
    try {
      await streamViaMtProto(params);
      return;
    } catch (err) {
      logger.error(
        { err: err instanceof Error ? err.message : String(err), videoId },
        "[TELEGRAM] Large-file: MTProto streaming failed",
      );
      if (res.headersSent) return;
      if (getCachedLocalBotApiHealth() === true && fileId) {
        if (diag) diag.retryCount += 1;
        logger.warn({ videoId }, "[TELEGRAM] Large-file: falling back to Local Bot API Server");
        try {
          await streamLargeFileViaLocalBotApi(params);
          return;
        } catch (botApiErr) {
          logger.error(
            { err: botApiErr instanceof Error ? botApiErr.message : String(botApiErr), videoId },
            "[TELEGRAM] Large-file: Local Bot API fallback also failed",
          );
          if (!res.headersSent) handleStreamError(botApiErr, res, diag);
          return;
        }
      }
      if (!res.headersSent) handleStreamError(err, res, diag);
      return;
    }
  }

  // ── 2. Try Local Bot API Server (up to 2 GB) ─────────────────────────────
  if (getCachedLocalBotApiHealth() === true && fileId) {
    try {
      await streamLargeFileViaLocalBotApi(params);
      return;
    } catch (err) {
      logger.error(
        { err: err instanceof Error ? err.message : String(err), videoId },
        "[TELEGRAM] Large-file: Local Bot API streaming failed",
      );
      if (!res.headersSent) handleStreamError(err, res, diag);
      return;
    }
  }

  // ── 3. Neither provider available — clear error ──────────────────────────
  logger.error({ videoId, fileSize: params.fileSize }, "[TELEGRAM] Large-file: no streaming provider available for >20 MB file");
  if (!res.headersSent) {
    if (diag) {
      diag.streamStatus = 503;
      diag.errorCategory = "MTPROTO_CONNECTION_FAILED";
    }
    res.status(503).json({
      error: "Video gagal diputar",
      errorCode: "MTPROTO_CONNECTION_FAILED",
      detail: "File terlalu besar untuk streaming via Bot API standar — " +
        "diperlukan MTProto (TELEGRAM_API_ID + TELEGRAM_API_HASH) atau Local Bot API Server yang aktif " +
        "untuk file di atas 20 MB.",
    });
  }
}

// ── Large-file: getFile with file_id refresh (separate from small-file path) ─

/**
 * Fetch file info for a large file via the Local Bot API Server.
 *
 * This is a DEDICATED function for the >20 MB path — it does NOT share the
 * getCachedFileInfo cache or getFileInfo logic with the small-file path.
 * It uses a 120 s timeout (the local server downloads the file from Telegram
 * first) and NEVER falls back to api.telegram.org (which can't handle >20 MB).
 *
 * Handles file_id expiry by refreshing via forwardMessage, updating only this
 * specific video's DB record.
 */
async function getLargeFileInfo(params: StreamParams): Promise<TelegramFileInfo> {
  const { fileId, videoId, chatId, messageId } = params;
  if (!fileId) {
    throw new Error("Large-file Local Bot API streaming requires a Telegram file_id");
  }

  try {
    return await getFileInfo(fileId);
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);

    // Only attempt file_id refresh for expired/invalid file_id errors.
    const isFileIdError =
      errMsg.includes("file_id") ||
      errMsg.includes("file_id_not_found") ||
      errMsg.includes("file_id_expired") ||
      errMsg.includes("wrong file_id") ||
      errMsg.includes("bad file_id");

    if (!isFileIdError) throw err;

    logger.info({ videoId, chatId, messageId }, "[TELEGRAM] Large-file: getFile failed (file_id issue), trying refresh");
    const newFileId = await refreshFileId(chatId, messageId);

    if (!newFileId) throw err;

    // Update ONLY this specific video's file_id by primary key.
    await db
      .update(telegramVideosTable)
      .set({ telegramFileId: newFileId, updatedAt: new Date() })
      .where(eq(telegramVideosTable.id, videoId))
      .catch(() => {});

    return await getFileInfo(newFileId);
  }
}

// ── Large-file: stream via Local Bot API Server (dedicated, separate) ───────

/**
 * Stream a large file (>20 MB) via the Local Bot API Server.
 *
 * This function is COMPLETELY SEPARATE from the small-file streamViaBotApi /
 * streamViaBotApiHttp / streamLocalFile functions. It has its own:
 *   - getFile logic (getLargeFileInfo — 120 s timeout, no fallback)
 *   - local file streaming (createReadStream with Range)
 *   - HTTP streaming (fetch with Range, backpressure pipe)
 *
 * The local Bot API server with --local stores files on disk and returns
 * absolute paths (e.g. /var/lib/telegram-bot-api/<token>/...). We read these
 * directly from the filesystem (the volume is mounted read-only in compose).
 * For non-local paths, we fetch via HTTP with Range support.
 */
async function streamLargeFileViaLocalBotApi(params: StreamParams): Promise<void> {
  const { videoId, mimeType, res, rangeHeader, diag } = params;
  if (diag) diag.provider = "local_bot_api";

  // ── 1. Get file info (120 s timeout, no fallback to api.telegram.org) ────
  const fileInfo = await getLargeFileInfo(params);

  logger.info({ videoId, fileSize: fileInfo.fileSize, filePath: fileInfo.filePath }, "[TELEGRAM STREAM] Large-file: getFile succeeded");

  // ── 2. Determine file size & parse Range ──────────────────────────────────
  let fileSize = fileInfo.fileSize;

  const isLocal = isLocalFilePath(fileInfo.filePath);
  if (isLocal) {
    try {
      fileSize = statSync(fileInfo.filePath).size;
    } catch {
      logger.warn({ videoId, filePath: fileInfo.filePath }, "[TELEGRAM] Large-file: local file not found on disk, trying HTTP");
    }
  }

  const effectiveRange = resolveEffectiveStreamRange(rangeHeader, fileSize);
  if (!effectiveRange.ok) {
    if (diag) {
      diag.streamStatus = 416;
      diag.errorCategory = "VIDEO_RANGE_INVALID";
    }
    res.status(416).setHeader("Content-Range", `bytes */${fileSize}`);
    res.end();
    return;
  }
  const range = effectiveRange.range;

  const start = range ? range.start : 0;
  const end = range ? range.end : fileSize - 1;
  const contentLength = end - start + 1;
  const isPartial = !!range;
  const resolvedCt = getVideoContentType(mimeType);
  if (diag) {
    diag.requestedByteRange = range ? `bytes=${start}-${end}` : `bytes=0-${end} (full)`;
    diag.streamStatus = isPartial ? 206 : 200;
    diag.contentType = resolvedCt;
  }

  // ── 3. Set response headers ───────────────────────────────────────────────
  setStreamingResponseHeaders(res, {
    contentType: resolvedCt,
    contentLength,
    fileSize,
    start,
    end,
    isPartial,
  });

  const downloadController = new AbortController();
  const tracker = attachAbortTracker(res, () => downloadController.abort());
  const isAborted = tracker.isAborted;

  try {
    if (isLocal) {
      logger.info({ videoId, fileSize, provider: "large-local-file" }, "[TELEGRAM STREAM] Large-file: local file path");
      const stream = createReadStream(fileInfo.filePath, { start, end });
      await new Promise<void>((resolve, reject) => {
        stream.on("data", (chunk: Buffer) => {
          if (isAborted()) { stream.destroy(); return; }
          if (diag) diag.downloadedChunkSize += chunk.length;
          if (!res.write(chunk)) {
            stream.pause();
            res.once("drain", () => stream.resume());
          }
        });
        stream.on("end", resolve);
        stream.on("error", reject);
        tracker.signal.addEventListener("abort", () => { stream.destroy(); resolve(); }, { once: true });
      });
      logger.info({ videoId }, "[TELEGRAM STREAM] Large-file: local file stream completed");
    } else {
      logger.info({ videoId, fileSize, provider: "large-http" }, "[TELEGRAM STREAM] Large-file: HTTP path");

      const fileUrl = getFileUrl(fileInfo.filePath);
      const fetchHeaders: Record<string, string> = {};
      if (isPartial || start > 0) {
        fetchHeaders["Range"] = `bytes=${start}-${end}`;
      }

      const connectTimer = setTimeout(() => downloadController.abort(), 120_000);

      let response: globalThis.Response;
      try {
        response = await fetch(fileUrl, {
          headers: fetchHeaders,
          signal: downloadController.signal,
        });
      } catch (fetchErr: any) {
        clearTimeout(connectTimer);
        if (isAborted()) return;
        if (fetchErr?.name === "AbortError") {
          throw new Error("File download timeout — server terlalu lambat merespons (mungkin file terlalu besar)");
        }
        throw fetchErr;
      }
      clearTimeout(connectTimer);

      if (response.status >= 400) {
        throw new Error(`Telegram file download failed: HTTP ${response.status}`);
      }

      const body = response.body;
      if (!body) throw new Error("Telegram file response has no body");

      const reader = body.getReader();
      const requestedRange = isPartial || start > 0;
      const upstreamStatus = response.status;

      logger.info({ videoId, upstreamStatus, requestedRange }, "[TELEGRAM STREAM] Large-file: upstream status");

      if (requestedRange && upstreamStatus === 206) {
        await pipeWithBackpressure(reader, res, isAborted, tracker.signal, undefined, (written) => {
          if (diag) diag.downloadedChunkSize += written;
        });
      } else if (requestedRange && upstreamStatus === 200) {
        logger.info({ videoId, start, end }, "[TELEGRAM] Large-file: upstream returned 200, skipping leading bytes");
        const bytesToStream = end - start + 1;
        let bytesSkipped = 0;
        let bytesSent = 0;

        try {
          while (!isAborted()) {
            const { done, value } = await raceStreamTimeout(reader.read(), tracker.signal, STREAM_CHUNK_TIMEOUT_MS, "Bot API HTTP skip read");
            if (done) break;
            if (!value) continue;

            let chunk = Buffer.from(value);

            if (bytesSkipped < start) {
              const toSkip = Math.min(start - bytesSkipped, chunk.length);
              chunk = chunk.subarray(toSkip);
              bytesSkipped += toSkip;
              if (chunk.length === 0) continue;
            }

            const remaining = bytesToStream - bytesSent;
            if (remaining <= 0) break;

            if (chunk.length > remaining) {
              chunk = chunk.subarray(0, remaining) as Buffer;
              bytesSent += remaining;
              if (diag) diag.downloadedChunkSize += remaining;
              if (!res.write(chunk)) {
                await new Promise<void>(resolve => {
                  const doneFn = () => { res.off("close", doneFn); res.off("drain", doneFn); resolve(); };
                  res.once("drain", doneFn);
                  res.once("close", doneFn);
                });
              }
              break;
            }

            bytesSent += chunk.length;
            if (diag) diag.downloadedChunkSize += chunk.length;
            if (!res.write(chunk)) {
              await new Promise<void>(resolve => {
                const doneFn = () => { res.off("close", doneFn); res.off("drain", doneFn); resolve(); };
                res.once("drain", doneFn);
                res.once("close", doneFn);
              });
            }
          }
        } catch (err: any) {
          if (err?.name !== "AbortError" && !isAborted()) throw err;
        } finally {
          if (isAborted()) reader.cancel().catch(() => {});
        }
      } else {
        await pipeWithBackpressure(reader, res, isAborted, tracker.signal, undefined, (written) => {
          if (diag) diag.downloadedChunkSize += written;
        });
      }

      logger.info({ videoId }, "[TELEGRAM STREAM] Large-file: HTTP stream completed");
    }
  } catch (err) {
    logger.error(
      { err: err instanceof Error ? err.message : String(err), videoId },
      "[TELEGRAM] Large-file: streaming error",
    );
    if (!res.headersSent) {
      handleStreamError(err, res, diag);
    }
  } finally {
    tracker.cleanup();
    if (res.headersSent && !isAborted() && !res.writableEnded) res.end();
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// MTProto STREAMING PATH
// ═══════════════════════════════════════════════════════════════════════════

// ── Head + Tail micro-slice cache & background prefetch (MTProto) ───────────
// Browsers opening progressive/non-faststart MP4s issue immediate head probes
// (bytes=0- to read ftyp) followed by tail probes (bytes=<moov>-) and then jump
// back to mdat start (bytes=40-). Caching strictly the 512 KB head and up to
// 1 MB tail per video in a small LRU (max 16 videos ≈ 24 MB RAM, never full
// files) turns multi-hundred-millisecond Telegram probes into <2 ms responses.
const HEAD_SLICE_BYTES = 524_288;
const TAIL_SLICE_BYTES = 1_048_576;
const SLICE_CACHE_TTL_MS = 5 * 60 * 1000;
const SLICE_CACHE_MAX_VIDEOS = 16;
const MAX_CONCURRENT_PREFETCHES = 2;

interface VideoMicroSliceEntry {
  fileSize: number;
  mimeType: string;
  documentId: string | null;
  dcId: number | null;
  head?: Buffer;
  tail?: { start: number; buffer: Buffer };
  expiresAt: number;
}

const videoMicroSliceCache = new Map<string, VideoMicroSliceEntry>();
const inFlightHeadPrefetch = new Map<string, Promise<void>>();
const inFlightTailPrefetch = new Map<string, Promise<void>>();
let activePrefetchCount = 0;

function getOrCreateSliceEntry(
  videoId: string,
  meta: { fileSize: number; mimeType: string; documentId?: string | null; dcId?: number | null },
): VideoMicroSliceEntry {
  const now = Date.now();
  let entry = videoMicroSliceCache.get(videoId);
  if (entry && entry.expiresAt > now && entry.fileSize === meta.fileSize) {
    // Refresh LRU position
    videoMicroSliceCache.delete(videoId);
    entry.expiresAt = now + SLICE_CACHE_TTL_MS;
    if (meta.documentId) entry.documentId = meta.documentId;
    if (meta.dcId != null) entry.dcId = meta.dcId;
    videoMicroSliceCache.set(videoId, entry);
    return entry;
  }

  if (videoMicroSliceCache.size >= SLICE_CACHE_MAX_VIDEOS) {
    const oldest = videoMicroSliceCache.keys().next().value;
    if (oldest) videoMicroSliceCache.delete(oldest);
  }
  entry = {
    fileSize: meta.fileSize,
    mimeType: meta.mimeType,
    documentId: meta.documentId ?? null,
    dcId: meta.dcId ?? null,
    expiresAt: now + SLICE_CACHE_TTL_MS,
  };
  videoMicroSliceCache.set(videoId, entry);
  return entry;
}

function getFreshSliceEntry(videoId: string): VideoMicroSliceEntry | null {
  const entry = videoMicroSliceCache.get(videoId);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    videoMicroSliceCache.delete(videoId);
    return null;
  }
  return entry;
}

async function collectMtProtoRangeBuffer(
  chatId: string,
  messageId: string,
  start: number,
  end: number,
): Promise<{ buffer: Buffer; fileSize: number; mimeType: string; documentId: string | null; dcId: number | null }> {
  const res = await getMtProtoFileStream(chatId, messageId, start, end);
  const parts: Buffer[] = [];
  let total = 0;
  try {
    for await (const chunk of res.chunks) {
      parts.push(chunk);
      total += chunk.length;
    }
  } finally {
    await res.chunks.return(undefined).catch(() => {});
  }
  const buffer = parts.length === 1 ? parts[0] : Buffer.concat(parts, total);
  const stats = res.getStats();
  return {
    buffer,
    fileSize: res.fileSize,
    mimeType: res.mimeType,
    documentId: res.documentId,
    dcId: stats.dcId ?? res.dcId,
  };
}

/**
 * Trigger a best-effort non-blocking background prefetch of a Telegram video's
 * 512 KB head and up to 1 MB tail (moov) slices via MTProto when metadata is
 * fetched, so immediate playback & seeking start without waiting on cold RPCs.
 */
export function prefetchTelegramSlices(params: {
  videoId: string;
  chatId: string;
  messageId: string;
  fileSize?: number | null;
}): void {
  const { videoId, chatId, messageId, fileSize } = params;
  if (!isMtProtoReady()) return;
  if (activePrefetchCount >= MAX_CONCURRENT_PREFETCHES) return;

  const existing = getFreshSliceEntry(videoId);
  const needHead = !existing?.head && !inFlightHeadPrefetch.has(videoId);
  const resolvedKnownSize = existing?.fileSize ?? (fileSize && fileSize > 0 ? fileSize : null);
  const needTail =
    !existing?.tail &&
    !inFlightTailPrefetch.has(videoId) &&
    (resolvedKnownSize === null || resolvedKnownSize > HEAD_SLICE_BYTES);

  if (!needHead && !needTail) return;

  activePrefetchCount += 1;

  if (needHead) {
    const headEnd = resolvedKnownSize ? Math.min(HEAD_SLICE_BYTES - 1, resolvedKnownSize - 1) : HEAD_SLICE_BYTES - 1;
    const p = collectMtProtoRangeBuffer(chatId, messageId, 0, headEnd)
      .then((res) => {
        if (res.buffer.length === 0) return;
        const entry = getOrCreateSliceEntry(videoId, {
          fileSize: res.fileSize,
          mimeType: res.mimeType,
          documentId: res.documentId,
          dcId: res.dcId,
        });
        entry.head = res.buffer;
        if (res.fileSize > HEAD_SLICE_BYTES && !entry.tail && !inFlightTailPrefetch.has(videoId)) {
          const tailStart = Math.max(HEAD_SLICE_BYTES, res.fileSize - TAIL_SLICE_BYTES);
          const tp = collectMtProtoRangeBuffer(chatId, messageId, tailStart, res.fileSize - 1)
            .then((tailRes) => {
              if (tailRes.buffer.length === 0) return;
              const target = getOrCreateSliceEntry(videoId, {
                fileSize: tailRes.fileSize,
                mimeType: tailRes.mimeType,
                documentId: tailRes.documentId,
                dcId: tailRes.dcId,
              });
              target.tail = { start: tailStart, buffer: tailRes.buffer };
            })
            .catch(() => {})
            .finally(() => {
              inFlightTailPrefetch.delete(videoId);
            });
          inFlightTailPrefetch.set(videoId, tp);
        }
      })
      .catch(() => {})
      .finally(() => {
        inFlightHeadPrefetch.delete(videoId);
      });
    inFlightHeadPrefetch.set(videoId, p);
  }

  if (needTail && resolvedKnownSize && resolvedKnownSize > HEAD_SLICE_BYTES) {
    const tailStart = Math.max(HEAD_SLICE_BYTES, resolvedKnownSize - TAIL_SLICE_BYTES);
    const tp = collectMtProtoRangeBuffer(chatId, messageId, tailStart, resolvedKnownSize - 1)
      .then((tailRes) => {
        if (tailRes.buffer.length === 0) return;
        const entry = getOrCreateSliceEntry(videoId, {
          fileSize: tailRes.fileSize,
          mimeType: tailRes.mimeType,
          documentId: tailRes.documentId,
          dcId: tailRes.dcId,
        });
        entry.tail = { start: tailStart, buffer: tailRes.buffer };
      })
      .catch(() => {})
      .finally(() => {
        inFlightTailPrefetch.delete(videoId);
      });
    inFlightTailPrefetch.set(videoId, tp);
  }

  const headWait = inFlightHeadPrefetch.get(videoId) ?? Promise.resolve();
  const tailWait = inFlightTailPrefetch.get(videoId) ?? Promise.resolve();
  Promise.allSettled([headWait, tailWait]).finally(() => {
    activePrefetchCount = Math.max(0, activePrefetchCount - 1);
  });
}

async function writeBufferWithBackpressure(
  res: Response,
  buf: Buffer,
  isAborted: () => boolean,
): Promise<void> {
  if (isAborted() || buf.length === 0) return;
  if (!res.write(buf)) {
    await new Promise<void>((resolve) => {
      const finish = () => {
        res.off("close", finish);
        res.off("drain", finish);
        resolve();
      };
      res.once("drain", finish);
      res.once("close", finish);
    });
  }
}

/**
 * Stream a video via MTProto (iterDownload with offset).
 *
 * This path supports files of any size — no 20 MB limit. The browser's Range
 * header is mapped directly to an MTProto download offset, so seeking works
 * natively. File reference recovery is handled internally by the MTProto client.
 */
async function streamViaMtProto(params: StreamParams): Promise<void> {
  const { videoId, chatId, messageId, mimeType, res, rangeHeader, fileSize: dbFileSize, diag } = params;
  if (diag) diag.provider = "mtproto";

  // ── Determine file size ──────────────────────────────────────────────────
  let fileSize = dbFileSize;
  let resolvedMimeType = mimeType;
  if (!fileSize || fileSize <= 0) {
    try {
      const info = await getMtProtoFileInfo(chatId, messageId);
      fileSize = info.fileSize;
      if (diag) {
        diag.telegramDocumentId = info.documentId;
        diag.dcId = info.dcId;
      }
      if ((!resolvedMimeType || resolvedMimeType === "application/octet-stream") && info.mimeType) {
        resolvedMimeType = info.mimeType;
      }
    } catch (err) {
      logger.error(
        { err: err instanceof Error ? err.message : String(err), videoId },
        "[TELEGRAM MTProto] Failed to get file info",
      );
      throw err;
    }
  }

  if (!fileSize || fileSize <= 0) {
    throw new Error("VIDEO_METADATA_INVALID: Could not determine file size");
  }

  logger.info({ videoId, fileSize, provider: "mtproto" }, "[TELEGRAM STREAM] MTProto path selected");

  // ── Parse Range ──────────────────────────────────────────────────────────
  const effectiveRange = resolveEffectiveStreamRange(rangeHeader, fileSize);
  if (!effectiveRange.ok) {
    if (diag) {
      diag.streamStatus = 416;
      diag.errorCategory = "VIDEO_RANGE_INVALID";
    }
    res.status(416).setHeader("Content-Range", `bytes */${fileSize}`);
    res.end();
    return;
  }
  const range = effectiveRange.range;

  const start = range ? range.start : 0;
  const end = range ? range.end : fileSize - 1;
  const contentLength = end - start + 1;
  const isPartial = !!range;
  if (diag) {
    diag.requestedByteRange = range ? `bytes=${start}-${end}` : `bytes=0-${end} (full)`;
    diag.streamStatus = isPartial ? 206 : 200;
  }

  const tracker = attachAbortTracker(res);
  const isAborted = tracker.isAborted;

  let streamResult: Awaited<ReturnType<typeof getMtProtoFileStream>> | null = null;
  try {
    // Coalesce onto active background head/tail prefetch if one is already running
    if (start < HEAD_SLICE_BYTES && inFlightHeadPrefetch.has(videoId) && !getFreshSliceEntry(videoId)?.head) {
      await raceStreamTimeout(
        inFlightHeadPrefetch.get(videoId)!,
        tracker.signal,
        STREAM_CHUNK_TIMEOUT_MS,
        "MTProto head prefetch",
      ).catch(() => {});
      if (isAborted()) return;
    } else if (
      fileSize > HEAD_SLICE_BYTES &&
      start >= fileSize - TAIL_SLICE_BYTES &&
      inFlightTailPrefetch.has(videoId) &&
      !getFreshSliceEntry(videoId)?.tail
    ) {
      await raceStreamTimeout(
        inFlightTailPrefetch.get(videoId)!,
        tracker.signal,
        STREAM_CHUNK_TIMEOUT_MS,
        "MTProto tail prefetch",
      ).catch(() => {});
      if (isAborted()) return;
    }

    const sliceEntry = getFreshSliceEntry(videoId);
    if (sliceEntry && sliceEntry.fileSize === fileSize) {
      // Case A1: Complete hit in cached head slice
      if (sliceEntry.head && end < sliceEntry.head.length && start >= 0) {
        const sub = sliceEntry.head.subarray(start, end + 1);
        const ct = resolveStreamContentType(resolvedMimeType || sliceEntry.mimeType, sub, start);
        if (ct.rejectedReason) {
          throw new Error(`${ct.errorCode ?? "VIDEO_METADATA_INVALID"}: ${ct.rejectedReason}`);
        }
        if (diag) {
          diag.telegramDocumentId = sliceEntry.documentId ?? diag.telegramDocumentId;
          diag.dcId = sliceEntry.dcId ?? diag.dcId;
          diag.contentType = ct.contentType;
        }
        setStreamingResponseHeaders(res, {
          contentType: ct.contentType,
          contentLength,
          fileSize,
          start,
          end,
          isPartial,
        });
        await writeBufferWithBackpressure(res, sub, isAborted);
        if (diag) diag.downloadedChunkSize += sub.length;
        logger.info({ videoId, cacheHit: "head-full", bytes: sub.length }, "[TELEGRAM STREAM] MTProto micro-slice cache hit");
        return;
      }

      // Case A2: Complete hit in cached tail (moov) slice
      if (
        sliceEntry.tail &&
        start >= sliceEntry.tail.start &&
        end < sliceEntry.tail.start + sliceEntry.tail.buffer.length
      ) {
        const relStart = start - sliceEntry.tail.start;
        const sub = sliceEntry.tail.buffer.subarray(relStart, relStart + contentLength);
        const ct = resolveStreamContentType(resolvedMimeType || sliceEntry.mimeType, sub, start);
        if (ct.rejectedReason) {
          throw new Error(`${ct.errorCode ?? "VIDEO_METADATA_INVALID"}: ${ct.rejectedReason}`);
        }
        if (diag) {
          diag.telegramDocumentId = sliceEntry.documentId ?? diag.telegramDocumentId;
          diag.dcId = sliceEntry.dcId ?? diag.dcId;
          diag.contentType = ct.contentType;
        }
        setStreamingResponseHeaders(res, {
          contentType: ct.contentType,
          contentLength,
          fileSize,
          start,
          end,
          isPartial,
        });
        await writeBufferWithBackpressure(res, sub, isAborted);
        if (diag) diag.downloadedChunkSize += sub.length;
        logger.info({ videoId, cacheHit: "tail-full", bytes: sub.length }, "[TELEGRAM STREAM] MTProto micro-slice cache hit");
        return;
      }

      // Case B: Prefix hit in cached head slice followed by remaining MTProto tail
      if (sliceEntry.head && start >= 0 && start < sliceEntry.head.length && end >= sliceEntry.head.length) {
        const prefix = sliceEntry.head.subarray(start);
        const ct = resolveStreamContentType(resolvedMimeType || sliceEntry.mimeType, prefix, start);
        if (ct.rejectedReason) {
          throw new Error(`${ct.errorCode ?? "VIDEO_METADATA_INVALID"}: ${ct.rejectedReason}`);
        }
        if (diag) {
          diag.telegramDocumentId = sliceEntry.documentId ?? diag.telegramDocumentId;
          diag.dcId = sliceEntry.dcId ?? diag.dcId;
          diag.contentType = ct.contentType;
        }
        setStreamingResponseHeaders(res, {
          contentType: ct.contentType,
          contentLength,
          fileSize,
          start,
          end,
          isPartial,
        });
        await writeBufferWithBackpressure(res, prefix, isAborted);
        if (diag) diag.downloadedChunkSize += prefix.length;

        // Allow client disconnect/probe close (e.g. non-faststart ftyp check) to cancel cleanly
        // before dispatching additional MTProto chunk RPCs.
        await new Promise((r) => setImmediate(r));
        if (isAborted()) {
          logger.info({ videoId, start, end, cacheHit: "head-prefix-aborted" }, "[TELEGRAM STREAM] Client closed after head prefix");
          return;
        }

        const nextStart = sliceEntry.head.length;
        streamResult = await raceStreamTimeout(
          getMtProtoFileStream(chatId, messageId, nextStart, isPartial ? end : null),
          tracker.signal,
          STREAM_CHUNK_TIMEOUT_MS,
          "MTProto continuation init",
        );
        if (diag) {
          diag.telegramDocumentId = streamResult.documentId ?? diag.telegramDocumentId;
          diag.dcId = streamResult.dcId ?? diag.dcId;
        }
        if (isAborted()) {
          await streamResult.chunks.return(undefined).catch(() => {});
          return;
        }
        await pipeGeneratorWithBackpressure(
          streamResult.chunks,
          res,
          isAborted,
          tracker.signal,
          (written) => {
            if (diag) diag.downloadedChunkSize += written;
          },
        );
        if (diag && streamResult) {
          const s = streamResult.getStats();
          diag.dcId = s.dcId ?? diag.dcId;
          diag.retryCount = Math.max(diag.retryCount, s.retryCount);
          diag.fileReferenceRecoveryStatus = s.fileReferenceRecoveryStatus;
          if (s.lastMtprotoErrorType) diag.mtprotoErrorType = s.lastMtprotoErrorType;
        }
        logger.info({ videoId, cacheHit: "head-prefix", aborted: isAborted() }, "[TELEGRAM STREAM] MTProto download completed");
        return;
      }
    }

    streamResult = await raceStreamTimeout(
      getMtProtoFileStream(chatId, messageId, start, isPartial ? end : null),
      tracker.signal,
      STREAM_CHUNK_TIMEOUT_MS,
      "MTProto stream init",
    );
    if (diag) {
      diag.telegramDocumentId = streamResult.documentId ?? diag.telegramDocumentId;
      diag.dcId = streamResult.dcId ?? diag.dcId;
    }
    if (isAborted()) {
      await streamResult.chunks.return(undefined).catch(() => {});
      return;
    }

    const firstChunk = await raceStreamTimeout(
      streamResult.chunks.next(),
      tracker.signal,
      STREAM_CHUNK_TIMEOUT_MS,
      "MTProto first chunk",
    );
    if (isAborted()) {
      await streamResult.chunks.return(undefined).catch(() => {});
      return;
    }
    if (firstChunk.done) {
      throw new Error("MTProto returned no video data");
    }

    // Cache valid head chunk (>= 64 KB or full small file) so subsequent bytes=40-
    // requests after tail moov probe reuse offset 0..512KB immediately from RAM.
    if (start === 0 && (firstChunk.value.length >= 65_536 || firstChunk.value.length === fileSize)) {
      const entry = getOrCreateSliceEntry(videoId, {
        fileSize,
        mimeType: resolvedMimeType || streamResult.mimeType,
        documentId: streamResult.documentId,
        dcId: streamResult.dcId,
      });
      if (!entry.head) {
        entry.head = Buffer.from(firstChunk.value.subarray(0, Math.min(firstChunk.value.length, HEAD_SLICE_BYTES)));
      }
    }

    const ct = resolveStreamContentType(resolvedMimeType || streamResult.mimeType, firstChunk.value, start);
    if (ct.rejectedReason) {
      await streamResult.chunks.return(undefined).catch(() => {});
      throw new Error(`${ct.errorCode ?? "VIDEO_METADATA_INVALID"}: ${ct.rejectedReason}`);
    }
    if (ct.hasUnsupportedCodec && diag) {
      logger.warn(
        { videoId, unsupportedCodecs: ct.unsupportedCodecs },
        "[TELEGRAM STREAM] Detected potentially unsupported codec in MP4 container",
      );
      diag.mtprotoErrorType = `CODEC:${(ct.unsupportedCodecs ?? []).join(",")}`;
    }
    if (diag) diag.contentType = ct.contentType;

    // ── Set response headers only after MTProto + media bytes are confirmed ──
    setStreamingResponseHeaders(res, {
      contentType: ct.contentType,
      contentLength,
      fileSize,
      start,
      end,
      isPartial,
    });

    const captureTail =
      fileSize > HEAD_SLICE_BYTES &&
      start >= fileSize - TAIL_SLICE_BYTES &&
      end === fileSize - 1 &&
      contentLength >= 65_536 &&
      contentLength <= TAIL_SLICE_BYTES;
    const tailParts: Buffer[] | null = captureTail ? [] : null;

    async function* streamWithPrefetchedChunk(): AsyncGenerator<Buffer> {
      try {
        if (tailParts) tailParts.push(firstChunk.value);
        yield firstChunk.value;
        for await (const chunk of streamResult!.chunks) {
          if (tailParts) tailParts.push(chunk);
          yield chunk;
        }
      } finally {
        await streamResult!.chunks.return(undefined).catch(() => {});
      }
    }

    await pipeGeneratorWithBackpressure(
      streamWithPrefetchedChunk(),
      res,
      isAborted,
      tracker.signal,
      (written) => {
        if (diag) diag.downloadedChunkSize += written;
      },
    );

    if (tailParts && !isAborted() && tailParts.length > 0) {
      const combined = tailParts.length === 1 ? tailParts[0] : Buffer.concat(tailParts);
      if (combined.length === contentLength) {
        const entry = getOrCreateSliceEntry(videoId, {
          fileSize,
          mimeType: ct.contentType,
          documentId: streamResult.documentId,
          dcId: streamResult.dcId,
        });
        if (!entry.tail || entry.tail.start > start) {
          entry.tail = { start, buffer: combined };
        }
      }
    }

    if (diag && streamResult) {
      const s = streamResult.getStats();
      diag.dcId = s.dcId ?? diag.dcId;
      diag.retryCount = Math.max(diag.retryCount, s.retryCount);
      diag.fileReferenceRecoveryStatus = s.fileReferenceRecoveryStatus;
      if (s.lastMtprotoErrorType) diag.mtprotoErrorType = s.lastMtprotoErrorType;
    }
    logger.info({ videoId, aborted: isAborted() }, "[TELEGRAM STREAM] MTProto download completed");
  } catch (err: any) {
    if (streamResult) {
      if (diag) {
        const s = streamResult.getStats();
        diag.dcId = s.dcId ?? diag.dcId;
        diag.retryCount = Math.max(diag.retryCount, s.retryCount);
        diag.fileReferenceRecoveryStatus = s.fileReferenceRecoveryStatus;
        if (s.lastMtprotoErrorType) diag.mtprotoErrorType = s.lastMtprotoErrorType;
      }
      await streamResult.chunks.return(undefined).catch(() => {});
    }
    if (err?.name === "AbortError" || isAborted()) {
      logger.info({ videoId, start, end }, "[TELEGRAM STREAM] MTProto request aborted by client");
      return;
    }
    if (diag && !diag.errorCategory) {
      const classified = classifyStreamError(err);
      diag.errorCategory = classified.category;
      diag.mtprotoErrorType = diag.mtprotoErrorType ?? classified.mtprotoErrorType;
    }
    logger.error(
      { err: err instanceof Error ? err.message : String(err), videoId, chatId, messageId },
      "[TELEGRAM] MTProto streaming error",
    );
    if (res.headersSent) res.destroy();
    throw err;
  } finally {
    tracker.cleanup();
    if (res.headersSent && !isAborted() && !res.writableEnded) res.end();
  }
}

// ── Network error detection ─────────────────────────────────────────────────

/** Check if an error message indicates a network/connection failure. */
function isNetworkError(msg: string): boolean {
  const lower = msg.toLowerCase();
  return (
    lower.includes("fetch failed") ||
    lower.includes("econnrefused") ||
    lower.includes("etimedout") ||
    lower.includes("enotfound") ||
    lower.includes("eai_again")
  );
}

// ═══════════════════════════════════════════════════════════════════════════
// LOCAL FILE STREAMING PATH (Local Bot API Server with --local)
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Stream a video from the local filesystem when the local Bot API server
 * (with --local flag) returns an absolute file path. The --local flag stores
 * files on disk but doesn't serve them via HTTP, so we read them directly.
 */
async function streamLocalFile(
  params: StreamParams,
  fileInfo: TelegramFileInfo,
): Promise<void> {
  const { videoId, mimeType, res, rangeHeader, diag } = params;
  const filePath = fileInfo.filePath;
  if (diag) diag.provider = "local_bot_api";

  let fileSize: number;
  try {
    const stat = statSync(filePath);
    fileSize = stat.size;
  } catch {
    logger.warn({ videoId, filePath }, "[TELEGRAM STREAM] Local file not found, falling back to HTTP");
    return streamViaBotApiHttp(params, fileInfo);
  }

  logger.info({ videoId, fileSize, provider: "local-file" }, "[TELEGRAM STREAM] Local file path selected");

  const effectiveRange = resolveEffectiveStreamRange(rangeHeader, fileSize);
  if (!effectiveRange.ok) {
    if (diag) {
      diag.streamStatus = 416;
      diag.errorCategory = "VIDEO_RANGE_INVALID";
    }
    res.status(416).setHeader("Content-Range", `bytes */${fileSize}`);
    res.end();
    return;
  }
  const range = effectiveRange.range;

  const start = range ? range.start : 0;
  const end = range ? range.end : fileSize - 1;
  const contentLength = end - start + 1;
  const isPartial = !!range;
  const resolvedCt = getVideoContentType(mimeType);
  if (diag) {
    diag.requestedByteRange = range ? `bytes=${start}-${end}` : `bytes=0-${end} (full)`;
    diag.streamStatus = isPartial ? 206 : 200;
    diag.contentType = resolvedCt;
  }

  setStreamingResponseHeaders(res, {
    contentType: resolvedCt,
    contentLength,
    fileSize,
    start,
    end,
    isPartial,
  });

  const tracker = attachAbortTracker(res);
  const isAborted = tracker.isAborted;

  try {
    const stream = createReadStream(filePath, { start, end });
    await new Promise<void>((resolve, reject) => {
      stream.on("data", (chunk: Buffer) => {
        if (isAborted()) { stream.destroy(); return; }
        if (diag) diag.downloadedChunkSize += chunk.length;
        if (!res.write(chunk)) {
          stream.pause();
          res.once("drain", () => stream.resume());
        }
      });
      stream.on("end", resolve);
      stream.on("error", reject);
      tracker.signal.addEventListener("abort", () => { stream.destroy(); resolve(); }, { once: true });
    });
    logger.info({ videoId }, "[TELEGRAM STREAM] Local file stream completed");
  } catch (err) {
    logger.error(
      { err: err instanceof Error ? err.message : String(err), videoId },
      "[TELEGRAM] Local file streaming error",
    );
    if (!res.headersSent) {
      handleStreamError(err, res, diag);
    }
  } finally {
    tracker.cleanup();
    if (res.headersSent && !isAborted() && !res.writableEnded) res.end();
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// BOT API STREAMING PATH
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Stream a video via Bot API. Dispatches to local file reading (when the local
 * Bot API server with --local returns an absolute path) or HTTP fetch.
 */
async function streamViaBotApi(params: StreamParams): Promise<void> {
  const { fileId, videoId, diag } = params;
  if (!fileId) {
    throw new Error("Telegram Bot API streaming requires a file_id");
  }
  if (diag) {
    diag.provider = isLocalBotApiConfigured() ? "local_bot_api" : "bot_api";
  }

  let fileInfo;
  try {
    fileInfo = await getCachedFileInfo(fileId);
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);

    if (isLocalBotApiConfigured() && (isMtProtoReady() || isMtProtoConfigured()) && isNetworkError(errMsg)) {
      if (diag) diag.retryCount += 1;
      logger.warn({ videoId }, "[TELEGRAM] Local Bot API Server unreachable, falling back to MTProto");
      await streamViaMtProto(params);
      return;
    }

    if ((isMtProtoReady() || isMtProtoConfigured()) && (errMsg.includes("too big") || errMsg.includes("file is too big"))) {
      if (diag) diag.retryCount += 1;
      logger.info({ videoId }, "[TELEGRAM] File too big for Bot API, falling back to MTProto");
      await streamViaMtProto(params);
      return;
    }

    const isFileIdError = errMsg.includes("file_id") ||
      errMsg.includes("file_id_not_found") ||
      errMsg.includes("file_id_expired") ||
      errMsg.includes("wrong file_id") ||
      errMsg.includes("bad file_id");

    if (isFileIdError) {
      logger.info({ videoId, chatId: params.chatId, messageId: params.messageId }, "[TELEGRAM] getFile failed (file_id issue), trying refresh");
      const newFileId = await refreshFileId(params.chatId, params.messageId);

      if (newFileId) {
        if (diag) {
          diag.retryCount += 1;
          diag.fileReferenceRecoveryStatus = "recovered";
        }
        await db.update(telegramVideosTable).set({
          telegramFileId: newFileId,
          updatedAt: new Date(),
        }).where(eq(telegramVideosTable.id, videoId)).catch(() => {});

        invalidateFileInfoCache(fileId);

        try {
          fileInfo = await getCachedFileInfo(newFileId);
        } catch (err2) {
          if (diag) diag.fileReferenceRecoveryStatus = "failed";
          logger.error({ err: err2 instanceof Error ? err2.message : String(err2) }, "[TELEGRAM] Refreshed getFile also failed");
          handleStreamError(err2, params.res, diag);
          return;
        }
      } else {
        if (diag) diag.fileReferenceRecoveryStatus = "failed";
        handleStreamError(err, params.res, diag);
        return;
      }
    } else {
      handleStreamError(err, params.res, diag);
      return;
    }
  }

  if (!fileInfo) {
    if (diag) {
      diag.streamStatus = 502;
      diag.errorCategory = "VIDEO_STREAM_FAILED";
    }
    params.res.status(502).json({
      error: "Unable to get file info from Telegram",
      errorCode: "VIDEO_STREAM_FAILED",
    });
    return;
  }

  logger.info({ videoId }, "[TELEGRAM STREAM] getFile succeeded");

  if (isLocalFilePath(fileInfo.filePath)) {
    await streamLocalFile(params, fileInfo);
    return;
  }

  await streamViaBotApiHttp(params, fileInfo);
}

/**
 * Stream a video via Bot API HTTP fetch (standard Bot API or local server
 * without --local). Range requests are forwarded to Telegram; the upstream
 * response status (200 vs 206) is carefully validated to ensure the correct
 * bytes are streamed.
 *
 * If getFile fails with "file is too big" and MTProto is available, the
 * caller (streamTelegramVideo) will have already dispatched to the MTProto
 * path. This function is only reached when MTProto is not available or has
 * already failed.
 */
async function streamViaBotApiHttp(params: StreamParams, fileInfo: TelegramFileInfo): Promise<void> {
  const { videoId, mimeType, res, rangeHeader, diag } = params;

  logger.info({ videoId }, "[TELEGRAM STREAM] getFile succeeded (HTTP path)");

  const fileSize = fileInfo.fileSize;
  const fileUrl = getFileUrl(fileInfo.filePath);

  // ── Parse & validate the browser's Range request ──────────────────────────
  const effectiveRange = resolveEffectiveStreamRange(rangeHeader, fileSize);
  if (!effectiveRange.ok) {
    if (diag) {
      diag.streamStatus = 416;
      diag.errorCategory = "VIDEO_RANGE_INVALID";
    }
    res.status(416).setHeader("Content-Range", `bytes */${fileSize}`);
    res.end();
    return;
  }
  const range = effectiveRange.range;

  const start = range ? range.start : 0;
  const end = range ? range.end : fileSize - 1;
  const contentLength = end - start + 1;
  const isPartial = !!range;
  if (diag) {
    diag.requestedByteRange = range ? `bytes=${start}-${end}` : `bytes=0-${end} (full)`;
    diag.streamStatus = isPartial ? 206 : 200;
  }

  const downloadController = new AbortController();
  const tracker = attachAbortTracker(res, () => downloadController.abort());
  const isAborted = tracker.isAborted;

  try {
    const fetchHeaders: Record<string, string> = {};
    if (isPartial || start > 0) {
      fetchHeaders["Range"] = `bytes=${start}-${end}`;
    }

    const connectTimer = setTimeout(() => downloadController.abort(), 120_000);

    let response: globalThis.Response;
    try {
      response = await fetch(fileUrl, {
        headers: fetchHeaders,
        signal: downloadController.signal,
      });
    } catch (fetchErr: any) {
      clearTimeout(connectTimer);
      if (isAborted()) return;
      if (fetchErr?.name === "AbortError") {
        throw new Error("File download timeout — server terlalu lambat merespons (mungkin file terlalu besar)");
      }
      throw fetchErr;
    }
    clearTimeout(connectTimer);

    const requestedRange = isPartial || start > 0;
    const upstreamStatus = response.status;

    logger.info({ videoId, upstreamStatus, requestedRange }, "[TELEGRAM STREAM] upstream status");

    if (upstreamStatus >= 400) {
      if ((upstreamStatus === 404 || upstreamStatus === 410) && params.fileId) {
        invalidateFileInfoCache(params.fileId);
      }
      throw new Error(`Telegram file download failed: HTTP ${upstreamStatus}`);
    }

    const body = response.body;
    if (!body) {
      throw new Error("Telegram file response has no body");
    }

    const reader = body.getReader();

    if (requestedRange && upstreamStatus === 206) {
      const upstreamContentRange = response.headers.get("content-range") || "";
      const upstreamContentLength = parseInt(response.headers.get("content-length") || "", 10);

      const expectedRange = `bytes ${start}-${end}/${fileSize}`;
      const rangeMatches = upstreamContentRange === expectedRange ||
        upstreamContentRange === `bytes ${start}-${end}/*`;

      if (!rangeMatches) {
        logger.warn(
          { expected: expectedRange, got: upstreamContentRange, videoId },
          "[TELEGRAM] Upstream Content-Range mismatch",
        );
        reader.cancel().catch(() => {});
        if (!res.headersSent) {
          if (diag) {
            diag.streamStatus = 502;
            diag.errorCategory = "VIDEO_RANGE_INVALID";
          }
          res.status(502).json({ error: "Range mismatch dari Telegram", errorCode: "VIDEO_RANGE_INVALID" });
        }
        return;
      }

      if (!Number.isNaN(upstreamContentLength) && upstreamContentLength !== contentLength) {
        logger.warn(
          { expected: contentLength, got: upstreamContentLength, videoId },
          "[TELEGRAM] Upstream Content-Length mismatch on 206",
        );
        reader.cancel().catch(() => {});
        if (!res.headersSent) {
          if (diag) {
            diag.streamStatus = 502;
            diag.errorCategory = "VIDEO_RANGE_INVALID";
          }
          res.status(502).json({ error: "Content-Length mismatch dari Telegram", errorCode: "VIDEO_RANGE_INVALID" });
        }
        return;
      }

      const firstRead = await raceStreamTimeout(reader.read(), tracker.signal, STREAM_CHUNK_TIMEOUT_MS, "Bot API first chunk");
      const firstBytes = firstRead.value ? Buffer.from(firstRead.value) : null;
      const ct = resolveStreamContentType(mimeType, firstBytes, start);
      if (ct.rejectedReason) {
        reader.cancel().catch(() => {});
        throw new Error(`${ct.errorCode ?? "VIDEO_METADATA_INVALID"}: ${ct.rejectedReason}`);
      }
      if (diag) diag.contentType = ct.contentType;

      setStreamingResponseHeaders(res, {
        contentType: ct.contentType,
        contentLength,
        fileSize,
        start,
        end,
        isPartial: true,
      });

      if (!firstRead.done) {
        await pipeWithBackpressure(reader, res, isAborted, tracker.signal, firstRead.value, (written) => {
          if (diag) diag.downloadedChunkSize += written;
        });
      }
    } else if (requestedRange && upstreamStatus === 200) {
      const ctInitial = getVideoContentType(mimeType);
      if (diag) diag.contentType = ctInitial;
      setStreamingResponseHeaders(res, {
        contentType: ctInitial,
        contentLength,
        fileSize,
        start,
        end,
        isPartial: true,
      });
      logger.info(
        { videoId, fileSize, start, end, upstreamStatus },
        "[TELEGRAM] Upstream returned 200 for Range — skipping leading bytes and serving requested range",
      );
      const bytesToStream = end - start + 1;
      let bytesSkipped = 0;
      let bytesSent = 0;

      try {
        while (!isAborted()) {
          const { done, value } = await raceStreamTimeout(reader.read(), tracker.signal, STREAM_CHUNK_TIMEOUT_MS, "Bot API skip read");
          if (done) break;
          if (!value) continue;

          let chunk = Buffer.from(value);

          if (bytesSkipped < start) {
            const toSkip = Math.min(start - bytesSkipped, chunk.length);
            chunk = chunk.subarray(toSkip);
            bytesSkipped += toSkip;
            if (chunk.length === 0) continue;
          }

          const remaining = bytesToStream - bytesSent;
          if (remaining <= 0) break;

          if (chunk.length > remaining) {
            chunk = chunk.subarray(0, remaining) as Buffer;
            bytesSent += remaining;
            if (diag) diag.downloadedChunkSize += remaining;
            if (!res.write(chunk)) {
              await new Promise<void>(resolve => {
                const doneFn = () => { res.off("close", doneFn); res.off("drain", doneFn); resolve(); };
                res.once("drain", doneFn);
                res.once("close", doneFn);
              });
            }
            break;
          }

          bytesSent += chunk.length;
          if (diag) diag.downloadedChunkSize += chunk.length;
          if (!res.write(chunk)) {
            await new Promise<void>(resolve => {
              const doneFn = () => { res.off("close", doneFn); res.off("drain", doneFn); resolve(); };
              res.once("drain", doneFn);
              res.once("close", doneFn);
            });
          }
        }
      } catch (err: any) {
        if (err?.name !== "AbortError" && !isAborted()) throw err;
      } finally {
        if (isAborted()) reader.cancel().catch(() => {});
      }
    } else {
      const firstRead = await raceStreamTimeout(reader.read(), tracker.signal, STREAM_CHUNK_TIMEOUT_MS, "Bot API first chunk");
      const firstBytes = firstRead.value ? Buffer.from(firstRead.value) : null;
      const ct = resolveStreamContentType(mimeType, firstBytes, start);
      if (ct.rejectedReason) {
        reader.cancel().catch(() => {});
        throw new Error(`${ct.errorCode ?? "VIDEO_METADATA_INVALID"}: ${ct.rejectedReason}`);
      }
      if (diag) diag.contentType = ct.contentType;

      setStreamingResponseHeaders(res, {
        contentType: ct.contentType,
        contentLength,
        fileSize,
        start,
        end,
        isPartial,
      });
      if (!firstRead.done) {
        await pipeWithBackpressure(reader, res, isAborted, tracker.signal, firstRead.value, (written) => {
          if (diag) diag.downloadedChunkSize += written;
        });
      }
    }
  } catch (err) {
    if (isAborted()) {
      return;
    }
    const errMsg = err instanceof Error ? err.message : String(err);

    if ((isMtProtoReady() || isMtProtoConfigured()) && !res.headersSent) {
      if (diag) diag.retryCount += 1;
      logger.warn(
        { err: errMsg, videoId },
        "[TELEGRAM] Bot API streaming failed, falling back to MTProto",
      );
      await streamViaMtProto(params);
      return;
    }

    logger.error(
      { err: errMsg, videoId },
      "[TELEGRAM] Streaming error",
    );
    if (!res.headersSent) {
      handleStreamError(err, res, diag);
    }
  } finally {
    tracker.cleanup();
    if (res.headersSent && !isAborted() && !res.writableEnded) res.end();
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// ERROR HANDLING
// ═══════════════════════════════════════════════════════════════════════════

function handleStreamError(err: unknown, res: Response, diag?: StreamDiagContext): void {
  const msg = err instanceof Error ? err.message : String(err);
  const classified = classifyStreamError(err);

  if (msg.includes("too big") || msg.includes("file is too big")) {
    const mtProtoReady = isMtProtoReady();
    const usingLocalServer = isLocalBotApiConfigured();
    if (diag) {
      diag.streamStatus = 413;
      diag.errorCategory = "VIDEO_STREAM_FAILED";
      diag.mtprotoErrorType = classified.mtprotoErrorType;
    }
    res.status(413).json({
      error: "File terlalu besar untuk streaming via Bot API standar",
      errorCode: "VIDEO_STREAM_FAILED",
      detail: mtProtoReady
        ? "File melebihi batas Bot API (20 MB). MTProto seharusnya digunakan tetapi gagal."
        : usingLocalServer
          ? "File melebihi batas yang dapat ditangani oleh server."
          : "Telegram Bot API standar membatasi download file hingga 20 MB. " +
            "Set TELEGRAM_API_ID dan TELEGRAM_API_HASH untuk mengaktifkan MTProto streaming " +
            "yang mendukung file berukuran besar tanpa batas 20 MB.",
    });
    return;
  }

  if (classified.category === "TELEGRAM_FLOOD_WAIT") {
    if (diag) {
      diag.streamStatus = 429;
      diag.errorCategory = classified.category;
      diag.mtprotoErrorType = classified.mtprotoErrorType;
    }
    res.status(429).json({
      error: "Rate limit tercapai",
      errorCode: classified.category,
      detail: "Telegram membatasi jumlah request. Coba lagi dalam beberapa saat.",
    });
    return;
  }

  if (msg.includes("file_id") || msg.includes("file_id_not_found") || classified.category === "TELEGRAM_FILE_REFERENCE_EXPIRED") {
    if (diag) {
      diag.streamStatus = 502;
      diag.errorCategory = classified.category;
      diag.mtprotoErrorType = classified.mtprotoErrorType;
      diag.fileReferenceRecoveryStatus = "failed";
    }
    res.status(502).json({
      error: "Referensi file Telegram kadaluarsa",
      errorCode: classified.category,
      detail: "Referensi file Telegram kadaluarsa dan tidak dapat diperbarui saat ini.",
    });
    return;
  }

  if (classified.category === "MTPROTO_CONNECTION_FAILED" || classified.category === "MTPROTO_AUTH_FAILED") {
    if (diag) {
      diag.streamStatus = 503;
      diag.errorCategory = classified.category;
      diag.mtprotoErrorType = classified.mtprotoErrorType;
    }
    res.status(503).json({
      error: "MTProto tidak tersedia",
      errorCode: classified.category,
      detail: "Layanan MTProto belum siap atau gagal terhubung ke Telegram.",
    });
    return;
  }

  if (classified.category === "TELEGRAM_FILE_NOT_FOUND") {
    if (diag) {
      diag.streamStatus = 404;
      diag.errorCategory = classified.category;
      diag.mtprotoErrorType = classified.mtprotoErrorType;
    }
    res.status(404).json({
      error: "Video tidak ditemukan di Telegram",
      errorCode: classified.category,
      detail: "Pesan Telegram tidak dapat diakses atau file sudah dihapus.",
    });
    return;
  }

  if (classified.category === "VIDEO_RANGE_INVALID") {
    if (diag) {
      diag.streamStatus = 416;
      diag.errorCategory = classified.category;
      diag.mtprotoErrorType = classified.mtprotoErrorType;
    }
    res.status(416).json({
      error: "Rentang byte video tidak valid",
      errorCode: classified.category,
      detail: classified.message,
    });
    return;
  }

  if (diag) {
    diag.streamStatus = 502;
    diag.errorCategory = classified.category;
    diag.mtprotoErrorType = classified.mtprotoErrorType;
  }
  res.status(502).json({
    error: "Gagal mengambil file dari Telegram",
    errorCode: classified.category,
    detail: "Terjadi kesalahan saat menghubungi Telegram. Coba lagi nanti.",
  });
}
