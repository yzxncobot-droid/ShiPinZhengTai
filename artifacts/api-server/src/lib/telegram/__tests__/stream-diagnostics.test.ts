import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@workspace/db", () => ({
  db: {},
  telegramVideosTable: {},
}));

vi.mock("../../logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import {
  classifyStreamError,
  getRecentStreamDiagnostics,
  getStreamDiagnosticsSummary,
  getStreamingRuntimeCompatibility,
  inspectMediaContainerAndCodecs,
  isServerlessRuntime,
  recordStreamDiagnostic,
  redactDiagnosticText,
  STREAM_ERROR_CODES,
} from "../stream-diagnostics";

describe("Telegram streaming diagnostics & metadata inspector", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("classifies errors cleanly into all 11 standard categories", () => {
    expect(STREAM_ERROR_CODES).toHaveLength(11);
    expect(classifyStreamError(new Error("ECONNREFUSED")).category).toBe("MTPROTO_CONNECTION_FAILED");
    expect(classifyStreamError(new Error("AUTH_KEY_UNREGISTERED")).category).toBe("MTPROTO_AUTH_FAILED");
    expect(classifyStreamError(new Error("MSG_ID_INVALID")).category).toBe("TELEGRAM_FILE_NOT_FOUND");
    expect(classifyStreamError(new Error("FILE_REFERENCE_EXPIRED")).category).toBe("TELEGRAM_FILE_REFERENCE_EXPIRED");
    expect(classifyStreamError(new Error("FILE_REFERENCE_INVALID")).category).toBe("TELEGRAM_FILE_REFERENCE_EXPIRED");
    expect(classifyStreamError(new Error("FILE_MIGRATE_5")).category).toBe("TELEGRAM_DC_MIGRATION");
    expect(classifyStreamError(new Error("FLOOD_WAIT_30")).category).toBe("TELEGRAM_FLOOD_WAIT");
    expect(classifyStreamError(new Error("MTProto chunk timeout")).category).toBe("TELEGRAM_CHUNK_DOWNLOAD_FAILED");
    expect(classifyStreamError(new Error("VIDEO_METADATA_INVALID: HTML")).category).toBe("VIDEO_METADATA_INVALID");
    expect(classifyStreamError(new Error("OFFSET_INVALID")).category).toBe("VIDEO_RANGE_INVALID");
    expect(classifyStreamError(new Error("range bad"), 416).category).toBe("VIDEO_RANGE_INVALID");
    expect(classifyStreamError(new Error("VIDEO_CODEC_UNSUPPORTED")).category).toBe("VIDEO_CODEC_UNSUPPORTED");
    expect(classifyStreamError(new Error("unexpected stream boom")).category).toBe("VIDEO_STREAM_FAILED");
  });

  it("redacts bot tokens, DB URIs, tickets, and long session secrets", () => {
    const raw =
      "bot123456:ABCdef_GhIjKlMnOpQrStUvWxYz " +
      "postgres://user:pass@host/db?ssl=true " +
      "ticket=supersecretticket123 " +
      "session_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
    const redacted = redactDiagnosticText(raw);
    expect(redacted).not.toContain("ABCdef_GhIjKlMnOpQrStUvWxYz");
    expect(redacted).not.toContain("user:pass");
    expect(redacted).not.toContain("supersecretticket123");
    expect(redacted).not.toContain("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789");
  });

  it("inspects container bytes accurately and catches HTML/JSON/MKV/HEVC payloads", () => {
    const html = Buffer.from("<!DOCTYPE html><html><body>502 Bad Gateway</body></html>");
    const htmlRes = inspectMediaContainerAndCodecs(html);
    expect(htmlRes.isTextErrorPayload).toBe(true);
    expect(htmlRes.textErrorKind).toBe("html");
    expect(htmlRes.detectedMimeType).toBeNull();

    const json = Buffer.from('{"error":"not found"}');
    const jsonRes = inspectMediaContainerAndCodecs(json);
    expect(jsonRes.isTextErrorPayload).toBe(true);
    expect(jsonRes.textErrorKind).toBe("json");

    // ISO BMFF ftyp header with avc1 + mp4a markers
    const mp4 = Buffer.concat([
      Buffer.from([0x00, 0x00, 0x00, 0x18]),
      Buffer.from("ftypisom"),
      Buffer.from([0x00, 0x00, 0x02, 0x00]),
      Buffer.from("isomavc1mp41"),
      Buffer.from("moov...avc1...mp4a"),
    ]);
    const mp4Res = inspectMediaContainerAndCodecs(mp4);
    expect(mp4Res.isIsoBmff).toBe(true);
    expect(mp4Res.detectedMimeType).toBe("video/mp4");
    expect(mp4Res.hasUnsupportedCodec).toBe(false);
    expect(mp4Res.supportedCodecs).toContain("avc1");
    expect(mp4Res.supportedCodecs).toContain("mp4a");

    // HEVC-only MP4 triggers unsupported-codec flag
    const hevc = Buffer.concat([
      Buffer.from([0x00, 0x00, 0x00, 0x18]),
      Buffer.from("ftypmp42"),
      Buffer.from([0x00, 0x00, 0x00, 0x00]),
      Buffer.from("mp42isom"),
      Buffer.from("moov...hvc1...mp4a"),
    ]);
    const hevcRes = inspectMediaContainerAndCodecs(hevc);
    expect(hevcRes.hasUnsupportedCodec).toBe(true);
    expect(hevcRes.unsupportedCodecs).toContain("hvc1");

    // MKV container never mislabeled as video/mp4
    const mkv = Buffer.concat([
      Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0xf7, 0x81]),
      Buffer.from("matroska"),
    ]);
    expect(inspectMediaContainerAndCodecs(mkv).detectedMimeType).toBe("video/x-matroska");
  });

  it("records sanitized per-video diagnostics and computes summary counts", () => {
    recordStreamDiagnostic({
      timestamp: new Date().toISOString(),
      videoId: "vid-diag-1",
      telegramDocumentId: "999888777",
      dcId: 5,
      provider: "mtproto",
      requestedByteRange: "bytes=0-4095",
      downloadedChunkSize: 4096,
      streamStatus: 206,
      contentType: "video/mp4",
      downloadDurationMs: 42,
      retryCount: 1,
      mtprotoErrorType: "FILE_REFERENCE_EXPIRED",
      errorCategory: null,
      fileReferenceRecoveryStatus: "recovered",
    });

    const list = getRecentStreamDiagnostics("vid-diag-1", 5);
    expect(list.length).toBeGreaterThanOrEqual(1);
    expect(list[0].dcId).toBe(5);
    expect(list[0].fileReferenceRecoveryStatus).toBe("recovered");

    const summary = getStreamDiagnosticsSummary();
    expect(summary.totalRecorded).toBeGreaterThanOrEqual(1);
    expect(summary.recentRecoveries).toBeGreaterThanOrEqual(1);
  });

  it("detects runtime hosting compatibility for persistent, Replit Autoscale, and Netlify serverless", () => {
    vi.stubEnv("NETLIFY", "true");
    expect(isServerlessRuntime()).toBe(true);
    expect(getStreamingRuntimeCompatibility().runtime).toBe("serverless");
    expect(getStreamingRuntimeCompatibility().supportsUnboundedStreaming).toBe(false);

    vi.stubEnv("NETLIFY", "");
    vi.stubEnv("AWS_LAMBDA_FUNCTION_NAME", "");
    vi.stubEnv("VERCEL", "");
    vi.stubEnv("REPLIT_DEPLOYMENT", "1");
    expect(isServerlessRuntime()).toBe(false);
    expect(getStreamingRuntimeCompatibility().runtime).toBe("replit_autoscale");

    vi.stubEnv("REPLIT_DEPLOYMENT", "");
    expect(getStreamingRuntimeCompatibility().runtime).toBe("persistent_container");
    expect(getStreamingRuntimeCompatibility().supportsUnboundedStreaming).toBe(true);
  });
});
