/**
 * Video Stream & Range Diagnostic Helper
 *
 * Inspects HTTP response headers and a strictly bounded partial byte slice
 * (default 4 KB, max 64 KB) for a specific video ID across both Telegram
 * streams and external/object-storage URLs.
 *
 * Security & resource guarantees:
 * - Never buffers entire video files in RAM (bounded reader + abort on limit).
 * - Never exposes raw Telegram file IDs, bot tokens, or signed query strings.
 * - Enforces public-network SSRF checks (including DNS resolution and safe
 *   redirect validation) before fetching external video URLs.
 */
import crypto from "node:crypto";
import dns from "node:dns/promises";
import { EventEmitter } from "node:events";
import type { Response } from "express";
import { db, telegramSourcesTable, telegramVideosTable, videosTable } from "@workspace/db";
import { and, eq, isNull } from "drizzle-orm";
import { streamTelegramVideo } from "./telegram/streamer";
import { enqueueStream } from "./telegram/stream-queue";
import { isMtProtoConfigured, isMtProtoReady } from "./telegram/mtproto";
import { isPrivateOrReservedIp } from "./telegram/webhook-url";

const DEFAULT_DIAGNOSTIC_BYTES = 4096;
const MAX_DIAGNOSTIC_BYTES = 65536;
const EXTERNAL_FETCH_TIMEOUT_MS = 8000;
const MAX_REDIRECT_HOPS = 3;

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RANGE_QUERY_REGEX = /^bytes=(\d+)-(\d*)$/i;

export interface ParsedByteRangeRequest {
  rangeHeader: string;
  start: number;
  end: number;
  requestedLength: number;
}

export function isValidUuid(value: string): boolean {
  return UUID_REGEX.test(value);
}

export function sanitizeDiagnosticErrorMessage(err: unknown, fallback: string): string {
  const raw = err instanceof Error ? err.message : typeof err === "string" ? err : fallback;
  if (!raw || !raw.trim()) return fallback;
  return raw
    .replace(/bot\d+:[A-Za-z0-9_-]+/g, "bot[REDACTED]")
    .replace(/(https?:\/\/[^\s?]+)\?[^\s"']+/gi, "$1?[REDACTED]");
}

/**
 * Parse and bound an explicit `?range=` query parameter.
 * Always produces a closed, bounded byte range capped at MAX_DIAGNOSTIC_BYTES
 * so diagnostic calls cannot trigger unbounded downloads.
 */
export function parseDiagnosticRange(
  rawRange?: string | null,
  rawMaxBytes?: string | number | null,
): { ok: true; range: ParsedByteRangeRequest } | { ok: false; error: string } {
  let maxBytes = DEFAULT_DIAGNOSTIC_BYTES;
  if (rawMaxBytes !== undefined && rawMaxBytes !== null && String(rawMaxBytes).trim() !== "") {
    const parsedMax = Number(rawMaxBytes);
    if (!Number.isInteger(parsedMax) || parsedMax < 64 || parsedMax > MAX_DIAGNOSTIC_BYTES) {
      return {
        ok: false,
        error: `Parameter maxBytes harus berupa integer antara 64 dan ${MAX_DIAGNOSTIC_BYTES}.`,
      };
    }
    maxBytes = parsedMax;
  }

  if (!rawRange || !rawRange.trim()) {
    return {
      ok: true,
      range: {
        rangeHeader: `bytes=0-${maxBytes - 1}`,
        start: 0,
        end: maxBytes - 1,
        requestedLength: maxBytes,
      },
    };
  }

  const match = RANGE_QUERY_REGEX.exec(rawRange.trim());
  if (!match) {
    return {
      ok: false,
      error: "Format range tidak valid. Gunakan format RFC 9110 seperti bytes=0-4095.",
    };
  }

  const start = Number(match[1]);
  const end = match[2] ? Number(match[2]) : start + maxBytes - 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start) {
    return {
      ok: false,
      error: "Nilai offset range tidak valid.",
    };
  }

  const requestedLength = end - start + 1;
  if (requestedLength > MAX_DIAGNOSTIC_BYTES) {
    return {
      ok: false,
      error: `Ukuran range diagnostik dibatasi maksimal ${MAX_DIAGNOSTIC_BYTES} bytes.`,
    };
  }

  return {
    ok: true,
    range: {
      rangeHeader: `bytes=${start}-${end}`,
      start,
      end,
      requestedLength,
    },
  };
}

export interface Mp4ByteInspection {
  isIsoBmff: boolean;
  hasFtypBox: boolean;
  majorBrand: string | null;
  compatibleBrands: string[];
  topLevelBoxes: Array<{ type: string; offset: number; size: number }>;
  fastStartLikely: boolean | null;
  moovAtTailLikely: boolean;
  detectedCodecMarkers: string[];
  looksLikeH264Mp4: boolean;
  textContentKind: "html" | "json" | "hls_m3u8" | "text" | null;
}

const KNOWN_CODEC_MARKERS = [
  "avc1",
  "avc3",
  "avcC",
  "hvc1",
  "hev1",
  "mp4a",
  "esds",
  "vp09",
  "av01",
  "ac-3",
  "ec-3",
] as const;

/**
 * Inspect partial MP4 / media bytes for ISO BMFF boxes (`ftyp`, `moov`, `mdat`)
 * and H.264/AAC codec markers, or detect accidental HTML/JSON error bodies.
 */
export function inspectPartialMediaBytes(buf: Buffer): Mp4ByteInspection {
  if (buf.length === 0) {
    return {
      isIsoBmff: false,
      hasFtypBox: false,
      majorBrand: null,
      compatibleBrands: [],
      topLevelBoxes: [],
      fastStartLikely: null,
      moovAtTailLikely: false,
      detectedCodecMarkers: [],
      looksLikeH264Mp4: false,
      textContentKind: null,
    };
  }

  // Detect non-media text payloads returned instead of binary video
  const headText = buf.subarray(0, Math.min(buf.length, 512)).toString("utf8").trimStart();
  const lowerHead = headText.toLowerCase();
  let textContentKind: Mp4ByteInspection["textContentKind"] = null;
  if (lowerHead.startsWith("<!doctype") || lowerHead.startsWith("<html") || lowerHead.startsWith("<?xml")) {
    textContentKind = "html";
  } else if (headText.startsWith("#EXTM3U")) {
    textContentKind = "hls_m3u8";
  } else if (headText.startsWith("{") || headText.startsWith("[")) {
    textContentKind = "json";
  }

  // Walk top-level ISO BMFF boxes present inside this byte slice
  const topLevelBoxes: Array<{ type: string; offset: number; size: number }> = [];
  let hasFtypBox = false;
  let majorBrand: string | null = null;
  const compatibleBrands: string[] = [];

  let cursor = 0;
  let steps = 0;
  while (cursor + 8 <= buf.length && steps < 64) {
    steps += 1;
    const rawSize = buf.readUInt32BE(cursor);
    const boxType = buf.subarray(cursor + 4, cursor + 8).toString("ascii");

    // Box FourCC must be printable ASCII
    if (!/^[\x20-\x7e]{4}$/.test(boxType)) {
      break;
    }

    let boxSize = rawSize;
    let headerLen = 8;
    if (rawSize === 1 && cursor + 16 <= buf.length) {
      const bigSize = buf.readBigUInt64BE(cursor + 8);
      boxSize = bigSize > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(bigSize);
      headerLen = 16;
    } else if (rawSize === 0) {
      boxSize = buf.length - cursor;
    }

    if (boxSize < headerLen) break;
    topLevelBoxes.push({ type: boxType, offset: cursor, size: boxSize });

    if (boxType === "ftyp" && cursor + 16 <= buf.length) {
      hasFtypBox = true;
      const major = buf.subarray(cursor + 8, cursor + 12).toString("ascii").trim();
      if (major) majorBrand = major;
      const brandLimit = Math.min(cursor + boxSize, buf.length);
      for (let b = cursor + 16; b + 4 <= brandLimit; b += 4) {
        const brand = buf.subarray(b, b + 4).toString("ascii").trim();
        if (brand && /^[\x20-\x7e]+$/.test(brand) && !compatibleBrands.includes(brand)) {
          compatibleBrands.push(brand);
        }
      }
    }

    if (cursor + boxSize > buf.length || cursor + boxSize <= cursor) {
      break;
    }
    cursor += boxSize;
  }

  const moovIdx = topLevelBoxes.findIndex((b) => b.type === "moov");
  const mdatIdx = topLevelBoxes.findIndex((b) => b.type === "mdat");
  let fastStartLikely: boolean | null = null;
  let moovAtTailLikely = false;
  if (moovIdx !== -1 && (mdatIdx === -1 || moovIdx < mdatIdx)) {
    fastStartLikely = true;
  } else if (mdatIdx !== -1 && moovIdx === -1) {
    fastStartLikely = false;
    moovAtTailLikely = true;
  }

  // Scan captured slice for H.264 / AAC / codec FourCC markers
  const asciiSlice = buf.toString("latin1");
  const detectedCodecMarkers: string[] = [];
  for (const marker of KNOWN_CODEC_MARKERS) {
    if (asciiSlice.includes(marker)) {
      detectedCodecMarkers.push(marker);
    }
  }

  const isIsoBmff = hasFtypBox || topLevelBoxes.some((b) => b.type === "moov" || b.type === "mdat");
  const looksLikeH264Mp4 =
    hasFtypBox &&
    (compatibleBrands.some((b) => b === "avc1" || b.startsWith("mp4") || b === "isom" || b === "iso2") ||
      detectedCodecMarkers.includes("avc1") ||
      detectedCodecMarkers.includes("avcC"));

  return {
    isIsoBmff,
    hasFtypBox,
    majorBrand,
    compatibleBrands,
    topLevelBoxes,
    fastStartLikely,
    moovAtTailLikely,
    detectedCodecMarkers,
    looksLikeH264Mp4,
    textContentKind,
  };
}

/**
 * In-memory Express Response adapter used to invoke `streamTelegramVideo`
 * directly and capture its status code, headers, and strictly bounded prefix
 * bytes without writing temporary files or touching Bot API secrets.
 */
class CaptureStreamResponse extends EventEmitter {
  statusCode = 200;
  headersSent = false;
  writableEnded = false;
  private readonly headersMap = new Map<string, string>();
  private readonly chunks: Buffer[] = [];
  private capturedBytes = 0;
  private jsonPayload: unknown = undefined;

  constructor(private readonly maxBytes: number) {
    super();
  }

  setHeader(name: string, value: string | number | readonly string[]): this {
    const formatted = Array.isArray(value) ? value.join(", ") : String(value);
    this.headersMap.set(name.toLowerCase(), formatted);
    return this;
  }

  getHeader(name: string): string | undefined {
    return this.headersMap.get(name.toLowerCase());
  }

  status(code: number): this {
    this.statusCode = code;
    this.headersSent = true;
    return this;
  }

  json(body: unknown): this {
    this.headersSent = true;
    this.setHeader("content-type", "application/json");
    this.jsonPayload = body;
    const raw = Buffer.from(JSON.stringify(body), "utf8");
    this.appendChunk(raw);
    this.end();
    return this;
  }

  write(chunk: Uint8Array | string): boolean {
    if (this.writableEnded) return false;
    this.headersSent = true;
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.from(chunk);
    this.appendChunk(buf);
    if (this.capturedBytes >= this.maxBytes) {
      // Stop reading upstream immediately once bounded slice is captured
      this.end();
      this.emit("close");
      return false;
    }
    return true;
  }

  end(chunk?: Uint8Array | string): this {
    if (chunk !== undefined) {
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.from(chunk);
      this.appendChunk(buf);
    }
    this.headersSent = true;
    this.writableEnded = true;
    this.emit("finish");
    return this;
  }

  destroy(): this {
    if (!this.writableEnded) {
      this.writableEnded = true;
      this.emit("close");
    }
    return this;
  }

  private appendChunk(buf: Buffer): void {
    const remaining = this.maxBytes - this.capturedBytes;
    if (remaining <= 0) return;
    const slice = buf.length > remaining ? buf.subarray(0, remaining) : buf;
    this.chunks.push(slice);
    this.capturedBytes += slice.length;
  }

  getHeadersRecord(): Record<string, string> {
    return Object.fromEntries(this.headersMap.entries());
  }

  getBodyBuffer(): Buffer {
    return Buffer.concat(this.chunks);
  }

  getJsonPayload(): unknown {
    return this.jsonPayload;
  }
}

async function assertSafeExternalTarget(rawUrl: string): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("URL sumber video tidak valid.");
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error("Skema URL sumber video harus http atau https.");
  }

  const host = parsed.hostname.toLowerCase().replace(/\.+$/, "");
  if (
    !host ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host === "metadata.google.internal"
  ) {
    throw new Error("Host tujuan tidak diizinkan untuk probe eksternal.");
  }

  if (isPrivateOrReservedIp(host)) {
    throw new Error("Alamat IP privat/loopback tidak diizinkan.");
  }

  let records: Array<{ address: string }>;
  try {
    records = await dns.lookup(host, { all: true });
  } catch {
    throw new Error(`DNS host "${host}" tidak dapat di-resolve.`);
  }
  if (!records.length || records.some((r) => isPrivateOrReservedIp(r.address))) {
    throw new Error(`Host "${host}" mengarah ke alamat IP yang tidak diizinkan.`);
  }

  return parsed;
}

async function fetchExternalPartialRange(
  rawUrl: string,
  rangeHeader: string,
  maxBytes: number,
): Promise<{
  statusCode: number;
  headers: Record<string, string>;
  body: Buffer;
  redactedUrl: string;
  redirectCount: number;
}> {
  let currentUrl = await assertSafeExternalTarget(rawUrl);
  let redirectCount = 0;

  while (true) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), EXTERNAL_FETCH_TIMEOUT_MS);
    let response: globalThis.Response;
    try {
      response = await fetch(currentUrl.toString(), {
        method: "GET",
        headers: { Range: rangeHeader },
        redirect: "manual",
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }

    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("location");
      await response.body?.cancel().catch(() => {});
      if (!location || redirectCount >= MAX_REDIRECT_HOPS) {
        throw new Error("Terlalu banyak pengalihan (redirect) pada URL sumber video.");
      }
      const nextUrl = new URL(location, currentUrl);
      currentUrl = await assertSafeExternalTarget(nextUrl.toString());
      redirectCount += 1;
      continue;
    }

    const headers: Record<string, string> = {};
    for (const [k, v] of response.headers.entries()) {
      headers[k.toLowerCase()] = v;
    }

    const chunks: Buffer[] = [];
    let total = 0;
    if (response.body) {
      const reader = response.body.getReader();
      try {
        while (total < maxBytes) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          const buf = Buffer.from(value);
          const remaining = maxBytes - total;
          chunks.push(buf.length > remaining ? buf.subarray(0, remaining) : buf);
          total += Math.min(buf.length, remaining);
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
    }

    return {
      statusCode: response.status,
      headers,
      body: Buffer.concat(chunks),
      redactedUrl: `${currentUrl.origin}${currentUrl.pathname}`,
      redirectCount,
    };
  }
}

export type StreamDiagnosticResult =
  | { found: false }
  | {
      found: true;
      video: {
        id: string;
        catalogVideoId: string | null;
        telegramVideoId: string | null;
        title: string;
        sourceType: string;
        status: string;
        expectedMimeType: string | null;
        fileSize: number | null;
        targetSummary: string;
      };
      request: {
        rangeHeader: string;
        requestedStart: number;
        requestedEnd: number;
        maxBytes: number;
      };
      response: {
        statusCode: number;
        isPartialContent: boolean;
        headers: Record<string, string>;
        bytesCaptured: number;
        sha256: string;
        bodyPreviewHex: string;
        bodyPreviewBase64: string;
        bodyPreviewText: string | null;
        redirectCount?: number;
      };
      mp4Inspection: Mp4ByteInspection;
      checks: {
        status206: boolean;
        acceptRangesBytes: boolean;
        validContentRange: boolean;
        mp4OrVideoContentType: boolean;
        nonMediaErrorDetected: boolean;
        rangeHandledCorrectly: boolean;
      };
      verdict: "healthy" | "warning" | "error";
      issues: string[];
      recommendations: string[];
    };

export async function runVideoStreamDiagnostic(params: {
  videoId: string;
  range: ParsedByteRangeRequest;
}): Promise<StreamDiagnosticResult> {
  const { videoId, range } = params;

  // 1. Lookup in catalog videosTable first, then fallback to direct telegramVideosTable ID
  const [catalogVideo] = await db
    .select()
    .from(videosTable)
    .where(and(eq(videosTable.id, videoId), isNull(videosTable.deletedAt)))
    .limit(1);

  let telegramVideoId: string | null = null;
  let directExternalUrl: string | null = null;
  let videoTitle = "";
  let sourceType = "external";
  let videoStatus = "unknown";
  let expectedMimeType: string | null = null;
  let knownFileSize: number | null = null;

  if (catalogVideo) {
    videoTitle = catalogVideo.title;
    videoStatus = catalogVideo.status;
    sourceType = catalogVideo.videoSourceType || "external";
    const urlMatch = catalogVideo.videoUrl?.match(/\/api\/(?:telegram-videos\/([0-9a-f-]+)\/stream|telegram\/stream\/([0-9a-f-]+))/i);
    telegramVideoId = catalogVideo.telegramVideoId || urlMatch?.[1] || urlMatch?.[2] || null;
    if (sourceType === "telegram" || telegramVideoId) {
      sourceType = "telegram";
    } else {
      directExternalUrl = catalogVideo.videoUrl?.trim() || null;
    }
  } else {
    telegramVideoId = videoId;
    sourceType = "telegram";
  }

  let statusCode = 500;
  let headers: Record<string, string> = {};
  let bodyBuffer: Buffer = Buffer.alloc(0);
  let targetSummary = "";
  let redirectCount: number | undefined;
  let resolvedId = videoId;

  if (sourceType === "telegram") {
    if (!telegramVideoId) {
      return {
        found: true,
        video: {
          id: videoId,
          catalogVideoId: catalogVideo?.id ?? null,
          telegramVideoId: null,
          title: videoTitle,
          sourceType: "telegram",
          status: videoStatus,
          expectedMimeType: null,
          fileSize: null,
          targetSummary: "internal://telegram-video/missing-id",
        },
        request: {
          rangeHeader: range.rangeHeader,
          requestedStart: range.start,
          requestedEnd: range.end,
          maxBytes: range.requestedLength,
        },
        response: {
          statusCode: 404,
          isPartialContent: false,
          headers: { "content-type": "application/json" },
          bytesCaptured: 0,
          sha256: crypto.createHash("sha256").update("").digest("hex"),
          bodyPreviewHex: "",
          bodyPreviewBase64: "",
          bodyPreviewText: null,
        },
        mp4Inspection: inspectPartialMediaBytes(Buffer.alloc(0)),
        checks: {
          status206: false,
          acceptRangesBytes: false,
          validContentRange: false,
          mp4OrVideoContentType: false,
          nonMediaErrorDetected: true,
          rangeHandledCorrectly: false,
        },
        verdict: "error",
        issues: ["Referensi telegramVideoId tidak ditemukan pada data video ini."],
        recommendations: ["Hubungkan ulang video ke item telegram_videos yang aktif."],
      };
    }

    const [tgRow] = await db
      .select({
        video: telegramVideosTable,
        sourceEnabled: telegramSourcesTable.enabled,
      })
      .from(telegramVideosTable)
      .innerJoin(telegramSourcesTable, eq(telegramVideosTable.telegramSourceId, telegramSourcesTable.id))
      .where(eq(telegramVideosTable.id, telegramVideoId))
      .limit(1);

    if (!tgRow) {
      if (!catalogVideo) return { found: false };
      return {
        found: true,
        video: {
          id: videoId,
          catalogVideoId: catalogVideo.id,
          telegramVideoId,
          title: catalogVideo.title,
          sourceType: "telegram",
          status: "orphaned_reference",
          expectedMimeType: null,
          fileSize: null,
          targetSummary: `internal://telegram-videos/${telegramVideoId}`,
        },
        request: {
          rangeHeader: range.rangeHeader,
          requestedStart: range.start,
          requestedEnd: range.end,
          maxBytes: range.requestedLength,
        },
        response: {
          statusCode: 404,
          isPartialContent: false,
          headers: { "content-type": "application/json" },
          bytesCaptured: 0,
          sha256: crypto.createHash("sha256").update("").digest("hex"),
          bodyPreviewHex: "",
          bodyPreviewBase64: "",
          bodyPreviewText: null,
        },
        mp4Inspection: inspectPartialMediaBytes(Buffer.alloc(0)),
        checks: {
          status206: false,
          acceptRangesBytes: false,
          validContentRange: false,
          mp4OrVideoContentType: false,
          nonMediaErrorDetected: true,
          rangeHandledCorrectly: false,
        },
        verdict: "error",
        issues: ["Baris telegram_videos yang ditunjuk sudah dihapus atau tidak ada di database."],
        recommendations: ["Perbarui video di Admin Videos ke sumber Telegram atau upload storage yang valid."],
      };
    }

    resolvedId = tgRow.video.id;
    videoTitle = videoTitle || tgRow.video.title || "";
    videoStatus = tgRow.video.status;
    expectedMimeType = tgRow.video.mimeType || "video/mp4";
    knownFileSize = tgRow.video.fileSize ?? null;
    targetSummary = `internal://telegram-videos/${tgRow.video.id}/stream`;

    if (!tgRow.sourceEnabled) {
      return {
        found: true,
        video: {
          id: videoId,
          catalogVideoId: catalogVideo?.id ?? null,
          telegramVideoId: tgRow.video.id,
          title: videoTitle,
          sourceType: "telegram",
          status: "source_disabled",
          expectedMimeType,
          fileSize: knownFileSize,
          targetSummary,
        },
        request: {
          rangeHeader: range.rangeHeader,
          requestedStart: range.start,
          requestedEnd: range.end,
          maxBytes: range.requestedLength,
        },
        response: {
          statusCode: 404,
          isPartialContent: false,
          headers: { "content-type": "application/json" },
          bytesCaptured: 0,
          sha256: crypto.createHash("sha256").update("").digest("hex"),
          bodyPreviewHex: "",
          bodyPreviewBase64: "",
          bodyPreviewText: null,
        },
        mp4Inspection: inspectPartialMediaBytes(Buffer.alloc(0)),
        checks: {
          status206: false,
          acceptRangesBytes: false,
          validContentRange: false,
          mp4OrVideoContentType: false,
          nonMediaErrorDetected: true,
          rangeHandledCorrectly: false,
        },
        verdict: "error",
        issues: ["Channel/group sumber Telegram video ini sedang dinonaktifkan."],
        recommendations: ["Aktifkan kembali source Telegram di halaman Admin Telegram Storage."],
      };
    }

    if (!tgRow.video.telegramFileId && !isMtProtoConfigured() && !isMtProtoReady()) {
      return {
        found: true,
        video: {
          id: videoId,
          catalogVideoId: catalogVideo?.id ?? null,
          telegramVideoId: tgRow.video.id,
          title: videoTitle,
          sourceType: "telegram",
          status: videoStatus,
          expectedMimeType,
          fileSize: knownFileSize,
          targetSummary,
        },
        request: {
          rangeHeader: range.rangeHeader,
          requestedStart: range.start,
          requestedEnd: range.end,
          maxBytes: range.requestedLength,
        },
        response: {
          statusCode: 404,
          isPartialContent: false,
          headers: { "content-type": "application/json" },
          bytesCaptured: 0,
          sha256: crypto.createHash("sha256").update("").digest("hex"),
          bodyPreviewHex: "",
          bodyPreviewBase64: "",
          bodyPreviewText: null,
        },
        mp4Inspection: inspectPartialMediaBytes(Buffer.alloc(0)),
        checks: {
          status206: false,
          acceptRangesBytes: false,
          validContentRange: false,
          mp4OrVideoContentType: false,
          nonMediaErrorDetected: true,
          rangeHandledCorrectly: false,
        },
        verdict: "error",
        issues: ["Video tidak memiliki telegramFileId dan MTProto belum dikonfigurasi."],
        recommendations: ["Konfigurasikan TELEGRAM_API_ID + TELEGRAM_API_HASH untuk streaming AutoUP."],
      };
    }

    const captureRes = new CaptureStreamResponse(range.requestedLength);
    await enqueueStream(() =>
      streamTelegramVideo({
        fileId: tgRow.video.telegramFileId,
        videoId: tgRow.video.id,
        chatId: tgRow.video.telegramChatId,
        messageId: tgRow.video.telegramMessageId,
        mimeType: tgRow.video.mimeType || "application/octet-stream",
        res: captureRes as unknown as Response,
        rangeHeader: range.rangeHeader,
        fileSize: tgRow.video.fileSize ?? null,
      }),
    );

    statusCode = captureRes.statusCode;
    headers = captureRes.getHeadersRecord();
    bodyBuffer = captureRes.getBodyBuffer();
  } else {
    if (!directExternalUrl) {
      return {
        found: true,
        video: {
          id: resolvedId,
          catalogVideoId: catalogVideo?.id ?? null,
          telegramVideoId: null,
          title: videoTitle,
          sourceType,
          status: videoStatus,
          expectedMimeType: null,
          fileSize: null,
          targetSummary: "empty",
        },
        request: {
          rangeHeader: range.rangeHeader,
          requestedStart: range.start,
          requestedEnd: range.end,
          maxBytes: range.requestedLength,
        },
        response: {
          statusCode: 400,
          isPartialContent: false,
          headers: {},
          bytesCaptured: 0,
          sha256: crypto.createHash("sha256").update("").digest("hex"),
          bodyPreviewHex: "",
          bodyPreviewBase64: "",
          bodyPreviewText: null,
        },
        mp4Inspection: inspectPartialMediaBytes(Buffer.alloc(0)),
        checks: {
          status206: false,
          acceptRangesBytes: false,
          validContentRange: false,
          mp4OrVideoContentType: false,
          nonMediaErrorDetected: true,
          rangeHandledCorrectly: false,
        },
        verdict: "error",
        issues: ["URL video kosong di database."],
        recommendations: ["Pastikan videoUrl terisi dengan URL MP4/HLS yang valid."],
      };
    }

    const fetched = await fetchExternalPartialRange(directExternalUrl, range.rangeHeader, range.requestedLength);
    statusCode = fetched.statusCode;
    headers = fetched.headers;
    bodyBuffer = fetched.body;
    targetSummary = fetched.redactedUrl;
    redirectCount = fetched.redirectCount;
    expectedMimeType = headers["content-type"]?.split(";")[0]?.trim() || null;
    if (headers["content-range"]) {
      const crTotal = headers["content-range"].split("/")[1];
      if (crTotal && crTotal !== "*" && Number.isFinite(Number(crTotal))) {
        knownFileSize = Number(crTotal);
      }
    }
  }

  // Evaluate HTTP & MP4/H.264 checks
  const normalizedContentType = headers["content-type"]?.split(";")[0]?.trim().toLowerCase() || "";
  const acceptRangesBytes = (headers["accept-ranges"] || "").toLowerCase() === "bytes";
  const contentRangeHeader = headers["content-range"] || "";
  const validContentRange = /^bytes \d+-\d+\/(\d+|\*)$/i.test(contentRangeHeader);
  const status206 = statusCode === 206;
  const mp4OrVideoContentType =
    normalizedContentType === "video/mp4" || normalizedContentType.startsWith("video/");
  const mp4Inspection = inspectPartialMediaBytes(bodyBuffer);

  const nonMediaErrorDetected =
    statusCode >= 400 ||
    normalizedContentType.startsWith("text/html") ||
    normalizedContentType === "application/json" ||
    mp4Inspection.textContentKind === "html" ||
    mp4Inspection.textContentKind === "json";

  const rangeHandledCorrectly =
    status206 && validContentRange && bodyBuffer.length > 0 && bodyBuffer.length <= range.requestedLength;

  const issues: string[] = [];
  const recommendations: string[] = [];

  if (nonMediaErrorDetected) {
    issues.push(
      `Upstream mengembalikan status HTTP ${statusCode} (${normalizedContentType || mp4Inspection.textContentKind || "unknown"}) bukan binary media video.`,
    );
  } else if (!status206) {
    issues.push(
      `Server mengembalikan HTTP ${statusCode} alih-alih HTTP 206 Partial Content untuk permintaan Range (${range.rangeHeader}).`,
    );
    recommendations.push("Pastikan server/CDN mendukung permintaan HTTP Range (206 Partial Content) untuk seeking.");
  }

  if (!acceptRangesBytes) {
    issues.push("Header `Accept-Ranges: bytes` tidak ditemukan pada respons.");
    recommendations.push("Set `Accept-Ranges: bytes` agar browser mengetahui video dapat di-seek.");
  }

  if (status206 && !validContentRange) {
    issues.push("Respons HTTP 206 tidak memiliki header `Content-Range` yang valid.");
  }

  if (!mp4OrVideoContentType) {
    issues.push(
      `Content-Type bernilai "${normalizedContentType || "(kosong)"}" alih-alih "video/mp4" atau "video/*".`,
    );
    recommendations.push("Gunakan `Content-Type: video/mp4` untuk file H.264/MP4 agar kompatibel dengan semua browser.");
  }

  if (range.start === 0 && !nonMediaErrorDetected) {
    if (!mp4Inspection.hasFtypBox && !mp4Inspection.textContentKind) {
      issues.push("Slice awal (offset 0) tidak diawali box MP4 `ftyp` yang valid.");
      recommendations.push("Periksa kontainer video; transcode ke H.264 + AAC MP4 (`-movflags +faststart`) jika bukan MP4 standar.");
    } else if (mp4Inspection.moovAtTailLikely) {
      recommendations.push(
        "Atom `moov` berada di akhir file (bukan Fast Start). Browser mengandalkan tail Range request untuk membaca metadata; pastikan seeking tail Range 206 bekerja.",
      );
    }
  }

  let verdict: "healthy" | "warning" | "error" = "healthy";
  if (nonMediaErrorDetected || statusCode >= 400 || (!mp4Inspection.hasFtypBox && range.start === 0)) {
    verdict = "error";
  } else if (!rangeHandledCorrectly || !acceptRangesBytes || !mp4OrVideoContentType || mp4Inspection.moovAtTailLikely) {
    verdict = "warning";
  }

  const isTextLike =
    mp4Inspection.textContentKind !== null ||
    normalizedContentType.startsWith("text/") ||
    normalizedContentType === "application/json";

  return {
    found: true,
    video: {
      id: videoId,
      catalogVideoId: catalogVideo?.id ?? null,
      telegramVideoId,
      title: videoTitle,
      sourceType,
      status: videoStatus,
      expectedMimeType,
      fileSize: knownFileSize,
      targetSummary,
    },
    request: {
      rangeHeader: range.rangeHeader,
      requestedStart: range.start,
      requestedEnd: range.end,
      maxBytes: range.requestedLength,
    },
    response: {
      statusCode,
      isPartialContent: status206,
      headers,
      bytesCaptured: bodyBuffer.length,
      sha256: crypto.createHash("sha256").update(bodyBuffer).digest("hex"),
      bodyPreviewHex: bodyBuffer.subarray(0, 64).toString("hex"),
      bodyPreviewBase64: bodyBuffer.toString("base64"),
      bodyPreviewText: isTextLike ? bodyBuffer.toString("utf8") : null,
      ...(redirectCount !== undefined ? { redirectCount } : {}),
    },
    mp4Inspection,
    checks: {
      status206,
      acceptRangesBytes,
      validContentRange,
      mp4OrVideoContentType,
      nonMediaErrorDetected,
      rangeHandledCorrectly,
    },
    verdict,
    issues,
    recommendations,
  };
}
