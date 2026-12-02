/**
 * Telegram Bot Command & Callback Query Router (Bot API HTTP only).
 *
 * Completely decoupled from MTProto. Handles interactive Bot API updates:
 * - Commands: /start, /help, /profile, /balance, /history, /status
 * - Inline keyboard callback_query interactions with answerCallbackQuery
 *
 * Security notes:
 * - Never logs or leaks secrets, tokens, or private financial PII.
 * - Because usersTable does not bind verified Telegram user IDs, /balance and
 *   /history direct users to authenticated web routes instead of exposing
 *   arbitrary user balances by mutable @username.
 */
import { db } from "@workspace/db";
import {
  telegramSourcesTable,
  telegramVideosTable,
  usersTable,
  videosTable,
} from "@workspace/db";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { logger } from "../logger";
import {
  answerCallbackQuery,
  editMessageText,
  getBotInfo,
  isTelegramConfigured,
  sanitizeError,
  sendMessage,
} from "./client";
import { resolveWebhookUrlDetails } from "./webhook-url";

export interface BotCommandContext {
  chatId: string;
  chatType: string;
  messageId: number;
  command: string;
  args: string;
  rawText: string;
  fromUsername: string | null;
}

export function getBotCommandsManifest(): Array<{ command: string; description: string }> {
  return [
    { command: "start", description: "Mulai bot & lihat menu utama" },
    { command: "help", description: "Panduan perintah & import video" },
    { command: "profile", description: "Lihat profil kreator publik" },
    { command: "balance", description: "Info saldo & topup akun" },
    { command: "history", description: "Info riwayat transaksi & tontonan" },
    { command: "status", description: "Status layanan bot & katalog video" },
  ];
}

function getMainMenuKeyboard(appOrigin: string | null) {
  const rows: Array<Array<Record<string, string>>> = [
    [
      { text: "📊 Status Bot", callback_data: "menu:status" },
      { text: "📘 Panduan", callback_data: "menu:help" },
    ],
    [
      { text: "🎬 Video Terbaru", callback_data: "menu:catalog" },
    ],
  ];
  if (appOrigin) {
    rows.push([{ text: "🌐 Buka Website", url: appOrigin }]);
  }
  return { inline_keyboard: rows };
}

function resolvePublicOrigin(): string | null {
  const details = resolveWebhookUrlDetails();
  if (details.url) {
    try {
      return new URL(details.url).origin;
    } catch {
      return null;
    }
  }
  const publicBase = process.env.PUBLIC_BASE_URL?.trim();
  if (publicBase) {
    try {
      const url = new URL(publicBase.includes("://") ? publicBase : `https://${publicBase}`);
      if (url.protocol === "https:") return url.origin;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Parse a Telegram bot command from message/channel_post updates.
 * Handles `/command@botusername arg1 arg2` syntax cleanly.
 */
export function extractBotCommand(update: any): BotCommandContext | null {
  const message = update?.message || update?.channel_post;
  if (!message) return null;
  const rawText = (typeof message.text === "string" ? message.text : typeof message.caption === "string" ? message.caption : "").trim();
  if (!rawText.startsWith("/")) return null;

  const firstSpace = rawText.search(/\s/);
  const head = firstSpace === -1 ? rawText : rawText.slice(0, firstSpace);
  const args = firstSpace === -1 ? "" : rawText.slice(firstSpace + 1).trim();
  const cmdName = head.split("@")[0].toLowerCase();
  if (!/^\/[a-z0-9_]{1,32}$/.test(cmdName)) return null;

  const chatId = message.chat?.id != null ? String(message.chat.id) : "";
  if (!chatId) return null;

  return {
    chatId,
    chatType: String(message.chat?.type || "private"),
    messageId: Number(message.message_id || 0),
    command: cmdName,
    args,
    rawText,
    fromUsername: message.from?.username ? String(message.from.username) : null,
  };
}

async function buildStatusText(): Promise<string> {
  const [srcStats] = await db
    .select({
      total: sql<number>`count(*)::int`,
      enabled: sql<number>`count(*) filter (where ${telegramSourcesTable.enabled} = true)::int`,
      connected: sql<number>`count(*) filter (where ${telegramSourcesTable.status} = 'CONNECTED')::int`,
    })
    .from(telegramSourcesTable);

  const [tgVidStats] = await db
    .select({
      total: sql<number>`count(*)::int`,
      completed: sql<number>`count(*) filter (where ${telegramVideosTable.status} in ('completed', 'active'))::int`,
    })
    .from(telegramVideosTable);

  const [pubVidStats] = await db
    .select({
      published: sql<number>`count(*)::int`,
    })
    .from(videosTable)
    .where(and(eq(videosTable.status, "published"), isNull(videosTable.deletedAt)));

  const bot = await getBotInfo().catch(() => null);
  return (
    `📊 Status Layanan Bot\n\n` +
    `• Bot: ${bot?.username ? `@${bot.username}` : "Aktif"}\n` +
    `• Source Telegram: ${srcStats?.connected ?? 0}/${srcStats?.total ?? 0} terhubung (${srcStats?.enabled ?? 0} aktif)\n` +
    `• Video Telegram terindeks: ${tgVidStats?.completed ?? 0} siap putar (total ${tgVidStats?.total ?? 0})\n` +
    `• Katalog website: ${pubVidStats?.published ?? 0} video dipublikasikan`
  );
}

async function buildRecentCatalogText(): Promise<string> {
  const rows = await db
    .select({
      id: videosTable.id,
      title: videosTable.title,
      visibility: videosTable.visibility,
      views: videosTable.views,
    })
    .from(videosTable)
    .where(and(eq(videosTable.status, "published"), isNull(videosTable.deletedAt)))
    .orderBy(desc(videosTable.createdAt))
    .limit(5);

  if (!rows.length) {
    return "🎬 Belum ada video yang dipublikasikan di katalog website.";
  }

  const lines = rows.map((v, idx) => {
    const tag = v.visibility === "public" ? "Gratis" : "Premium";
    return `${idx + 1}. ${v.title} (${tag} · ${v.views ?? 0} views)`;
  });
  return `🎬 5 Video Terbaru di Website:\n\n${lines.join("\n")}`;
}

function buildHelpText(): string {
  return (
    "📘 Panduan Bot Yzu Video\n\n" +
    "Perintah yang tersedia:\n" +
    "• /start — Menu utama bot\n" +
    "• /help — Daftar perintah & cara import video\n" +
    "• /profile <username> — Lihat profil kreator publik\n" +
    "• /balance — Panduan cek saldo & topup wallet\n" +
    "• /history — Panduan cek riwayat tontonan & transaksi\n" +
    "• /status — Status konektivitas bot & statistik katalog\n\n" +
    "Cara import video:\n" +
    "Kirim atau forward video ke bot ini, atau kirim ke channel/group yang sudah terdaftar di Admin Telegram Storage."
  );
}

/** Handle an incoming Bot API command update. */
export async function handleBotCommandUpdate(
  update: any,
): Promise<{ handled: boolean; command?: string }> {
  const ctx = extractBotCommand(update);
  if (!ctx) return { handled: false };
  if (!isTelegramConfigured()) return { handled: true, command: ctx.command };

  const origin = resolvePublicOrigin();

  try {
    switch (ctx.command) {
      case "/start": {
        await sendMessage(
          ctx.chatId,
          "👋 Halo! Selamat datang di Bot Yzu Video.\n\n" +
            "Kirim atau forward video ke bot ini untuk mengindeks video secara otomatis ke website.\n\n" +
            "Gunakan tombol di bawah atau ketik /help untuk melihat seluruh perintah.",
          { reply_markup: getMainMenuKeyboard(origin) },
        );
        return { handled: true, command: ctx.command };
      }

      case "/help": {
        await sendMessage(ctx.chatId, buildHelpText(), {
          reply_markup: getMainMenuKeyboard(origin),
        });
        return { handled: true, command: ctx.command };
      }

      case "/profile": {
        const lookup = ctx.args.replace(/^@+/, "").trim();
        if (!lookup) {
          await sendMessage(
            ctx.chatId,
            "👤 Gunakan `/profile <username>` untuk melihat profil kreator publik.\n" +
              (origin ? `Atau buka profil akun Anda langsung di ${origin}/profile` : "Buka halaman /profile di website untuk detail akun Anda."),
          );
          return { handled: true, command: ctx.command };
        }

        const [creator] = await db
          .select({
            id: usersTable.id,
            username: usersTable.username,
            displayName: usersTable.displayName,
            creatorBadge: usersTable.creatorBadge,
            verifiedCreator: usersTable.verifiedCreator,
            verificationBadge: usersTable.verificationBadge,
          })
          .from(usersTable)
          .where(and(eq(usersTable.username, lookup), isNull(usersTable.deletedAt)))
          .limit(1);

        if (!creator) {
          await sendMessage(ctx.chatId, `❌ Pengguna "@${lookup}" tidak ditemukan.`);
          return { handled: true, command: ctx.command };
        }

        const [vidCount] = await db
          .select({ total: sql<number>`count(*)::int` })
          .from(videosTable)
          .where(
            and(
              eq(videosTable.creatorId, creator.id),
              eq(videosTable.status, "published"),
              isNull(videosTable.deletedAt),
            ),
          );

        const badge = creator.verificationBadge
          ? ` (${creator.verificationBadge})`
          : creator.verifiedCreator
            ? " (Verified Creator)"
            : creator.creatorBadge
              ? " (Creator)"
              : "";

        await sendMessage(
          ctx.chatId,
          `👤 Profil Publik\n\n` +
            `• Username: @${creator.username}${badge}\n` +
            (creator.displayName ? `• Nama Tampilan: ${creator.displayName}\n` : "") +
            `• Video Publik: ${vidCount?.total ?? 0}`,
          origin
            ? {
                reply_markup: {
                  inline_keyboard: [[{ text: "👤 Buka Profil di Website", url: `${origin}/user/${encodeURIComponent(creator.username)}` }]],
                },
              }
            : undefined,
        );
        return { handled: true, command: ctx.command };
      }

      case "/balance": {
        await sendMessage(
          ctx.chatId,
          "💰 Informasi Saldo & Topup\n\n" +
            "Demi keamanan akun, informasi saldo wallet dan isi ulang hanya ditampilkan setelah login di website.\n\n" +
            (origin
              ? `Silakan buka ${origin}/topup untuk cek saldo & melakukan topup QRIS.`
              : "Buka halaman Topup / Wallet di website untuk melihat saldo Anda."),
          origin
            ? {
                reply_markup: {
                  inline_keyboard: [[{ text: "💳 Buka Halaman Topup", url: `${origin}/topup` }]],
                },
              }
            : undefined,
        );
        return { handled: true, command: ctx.command };
      }

      case "/history": {
        await sendMessage(
          ctx.chatId,
          "📜 Riwayat Tontonan & Transaksi\n\n" +
            "Demi privasi, riwayat tontonan dan pembelian video hanya tersedia pada sesi website yang terautentikasi.\n\n" +
            (origin
              ? `Silakan buka ${origin}/history setelah masuk ke akun Anda.`
              : "Buka halaman /history di website setelah login."),
          origin
            ? {
                reply_markup: {
                  inline_keyboard: [[{ text: "📜 Buka Riwayat", url: `${origin}/history` }]],
                },
              }
            : undefined,
        );
        return { handled: true, command: ctx.command };
      }

      case "/status": {
        const text = await buildStatusText();
        await sendMessage(ctx.chatId, text, {
          reply_markup: getMainMenuKeyboard(origin),
        });
        return { handled: true, command: ctx.command };
      }

      default: {
        await sendMessage(
          ctx.chatId,
          `Perintah ${ctx.command} tidak dikenali. Ketik /help untuk melihat daftar perintah yang tersedia.`,
        );
        return { handled: true, command: ctx.command };
      }
    }
  } catch (err) {
    logger.warn(
      { err: sanitizeError(err instanceof Error ? err.message : String(err)), command: ctx.command },
      "[TELEGRAM BOT] Failed to handle bot command",
    );
    await sendMessage(ctx.chatId, "⚠️ Terjadi kesalahan saat memproses perintah. Silakan coba lagi.").catch(() => {});
    return { handled: true, command: ctx.command };
  }
}

/** Handle inline keyboard callback queries cleanly and acknowledge Telegram spinner. */
export async function handleCallbackQueryUpdate(update: any): Promise<boolean> {
  const cb = update?.callback_query;
  if (!cb || !cb.id) return false;

  const data = typeof cb.data === "string" ? cb.data : "";
  const chatId = cb.message?.chat?.id != null ? String(cb.message.chat.id) : "";
  const messageId = cb.message?.message_id != null ? Number(cb.message.message_id) : 0;
  const origin = resolvePublicOrigin();

  try {
    if (data === "menu:status") {
      const text = await buildStatusText();
      if (chatId && messageId) {
        await editMessageText(chatId, messageId, text, { reply_markup: getMainMenuKeyboard(origin) });
      }
      await answerCallbackQuery(cb.id, { text: "Status diperbarui" });
      return true;
    }

    if (data === "menu:help") {
      const text = buildHelpText();
      if (chatId && messageId) {
        await editMessageText(chatId, messageId, text, { reply_markup: getMainMenuKeyboard(origin) });
      }
      await answerCallbackQuery(cb.id);
      return true;
    }

    if (data === "menu:catalog") {
      const text = await buildRecentCatalogText();
      if (chatId && messageId) {
        await editMessageText(chatId, messageId, text, { reply_markup: getMainMenuKeyboard(origin) });
      }
      await answerCallbackQuery(cb.id);
      return true;
    }

    await answerCallbackQuery(cb.id, { text: "Aksi diterima" });
    return true;
  } catch (err) {
    logger.warn(
      { err: sanitizeError(err instanceof Error ? err.message : String(err)), data },
      "[TELEGRAM BOT] callback_query handling failed",
    );
    await answerCallbackQuery(cb.id, { text: "Gagal memproses aksi" }).catch(() => {});
    return true;
  }
}
