import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Response } from "express";

const { mockDb, mockStreamTelegramVideo } = vi.hoisted(() => {
  const mockDb = {
    select: vi.fn(),
  };
  const mockStreamTelegramVideo = vi.fn();
  return { mockDb, mockStreamTelegramVideo };
});

vi.mock("@workspace/db", () => ({
  db: mockDb,
  videosTable: {
    id: "id",
    deletedAt: "deleted_at",
  },
  telegramVideosTable: {
    id: "id",
    telegramSourceId: "telegram_source_id",
  },
  telegramSourcesTable: {
    id: "id",
  },
}));

vi.mock("../telegram/streamer", () => ({
  streamTelegramVideo: mockStreamTelegramVideo,
}));

vi.mock("../telegram/stream-queue", () => ({
  enqueueStream: async <T>(fn: () => Promise<T>) => fn(),
}));

vi.mock("../telegram/mtproto", () => ({
  isMtProtoConfigured: () => false,
  isMtProtoReady: () => false,
}));

vi.mock("../telegram/webhook-url", () => ({
  isPrivateOrReservedIp: (ip: string) =>
    ip === "127.0.0.1" || ip.startsWith("10.") || ip.startsWith("192.168."),
}));

import {
  isValidUuid,
  parseDiagnosticRange,
  inspectPartialMediaBytes,
  runVideoStreamDiagnostic,
} from "../video-stream-diagnostic";

function buildBox(type: string, payload: Buffer): Buffer {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(8 + payload.length, 0);
  header.write(type, 4, "ascii");
  return Buffer.concat([header, payload]);
}

function buildFtypBox(majorBrand = "isom", brands = ["isom", "iso2", "avc1", "mp41"]): Buffer {
  const version = Buffer.alloc(4);
  version.writeUInt32BE(512, 0);
  const brandBufs = brands.map((b) => Buffer.from(b.padEnd(4, " "), "ascii"));
  return buildBox("ftyp", Buffer.concat([Buffer.from(majorBrand, "ascii"), version, ...brandBufs]));
}

function mockSelectSequence(results: unknown[]) {
  let idx = 0;
  mockDb.select.mockImplementation(() => {
    const rows = results[idx] ?? [];
    idx += 1;
    const chain: any = {
      from: () => chain,
      innerJoin: () => chain,
      where: () => chain,
      limit: () => Promise.resolve(rows),
    };
    return chain;
  });
}

describe("video-stream-diagnostic", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("isValidUuid", () => {
    it("accepts valid UUIDs and rejects malformed IDs", () => {
      expect(isValidUuid("123e4567-e89b-12d3-a456-426614174000")).toBe(true);
      expect(isValidUuid("not-a-uuid")).toBe(false);
      expect(isValidUuid("../etc/passwd")).toBe(false);
    });
  });

  describe("parseDiagnosticRange", () => {
    it("defaults to bytes=0-4095 when no query parameters are supplied", () => {
      const res = parseDiagnosticRange();
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.range).toEqual({
          rangeHeader: "bytes=0-4095",
          start: 0,
          end: 4095,
          requestedLength: 4096,
        });
      }
    });

    it("bounds open-ended ranges using maxBytes and rejects values over 64 KB", () => {
      const open = parseDiagnosticRange("bytes=5000-", "2048");
      expect(open.ok).toBe(true);
      if (open.ok) {
        expect(open.range).toEqual({
          rangeHeader: "bytes=5000-7047",
          start: 5000,
          end: 7047,
          requestedLength: 2048,
        });
      }

      const tooLarge = parseDiagnosticRange("bytes=0-99999");
      expect(tooLarge.ok).toBe(false);

      const invalidSyntax = parseDiagnosticRange("items=0-10");
      expect(invalidSyntax.ok).toBe(false);
    });
  });

  describe("inspectPartialMediaBytes", () => {
    it("detects fast-start H.264/AAC MP4 containers cleanly", () => {
      const ftyp = buildFtypBox("isom", ["isom", "iso2", "avc1", "mp41"]);
      const moovPayload = Buffer.from("trakmdiaminfstblstsdavc1avcCmp4aesds", "ascii");
      const moov = buildBox("moov", moovPayload);
      const mdat = buildBox("mdat", Buffer.alloc(64, 0xab));
      const slice = Buffer.concat([ftyp, moov, mdat]);

      const inspection = inspectPartialMediaBytes(slice);
      expect(inspection.isIsoBmff).toBe(true);
      expect(inspection.hasFtypBox).toBe(true);
      expect(inspection.majorBrand).toBe("isom");
      expect(inspection.compatibleBrands).toContain("avc1");
      expect(inspection.fastStartLikely).toBe(true);
      expect(inspection.moovAtTailLikely).toBe(false);
      expect(inspection.detectedCodecMarkers).toEqual(
        expect.arrayContaining(["avc1", "avcC", "mp4a", "esds"]),
      );
      expect(inspection.looksLikeH264Mp4).toBe(true);
      expect(inspection.textContentKind).toBeNull();
    });

    it("flags mdat before moov when moov atom is missing from head slice", () => {
      const ftyp = buildFtypBox("mp42", ["mp42", "isom"]);
      const mdat = buildBox("mdat", Buffer.alloc(256, 0x11));
      const slice = Buffer.concat([ftyp, mdat]);

      const inspection = inspectPartialMediaBytes(slice);
      expect(inspection.hasFtypBox).toBe(true);
      expect(inspection.fastStartLikely).toBe(false);
      expect(inspection.moovAtTailLikely).toBe(true);
    });

    it("detects HTML and JSON error responses returned instead of binary video", () => {
      const htmlRes = inspectPartialMediaBytes(Buffer.from("<!DOCTYPE html><html>403</html>", "utf8"));
      expect(htmlRes.textContentKind).toBe("html");
      expect(htmlRes.hasFtypBox).toBe(false);

      const jsonRes = inspectPartialMediaBytes(Buffer.from('{"error":"Expired signed URL"}', "utf8"));
      expect(jsonRes.textContentKind).toBe("json");
      expect(jsonRes.hasFtypBox).toBe(false);
    });
  });

  describe("runVideoStreamDiagnostic", () => {
    it("captures 206 Partial Content headers and bounded H.264/MP4 bytes without leaking secrets", async () => {
      const videoId = "11111111-1111-4111-8111-111111111111";
      const tgId = "22222222-2222-4222-8222-222222222222";
      const mp4Head = Buffer.concat([
        buildFtypBox("isom", ["isom", "avc1", "mp41"]),
        buildBox("moov", Buffer.from("avc1avcCmp4a", "ascii")),
        buildBox("mdat", Buffer.alloc(256, 0x55)),
      ]);

      mockSelectSequence([
        [
          {
            id: videoId,
            title: "Sample H264 Video",
            status: "published",
            videoSourceType: "telegram",
            telegramVideoId: tgId,
            videoUrl: `/api/telegram-videos/${tgId}/stream`,
          },
        ],
        [
          {
            video: {
              id: tgId,
              title: "Sample H264 Video",
              status: "completed",
              mimeType: "video/mp4",
              fileSize: 1048576,
              telegramFileId: "SECRET_TELEGRAM_FILE_ID_12345",
              telegramChatId: "-10012345",
              telegramMessageId: "99",
            },
            sourceEnabled: true,
          },
        ],
      ]);

      mockStreamTelegramVideo.mockImplementation(async ({ res }: { res: Response }) => {
        res.status(206);
        res.setHeader("Content-Type", "video/mp4");
        res.setHeader("Accept-Ranges", "bytes");
        res.setHeader("Content-Range", "bytes 0-511/1048576");
        res.setHeader("Content-Length", "512");
        res.setHeader("Cache-Control", "private, no-store");
        res.write(mp4Head);
        res.end();
      });

      const parsed = parseDiagnosticRange("bytes=0-511");
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) return;

      const result = await runVideoStreamDiagnostic({
        videoId,
        range: parsed.range,
      });

      expect(result.found).toBe(true);
      if (!result.found) return;

      expect(result.verdict).toBe("healthy");
      expect(result.response.statusCode).toBe(206);
      expect(result.response.isPartialContent).toBe(true);
      expect(result.response.headers["content-type"]).toBe("video/mp4");
      expect(result.response.headers["accept-ranges"]).toBe("bytes");
      expect(result.response.headers["content-range"]).toBe("bytes 0-511/1048576");
      expect(result.checks.status206).toBe(true);
      expect(result.checks.acceptRangesBytes).toBe(true);
      expect(result.checks.validContentRange).toBe(true);
      expect(result.checks.mp4OrVideoContentType).toBe(true);
      expect(result.checks.rangeHandledCorrectly).toBe(true);
      expect(result.mp4Inspection.looksLikeH264Mp4).toBe(true);
      expect(result.mp4Inspection.fastStartLikely).toBe(true);
      expect(JSON.stringify(result)).not.toContain("SECRET_TELEGRAM_FILE_ID_12345");
    });

    it("returns found: false when neither catalog nor telegram video exists", async () => {
      mockSelectSequence([[], []]);
      const parsed = parseDiagnosticRange();
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) return;

      const result = await runVideoStreamDiagnostic({
        videoId: "33333333-3333-4333-8333-333333333333",
        range: parsed.range,
      });

      expect(result.found).toBe(false);
    });
  });
});
