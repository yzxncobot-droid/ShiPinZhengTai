import { describe, expect, it, vi } from "vitest";

vi.mock("@workspace/db", () => ({
  db: {},
  telegramSourcesTable: {},
  telegramVideosTable: {},
  usersTable: {},
  videosTable: {},
}));

vi.mock("../../logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock("../../middlewares/auth", () => ({
  EFFECTIVE_JWT_SECRET: "unit-test-secret",
}));

import { extractBotCommand, getBotCommandsManifest } from "../bot-commands";

describe("Telegram Bot API commands parser & manifest", () => {
  it("registers the expected BotFather command manifest", () => {
    const manifest = getBotCommandsManifest();
    const names = manifest.map((m) => m.command);
    expect(names).toEqual(["start", "help", "profile", "balance", "history", "status"]);
  });

  it("extracts commands with and without @botusername suffix", () => {
    expect(extractBotCommand({
      message: {
        message_id: 101,
        chat: { id: 987654, type: "private" },
        from: { username: "alice" },
        text: "/start",
      },
    })).toEqual({
      chatId: "987654",
      chatType: "private",
      messageId: 101,
      command: "/start",
      args: "",
      rawText: "/start",
      fromUsername: "alice",
    });

    expect(extractBotCommand({
      message: {
        message_id: 102,
        chat: { id: -100123456, type: "supergroup" },
        text: "/profile@YoxocBot   @creator_one  ",
      },
    })).toEqual({
      chatId: "-100123456",
      chatType: "supergroup",
      messageId: 102,
      command: "/profile",
      args: "@creator_one",
      rawText: "/profile@YoxocBot   @creator_one",
      fromUsername: null,
    });
  });

  it("returns null for normal text messages", () => {
    expect(extractBotCommand({
      message: {
        message_id: 103,
        chat: { id: 123, type: "private" },
        text: "hello bot",
      },
    })).toBeNull();
  });
});
