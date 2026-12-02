/**
 * Frontend API helpers for the Telegram Video Storage module.
 * Uses the same adminFetch pattern as the rest of the admin dashboard.
 */
import { getToken } from "./admin-api";

export interface TelegramSource {
  id: string;
  name: string;
  chatId: string;
  type: "GROUP" | "CHANNEL";
  description: string | null;
  enabled: boolean;
  status: "CONNECTED" | "DISCONNECTED" | "ERROR" | "SYNCING" | "UNKNOWN";
  lastConnectionCheck: string | null;
  lastSyncAt: string | null;
  videoCount: number;
  errorMessage: string | null;
  lastSyncedMessageId: string | null;
  isPremium: boolean;
  defaultPrice: number | null;
  createdAt: string;
  updatedAt: string;
}

export interface TelegramVideo {
  id: string;
  telegramSourceId: string;
  title: string;
  fileName: string | null;
  mimeType: string | null;
  fileSize: number | null;
  duration: number | null;
  width: number | null;
  height: number | null;
  thumbnailUrl?: string | null;
  hasThumbnail?: boolean;
  caption: string | null;
  telegramDate: string | null;
  isPremium: boolean;
  price: number | null;
  status?: string;
  sourceName?: string;
  hasAccess?: boolean;
  streamTicket?: string | null;
  streamUrl?: string | null;
}

export interface TelegramHealth {
  sources: {
    total: number;
    connected: number;
    disconnected: number;
    error: number;
    syncing: number;
  };
  totalVideos: number;
  activeSources: number;
  importQueue: {
    pending: number;
    processing: number;
    completed: number;
    failed: number;
    total: number;
  };
  streamQueue: {
    maxConcurrency: number;
    active: number;
    waiting: number;
    totalProcessed: number;
    totalFailed: number;
    totalTimedOut: number;
  };
  webhook: {
    url: string;
    pendingUpdateCount: number;
    lastErrorMessage: string | null;
    lastErrorDate: number | null;
  } | null;
  botUsername: string | null;
  botApiError: string | null;
  streamingMode: "MTPROTO" | "STANDARD_BOT_API" | "LOCAL_BOT_API" | "NOT_AVAILABLE";
  largeFileStreaming: boolean;
  lastSuccessfulImport: { createdAt: string; sourceName: string | null } | null;
  lastFailedImport: { createdAt: string; errorMessage: string | null } | null;
  components: {
    telegramApi: string;
    webhook: string;
    database: string;
    indexer: string;
    streaming: string;
    localBotApi: string;
    mtproto: string;
  };
  mtproto: {
    enabled: boolean;
    connected: boolean;
    authenticated: boolean;
    sessionManagedAutomatically: boolean;
    authType: string;
    apiIdConfigured: boolean;
    state: string;
    error: string | null;
  };
}

export interface SyncResult {
  message: string;
  connected?: boolean;
  totalVideos?: number;
}

export interface ImportLogEntry {
  log: {
    id: string;
    telegramSourceId: string | null;
    telegramMessageId: string;
    status: "pending" | "processing" | "completed" | "failed";
    errorMessage: string | null;
    attempts: number;
    processedAt: string | null;
    createdAt: string;
    updateId: number | null;
    chatId: string | null;
    videoType: string | null;
    fileSize: number | null;
    title: string | null;
  };
  sourceName: string | null;
}

export interface WebhookInfo {
  configured: boolean;
  url: string;
  pendingUpdateCount: number;
  lastErrorDate: number | null;
  lastErrorMessage: string | null;
  allowedUpdates: string[] | null;
  hasCustomCertificate: boolean;
}

export interface BotInfo {
  configured: boolean;
  username: string | null;
}

async function tgFetch<T = any>(path: string, options?: RequestInit): Promise<T> {
  const token = getToken();
  const res = await fetch(`/api${path}`, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(options?.headers ?? {}),
    },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.message ?? data?.error ?? `Error ${res.status}`);
  return data as T;
}

// ── Admin source management ──────────────────────────────────────────────────

export const tgApi = {
  listSources: () => tgFetch<TelegramSource[]>("/admin/telegram/sources"),
  createSource: (body: Partial<TelegramSource>) =>
    tgFetch<TelegramSource>("/admin/telegram/sources", { method: "POST", body: JSON.stringify(body) }),
  updateSource: (id: string, body: Partial<TelegramSource>) =>
    tgFetch<TelegramSource>(`/admin/telegram/sources/${id}`, { method: "PATCH", body: JSON.stringify(body) }),
  deleteSource: (id: string) =>
    tgFetch<{ message: string }>(`/admin/telegram/sources/${id}`, { method: "DELETE" }),
  testConnection: (id: string) =>
    tgFetch<{ success: boolean; title?: string; type?: string; errorMessage?: string }>(
      `/admin/telegram/sources/${id}/test`, { method: "POST" },
    ),
  syncSource: (id: string) =>
    tgFetch<SyncResult>(`/admin/telegram/sources/${id}/sync`, { method: "POST" }),
  getLogs: (id: string) =>
    tgFetch<any[]>(`/admin/telegram/sources/${id}/logs`),
  getHealth: () => tgFetch<TelegramHealth>("/admin/telegram/health"),

  // ── Webhook management ────────────────────────────────────────────────────
  setupWebhook: (url?: string) =>
    tgFetch<{ success: boolean; webhookUrl: string; botUsername: string | null }>(
      "/admin/telegram/webhook/setup", { method: "POST", body: JSON.stringify({ url }) },
    ),
  getWebhookInfo: () => tgFetch<WebhookInfo>("/admin/telegram/webhook/info"),
  deleteWebhook: () =>
    tgFetch<{ success: boolean }>("/admin/telegram/webhook", { method: "DELETE" }),
  testWebhook: () =>
    tgFetch<{
      botApi: "ok" | "error";
      webhook: "ok" | "error";
      database: "ok" | "error";
      publicBaseUrl: string | null;
      webhookUrl: string | null;
      pendingUpdates: number;
      errors: string[];
    }>("/admin/telegram/webhook/test"),
  getBotInfo: () => tgFetch<BotInfo>("/admin/telegram/bot-info"),
  testTelegram: () =>
    tgFetch<{ results: Record<string, { status: "ok" | "error"; detail?: string }> }>(
      "/admin/telegram/test", { method: "POST" },
    ),

  // ── Stream queue ───────────────────────────────────────────────────────────
  getStreamQueueStats: () =>
    tgFetch<{
      maxConcurrency: number;
      active: number;
      waiting: number;
      totalProcessed: number;
      totalFailed: number;
      totalTimedOut: number;
    }>("/admin/telegram/stream-queue/stats"),

  // ── Import queue ────────────────────────────────────────────────────────────
  getImportQueue: (status?: string) =>
    tgFetch<ImportLogEntry[]>(`/admin/telegram/import-queue${status ? `?status=${status}` : ""}`),
  getQueueStats: () =>
    tgFetch<{ pending: number; processing: number; completed: number; failed: number; total: number }>(
      "/admin/telegram/import-queue/stats",
    ),
  retryImport: (id: string) =>
    tgFetch<{ success: boolean; message: string }>(`/admin/telegram/import-queue/${id}/retry`, { method: "POST" }),

  // ── Public video catalog ──────────────────────────────────────────────────
  listVideos: (params?: { page?: number; limit?: number; sourceId?: string; search?: string }) => {
    const qs = new URLSearchParams();
    if (params?.page) qs.set("page", String(params.page));
    if (params?.limit) qs.set("limit", String(params.limit));
    if (params?.sourceId) qs.set("sourceId", params.sourceId);
    if (params?.search) qs.set("search", params.search);
    return tgFetch<{ data: TelegramVideo[]; total: number; page: number; limit: number }>(
      `/telegram-videos?${qs}`,
    );
  },
  listVideoSources: () =>
    tgFetch<{ id: string; name: string; type: string; videoCount: number }[]>("/telegram-videos/sources"),
  getVideo: (id: string) => tgFetch<TelegramVideo>(`/telegram-videos/${id}`),
  thumbnailUrl: (id: string) => `/api/telegram-videos/${id}/thumbnail`,
  // Request a signed playback ticket — the native <video> element
  // cannot attach the Authorization header, so playback authenticates via
  // ?ticket= instead. Issued only after auth + premium checks server-side.
  createStreamTicket: (videoId: string) =>
    tgFetch<{ ticket: string; streamUrl: string; expiresIn: number }>(
      `/telegram-videos/${videoId}/stream-ticket`, { method: "POST" },
    ),
  streamUrl: (videoId: string, ticket?: string) =>
    `/api/telegram-videos/${videoId}/stream${ticket ? `?ticket=${encodeURIComponent(ticket)}` : ""}`,
  updateVideo: (id: string, body: { isPremium?: boolean; price?: number }) =>
    tgFetch<TelegramVideo>(`/admin/telegram/videos/${id}`, { method: "PATCH", body: JSON.stringify(body) }),
};

// ── Owner Telegram Integration & MTProto Cockpit API ─────────────────────────

export interface TelegramIntegrationStatus {
  botConnected: boolean;
  botUsername: string | null;
  configuredBotUsername: string | null;
  usernameMismatch: boolean;
  botTokenConfigured: boolean;
  botTokenMasked: string | null;
  mtprotoCredentialsConfigured: {
    apiId: boolean;
    apiHash: boolean;
    note: string;
  };
  webhookUrl: string | null;
  expectedWebhookUrl: string | null;
  webhookUrlSource: string;
  registrationStatus: "registered" | "not_registered" | "mismatch" | "error" | "disconnected" | "not_configured";
  needsRecovery: boolean;
  recoveryReason: string | null;
  webhookSecretConfigured: boolean;
  webhookSecretMasked: string | null;
  webhookSecretSource: "database" | "env" | "not_generated";
  encryptionAtRest: {
    algorithm: string;
    explicitKeyConfigured: boolean;
  };
  disconnected: boolean;
  registeredAt: string | null;
  lastVerifiedAt: string | null;
  lastHealthCheckAt: string | null;
  lastErrorMessage: string | null;
  lastErrorAt: string | null;
  telegramWebhookInfo: {
    url: string;
    pendingUpdateCount: number;
    lastErrorDate: number | null;
    lastErrorMessage: string | null;
    maxConnections: number | null;
    allowedUpdates: string[] | null;
    hasCustomCertificate: boolean;
  } | null;
  deployment: {
    environment: string;
    platform: string;
    isServerless: boolean;
    persistentWorkersSupported: boolean;
    publicHttpsEndpointConfigured: boolean;
    publicEndpointReachable: boolean | null;
    detectedPreviewUrl: string | null;
    warnings: string[];
    alternatives: string[];
  };
  mtproto?: {
    enabled: boolean;
    connected: boolean;
    authenticated: boolean;
    sessionManagedAutomatically: boolean;
    authType: string;
    apiIdConfigured: boolean;
    apiHashConfigured: boolean;
    encryptedSessionStorage: boolean;
    sessionPersisted: boolean;
    isolatedAutoscaleSession: boolean;
    state: "disconnected" | "connecting" | "connected" | "error" | "skipped";
    error: string | null;
  };
  polling?: {
    enabled: boolean;
    running: boolean;
    lastError: string | null;
  };
}

export const ownerTgApi = {
  getStatus: () => tgFetch<TelegramIntegrationStatus>("/owner/telegram/integration/status"),
  refreshStatus: () =>
    tgFetch<{ ok: boolean; status: TelegramIntegrationStatus }>("/owner/telegram/integration/refresh", {
      method: "POST",
    }),
  setupWebhook: (url?: string) =>
    tgFetch<{
      ok: boolean;
      alreadyRegistered?: boolean;
      webhookUrl?: string | null;
      botUsername?: string | null;
      warning?: string | null;
      error?: string;
      status?: TelegramIntegrationStatus;
    }>("/owner/telegram/integration/setup-webhook", {
      method: "POST",
      body: JSON.stringify(url ? { url, force: true } : { force: true }),
    }),
  testConnection: () =>
    tgFetch<{
      ok: boolean;
      checks: Record<string, { status: "ok" | "warning" | "error"; detail: string }>;
      status: TelegramIntegrationStatus;
    }>("/owner/telegram/integration/test", { method: "POST" }),
  regenerateSecret: (url?: string) =>
    tgFetch<{
      ok: boolean;
      reRegistered: boolean;
      warning?: string | null;
      status: TelegramIntegrationStatus;
    }>("/owner/telegram/integration/regenerate-secret", {
      method: "POST",
      body: JSON.stringify(url ? { url } : {}),
    }),
  disconnect: () =>
    tgFetch<{ ok: boolean; warning?: string; status: TelegramIntegrationStatus }>(
      "/owner/telegram/integration/disconnect",
      { method: "POST" },
    ),
  testMtProto: () =>
    tgFetch<{
      ok: boolean;
      latencyMs: number;
      botUsername: string | null;
      status: TelegramIntegrationStatus["mtproto"];
      error?: string;
    }>("/owner/telegram/integration/mtproto/test", { method: "POST" }),
  reconnectMtProto: () =>
    tgFetch<{ ok: boolean; mtproto: TelegramIntegrationStatus["mtproto"] }>(
      "/owner/telegram/integration/mtproto/reconnect",
      { method: "POST" },
    ),
};

export function formatFileSize(bytes: number | null | undefined): string {
  if (!bytes) return "—";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatDuration(seconds: number | null | undefined): string {
  if (!seconds) return "—";
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  if (h > 0) return `${h}:${m.toString().padStart(2, "0")}:${s.toString().padStart(2, "0")}`;
  return `${m}:${s.toString().padStart(2, "0")}`;
}
