import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@workspace/db", () => ({
  db: {},
  telegramVideosTable: {},
}));

vi.mock("../../logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import {
  getVideoContentType,
  parseRange,
  resolveEffectiveStreamRange,
  resolveStreamContentType,
  SERVERLESS_MAX_RANGE_BYTES,
} from "../streamer";

describe("HTTP media Content-Type resolution", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("preserves valid video and HLS MIME types", () => {
    expect(getVideoContentType("video/mp4")).toBe("video/mp4");
    expect(getVideoContentType("video/mp4; codecs=\"avc1.42E01E, mp4a.40.2\"")).toBe("video/mp4");
    expect(getVideoContentType("video/webm")).toBe("video/webm");
    expect(getVideoContentType("application/vnd.apple.mpegurl")).toBe("application/vnd.apple.mpegurl");
    expect(getVideoContentType("application/x-mpegurl")).toBe("application/x-mpegurl");
  });

  it("rejects non-media MIME types so HTML/JSON/text are never advertised as video", () => {
    expect(getVideoContentType("text/html")).toBe("application/octet-stream");
    expect(getVideoContentType("application/json")).toBe("application/octet-stream");
    expect(getVideoContentType(null)).toBe("application/octet-stream");
    expect(getVideoContentType("")).toBe("application/octet-stream");
  });

  it("rejects HTML/JSON bodies at offset 0 and promotes verified ISO BMFF octet-stream to video/mp4", () => {
    const htmlRes = resolveStreamContentType("video/mp4", Buffer.from("<html>error</html>"), 0);
    expect(htmlRes.rejectedReason).toBeTruthy();
    expect(htmlRes.errorCode).toBe("VIDEO_METADATA_INVALID");

    const mp4Head = Buffer.concat([
      Buffer.from([0x00, 0x00, 0x00, 0x18]),
      Buffer.from("ftypisom"),
      Buffer.from([0x00, 0x00, 0x02, 0x00]),
      Buffer.from("isomavc1"),
    ]);
    const octetRes = resolveStreamContentType("application/octet-stream", mp4Head, 0);
    expect(octetRes.contentType).toBe("video/mp4");

    // MKV bytes claiming video/mp4 must NOT be mislabeled as MP4
    const mkvHead = Buffer.concat([
      Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0xf7, 0x81]),
      Buffer.from("matroska"),
    ]);
    expect(resolveStreamContentType("video/mp4", mkvHead, 0).contentType).toBe("video/x-matroska");
  });

  it("parses closed, open-ended, suffix, and invalid byte ranges correctly", () => {
    expect(parseRange("bytes=0-1023", 5000)).toEqual({ start: 0, end: 1023 });
    expect(parseRange("bytes=100-", 5000)).toEqual({ start: 100, end: 4999 });
    expect(parseRange("bytes=-250", 5000)).toEqual({ start: 4750, end: 4999 });
    expect(parseRange("bytes=100-99999", 5000)).toEqual({ start: 100, end: 4999 });
    expect(parseRange("bytes=5000-", 5000)).toBeNull();
    expect(parseRange("bytes=200-100", 5000)).toBeNull();
    expect(parseRange("bytes=0-10,20-30", 5000)).toBeNull();
  });

  it("caps unbounded GET streams under Netlify serverless while allowing full 200 on persistent containers", () => {
    const largeSize = 20 * 1024 * 1024;
    const smallSize = 1024 * 1024;

    vi.stubEnv("NETLIFY", "true");
    expect(resolveEffectiveStreamRange(undefined, largeSize)).toEqual({
      ok: true,
      range: { start: 0, end: SERVERLESS_MAX_RANGE_BYTES - 1 },
    });
    expect(resolveEffectiveStreamRange(undefined, smallSize)).toEqual({
      ok: true,
      range: null,
    });
    expect(resolveEffectiveStreamRange("bytes=0-", largeSize)).toEqual({
      ok: true,
      range: { start: 0, end: SERVERLESS_MAX_RANGE_BYTES - 1 },
    });

    vi.stubEnv("NETLIFY", "");
    vi.stubEnv("AWS_LAMBDA_FUNCTION_NAME", "");
    vi.stubEnv("VERCEL", "");
    expect(resolveEffectiveStreamRange(undefined, largeSize)).toEqual({
      ok: true,
      range: null,
    });
  });
});
