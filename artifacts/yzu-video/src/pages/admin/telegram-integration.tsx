/**
 * Owner-Only: Telegram Bot API, Webhook Automation & MTProto 2.0 Cockpit
 *
 * Allows the application Owner to inspect connection health, mask credentials,
 * manage automatic/manual webhook registration, rotate webhook secrets, test
 * Bot API + MTProto 2.0 connectivity, and inspect deployment compatibility.
 *
 * Security:
 * - Frontend enforces Owner role guard (server also enforces requireRole("owner")).
 * - Sensitive secrets are masked server-side and never sent or logged raw.
 */
import { useState, useEffect, useCallback } from "react";
import { Link } from "wouter";
import {
  Activity, AlertTriangle, Bot, CheckCircle2, Cloud, Globe, KeyRound,
  Loader2, Lock, RefreshCw, RotateCcw, Send, Server, ShieldAlert, ShieldCheck,
  Terminal, Unplug, Webhook, Wifi, WifiOff, ArrowLeft,
} from "lucide-react";
import { AdminLayout } from "@/components/layout/AdminLayout";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useAuth } from "@/lib/auth";
import { useToast } from "@/hooks/use-toast";
import { ownerTgApi, type TelegramIntegrationStatus } from "@/lib/telegram-api";
import { relativeTime } from "@/lib/admin-api";

type RegistrationBadgeConfig = {
  label: string;
  dotColor: string;
  variant: "default" | "secondary" | "destructive" | "outline";
};

const REGISTRATION_STATUS_MAP: Record<string, RegistrationBadgeConfig> = {
  registered: { label: "Registered & Verified", dotColor: "bg-green-500", variant: "secondary" },
  not_registered: { label: "Not Registered", dotColor: "bg-yellow-500", variant: "outline" },
  mismatch: { label: "URL Mismatch", dotColor: "bg-orange-500", variant: "outline" },
  error: { label: "Error", dotColor: "bg-red-500", variant: "destructive" },
  disconnected: { label: "Disconnected", dotColor: "bg-gray-400", variant: "outline" },
  not_configured: { label: "Bot Not Configured", dotColor: "bg-gray-400", variant: "outline" },
};

function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return "Belum pernah";
  try {
    return `${new Date(iso).toLocaleString()} (${relativeTime(iso)})`;
  } catch {
    return iso;
  }
}

export default function AdminTelegramIntegration() {
  const { user } = useAuth();
  const { toast } = useToast();
  const isOwner = user?.role === "owner";

  const [status, setStatus] = useState<TelegramIntegrationStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [customWebhookUrl, setCustomWebhookUrl] = useState("");
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [testChecks, setTestChecks] = useState<
    Record<string, { status: "ok" | "warning" | "error"; detail: string }> | null
  >(null);
  const [mtprotoTestResult, setMtprotoTestResult] = useState<{
    ok: boolean;
    latencyMs: number;
    botUsername: string | null;
    error?: string;
  } | null>(null);
  const [confirmRegenerateOpen, setConfirmRegenerateOpen] = useState(false);
  const [confirmDisconnectOpen, setConfirmDisconnectOpen] = useState(false);

  const loadStatus = useCallback(async () => {
    if (!isOwner) {
      setLoading(false);
      return;
    }
    try {
      const data = await ownerTgApi.getStatus();
      setStatus(data);
    } catch (err: any) {
      toast({
        title: "Gagal memuat status Telegram",
        description: err?.message || "Terjadi kesalahan saat menghubungi server.",
        variant: "destructive",
      });
    } finally {
      setLoading(false);
    }
  }, [isOwner, toast]);

  useEffect(() => {
    loadStatus();
  }, [loadStatus]);

  const handleRefreshStatus = async () => {
    setBusyAction("refresh");
    try {
      const res = await ownerTgApi.refreshStatus();
      setStatus(res.status);
      toast({ title: "Status diperbarui", description: "Data terbaru diambil dari Telegram Bot API." });
    } catch (err: any) {
      toast({ title: "Gagal memperbarui status", description: err.message, variant: "destructive" });
    } finally {
      setBusyAction(null);
    }
  };

  const handleTestConnection = async () => {
    setBusyAction("test");
    try {
      const res = await ownerTgApi.testConnection();
      setStatus(res.status);
      setTestChecks(res.checks);
      toast({
        title: res.ok ? "Koneksi Telegram berhasil" : "Beberapa pemeriksaan bermasalah",
        variant: res.ok ? "default" : "destructive",
      });
    } catch (err: any) {
      toast({ title: "Tes koneksi gagal", description: err.message, variant: "destructive" });
    } finally {
      setBusyAction(null);
    }
  };

  const handleSetupWebhook = async () => {
    setBusyAction("setup");
    try {
      const override = customWebhookUrl.trim() || undefined;
      const res = await ownerTgApi.setupWebhook(override);
      if (res.status) setStatus(res.status);
      else await loadStatus();
      toast({
        title: res.ok
          ? res.alreadyRegistered
            ? "Webhook sudah sinkron"
            : "Webhook berhasil didaftarkan"
          : "Registrasi webhook gagal",
        description: res.warning || res.error || (res.webhookUrl ? `Endpoint: ${res.webhookUrl}` : undefined),
        variant: res.ok ? "default" : "destructive",
      });
    } catch (err: any) {
      toast({ title: "Auto setup webhook gagal", description: err.message, variant: "destructive" });
    } finally {
      setBusyAction(null);
    }
  };

  const handleRegenerateSecret = async () => {
    setConfirmRegenerateOpen(false);
    setBusyAction("regenerate");
    try {
      const override = customWebhookUrl.trim() || undefined;
      const res = await ownerTgApi.regenerateSecret(override);
      setStatus(res.status);
      toast({
        title: "Webhook secret dirotasi",
        description: res.reRegistered
          ? "Secret baru dibuat dan langsung didaftarkan ke Telegram."
          : res.warning || "Secret baru disimpan. Silakan daftarkan ulang webhook.",
        variant: res.warning && !res.reRegistered ? "destructive" : "default",
      });
    } catch (err: any) {
      toast({ title: "Gagal rotasi secret", description: err.message, variant: "destructive" });
    } finally {
      setBusyAction(null);
    }
  };

  const handleDisconnect = async () => {
    setConfirmDisconnectOpen(false);
    setBusyAction("disconnect");
    try {
      const res = await ownerTgApi.disconnect();
      setStatus(res.status);
      toast({
        title: "Telegram webhook diputus",
        description: res.warning || "Integrasi dinonaktifkan dan webhook remote dihapus.",
      });
    } catch (err: any) {
      toast({ title: "Gagal memutus integrasi", description: err.message, variant: "destructive" });
    } finally {
      setBusyAction(null);
    }
  };

  const handleTestMtProto = async () => {
    setBusyAction("mtproto-test");
    try {
      const res = await ownerTgApi.testMtProto();
      setMtprotoTestResult({
        ok: res.ok,
        latencyMs: res.latencyMs,
        botUsername: res.botUsername,
        error: res.error,
      });
      await loadStatus();
      toast({
        title: res.ok ? `MTProto terhubung (${res.latencyMs}ms)` : "Tes MTProto gagal",
        description: res.error || (res.botUsername ? `Bot @${res.botUsername}` : undefined),
        variant: res.ok ? "default" : "destructive",
      });
    } catch (err: any) {
      toast({ title: "Tes MTProto gagal", description: err.message, variant: "destructive" });
    } finally {
      setBusyAction(null);
    }
  };

  const handleReconnectMtProto = async () => {
    setBusyAction("mtproto-reconnect");
    try {
      await ownerTgApi.reconnectMtProto();
      await loadStatus();
      toast({ title: "MTProto berhasil dihubungkan ulang" });
    } catch (err: any) {
      toast({ title: "Reconnect MTProto gagal", description: err.message, variant: "destructive" });
    } finally {
      setBusyAction(null);
    }
  };

  if (!isOwner) {
    return (
      <AdminLayout>
        <div className="p-6 max-w-2xl mx-auto">
          <Card className="p-8 text-center space-y-3 border-destructive/40">
            <ShieldAlert className="h-10 w-10 text-destructive mx-auto" />
            <h1 className="text-lg font-bold">Akses Khusus Owner</h1>
            <p className="text-sm text-muted-foreground">
              Halaman manajemen Telegram Integration, rotasi secret webhook, dan kontrol MTProto 2.0
              hanya dapat diakses oleh akun dengan role <strong>owner</strong>.
            </p>
            <Link href="/admin">
              <Button variant="outline" size="sm">Kembali ke Dashboard</Button>
            </Link>
          </Card>
        </div>
      </AdminLayout>
    );
  }

  const regCfg = status
    ? REGISTRATION_STATUS_MAP[status.registrationStatus] ?? REGISTRATION_STATUS_MAP.error
    : REGISTRATION_STATUS_MAP.not_configured;

  return (
    <AdminLayout>
      <div className="p-4 md:p-6 space-y-5 max-w-6xl mx-auto">
        {/* Header */}
        <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-3">
          <div>
            <div className="flex items-center gap-2 mb-1">
              <Link href="/admin/telegram-sources">
                <Button variant="ghost" size="sm" className="h-7 px-2 text-xs text-muted-foreground">
                  <ArrowLeft className="h-3.5 w-3.5 mr-1" /> Telegram Storage
                </Button>
              </Link>
            </div>
            <h1 className="text-xl font-bold flex items-center gap-2">
              <Webhook className="h-5 w-5 text-primary" />
              Telegram Integration & MTProto Cockpit
            </h1>
            <p className="text-sm text-muted-foreground">
              Manajemen webhook otomatis terenkripsi AES-256-GCM, verifikasi secret constant-time, dan transport MTProto 2.0.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              onClick={handleRefreshStatus}
              disabled={!!busyAction || loading}
            >
              {busyAction === "refresh" ? (
                <Loader2 className="h-4 w-4 mr-1.5 animate-spin" />
              ) : (
                <RefreshCw className="h-4 w-4 mr-1.5" />
              )}
              Refresh Status
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={handleTestConnection}
              disabled={!!busyAction || loading}
            >
              {busyAction === "test" ? (
                <Loader2 className="h-4 w-4 mr-1.5 animate-spin" />
              ) : (
                <Activity className="h-4 w-4 mr-1.5" />
              )}
              Test Connection
            </Button>
            <Button
              size="sm"
              onClick={handleSetupWebhook}
              disabled={!!busyAction || loading || !status?.botTokenConfigured}
            >
              {busyAction === "setup" ? (
                <Loader2 className="h-4 w-4 mr-1.5 animate-spin" />
              ) : (
                <Send className="h-4 w-4 mr-1.5" />
              )}
              Auto Setup Webhook
            </Button>
          </div>
        </div>

        {loading ? (
          <Card className="p-12 flex flex-col items-center justify-center gap-2">
            <Loader2 className="h-8 w-8 animate-spin text-primary" />
            <p className="text-sm text-muted-foreground">Memuat diagnosa Telegram Bot API & MTProto...</p>
          </Card>
        ) : status ? (
          <>
            {/* Recovery / Mismatch Banner */}
            {(status.needsRecovery || status.usernameMismatch || !status.botTokenConfigured) && (
              <Card className="p-4 border-orange-500/50 bg-orange-500/5">
                <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
                  <div className="flex items-start gap-2.5">
                    <AlertTriangle className="h-5 w-5 text-orange-500 shrink-0 mt-0.5" />
                    <div className="space-y-1 text-sm">
                      <p className="font-semibold text-orange-600">
                        {!status.botTokenConfigured
                          ? "Bot Token Telegram Belum Dikonfigurasi"
                          : status.usernameMismatch
                            ? "Username Bot Tidak Cocok"
                            : "Diperlukan Pemulihan Konfigurasi Webhook"}
                      </p>
                      <p className="text-muted-foreground">
                        {status.recoveryReason ||
                          (status.usernameMismatch
                            ? `TELEGRAM_BOT_USERNAME (@${status.configuredBotUsername}) berbeda dengan bot aktif (@${status.botUsername}).`
                            : "Set TELEGRAM_BOT_TOKEN pada environment server untuk mengaktifkan integrasi.")}
                      </p>
                    </div>
                  </div>
                  {status.botTokenConfigured && (
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={handleSetupWebhook}
                      disabled={!!busyAction}
                      className="shrink-0"
                    >
                      Pulihkan Webhook
                    </Button>
                  )}
                </div>
              </Card>
            )}

            {/* Top Summary Metrics */}
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
              <Card className="p-4 space-y-1.5">
                <div className="flex items-center justify-between text-xs text-muted-foreground">
                  <span>Bot Connection</span>
                  <Bot className="h-4 w-4 text-primary" />
                </div>
                <div className="flex items-center gap-2">
                  {status.botConnected ? (
                    <Wifi className="h-4 w-4 text-green-500" />
                  ) : (
                    <WifiOff className="h-4 w-4 text-red-500" />
                  )}
                  <span className="font-semibold text-sm">
                    {status.botConnected ? "Connected" : "Disconnected"}
                  </span>
                </div>
                <p className="text-xs text-muted-foreground truncate">
                  {status.botUsername ? `@${status.botUsername}` : "Bot username belum terdeteksi"}
                </p>
              </Card>

              <Card className="p-4 space-y-1.5">
                <div className="flex items-center justify-between text-xs text-muted-foreground">
                  <span>Webhook Status</span>
                  <Webhook className="h-4 w-4 text-primary" />
                </div>
                <Badge variant={regCfg.variant} className="gap-1.5">
                  <span className={`h-2 w-2 rounded-full ${regCfg.dotColor}`} />
                  {regCfg.label}
                </Badge>
                <p className="text-xs text-muted-foreground truncate">
                  Source: {status.webhookUrlSource}
                </p>
              </Card>

              <Card className="p-4 space-y-1.5">
                <div className="flex items-center justify-between text-xs text-muted-foreground">
                  <span>Secret & At-Rest Encryption</span>
                  <Lock className="h-4 w-4 text-primary" />
                </div>
                <div className="flex items-center gap-2">
                  <ShieldCheck className={`h-4 w-4 ${status.webhookSecretConfigured ? "text-green-500" : "text-orange-500"}`} />
                  <span className="font-semibold text-sm">
                    {status.webhookSecretConfigured ? status.encryptionAtRest.algorithm : "Belum Dibuat"}
                  </span>
                </div>
                <p className="text-xs text-muted-foreground truncate">
                  {status.webhookSecretMasked || "No secret"} · {status.webhookSecretSource}
                </p>
              </Card>

              <Card className="p-4 space-y-1.5">
                <div className="flex items-center justify-between text-xs text-muted-foreground">
                  <span>MTProto 2.0 Streamer</span>
                  <Server className="h-4 w-4 text-primary" />
                </div>
                <div className="flex items-center gap-2">
                  <span
                    className={`h-2.5 w-2.5 rounded-full ${
                      status.mtproto?.connected
                        ? "bg-green-500"
                        : status.mtproto?.state === "skipped"
                          ? "bg-blue-500"
                          : status.mtproto?.enabled
                            ? "bg-orange-500"
                            : "bg-gray-400"
                    }`}
                  />
                  <span className="font-semibold text-sm capitalize">
                    {status.mtproto?.connected
                      ? "Connected"
                      : status.mtproto?.state || "Not Configured"}
                  </span>
                </div>
                <p className="text-xs text-muted-foreground truncate">
                  {status.mtproto?.encryptedSessionStorage
                    ? "Session AES-256-GCM encrypted"
                    : "In-memory session"}
                </p>
              </Card>
            </div>

            {/* Webhook Configuration & Actions */}
            <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
              <Card className="p-4 space-y-4 lg:col-span-2">
                <div className="flex items-center justify-between">
                  <h2 className="font-semibold flex items-center gap-2">
                    <Globe className="h-4 w-4 text-primary" />
                    Konfigurasi & Verifikasi Webhook
                  </h2>
                  <Badge variant="outline" className="text-xs">
                    Update Mode: {status.polling?.enabled ? "Polling (getUpdates)" : "Webhook"}
                  </Badge>
                </div>

                <div className="grid sm:grid-cols-2 gap-3 text-sm">
                  <div className="p-3 rounded-lg bg-muted/40 space-y-1">
                    <p className="text-xs text-muted-foreground">Active / Remote Webhook URL</p>
                    <p className="font-mono text-xs break-all">
                      {status.telegramWebhookInfo?.url || status.webhookUrl || "—"}
                    </p>
                  </div>
                  <div className="p-3 rounded-lg bg-muted/40 space-y-1">
                    <p className="text-xs text-muted-foreground">Expected Server Webhook URL</p>
                    <p className="font-mono text-xs break-all">
                      {status.expectedWebhookUrl || "Tidak terdeteksi (dev/non-HTTPS)"}
                    </p>
                  </div>
                  <div className="p-3 rounded-lg bg-muted/40 space-y-1">
                    <p className="text-xs text-muted-foreground">Verifikasi Webhook Terakhir</p>
                    <p className="text-xs font-medium">{formatDateTime(status.lastVerifiedAt)}</p>
                  </div>
                  <div className="p-3 rounded-lg bg-muted/40 space-y-1">
                    <p className="text-xs text-muted-foreground">Registrasi Terakhir / Pending Updates</p>
                    <p className="text-xs font-medium">
                      {formatDateTime(status.registeredAt)} ·{" "}
                      <span className={status.telegramWebhookInfo?.pendingUpdateCount ? "text-yellow-600" : ""}>
                        {status.telegramWebhookInfo?.pendingUpdateCount ?? 0} pending
                      </span>
                    </p>
                  </div>
                </div>

                {(status.lastErrorMessage || status.telegramWebhookInfo?.lastErrorMessage) && (
                  <div className="p-3 rounded-lg border border-destructive/40 bg-destructive/5 text-xs space-y-1">
                    <p className="font-semibold text-destructive flex items-center gap-1.5">
                      <AlertTriangle className="h-3.5 w-3.5" />
                      Error Terakhir
                    </p>
                    {status.lastErrorMessage && (
                      <p className="text-muted-foreground">
                        Server: {status.lastErrorMessage} ({formatDateTime(status.lastErrorAt)})
                      </p>
                    )}
                    {status.telegramWebhookInfo?.lastErrorMessage && (
                      <p className="text-muted-foreground">
                        Telegram Remote: {status.telegramWebhookInfo.lastErrorMessage}
                        {status.telegramWebhookInfo.lastErrorDate
                          ? ` (${new Date(status.telegramWebhookInfo.lastErrorDate * 1000).toLocaleString()})`
                          : ""}
                      </p>
                    )}
                  </div>
                )}

                <div className="space-y-2 border-t pt-3">
                  <Label htmlFor="custom-webhook-url" className="text-xs">
                    Override URL Publik HTTPS (Opsional — harus HTTPS publik & bukan private IP)
                  </Label>
                  <div className="flex flex-col sm:flex-row gap-2">
                    <Input
                      id="custom-webhook-url"
                      value={customWebhookUrl}
                      onChange={(e) => setCustomWebhookUrl(e.target.value)}
                      placeholder="https://domain-anda.com atau https://domain-anda.com/api/telegram/webhook"
                      className="font-mono text-xs"
                    />
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={handleSetupWebhook}
                      disabled={!!busyAction || !status.botTokenConfigured}
                      className="shrink-0"
                    >
                      {busyAction === "setup" ? <Loader2 className="h-4 w-4 mr-1.5 animate-spin" /> : null}
                      Daftarkan / Sinkronkan
                    </Button>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2 border-t pt-3">
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => setConfirmRegenerateOpen(true)}
                    disabled={!!busyAction || !status.botTokenConfigured}
                  >
                    {busyAction === "regenerate" ? (
                      <Loader2 className="h-4 w-4 mr-1.5 animate-spin" />
                    ) : (
                      <KeyRound className="h-4 w-4 mr-1.5" />
                    )}
                    Regenerate Webhook Secret
                  </Button>

                  <Button
                    variant="destructive"
                    size="sm"
                    onClick={() => setConfirmDisconnectOpen(true)}
                    disabled={!!busyAction}
                  >
                    {busyAction === "disconnect" ? (
                      <Loader2 className="h-4 w-4 mr-1.5 animate-spin" />
                    ) : (
                      <Unplug className="h-4 w-4 mr-1.5" />
                    )}
                    Disconnect Telegram
                  </Button>
                </div>
              </Card>

              {/* Masked Credentials & Security Summary */}
              <Card className="p-4 space-y-3">
                <h2 className="font-semibold flex items-center gap-2">
                  <ShieldCheck className="h-4 w-4 text-primary" />
                  Kredensial & Enkripsi
                </h2>
                <div className="space-y-2.5 text-xs">
                  <div className="flex justify-between items-center gap-2 py-1 border-b">
                    <span className="text-muted-foreground">Bot Token</span>
                    <span className="font-mono">{status.botTokenMasked || "Tidak disetel"}</span>
                  </div>
                  <div className="flex justify-between items-center gap-2 py-1 border-b">
                    <span className="text-muted-foreground">Bot Username</span>
                    <span className="font-medium">
                      {status.botUsername ? `@${status.botUsername}` : "—"}
                    </span>
                  </div>
                  <div className="flex justify-between items-center gap-2 py-1 border-b">
                    <span className="text-muted-foreground">Webhook Secret</span>
                    <span className="font-mono">{status.webhookSecretMasked || "Belum ada"}</span>
                  </div>
                  <div className="flex justify-between items-center gap-2 py-1 border-b">
                    <span className="text-muted-foreground">Sumber Secret</span>
                    <Badge variant="outline" className="text-[10px]">{status.webhookSecretSource}</Badge>
                  </div>
                  <div className="flex justify-between items-center gap-2 py-1 border-b">
                    <span className="text-muted-foreground">Enkripsi At-Rest</span>
                    <span className="font-medium text-green-600">{status.encryptionAtRest.algorithm}</span>
                  </div>
                  <div className="flex justify-between items-center gap-2 py-1 border-b">
                    <span className="text-muted-foreground">Explicit Key</span>
                    <Badge variant={status.encryptionAtRest.explicitKeyConfigured ? "secondary" : "outline"} className="text-[10px]">
                      {status.encryptionAtRest.explicitKeyConfigured ? "SESSION_SECRET / KEY Set" : "Derived Fallback"}
                    </Badge>
                  </div>
                  <div className="flex justify-between items-center gap-2 py-1">
                    <span className="text-muted-foreground">Allowed Updates</span>
                    <span className="text-right font-mono text-[11px]">
                      {status.telegramWebhookInfo?.allowedUpdates?.join(", ") || "default"}
                    </span>
                  </div>
                </div>
              </Card>
            </div>

            {/* Connection Checks Result */}
            {testChecks && (
              <Card className="p-4 space-y-2.5">
                <h2 className="font-semibold text-sm flex items-center gap-2">
                  <Activity className="h-4 w-4 text-primary" />
                  Hasil Pemeriksaan Koneksi Terbaru
                </h2>
                <div className="grid sm:grid-cols-2 lg:grid-cols-4 gap-2.5">
                  {Object.entries(testChecks).map(([key, check]) => (
                    <div key={key} className="p-2.5 rounded-lg border bg-muted/20 text-xs space-y-1">
                      <div className="flex items-center justify-between">
                        <span className="font-semibold capitalize">{key}</span>
                        {check.status === "ok" ? (
                          <CheckCircle2 className="h-4 w-4 text-green-500" />
                        ) : check.status === "warning" ? (
                          <AlertTriangle className="h-4 w-4 text-yellow-500" />
                        ) : (
                          <AlertTriangle className="h-4 w-4 text-red-500" />
                        )}
                      </div>
                      <p className="text-muted-foreground break-words">{check.detail}</p>
                    </div>
                  ))}
                </div>
              </Card>
            )}

            {/* MTProto 2.0 & Deployment Compatibility */}
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
              <Card className="p-4 space-y-3">
                <div className="flex items-center justify-between">
                  <h2 className="font-semibold flex items-center gap-2">
                    <Terminal className="h-4 w-4 text-primary" />
                    MTProto 2.0 Streaming Layer
                  </h2>
                  <div className="flex items-center gap-2">
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={handleTestMtProto}
                      disabled={!!busyAction}
                    >
                      {busyAction === "mtproto-test" ? (
                        <Loader2 className="h-3.5 w-3.5 mr-1 animate-spin" />
                      ) : (
                        <Activity className="h-3.5 w-3.5 mr-1" />
                      )}
                      Test MTProto
                    </Button>
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={handleReconnectMtProto}
                      disabled={!!busyAction || !status.mtproto?.enabled}
                    >
                      {busyAction === "mtproto-reconnect" ? (
                        <Loader2 className="h-3.5 w-3.5 mr-1 animate-spin" />
                      ) : (
                        <RotateCcw className="h-3.5 w-3.5 mr-1" />
                      )}
                      Reconnect MTProto
                    </Button>
                  </div>
                </div>

                <p className="text-xs text-muted-foreground">
                  {status.mtprotoCredentialsConfigured.note}
                </p>

                <div className="grid grid-cols-2 gap-2 text-xs">
                  <div className="p-2.5 rounded bg-muted/40">
                    <span className="text-muted-foreground block">API ID & Hash</span>
                    <span className="font-medium">
                      {status.mtprotoCredentialsConfigured.apiId && status.mtprotoCredentialsConfigured.apiHash
                        ? "Configured"
                        : "Missing API ID / Hash"}
                    </span>
                  </div>
                  <div className="p-2.5 rounded bg-muted/40">
                    <span className="text-muted-foreground block">Socket / Auth State</span>
                    <span className="font-medium capitalize">
                      {status.mtproto?.state ?? "unknown"} ({status.mtproto?.authType ?? "bot"})
                    </span>
                  </div>
                  <div className="p-2.5 rounded bg-muted/40">
                    <span className="text-muted-foreground block">Session Persistence</span>
                    <span className="font-medium">
                      {status.mtproto?.isolatedAutoscaleSession
                        ? "Isolated In-Memory (Autoscale)"
                        : status.mtproto?.sessionPersisted
                          ? "Encrypted in PostgreSQL"
                          : "Temporary / Fresh"}
                    </span>
                  </div>
                  <div className="p-2.5 rounded bg-muted/40">
                    <span className="text-muted-foreground block">Auto Session Management</span>
                    <span className="font-medium text-green-600">
                      {status.mtproto?.sessionManagedAutomatically ? "Active (No Manual Session)" : "Manual"}
                    </span>
                  </div>
                </div>

                {status.mtproto?.error && (
                  <p className="text-xs text-red-500 flex items-center gap-1.5">
                    <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                    {status.mtproto.error}
                  </p>
                )}

                {mtprotoTestResult && (
                  <div className="p-2.5 rounded border bg-muted/20 text-xs flex items-center justify-between">
                    <span>
                      Live MTProto Check:{" "}
                      <strong className={mtprotoTestResult.ok ? "text-green-600" : "text-red-500"}>
                        {mtprotoTestResult.ok ? "OK" : "FAILED"}
                      </strong>
                      {mtprotoTestResult.botUsername ? ` (@${mtprotoTestResult.botUsername})` : ""}
                      {mtprotoTestResult.error ? ` — ${mtprotoTestResult.error}` : ""}
                    </span>
                    <span className="font-mono text-muted-foreground">{mtprotoTestResult.latencyMs}ms</span>
                  </div>
                )}
              </Card>

              <Card className="p-4 space-y-3">
                <h2 className="font-semibold flex items-center gap-2">
                  <Cloud className="h-4 w-4 text-primary" />
                  Deployment & Hosting Diagnostics
                </h2>

                <div className="grid grid-cols-2 gap-2 text-xs">
                  <div className="p-2.5 rounded bg-muted/40">
                    <span className="text-muted-foreground block">Platform / Env</span>
                    <span className="font-medium">
                      {status.deployment.platform} ({status.deployment.environment})
                    </span>
                  </div>
                  <div className="p-2.5 rounded bg-muted/40">
                    <span className="text-muted-foreground block">Runtime Model</span>
                    <span className="font-medium">
                      {status.deployment.isServerless
                        ? "Serverless Functions"
                        : status.deployment.persistentWorkersSupported
                          ? "Persistent Node Server"
                          : "Ephemeral"}
                    </span>
                  </div>
                  <div className="p-2.5 rounded bg-muted/40">
                    <span className="text-muted-foreground block">Public HTTPS Endpoint</span>
                    <span className="font-medium">
                      {status.deployment.publicHttpsEndpointConfigured ? "Configured" : "Not Configured"}
                    </span>
                  </div>
                  <div className="p-2.5 rounded bg-muted/40">
                    <span className="text-muted-foreground block">Polling Mode (Optional)</span>
                    <span className="font-medium">
                      {status.polling?.enabled
                        ? status.polling.running
                          ? "Running"
                          : "Enabled (Idle)"
                        : "Disabled"}
                    </span>
                  </div>
                </div>

                {status.deployment.detectedPreviewUrl && (
                  <p className="text-xs text-muted-foreground">
                    Preview origin terdeteksi: <code className="bg-muted px-1 rounded">{status.deployment.detectedPreviewUrl}</code>
                  </p>
                )}

                {status.deployment.warnings.length > 0 && (
                  <div className="space-y-1.5">
                    {status.deployment.warnings.map((w, idx) => (
                      <div key={idx} className="flex items-start gap-1.5 text-xs text-orange-600">
                        <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5" />
                        <span>{w}</span>
                      </div>
                    ))}
                  </div>
                )}

                {status.deployment.alternatives.length > 0 && (
                  <div className="space-y-1 border-t pt-2">
                    <p className="text-xs font-medium">Rekomendasi:</p>
                    <ul className="list-disc pl-4 space-y-1 text-xs text-muted-foreground">
                      {status.deployment.alternatives.map((alt, idx) => (
                        <li key={idx}>{alt}</li>
                      ))}
                    </ul>
                  </div>
                )}
              </Card>
            </div>
          </>
        ) : null}
      </div>

      {/* Confirm Regenerate Webhook Secret Dialog */}
      <Dialog open={confirmRegenerateOpen} onOpenChange={setConfirmRegenerateOpen}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Rotasi Telegram Webhook Secret?</DialogTitle>
            <DialogDescription>
              Sistem akan membuat secret acak CSPRNG baru (256-bit), mengenkripsinya dengan AES-256-GCM,
              dan mendaftarkannya ulang ke Telegram. Secret lama akan langsung ditolak oleh endpoint webhook.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirmRegenerateOpen(false)}>
              Batal
            </Button>
            <Button onClick={handleRegenerateSecret} disabled={!!busyAction}>
              Ya, Rotasi Secret
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Confirm Disconnect Dialog */}
      <Dialog open={confirmDisconnectOpen} onOpenChange={setConfirmDisconnectOpen}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Putuskan Webhook Telegram?</DialogTitle>
            <DialogDescription>
              Aksi ini akan menghapus webhook dari Telegram Bot API dan menandai integrasi dalam status
              disconnected. Update video baru via webhook tidak akan masuk sampai webhook diaktifkan kembali.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirmDisconnectOpen(false)}>
              Batal
            </Button>
            <Button variant="destructive" onClick={handleDisconnect} disabled={!!busyAction}>
              Ya, Disconnect
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </AdminLayout>
  );
}
