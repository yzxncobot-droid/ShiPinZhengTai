/**
 * Telegram Video Streaming Diagnostics & Metadata/Container Inspector.
 *
 * Implements structured, secret-safe observability for the entire MTProto ->
 * HTTP streaming -> browser pipeline without ever logging API hashes, bot
 * tokens, session strings, or raw file_ids.
 */
import { logger } from "../logger";

export const STREAM_ERROR_CODES = [
  "MTPROTO_CONNECTION_FAILED",
  "MTPROTO_AUTH_FAILED",
  "TELEGRAM_FILE_NOT_FOUND",
  "TELEGRAM_FILE_REFERENCE_EXPIRED",
  "TELEGRAM_DC_MIGRATION",
  "TELEGRAM_FLOOD_WAIT",
  "TELEGRAM_CHUNK_DOWNLOAD_FAILED",
  "VIDEO_METADATA_INVALID",
  "VIDEO_STREAM_FAILED",
  "VIDEO_RANGE_INVALID",
  "VIDEO_CODEC_UNSUPPORTED",
] as const;

export type StreamErrorCode = (typeof STREAM_ERROR_CODES)[number];

export type FileReferenceRecoveryStatus = "not_needed" | "recovered" | "failed";

export interface StreamDiagnosticRecord {
  timestamp: string;
  videoId: string;
  telegramDocumentId: string | null;
  dcId: number | null;
  provider: "mtproto" | "local_bot_api" | "bot_api" | "unknown";
  requestedByteRange: string;
  downloadedChunkSize: number;
  streamStatus: number;
  contentType: string | null;
  downloadDurationMs: number;
  retryCount: number;
  mtprotoErrorType: string | null;
  errorCategory: StreamErrorCode | null;
  fileReferenceRecoveryStatus: FileReferenceRecoveryStatus;
}

const MAX_DIAGNOSTIC_HISTORY = 200;
const recentDiagnostics: StreamDiagnosticRecord[] = [];

/** Redact bot tokens, URLs with query strings, long secrets, and DB URIs. */
export function redactDiagnosticText(raw: string): string {
  return raw
    .replace(/bot\d+:[A-Za-z0-9_-]+/gi, "[REDACTED_BOT_TOKEN]")
    .replace(/postgres(?:ql)?:\/\/[^\s"']+/gi, "[REDACTED_DB_URL]")
    .replace(/(ticket|token|secret|hash)=[^&\s"']+/gi, "$1=[REDACTED]")
    .replace(/[A-Za-z0-9+/=_-]{48,}/g, "[REDACTED_SECRET]")
    .slice(0, 400);
}

/**
 * Map any MTProto, Bot API, range, metadata, or streaming error into one of
 * the 11 standard stream diagnostic categories.
 */
export function classifyStreamError(err: unknown, httpStatus?: number): {
  category: StreamErrorCode;
  mtprotoErrorType: string | null;
  message: string;
} {
  if (httpStatus === 416) {
    return {
      category: "VIDEO_RANGE_INVALID",
      mtprotoErrorType: null,
      message: "Requested HTTP byte range is invalid or unsatisfiable",
    };
  }

  const rawCode =
    err && typeof err === "object" && typeof (err as { errorMessage?: unknown }).errorMessage === "string"
      ? (err as { errorMessage: string }).errorMessage
      : null;
  const rawMsg = err instanceof Error ? err.message : String(err ?? "");
  const combined = `${rawCode ?? ""} ${rawMsg}`;
  const upper = combined.toUpperCase();

  if (upper.includes("VIDEO_CODEC_UNSUPPORTED") || upper.includes("UNSUPPORTED CODEC")) {
    return {
      category: "VIDEO_CODEC_UNSUPPORTED",
      mtprotoErrorType: rawCode,
      message: redactDiagnosticText(rawMsg || "Unsupported video codec"),
    };
  }

  if (
    upper.includes("VIDEO_METADATA_INVALID") ||
    upper.includes("COULD NOT DETERMINE FILE SIZE") ||
    upper.includes("NON-MEDIA") ||
    upper.includes("INVALID VIDEO METADATA")
  ) {
    return {
      category: "VIDEO_METADATA_INVALID",
      mtprotoErrorType: rawCode,
      message: redactDiagnosticText(rawMsg || "Invalid video metadata"),
    };
  }

  if (upper.includes("OFFSET_INVALID") || upper.includes("LIMIT_INVALID") || upper.includes("INVALID BYTE RANGE")) {
    return {
      category: "VIDEO_RANGE_INVALID",
      mtprotoErrorType: rawCode ?? (upper.includes("OFFSET_INVALID") ? "OFFSET_INVALID" : "LIMIT_INVALID"),
      message: redactDiagnosticText(rawMsg || "Invalid MTProto offset or limit"),
    };
  }

  if (/FILE_MIGRATE_\d+/i.test(combined)) {
    const m = combined.match(/FILE_MIGRATE_(\d+)/i);
    return {
      category: "TELEGRAM_DC_MIGRATION",
      mtprotoErrorType: m ? `FILE_MIGRATE_${m[1]}` : rawCode,
      message: redactDiagnosticText(rawMsg || "Telegram DC migration required"),
    };
  }

  if (
    upper.includes("FILE_REFERENCE_EXPIRED") ||
    upper.includes("FILE_REFERENCE_INVALID") ||
    upper.includes("FILE_REFERENCE") ||
    upper.includes("FILE REFERENCE") ||
    upper.includes("FILEREFERENCE")
  ) {
    return {
      category: "TELEGRAM_FILE_REFERENCE_EXPIRED",
      mtprotoErrorType: rawCode ?? (upper.includes("FILE_REFERENCE_INVALID") ? "FILE_REFERENCE_INVALID" : "FILE_REFERENCE_EXPIRED"),
      message: redactDiagnosticText(rawMsg || "Telegram file reference expired"),
    };
  }

  if (/FLOOD_WAIT_\d+/i.test(combined) || upper.includes("TOO MANY REQUESTS") || upper.includes("429")) {
    return {
      category: "TELEGRAM_FLOOD_WAIT",
      mtprotoErrorType: rawCode ?? "FLOOD_WAIT",
      message: redactDiagnosticText(rawMsg || "Telegram flood wait"),
    };
  }

  if (
    upper.includes("AUTH_KEY_UNREGISTERED") ||
    upper.includes("AUTH_KEY_DUPLICATED") ||
    upper.includes("BOT_TOKEN_INVALID") ||
    upper.includes("API_ID_INVALID") ||
    upper.includes("UNAUTHORIZED") ||
    upper.includes("NOT AUTHORIZED")
  ) {
    return {
      category: "MTPROTO_AUTH_FAILED",
      mtprotoErrorType: rawCode ?? "MTPROTO_AUTH_FAILED",
      message: redactDiagnosticText(rawMsg || "MTProto authentication failed"),
    };
  }

  if (
    upper.includes("MESSAGE NOT FOUND") ||
    upper.includes("NOT ACCESSIBLE") ||
    upper.includes("MSG_ID_INVALID") ||
    upper.includes("CHANNEL_INVALID") ||
    upper.includes("CHANNEL_PRIVATE") ||
    upper.includes("PEER_ID_INVALID") ||
    upper.includes("LOCATION_INVALID") ||
    upper.includes("FILE_ID_INVALID") ||
    upper.includes("FILE_ID_NOT_FOUND") ||
    upper.includes("NO MEDIA") ||
    upper.includes("NO DOCUMENT")
  ) {
    return {
      category: "TELEGRAM_FILE_NOT_FOUND",
      mtprotoErrorType: rawCode,
      message: redactDiagnosticText(rawMsg || "Telegram file or message not found"),
    };
  }

  if (
    upper.includes("MTPROTO CLIENT NOT READY") ||
    upper.includes("NOT INITIALIZED") ||
    upper.includes("CONNECTION_NOT_INITED") ||
    upper.includes("ECONNREFUSED") ||
    upper.includes("ENOTFOUND") ||
    upper.includes("EAI_AGAIN") ||
    upper.includes("SOCKET") ||
    upper.includes("DISCONNECTED")
  ) {
    return {
      category: "MTPROTO_CONNECTION_FAILED",
      mtprotoErrorType: rawCode,
      message: redactDiagnosticText(rawMsg || "MTProto connection failed"),
    };
  }

  if (
    upper.includes("CHUNK") ||
    upper.includes("ENDED EARLY") ||
    upper.includes("CDN") ||
    upper.includes("TIMEOUT") ||
    upper.includes("RPC_CALL_FAIL")
  ) {
    return {
      category: "TELEGRAM_CHUNK_DOWNLOAD_FAILED",
      mtprotoErrorType: rawCode,
      message: redactDiagnosticText(rawMsg || "Telegram chunk download failed"),
    };
  }

  return {
    category: "VIDEO_STREAM_FAILED",
    mtprotoErrorType: rawCode,
    message: redactDiagnosticText(rawMsg || "Video streaming failed"),
  };
}

export function recordStreamDiagnostic(entry: StreamDiagnosticRecord): void {
  const sanitized: StreamDiagnosticRecord = {
    ...entry,
    requestedByteRange: redactDiagnosticText(entry.requestedByteRange),
    mtprotoErrorType: entry.mtprotoErrorType ? redactDiagnosticText(entry.mtprotoErrorType) : null,
  };

  recentDiagnostics.push(sanitized);
  if (recentDiagnostics.length > MAX_DIAGNOSTIC_HISTORY) {
    recentDiagnostics.shift();
  }

  const logMethod = sanitized.errorCategory ? logger.warn.bind(logger) : logger.info.bind(logger);
  logMethod(sanitized, "[TELEGRAM STREAM DIAGNOSTIC]");
}

export function getRecentStreamDiagnostics(videoId?: string, limit = 25): StreamDiagnosticRecord[] {
  const safeLimit = Math.max(1, Math.min(limit, MAX_DIAGNOSTIC_HISTORY));
  const filtered = videoId
    ? recentDiagnostics.filter((d) => d.videoId === videoId)
    : recentDiagnostics;
  return filtered.slice(-safeLimit).reverse();
}

export function getStreamDiagnosticsSummary(): {
  totalRecorded: number;
  recentFailuresByCategory: Record<string, number>;
  recentRecoveries: number;
} {
  const counts: Record<string, number> = {};
  let recentRecoveries = 0;
  for (const item of recentDiagnostics) {
    if (item.errorCategory) {
      counts[item.errorCategory] = (counts[item.errorCategory] ?? 0) + 1;
    }
    if (item.fileReferenceRecoveryStatus === "recovered") {
      recentRecoveries += 1;
    }
  }
  return {
    totalRecorded: recentDiagnostics.length,
    recentFailuresByCategory: counts,
    recentRecoveries,
  };
}

export interface ContainerInspectionResult {
  detectedMimeType: string | null;
  isIsoBmff: boolean;
  isTextErrorPayload: boolean;
  textErrorKind: "html" | "json" | "unknown" | null;
  hasUnsupportedCodec: boolean;
  unsupportedCodecs: string[];
  supportedCodecs: string[];
}

const UNSUPPORTED_BROWSER_CODECS = ["hvc1", "hev1", "ac-3", "ec-3", "dtsc", "mlpa"] as const;
const SUPPORTED_MP4_CODECS = ["avc1", "avc3", "avcC", "mp4a", "esds", "vp09", "av01", "Opus"] as const;

/**
 * Inspect actual video bytes (head or moov slice) for container authenticity
 * and browser codec compatibility. Never mislabels HTML/JSON error responses
 * or Matroska/AVI files as playable MP4.
 */
export function inspectMediaContainerAndCodecs(buf: Buffer): ContainerInspectionResult {
  if (!buf || buf.length === 0) {
    return {
      detectedMimeType: null,
      isIsoBmff: false,
      isTextErrorPayload: false,
      textErrorKind: null,
      hasUnsupportedCodec: false,
      unsupportedCodecs: [],
      supportedCodecs: [],
    };
  }

  const headText = buf.subarray(0, Math.min(buf.length, 256)).toString("utf8").trimStart();
  const lower = headText.toLowerCase();
  if (lower.startsWith("<!doctype") || lower.startsWith("<html") || lower.startsWith("<?xml")) {
    return {
      detectedMimeType: null,
      isIsoBmff: false,
      isTextErrorPayload: true,
      textErrorKind: "html",
      hasUnsupportedCodec: false,
      unsupportedCodecs: [],
      supportedCodecs: [],
    };
  }
  if (headText.startsWith("{") || headText.startsWith("[")) {
    return {
      detectedMimeType: null,
      isIsoBmff: false,
      isTextErrorPayload: true,
      textErrorKind: "json",
      hasUnsupportedCodec: false,
      unsupportedCodecs: [],
      supportedCodecs: [],
    };
  }

  let detectedMimeType: string | null = null;
  let isIsoBmff = false;

  if (buf.length >= 12) {
    const fourCC = buf.subarray(4, 8).toString("ascii");
    if (["ftyp", "moov", "mdat", "free", "skip", "wide"].includes(fourCC)) {
      isIsoBmff = true;
      detectedMimeType = "video/mp4";
    } else if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) {
      // EBML (WebM vs Matroska)
      const ascii = buf.subarray(0, Math.min(buf.length, 64)).toString("latin1").toLowerCase();
      detectedMimeType = ascii.includes("webm") ? "video/webm" : "video/x-matroska";
    } else if (buf.subarray(0, 4).toString("ascii") === "OggS") {
      detectedMimeType = "video/ogg";
    } else if (
      buf.subarray(0, 4).toString("ascii") === "RIFF" &&
      buf.subarray(8, 12).toString("ascii") === "AVI "
    ) {
      detectedMimeType = "video/x-msvideo";
    }
  }

  const latin = buf.toString("latin1");
  const unsupportedCodecs = UNSUPPORTED_BROWSER_CODECS.filter((tag) => latin.includes(tag));
  const supportedCodecs = SUPPORTED_MP4_CODECS.filter((tag) => latin.includes(tag));

  return {
    detectedMimeType,
    isIsoBmff,
    isTextErrorPayload: false,
    textErrorKind: null,
    hasUnsupportedCodec: unsupportedCodecs.length > 0 && !supportedCodecs.includes("avc1") && !supportedCodecs.includes("avc3"),
    unsupportedCodecs: [...unsupportedCodecs],
    supportedCodecs: [...supportedCodecs],
  };
}

/**
 * Determine if the current process is running in a serverless request/response
 * runtime (e.g. Netlify Functions / AWS Lambda) vs a long-lived container
 * (Cloud Run, Replit VM, Docker).
 */
export function isServerlessRuntime(): boolean {
  return Boolean(process.env.NETLIFY || process.env.AWS_LAMBDA_FUNCTION_NAME || process.env.VERCEL);
}

export interface StreamingRuntimeCompatibility {
  runtime: "serverless" | "replit_autoscale" | "persistent_container";
  persistentMtProtoSockets: boolean;
  maxRecommendedSingleResponseBytes: number | null;
  supportsUnboundedStreaming: boolean;
  notes: string[];
}

export function getStreamingRuntimeCompatibility(): StreamingRuntimeCompatibility {
  if (isServerlessRuntime()) {
    return {
      runtime: "serverless",
      persistentMtProtoSockets: false,
      maxRecommendedSingleResponseBytes: 4 * 1024 * 1024, // Stay below Netlify/Lambda ~6 MB buffered cap
      supportsUnboundedStreaming: false,
      notes: [
        "Serverless runtime (Netlify/Lambda) enforces ~6 MB buffered payload caps and short execution timeouts.",
        "MTProto sockets cannot persist across invocations; HTTP Range slices <= 4 MB work best.",
        "Use a persistent container (Cloud Run / Node VM / Replit reserved VM) for smooth large-file streaming.",
      ],
    };
  }

  if (process.env.REPLIT_DEPLOYMENT === "1") {
    return {
      runtime: "replit_autoscale",
      persistentMtProtoSockets: true,
      maxRecommendedSingleResponseBytes: 32 * 1024 * 1024,
      supportsUnboundedStreaming: true,
      notes: [
        "Replit Autoscale runs concurrent replicas; MTProto uses isolated in-memory sessions to avoid AUTH_KEY_DUPLICATED.",
        "Reverse proxy buffering is disabled (X-Accel-Buffering: no) and HTTP 206 Range streaming is enabled.",
      ],
    };
  }

  return {
    runtime: "persistent_container",
    persistentMtProtoSockets: true,
    maxRecommendedSingleResponseBytes: process.env.K_SERVICE ? 32 * 1024 * 1024 : null,
    supportsUnboundedStreaming: true,
    notes: [
      "Persistent Node.js container supports long-lived singleton MTProto connection, encrypted DB sessions, and HTTP 206 byte-range streaming for files > 20 MB up to multi-GB.",
      ...(process.env.K_SERVICE
        ? ["Cloud Run HTTP/1.1 enforces a 32 MiB single-response cap; open-ended HTTP 206 Range requests are bounded to 8 MiB windows."]
        : []),
    ],
  };
}
