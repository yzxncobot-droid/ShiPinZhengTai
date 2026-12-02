/**
 * Optional Telegram Bot API Long-Polling Worker (`getUpdates`).
 *
 * Strictly gated by `TELEGRAM_UPDATE_MODE=polling` so it NEVER runs concurrently
 * with an active Telegram webhook (Telegram rejects concurrent getUpdates +
 * setWebhook). Uses update_id deduplication identical to POST /api/telegram/webhook.
 */
import { db, telegramWebhookUpdatesTable } from "@workspace/db";
import { logger } from "../logger";
import { getWebhookInfo, getUpdates, isTelegramConfigured, sanitizeError } from "./client";
import { processIncomingUpdate } from "./indexer";

let pollingActive = false;
let stopRequested = false;
let currentOffset: number | undefined;
let lastPollError: string | null = null;

export function isPollingModeEnabled(): boolean {
  return process.env.TELEGRAM_UPDATE_MODE?.trim().toLowerCase() === "polling";
}

export function getPollingStatus(): {
  enabled: boolean;
  running: boolean;
  lastError: string | null;
} {
  return {
    enabled: isPollingModeEnabled(),
    running: pollingActive,
    lastError: lastPollError,
  };
}

function getUpdateTypeAndChat(update: any): { updateType: string; chatId: string | null } {
  if (update.callback_query) {
    return {
      updateType: "callback_query",
      chatId: update.callback_query.message?.chat?.id != null ? String(update.callback_query.message.chat.id) : null,
    };
  }
  const msg = update.message || update.channel_post || update.edited_message || update.edited_channel_post;
  const updateType = update.message
    ? "message"
    : update.channel_post
      ? "channel_post"
      : update.edited_message
        ? "edited_message"
        : update.edited_channel_post
          ? "edited_channel_post"
          : "unknown";
  return {
    updateType,
    chatId: msg?.chat?.id != null ? String(msg.chat.id) : null,
  };
}

async function pollLoop(): Promise<void> {
  let failureStreak = 0;

  while (!stopRequested) {
    try {
      const updates = await getUpdates({ offset: currentOffset, timeout: 25, limit: 50 });
      failureStreak = 0;
      lastPollError = null;

      for (const update of updates) {
        const updateId = typeof update?.update_id === "number" ? update.update_id : null;
        if (updateId !== null) {
          currentOffset = updateId + 1;
          const { updateType, chatId } = getUpdateTypeAndChat(update);
          const inserted = await db
            .insert(telegramWebhookUpdatesTable)
            .values({
              updateId,
              updateType,
              chatId,
              status: "processed",
            })
            .onConflictDoNothing({ target: telegramWebhookUpdatesTable.updateId })
            .returning({ updateId: telegramWebhookUpdatesTable.updateId });

          if (inserted.length === 0) {
            continue; // Already processed (deduplicated)
          }
        }

        await processIncomingUpdate(update).catch((err) => {
          logger.warn(
            { err: sanitizeError(err instanceof Error ? err.message : String(err)), updateId },
            "[TELEGRAM POLLING] Update processing error",
          );
        });
      }
    } catch (err) {
      failureStreak += 1;
      lastPollError = sanitizeError(err instanceof Error ? err.message : String(err));
      const backoffMs = Math.min(2000 * Math.pow(2, Math.min(failureStreak, 5)), 60_000);
      logger.warn(
        { err: lastPollError, failureStreak, backoffMs },
        "[TELEGRAM POLLING] getUpdates error — backing off",
      );
      await new Promise((r) => setTimeout(r, backoffMs));
    }
  }

  pollingActive = false;
  logger.info("[TELEGRAM POLLING] Polling loop stopped");
}

/**
 * Start long-polling if and only if TELEGRAM_UPDATE_MODE=polling and no
 * active webhook URL is currently registered on Telegram.
 */
export async function startPollingWorker(): Promise<boolean> {
  if (!isPollingModeEnabled() || !isTelegramConfigured() || pollingActive) {
    return false;
  }

  try {
    const info = await getWebhookInfo();
    if (info.url) {
      logger.warn(
        { webhookUrl: info.url },
        "[TELEGRAM POLLING] Active webhook exists on Telegram — polling skipped to avoid webhook conflict",
      );
      return false;
    }
  } catch (err) {
    logger.warn(
      { err: sanitizeError(err instanceof Error ? err.message : String(err)) },
      "[TELEGRAM POLLING] Unable to verify webhook info before starting polling — aborting polling start",
    );
    return false;
  }

  stopRequested = false;
  pollingActive = true;
  logger.info("[TELEGRAM POLLING] Long-polling mode started (TELEGRAM_UPDATE_MODE=polling)");
  void pollLoop();
  return true;
}

export function stopPollingWorker(): void {
  stopRequested = true;
}
