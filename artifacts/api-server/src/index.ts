import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { Express } from "express";

// ── Environment validation ───────────────────────────────────────────────────
const rawPort =
  process.env["PORT"] && process.env["PORT"] !== process.env["NGINX_PORT"]
    ? process.env["PORT"]
    : process.env["DEFAULT_APP_PORT"] || "3000";

const port = Number(rawPort);

if (Number.isNaN(port) || port <= 0) {
  console.error("[SERVER] Invalid PORT value:", rawPort);
  process.exit(1);
}

// ── Open HTTP port IMMEDIATELY before compiling/importing heavy modules ──────
// Under tsx in development, importing app.ts + all routers + GramJS + Drizzle
// compiles ~150+ TS files synchronously (~8-12s). Binding port 3000 first
// ensures the platform port probe and /api/healthz succeed in <500ms while
// the Express app finishes loading in the background and queues early requests.
let loadedApp: Express | null = null;
let loadFailure: Error | null = null;

function writeJson(res: ServerResponse, status: number, body: Record<string, unknown>) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

let resolveAppPromise!: (app: Express) => void;
let rejectAppPromise!: (err: Error) => void;
const appPromise = new Promise<Express>((resolve, reject) => {
  resolveAppPromise = resolve;
  rejectAppPromise = reject;
});

const server = http.createServer((req: IncomingMessage, res: ServerResponse) => {
  if (loadedApp) {
    loadedApp(req, res);
    return;
  }

  const path = (req.url || "/").split("?")[0];
  if (path === "/api") {
    writeJson(res, 200, { status: "ok", service: "api" });
    return;
  }
  if (path === "/api/healthz") {
    writeJson(res, 200, { status: "ok" });
    return;
  }
  if (path === "/api/readyz") {
    writeJson(res, 503, { status: "not ready" });
    return;
  }

  if (loadFailure) {
    writeJson(res, 500, {
      success: false,
      code: "SERVER_INIT_FAILED",
      message: "Server sedang mengalami gangguan saat inisialisasi.",
    });
    return;
  }

  void appPromise.then(
    (app) => app(req, res),
    () => {
      if (!res.headersSent) {
        writeJson(res, 500, {
          success: false,
          code: "SERVER_INIT_FAILED",
          message: "Server gagal dimuat.",
        });
      }
    },
  );
});

server.requestTimeout = 0;
server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;

server.on("error", (err) => {
  console.error("[SERVER] Failed to listen:", err.message);
  process.exit(1);
});

server.listen(port, "0.0.0.0", () => {
  console.log(`[SERVER] Listening on 0.0.0.0:${port}`);
});

// ── Background bootstrap: load Express app + initialize DB + integrations ────
let activeLogger: {
  info: (...args: any[]) => void;
  warn: (...args: any[]) => void;
  error: (...args: any[]) => void;
} = console;

process.on("unhandledRejection", (reason) => {
  activeLogger.error(
    { err: reason instanceof Error ? reason.message : String(reason) },
    "Unhandled promise rejection",
  );
});

process.on("uncaughtException", (err) => {
  activeLogger.error({ err: err.message, stack: err.stack }, "Uncaught exception — shutting down");
  process.exit(1);
});

async function bootstrap(): Promise<void> {
  try {
    const [
      { default: app },
      { logger },
      { pool },
      { runCriticalStartupMigration, runBestEffortStartupMigration },
      { ensureStorageBuckets },
    ] = await Promise.all([
      import("./app"),
      import("./lib/logger"),
      import("@workspace/db"),
      import("./lib/startup-migration"),
      import("./lib/storage/setup"),
    ]);

    activeLogger = logger;
    // Set to true only after DB init + critical migration succeed.
    app.set("isReady", false);
    loadedApp = app;
    resolveAppPromise(app);

    logger.info(`[SERVER] Express app mounted on 0.0.0.0:${port}`);

    await initDatabase({
      app,
      logger,
      pool,
      runCriticalStartupMigration,
      runBestEffortStartupMigration,
      ensureStorageBuckets,
    });
  } catch (err) {
    const error = err instanceof Error ? err : new Error(String(err));
    loadFailure = error;
    rejectAppPromise(error);
    activeLogger.error({ err: error.message, stack: error.stack }, "[SERVER] Fatal bootstrap error");
    process.exit(1);
  }
}

async function initDatabase(deps: {
  app: Express;
  logger: typeof activeLogger;
  pool: any;
  runCriticalStartupMigration: () => Promise<void>;
  runBestEffortStartupMigration: () => Promise<void>;
  ensureStorageBuckets: () => Promise<void>;
}): Promise<void> {
  const {
    app,
    logger,
    pool,
    runCriticalStartupMigration,
    runBestEffortStartupMigration,
    ensureStorageBuckets,
  } = deps;

  if (!process.env.NEON_DATABASE_URL && !process.env.NETLIFY_DATABASE_URL && !process.env.DATABASE_URL) {
    logger.warn("[SERVER] No NEON_DATABASE_URL, NETLIFY_DATABASE_URL, or DATABASE_URL set — running with in-memory DB mock");
    app.set("isReady", true);
    return;
  }

  logger.info("[SERVER] Database initialization...");

  const maxRetries = 3;
  const retryDelayMs = 3_000;

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    let client;
    try {
      // ── Test the connection ──
      client = await pool.connect();
      await client.query("SELECT 1");
      client.release();
      client = undefined;
      logger.info("[SERVER] Database ready");

      // ── Critical financial schema migration (must succeed) ──
      logger.info("[MIGRATION] Starting: critical financial schema");
      await runCriticalStartupMigration();
      logger.info("[MIGRATION] Success: critical financial schema");

      // ── Best-effort schema tweaks ──
      logger.info("[MIGRATION] Starting: best-effort schema tweaks");
      await runBestEffortStartupMigration();
      logger.info("[MIGRATION] Success: best-effort schema tweaks");

      // ── Seed gamification (best-effort) ──
      try {
        const { seedDefaultGamification } = await import("./lib/gamification");
        await seedDefaultGamification();
      } catch (e) {
        logger.warn(
          { err: e instanceof Error ? e.message : String(e) },
          "[MIGRATION] gamification seed — failed (non-fatal)",
        );
      }

      // ── Storage buckets (best-effort) ──
      ensureStorageBuckets().catch((e) =>
        logger.warn(
          { err: e instanceof Error ? e.message : String(e) },
          "Storage bucket setup: unexpected error",
        ),
      );

      // ── Telegram Bot API + MTProto startup (non-blocking, parallel) ────────
      void (async () => {
        try {
          const { isTelegramConfigured, setMyCommands } = await import("./lib/telegram/client");
          if (!isTelegramConfigured()) return;
          const { getBotCommandsManifest } = await import("./lib/telegram/bot-commands");
          await setMyCommands(getBotCommandsManifest());

          const { isPollingModeEnabled, startPollingWorker } = await import("./lib/telegram/polling");
          if (isPollingModeEnabled()) {
            await startPollingWorker();
          } else {
            const { ensureWebhookSecret, autoSetupWebhook } = await import("./lib/telegram/webhook-manager");
            await ensureWebhookSecret({ allowGenerate: true });
            const setup = await autoSetupWebhook({ allowStartupSkip: true, force: false });
            if (setup.ok && !setup.skipped) {
              logger.info(
                {
                  webhookUrl: setup.webhookUrl,
                  alreadyRegistered: setup.alreadyRegistered ?? false,
                  bot: setup.botUsername,
                },
                "[TELEGRAM] Startup webhook setup verified",
              );
            } else if (!setup.ok) {
              logger.info(
                { reason: setup.error },
                "[TELEGRAM] Webhook auto-registration skipped on this environment",
              );
            }
          }
        } catch (e) {
          logger.warn(
            { err: e instanceof Error ? e.message : String(e) },
            "[TELEGRAM] Startup Bot API initialization failed (non-fatal)",
          );
        }
      })();

      void (async () => {
        try {
          const { isLocalBotApiConfigured, refreshLocalBotApiHealth } = await import("./lib/telegram/client");
          if (isLocalBotApiConfigured()) {
            const healthy = await refreshLocalBotApiHealth();
            if (healthy) {
              logger.info(
                "[TELEGRAM] Local Bot API Server healthy — skipping MTProto initialization to avoid AUTH_KEY_DUPLICATED conflict. Local Bot API supports files up to 2 GB.",
              );
              return;
            }
            logger.warn(
              "[TELEGRAM] Local Bot API Server configured but NOT healthy — initializing MTProto for large-file streaming (>20 MB). Bot API continues for files ≤20 MB.",
            );
          }
          const { initMtProto } = await import("./lib/telegram/mtproto");
          await initMtProto();
        } catch (e) {
          logger.warn(
            { err: e instanceof Error ? e.message : String(e) },
            "[TELEGRAM] MTProto initialization failed (non-fatal) — Bot API continues to work for files ≤20 MB",
          );
        }
      })();

      // ── Register staged video processing handlers ──────────────────────────
      try {
        const { registerVideoProcessingStages } = await import("./lib/telegram/video-processing-stages");
        registerVideoProcessingStages();
      } catch (e) {
        logger.warn(
          { err: e instanceof Error ? e.message : String(e) },
          "[VIDEO QUEUE] Stage handler registration failed (non-fatal)",
        );
      }

      // ── Start AutoUP processor (best-effort, non-blocking) ────────────────
      try {
        const { startAutoUpProcessor } = await import("./lib/telegram/autoup");
        startAutoUpProcessor();
      } catch (e) {
        logger.warn(
          { err: e instanceof Error ? e.message : String(e) },
          "[AUTOUP] Processor failed to start (non-fatal)",
        );
      }

      // ── Mark ready ──
      app.set("isReady", true);
      logger.info("[SERVER] Initialization complete — ready");
      return;
    } catch (err) {
      if (client) {
        try { client.release(); } catch { /* already released */ }
      }
      logger.error(
        {
          err: err instanceof Error ? err.message : String(err),
          code: (err as any)?.code,
          attempt,
          maxRetries,
        },
        `[MIGRATION] FAILED attempt ${attempt}/${maxRetries}`,
      );
      if (attempt < maxRetries) {
        logger.info(`[SERVER] Retrying in ${retryDelayMs}ms...`);
        await new Promise((r) => setTimeout(r, retryDelayMs));
      }
    }
  }

  logger.error("[SERVER] Database initialization failed after all retries — running in degraded mode (no database). API endpoints will return structured JSON errors.");
}

void bootstrap();
