import { beforeEach, describe, expect, it, vi } from "vitest";
import bigInt from "big-integer";
import { Api } from "telegram";

const mocks = vi.hoisted(() => ({
  connect: vi.fn(async () => undefined),
  signInBot: vi.fn(async () => undefined),
  getMe: vi.fn(async () => ({ id: 1, username: "test_bot" })),
  isUserAuthorized: vi.fn(async () => true),
  getMessages: vi.fn(),
  getSender: vi.fn(),
  invokeWithSender: vi.fn(),
  dbSelect: vi.fn(() => ({
    from: () => ({ where: () => ({ limit: async () => [] }) }),
  })),
  dbInsert: vi.fn(() => ({
    values: () => ({ onConflictDoUpdate: async () => undefined }),
  })),
  dbDelete: vi.fn(() => ({
    where: async () => undefined,
  })),
}));

vi.mock("@workspace/db", () => ({
  appSecretsTable: { key: "key", value: "value" },
  db: {
    select: mocks.dbSelect,
    insert: mocks.dbInsert,
    delete: mocks.dbDelete,
  },
}));
vi.mock("node:fs", () => ({
  default: { promises: {
    readFile: async () => { throw Object.assign(new Error("missing"), { code: "ENOENT" }); },
    mkdir: async () => undefined,
    writeFile: async () => undefined,
  } },
}));
vi.mock("../logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("../../logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("telegram", async (importOriginal) => {
  const actual = await importOriginal<typeof import("telegram")>();
  return {
    ...actual,
    TelegramClient: class {
      session = { save: () => "test-session", dcId: 4 };
      connected = true;
      connect = mocks.connect;
      isUserAuthorized = mocks.isUserAuthorized;
      signInBot = mocks.signInBot;
      getMe = mocks.getMe;
      getInputEntity = async () => 123;
      getMessages = mocks.getMessages;
      getSender = mocks.getSender;
      invokeWithSender = mocks.invokeWithSender;
      destroy = async () => undefined;
      disconnect = async () => undefined;
    },
  };
});

const CHUNK_SIZE = 524288;
const FILE_SIZE = 25 * 1024 * 1024 + 137;
function bytes(start: number, size: number): Buffer {
  const result = Buffer.allocUnsafe(size);
  for (let i = 0; i < size; i++) result[i] = (start + i) % 251;
  return result;
}

describe("MTProto large-file pipelined upload.GetFile downloads", () => {
  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.stubEnv("TELEGRAM_API_ID", "123");
    vi.stubEnv("TELEGRAM_API_HASH", "test-hash");
    vi.stubEnv("TELEGRAM_BOT_TOKEN", "test-token");
    vi.stubEnv("REPLIT_DEPLOYMENT", "");
    mocks.connect.mockImplementation(async () => undefined);
    mocks.isUserAuthorized.mockImplementation(async () => true);
    mocks.signInBot.mockImplementation(async () => undefined);
    mocks.getMe.mockImplementation(async () => ({ id: 1, username: "test_bot" }));
    mocks.getMessages.mockResolvedValue([{
      media: { document: {
        id: bigInt(1), accessHash: bigInt(2), fileReference: Buffer.from("ref"),
        size: bigInt(FILE_SIZE), dcId: 2,
      } },
    }]);
    mocks.getSender.mockImplementation(async (dcId: number) => ({ dcId }));
    mocks.invokeWithSender.mockImplementation(async (request) => {
      const start = request.offset.toJSNumber();
      // Telegram upload.GetFile requires 4KB/CHUNK_SIZE aligned offsets.
      if (start % 4096 !== 0) throw new Error("OFFSET_INVALID");
      return new Api.upload.File({
        type: new Api.storage.FileMp4(), mtime: 0,
        bytes: bytes(start, Math.min(request.limit, FILE_SIZE - start)),
      });
    });
  });

  async function download(start: number, end: number | null) {
    const { initMtProto, getMtProtoFileStream } = await import("../mtproto");
    await initMtProto();
    const result = await getMtProtoFileStream("-100123", "42", start, end);
    const chunks: Buffer[] = [];
    for await (const chunk of result.chunks) chunks.push(chunk);
    return Buffer.concat(chunks);
  }

  it.each([
    [0, 3],
    [1, 40],
    [32, CHUNK_SIZE + 50],
    [CHUNK_SIZE - 1, CHUNK_SIZE + 1],
    [5_000_001, 5_001_000],
    [FILE_SIZE - 99, FILE_SIZE - 1],
  ])("returns exact bytes for range %i-%i", async (start, end) => {
    expect(await download(start, end)).toEqual(bytes(start, end - start + 1));
    for (const call of mocks.invokeWithSender.mock.calls) {
      expect(call[0].offset.toJSNumber() % CHUNK_SIZE).toBe(0);
    }
    expect(mocks.invokeWithSender).toHaveBeenCalledTimes(
      Math.ceil(((start % CHUNK_SIZE) + end - start + 1) / CHUNK_SIZE),
    );
  });

  it("reads an exact range beyond the 20 MB boundary", async () => {
    const start = 20 * 1024 * 1024 + 123;
    expect(await download(start, start + 999)).toEqual(bytes(start, 1000));
  });

  it("refreshes expired references without repeating or losing bytes", async () => {
    mocks.invokeWithSender.mockRejectedValueOnce(new Error("FILE_REFERENCE_EXPIRED"));
    expect(await download(1, 100)).toEqual(bytes(1, 100));
    expect(mocks.getMessages).toHaveBeenCalledTimes(2);
  });

  it("switches DC on FILE_MIGRATE and remembers migrated dcId across subsequent ranges", async () => {
    mocks.invokeWithSender.mockImplementationOnce(async () => {
      throw Object.assign(new Error("FILE_MIGRATE_5"), { errorMessage: "FILE_MIGRATE_5", newDc: 5 });
    });

    expect(await download(0, 63)).toEqual(bytes(0, 64));
    expect(mocks.getSender).toHaveBeenCalledWith(2);
    expect(mocks.getSender).toHaveBeenCalledWith(5);

    mocks.getSender.mockClear();
    expect(await download(FILE_SIZE - 64, FILE_SIZE - 1)).toEqual(bytes(FILE_SIZE - 64, 64));
    expect(mocks.getSender).toHaveBeenCalledTimes(1);
    expect(mocks.getSender).toHaveBeenCalledWith(5);
  });

  it("reports a truncated upstream file rather than silently succeeding", async () => {
    mocks.invokeWithSender.mockResolvedValueOnce(new Api.upload.File({
      type: new Api.storage.FileMp4(), mtime: 0, bytes: Buffer.alloc(5),
    }));
    await expect(download(0, 99)).rejects.toThrow("MTProto download ended early");
  });

  it("uses an isolated in-memory session in published deployments", async () => {
    vi.stubEnv("REPLIT_DEPLOYMENT", "1");
    const { initMtProto } = await import("../mtproto");

    await initMtProto();

    expect(mocks.dbSelect).not.toHaveBeenCalled();
    expect(mocks.dbInsert).not.toHaveBeenCalled();
  });

  it("parses FLOOD_WAIT durations from GramJS error objects and strings", async () => {
    const { parseFloodWait } = await import("../mtproto");
    expect(parseFloodWait({ seconds: 42 })).toBe(42);
    expect(parseFloodWait(new Error("FLOOD_WAIT_19"))).toBe(19);
    expect(parseFloodWait("A wait of 120 seconds is required")).toBe(120);
    expect(parseFloodWait(new Error("NETWORK_ERROR"))).toBeNull();
  });

  it("encrypts MTProto session strings before saving to PostgreSQL", async () => {
    vi.stubEnv("SESSION_SECRET", "mtproto-unit-test-encryption-key");
    const savedRows: Array<{ key: string; value: string }> = [];
    const insertValues = vi.fn((val: { key: string; value: string }) => {
      savedRows.push(val);
      return { onConflictDoUpdate: async () => undefined };
    });
    mocks.dbInsert.mockReturnValueOnce({ values: insertValues } as any);

    const { initMtProto } = await import("../mtproto");
    await initMtProto();

    expect(insertValues).toHaveBeenCalledTimes(1);
    const savedArg = savedRows[0];
    expect(savedArg.value.startsWith("enc:v1:")).toBe(true);
    expect(savedArg.value).not.toContain("test-session");
  });

  it("validates Telegram upload.GetFile alignment, max limit, and 1MB boundary rules", async () => {
    const { validateTelegramChunkParams, mapByteRangeToAlignedChunks } = await import("../mtproto");
    expect(() => validateTelegramChunkParams(0, 524288)).not.toThrow();
    expect(() => validateTelegramChunkParams(4096, 4096)).not.toThrow();
    expect(() => validateTelegramChunkParams(1024, 524288)).toThrow("OFFSET_INVALID");
    expect(() => validateTelegramChunkParams(0, 5000)).toThrow("LIMIT_INVALID");
    expect(() => validateTelegramChunkParams(0, 2 * 1024 * 1024)).toThrow("LIMIT_INVALID");
    // Normal mode requires offset % limit === 0; precise mode allows 4KB offset but forbids crossing 1 MB boundary
    expect(() => validateTelegramChunkParams(786432, 524288)).toThrow("OFFSET_INVALID");
    expect(() => validateTelegramChunkParams(786432, 524288, true)).toThrow("LIMIT_INVALID");
    expect(() => validateTelegramChunkParams(524288, 524288, true)).not.toThrow();

    // 1 MB boundary byte range mapping aligns cleanly to 512 KB chunks
    const mapped = mapByteRangeToAlignedChunks(1048570, 1048585, FILE_SIZE, 524288);
    expect(mapped.alignedStart).toBe(524288);
    expect(mapped.prefixBytes).toBe(1048570 - 524288);
    expect(mapped.bytesToDownload).toBe(16);
    expect(mapped.totalChunks).toBe(2);
  });

  it("recovers mid-stream on FILE_REFERENCE_INVALID at the exact remaining byte offset", async () => {
    mocks.invokeWithSender
      .mockImplementationOnce(async (req) => {
        const start = req.offset.toJSNumber();
        return new Api.upload.File({
          type: new Api.storage.FileMp4(), mtime: 0,
          bytes: bytes(start, Math.min(req.limit, FILE_SIZE - start)),
        });
      })
      .mockRejectedValueOnce(Object.assign(new Error("FILE_REFERENCE_INVALID"), { errorMessage: "FILE_REFERENCE_INVALID" }));

    const spanStart = 100;
    const spanEnd = CHUNK_SIZE + 500;
    const result = await download(spanStart, spanEnd);
    expect(result).toEqual(bytes(spanStart, spanEnd - spanStart + 1));
    expect(mocks.getMessages).toHaveBeenCalledTimes(2);
  });

  it("handles upload.FileCdnRedirect with ReuploadCdnFile and AES-256-CTR decryption", async () => {
    const crypto = await import("node:crypto");
    const { computeCdnChunkCtrIv } = await import("../mtproto");
    const key = crypto.randomBytes(32);
    const iv = crypto.randomBytes(16);
    const plainChunk = bytes(0, Math.min(CHUNK_SIZE, FILE_SIZE));
    const cipher = crypto.createCipheriv("aes-256-ctr", key, computeCdnChunkCtrIv(iv, 0));
    const encryptedChunk = Buffer.concat([cipher.update(plainChunk), cipher.final()]);
    const sha256 = crypto.createHash("sha256").update(plainChunk).digest();

    mocks.invokeWithSender
      .mockResolvedValueOnce(
        new Api.upload.FileCdnRedirect({
          dcId: 203,
          fileToken: Buffer.from("cdn-token"),
          encryptionKey: key,
          encryptionIv: iv,
          fileHashes: [new Api.FileHash({ offset: bigInt(0), limit: plainChunk.length, hash: sha256 })],
        }),
      )
      .mockResolvedValueOnce(new Api.upload.CdnFileReuploadNeeded({ requestToken: Buffer.from("reup") }))
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(new Api.upload.CdnFile({ bytes: encryptedChunk }));

    const slice = await download(10, 120);
    expect(slice).toEqual(bytes(10, 111));
    expect(mocks.getSender).toHaveBeenCalledWith(203);
  });

  it("recovers automatically from AUTH_KEY_DUPLICATED during initMtProto with a fresh isolated session", async () => {
    mocks.getMe.mockRejectedValueOnce(
      Object.assign(new Error("AUTH_KEY_DUPLICATED"), { errorMessage: "AUTH_KEY_DUPLICATED" }),
    );
    mocks.isUserAuthorized
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);

    const { initMtProto, isMtProtoReady, getMtProtoStatus } = await import("../mtproto");
    await initMtProto();

    expect(isMtProtoReady()).toBe(true);
    expect(getMtProtoStatus().connected).toBe(true);
    expect(mocks.dbDelete).toHaveBeenCalledTimes(1);
    expect(mocks.signInBot).toHaveBeenCalledTimes(1);
  });

  it("recovers mid-stream when exported DC reset escalates to main AUTH_KEY_UNREGISTERED without dropping or repeating bytes", async () => {
    mocks.invokeWithSender
      .mockImplementationOnce(async (req) => {
        const start = req.offset.toJSNumber();
        return new Api.upload.File({
          type: new Api.storage.FileMp4(), mtime: 0,
          bytes: bytes(start, Math.min(req.limit, FILE_SIZE - start)),
        });
      })
      .mockRejectedValueOnce(
        Object.assign(new Error("AUTH_KEY_UNREGISTERED"), { errorMessage: "AUTH_KEY_UNREGISTERED" }),
      )
      .mockRejectedValueOnce(
        Object.assign(new Error("AUTH_KEY_UNREGISTERED"), { errorMessage: "AUTH_KEY_UNREGISTERED" }),
      );

    const spanStart = 200;
    const spanEnd = CHUNK_SIZE + 800;
    const result = await download(spanStart, spanEnd);
    expect(result).toEqual(bytes(spanStart, spanEnd - spanStart + 1));
    expect(mocks.getSender).toHaveBeenCalledTimes(3);
    expect(mocks.connect).toHaveBeenCalledTimes(2);
    expect(mocks.getMessages).toHaveBeenCalledTimes(2);
  });
});


