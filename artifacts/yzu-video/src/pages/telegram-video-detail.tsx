/**
 * Telegram Video Detail & Player page.
 *
 * Uses SmartVideoPlayer with signed playback tickets so HTTP Range seeking
 * and resume work cleanly without stuck loading overlays.
 */
import { useCallback, useEffect, useState, useRef } from "react";
import { useRoute, Link } from "wouter";
import {
  ArrowLeft, Film, Lock, HardDrive, Clock, AlertCircle, Star,
} from "lucide-react";
import { AppLayout } from "@/components/layout/AppLayout";
import { SmartVideoPlayer } from "@/components/video/VideoPlayer";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { WordRevealTitle } from "@/components/motion/WordRevealTitle";
import { tgApi, formatFileSize, formatDuration, type TelegramVideo } from "@/lib/telegram-api";
import { useAuth } from "@/lib/auth";

export default function TelegramVideoDetailPage() {
  const [, params] = useRoute("/telegram-videos/:id");
  const id = params?.id ?? "";
  const { user } = useAuth();

  const [video, setVideo] = useState<TelegramVideo | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [streamSrc, setStreamSrc] = useState<string | null>(null);
  const [streamLoading, setStreamLoading] = useState(true);
  const [streamError, setStreamError] = useState<string | null>(null);
  const [resumePos, setResumePos] = useState(0);
  const ticketRequestId = useRef(0);
  const autoRetryCountRef = useRef(0);

  const inlineStreamHandledRef = useRef(false);

  useEffect(() => {
    if (!id) return;
    ticketRequestId.current += 1;
    autoRetryCountRef.current = 0;
    inlineStreamHandledRef.current = false;
    setLoading(true);
    setError(null);
    setVideo(null);
    setStreamSrc(null);
    setStreamError(null);
    setStreamLoading(true);
    setResumePos(0);
    tgApi.getVideo(id)
      .then((v) => {
        setVideo(v);
        setError(null);
        if (v.hasAccess !== false && v.streamUrl) {
          inlineStreamHandledRef.current = true;
          setStreamSrc(v.streamUrl);
          setStreamLoading(false);
        }
      })
      .catch((err) => {
        setError(err.message || "Failed to load video");
        setStreamLoading(false);
      })
      .finally(() => setLoading(false));
  }, [id]);

  const canStream = !!video && video.hasAccess !== false;
  const thumbnailSrc = video?.thumbnailUrl ||
    (video?.hasThumbnail ? tgApi.thumbnailUrl(video.id) : undefined);

  const loadStreamTicket = useCallback(async (resumeAt?: number, refreshMetadata = false) => {
    if (!id) return false;
    const requestId = ++ticketRequestId.current;
    setStreamLoading(true);
    setStreamError(null);
    setStreamSrc(null);
    if (resumeAt && resumeAt > 0) setResumePos(resumeAt);
    try {
      if (refreshMetadata) {
        const freshVideo = await tgApi.getVideo(id);
        if (requestId !== ticketRequestId.current) return false;
        setVideo(freshVideo);
        if (freshVideo.hasAccess === false) {
          setStreamError("Akun ini tidak memiliki akses untuk memutar video.");
          return false;
        }
      }
      const { ticket } = await tgApi.createStreamTicket(id);
      if (typeof ticket !== "string" || !ticket) {
        throw new Error("Invalid playback ticket");
      }
      const url = tgApi.streamUrl(id, ticket);
      if (requestId === ticketRequestId.current) {
        setStreamSrc(url);
      }
      return true;
    } catch (err: unknown) {
      if (requestId === ticketRequestId.current) {
        const msg = err instanceof Error ? err.message : "";
        if (/401|auth|login/i.test(msg)) {
          setStreamError("Sesi login tidak berlaku. Silakan masuk kembali untuk memutar video.");
        } else if (/403|premium|access/i.test(msg)) {
          setStreamError("Akun ini tidak memiliki akses untuk memutar video.");
        } else if (/404|not found|tidak ditemukan/i.test(msg)) {
          setStreamError("Video Telegram tidak ditemukan atau sumbernya tidak aktif.");
        } else {
          setStreamError("Tidak dapat menyiapkan akses pemutaran. Coba lagi sebentar.");
        }
      }
      return false;
    } finally {
      if (requestId === ticketRequestId.current) setStreamLoading(false);
    }
  }, [id]);

  const inspectTelegramSource = useCallback(async (): Promise<string | null> => {
    if (!id) return null;
    try {
      const fresh = await tgApi.getVideo(id);
      setVideo(fresh);
      if (fresh.hasAccess === false) {
        return "Akun ini tidak memiliki akses untuk memutar video.";
      }
      if (fresh.status === "error" || fresh.status === "unavailable") {
        return "File video Telegram sedang tidak tersedia di server.";
      }
      return null;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "";
      if (/404|not found/i.test(msg)) {
        return "Video Telegram tidak ditemukan atau sumbernya telah dinonaktifkan.";
      }
      return null;
    }
  }, [id]);

  useEffect(() => {
    if (!canStream) {
      setStreamLoading(false);
      return;
    }
    if (inlineStreamHandledRef.current) {
      inlineStreamHandledRef.current = false;
      return;
    }
    void loadStreamTicket();
  }, [canStream, loadStreamTicket]);

  if (loading) {
    return (
      <AppLayout>
        <div className="container mx-auto px-4 py-4 max-w-4xl space-y-4">
          <Skeleton className="h-8 w-24 rounded-lg" />
          <Skeleton className="aspect-video w-full rounded-lg" />
          <div className="space-y-2">
            <Skeleton className="h-6 w-2/3" />
            <Skeleton className="h-4 w-1/3" />
          </div>
        </div>
      </AppLayout>
    );
  }

  if (error || !video) {
    return (
      <AppLayout>
        <div className="container mx-auto px-4 py-20 text-center">
          <AlertCircle className="h-16 w-16 text-red-500 mx-auto mb-4" />
          <p className="text-lg font-semibold mb-2">Video Tidak Ditemukan</p>
          <p className="text-muted-foreground mb-6">{error || "Video tidak ada atau sudah dihapus."}</p>
          <Link href="/telegram-videos">
            <Button>Kembali ke Katalog</Button>
          </Link>
        </div>
      </AppLayout>
    );
  }

  if (video.hasAccess === false) {
    return (
      <AppLayout>
        <div className="container mx-auto px-4 py-20 text-center max-w-sm">
          <Lock className="h-16 w-16 text-orange-500 mx-auto mb-4" />
          <h1 className="text-lg font-bold mb-2">
            {video.isPremium ? "Premium Video" : "Akses Terbatas"}
          </h1>
          <p className="text-muted-foreground mb-6">
            Video ini memerlukan langganan aktif atau pembelian di Shop untuk ditonton.
          </p>
          {user ? (
            <Link href="/shop">
              <Button>
                <Star className="h-4 w-4 mr-1" /> Lihat di Shop
              </Button>
            </Link>
          ) : (
            <Link href="/login">
              <Button>Login untuk Membuka Akses</Button>
            </Link>
          )}
        </div>
      </AppLayout>
    );
  }

  return (
    <AppLayout>
      <div className="container mx-auto px-4 py-4 max-w-4xl">
        <Link href="/telegram-videos">
          <Button variant="ghost" size="sm" className="mb-3">
            <ArrowLeft className="h-4 w-4 mr-1" /> Katalog
          </Button>
        </Link>

        <div className="aspect-video bg-black rounded-lg overflow-hidden">
          <SmartVideoPlayer
            src={streamSrc}
            poster={thumbnailSrc}
            preload="auto"
            resumeAt={resumePos}
            controlsList="nodownload"
            externalLoading={streamLoading}
            externalError={streamError}
            isHls={
              video.mimeType === "application/vnd.apple.mpegurl" ||
              video.mimeType === "application/x-mpegurl"
            }
            onInspectSource={inspectTelegramSource}
            onTransientError={async (pos) => {
              if (autoRetryCountRef.current >= 2) return false;
              autoRetryCountRef.current += 1;
              return await loadStreamTicket(pos, true);
            }}
            onManualRetry={(pos) => {
              autoRetryCountRef.current = 0;
              void loadStreamTicket(pos, true);
            }}
          />
        </div>

        <div className="mt-4 space-y-3">
          <div className="flex items-start justify-between gap-2">
            <WordRevealTitle as="h1" text={video.title} immediate className="text-lg font-bold flex-1" />
            {video.isPremium && (
              <Badge variant="default" className="gap-1 shrink-0">
                <Lock className="h-3 w-3" /> Premium
              </Badge>
            )}
          </div>

          {video.sourceName && (
            <Badge variant="secondary" className="gap-1">
              <Film className="h-3 w-3" /> {video.sourceName}
            </Badge>
          )}

          <div className="flex flex-wrap gap-x-4 gap-y-1 text-sm text-muted-foreground">
            {video.duration != null && (
              <span className="flex items-center gap-1">
                <Clock className="h-3.5 w-3.5" /> {formatDuration(video.duration)}
              </span>
            )}
            {video.fileSize != null && (
              <span className="flex items-center gap-1">
                <HardDrive className="h-3.5 w-3.5" /> {formatFileSize(video.fileSize)}
              </span>
            )}
            {video.telegramDate && (
              <span>{new Date(video.telegramDate).toLocaleDateString("id-ID", { day: "numeric", month: "long", year: "numeric" })}</span>
            )}
            {video.mimeType && (
              <span className="text-xs">{video.mimeType}</span>
            )}
          </div>

          {video.caption && (
            <Card className="p-3">
              <p className="text-sm whitespace-pre-wrap">{video.caption}</p>
            </Card>
          )}
        </div>
      </div>
    </AppLayout>
  );
}
