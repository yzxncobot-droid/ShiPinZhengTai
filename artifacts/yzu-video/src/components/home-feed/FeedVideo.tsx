import { useRef, useEffect, useState, useCallback } from "react";
import { useLocation } from "wouter";
import { motion } from "framer-motion";
import { Star, Heart, MessageCircle, Volume2, VolumeX, AlertCircle, RotateCcw, Play } from "lucide-react";
import type { HomeFeedVideoItem } from "@/lib/home-feed-api";
import { toggleHomeFeedLike } from "@/lib/home-feed-api";
import { tgApi } from "@/lib/telegram-api";
import { probeStreamError } from "@/lib/probe-stream-error";
import { describeVideoPlaybackError } from "@/lib/video-playback-error";
import { useAuth } from "@/lib/auth";
import { RewardModal } from "./RewardModal";
import { CommentSheet } from "./CommentSheet";

function formatCount(n: number): string {
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(1).replace(/\.0$/, "") + "M";
  if (n >= 1_000) return (n / 1_000).toFixed(1).replace(/\.0$/, "") + "K";
  return String(n);
}

function extractTelegramStreamId(url?: string | null): string | null {
  if (!url) return null;
  const match = url.match(/\/api\/(?:telegram-videos\/([0-9a-f-]+)\/stream|telegram\/stream\/([0-9a-f-]+))/i);
  return match?.[1] ?? match?.[2] ?? null;
}

function mapFeedErrorMessage(raw: unknown): string {
  const msg = raw instanceof Error ? raw.message : String(raw || "");
  if (/auth|401|unauthorized|login/i.test(msg)) {
    return "Silakan login untuk memutar video ini.";
  }
  if (/403|forbidden|access|premium/i.test(msg)) {
    return "Akun ini tidak memiliki akses untuk memutar video ini.";
  }
  if (/404|not found|tidak ditemukan/i.test(msg)) {
    return "Video tidak ditemukan atau sumbernya telah dihapus.";
  }
  return msg || "Video tidak dapat dimuat.";
}

interface FeedVideoProps {
  video: HomeFeedVideoItem;
  /** true when this slide is the currently centered one */
  isActive: boolean;
  /** true when this slide is close enough to preload (active ± 1) */
  preload: boolean;
  /** notify parent when like/comment counts change (for re-fetch) */
  onStatsChange?: () => void;
}

export function FeedVideo({ video, isActive, preload, onStatsChange }: FeedVideoProps) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const [, setLocation] = useLocation();
  const { user } = useAuth();

  const [muted, setMuted] = useState(true);
  const [liked, setLiked] = useState(video.isLiked);
  const [likeCount, setLikeCount] = useState(video.likeCount);
  const [commentCount, setCommentCount] = useState(video.commentCount);
  const [reward, setReward] = useState(video.reward);
  const [rewardOpen, setRewardOpen] = useState(false);
  const [commentOpen, setCommentOpen] = useState(false);
  const [likeBusy, setLikeBusy] = useState(false);

  const tgStreamId = extractTelegramStreamId(video.videoUrl);
  const needsTicket = Boolean(tgStreamId && !video.videoUrl?.includes("ticket="));
  const [resolvedSrc, setResolvedSrc] = useState<string | null>(needsTicket ? null : video.videoUrl);
  const [sourceLoading, setSourceLoading] = useState(false);
  const [buffering, setBuffering] = useState(false);
  const [pausedByUser, setPausedByUser] = useState(false);
  const [playbackError, setPlaybackError] = useState<string | null>(null);
  const [retrying, setRetrying] = useState(false);
  const retryCountRef = useRef(0);
  const stallWatchdogRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearStallWatchdog = useCallback(() => {
    if (stallWatchdogRef.current) {
      clearTimeout(stallWatchdogRef.current);
      stallWatchdogRef.current = null;
    }
  }, []);

  const loadSource = useCallback(async () => {
    setPlaybackError(null);
    if (!tgStreamId || !needsTicket) {
      setResolvedSrc(video.videoUrl || null);
      if (!video.videoUrl) {
        setPlaybackError("URL video tidak tersedia.");
      }
      return;
    }
    setSourceLoading(true);
    try {
      const res = await tgApi.createStreamTicket(tgStreamId);
      setResolvedSrc(tgApi.streamUrl(tgStreamId, res.ticket));
    } catch (err: unknown) {
      setResolvedSrc(null);
      setBuffering(false);
      setPlaybackError(mapFeedErrorMessage(err));
    } finally {
      setSourceLoading(false);
    }
  }, [tgStreamId, needsTicket, video.videoUrl]);

  useEffect(() => {
    retryCountRef.current = 0;
    if (preload) {
      void loadSource();
    } else {
      clearStallWatchdog();
      setBuffering(false);
    }
  }, [preload, loadSource, clearStallWatchdog]);

  // Sync from server data when the video identity or stats change
  useEffect(() => {
    setLiked(video.isLiked);
    setLikeCount(video.likeCount);
    setCommentCount(video.commentCount);
    setReward(video.reward);
  }, [video.id, video.isLiked, video.likeCount, video.commentCount, video.reward]);

  // Autoplay / pause based on active state
  useEffect(() => {
    const el = videoRef.current;
    if (!el || !resolvedSrc || playbackError) {
      clearStallWatchdog();
      setBuffering(false);
      return;
    }
    if (isActive) {
      setPausedByUser(false);
      el.currentTime = 0;
      if (el.readyState < 3) {
        setBuffering(true);
      }
      el.play()
        .then(() => {
          if (el.readyState >= 3 || !el.paused) {
            setBuffering(false);
          }
        })
        .catch(() => {
          setBuffering(false);
          setPausedByUser(true);
        });
    } else {
      clearStallWatchdog();
      setBuffering(false);
      el.pause();
    }
  }, [isActive, resolvedSrc, playbackError, clearStallWatchdog]);

  useEffect(() => () => clearStallWatchdog(), [clearStallWatchdog]);

  const armStallWatchdog = useCallback(() => {
    clearStallWatchdog();
    if (!isActive || !resolvedSrc || playbackError) return;
    stallWatchdogRef.current = setTimeout(async () => {
      const el = videoRef.current;
      if (!el || !isActive || el.paused || el.ended || el.readyState >= 3) {
        setBuffering(false);
        return;
      }
      if (resolvedSrc) {
        const probed = await probeStreamError(resolvedSrc);
        if (probed) {
          setBuffering(false);
          setPlaybackError(probed);
          return;
        }
      }
      if (retryCountRef.current < 1) {
        retryCountRef.current += 1;
        await loadSource();
        return;
      }
      setBuffering(false);
      setPlaybackError("Koneksi streaming melambat. Tekan Coba Lagi untuk memutar ulang.");
    }, 20_000);
  }, [isActive, resolvedSrc, playbackError, clearStallWatchdog, loadSource]);

  const handleVideoError = async () => {
    clearStallWatchdog();
    setBuffering(false);
    const el = videoRef.current;
    const code = el?.error?.code;
    if (resolvedSrc) {
      const probed = await probeStreamError(resolvedSrc);
      if (probed) {
        setPlaybackError(probed);
        return;
      }
    }
    if ((code === 2 || code === 4) && retryCountRef.current < 1) {
      retryCountRef.current += 1;
      await loadSource();
      return;
    }
    setPlaybackError(describeVideoPlaybackError(code));
  };

  const handleManualRetry = async () => {
    setRetrying(true);
    retryCountRef.current = 0;
    try {
      await loadSource();
      if (!needsTicket && videoRef.current) {
        videoRef.current.load();
      }
    } finally {
      setRetrying(false);
    }
  };

  const togglePlay = useCallback(() => {
    const el = videoRef.current;
    if (!el || !isActive || playbackError) return;
    if (el.paused) {
      setPausedByUser(false);
      if (el.readyState < 3) setBuffering(true);
      el.play()
        .then(() => {
          setBuffering(false);
          clearStallWatchdog();
        })
        .catch(() => {
          setBuffering(false);
        });
    } else {
      el.pause();
      setPausedByUser(true);
      setBuffering(false);
      clearStallWatchdog();
    }
  }, [isActive, playbackError, clearStallWatchdog]);

  const toggleMute = useCallback(() => {
    const el = videoRef.current;
    if (!el) return;
    const next = !muted;
    el.muted = next;
    setMuted(next);
    // Unmuted play requires user gesture — this click counts
    if (!next && isActive) {
      setPausedByUser(false);
      el.play().catch(() => {});
    }
  }, [muted, isActive]);

  async function handleLike() {
    if (!user) { setLocation("/login"); return; }
    if (likeBusy) return;
    setLikeBusy(true);
    // Optimistic update
    const wasLiked = liked;
    setLiked(!wasLiked);
    setLikeCount((c) => c + (wasLiked ? -1 : 1));
    try {
      const res = await toggleHomeFeedLike(video.id);
      setLiked(res.liked);
      // Recompute reward progress locally for LIKE-type rewards
      if (reward.rewardType === "LIKE") {
        const newTotal = res.liked ? likeCount + 1 : likeCount - 1;
        const target = reward.target;
        const progress = target > 0 ? Math.min(Math.round((newTotal / target) * 100), 100) : 0;
        setReward((r) => ({ ...r, total: newTotal, progress, isUnlocked: target > 0 && newTotal >= target }));
      }
      onStatsChange?.();
    } catch {
      // Revert on failure
      setLiked(wasLiked);
      setLikeCount((c) => c + (wasLiked ? 1 : -1));
    } finally {
      setLikeBusy(false);
    }
  }

  function handleRewardClick() {
    if (!user) { setLocation("/login"); return; }
    setRewardOpen(true);
  }

  function handleRewardClaimed() {
    // Reward unlocked — refresh stats from server
    onStatsChange?.();
  }

  function handleCommented() {
    setCommentCount((c) => c + 1);
    if (reward.rewardType === "COMMENT") {
      const newTotal = commentCount + 1;
      const target = reward.target;
      const progress = target > 0 ? Math.min(Math.round((newTotal / target) * 100), 100) : 0;
      setReward((r) => ({ ...r, total: newTotal, progress, isUnlocked: target > 0 && newTotal >= target }));
    }
    onStatsChange?.();
  }

  const showReward = reward.rewardType !== "NONE" && reward.target > 0;

  return (
    <section
      className="relative h-[100dvh] w-full snap-start snap-always overflow-hidden bg-black"
    >
      {/* Video / error / placeholder */}
      {playbackError ? (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-black/90 px-6 text-center z-10">
          <AlertCircle className="h-9 w-9 text-red-500" />
          <p className="text-sm font-semibold text-white">Video gagal diputar.</p>
          <p className="text-xs text-white/75 max-w-xs">{playbackError}</p>
          <button
            type="button"
            onClick={handleManualRetry}
            disabled={retrying}
            className="inline-flex items-center gap-1.5 rounded-full bg-white/15 px-4 py-1.5 text-xs font-semibold text-white hover:bg-white/25 transition"
          >
            <RotateCcw className={`h-3.5 w-3.5 ${retrying ? "animate-spin" : ""}`} />
            {retrying ? "Memuat..." : "Coba Lagi"}
          </button>
        </div>
      ) : preload && resolvedSrc ? (
        <video
          ref={videoRef}
          src={resolvedSrc}
          poster={video.thumbnail ?? undefined}
          className="absolute inset-0 h-full w-full object-cover"
          playsInline
          loop
          muted={muted}
          preload={isActive ? "auto" : "metadata"}
          onClick={togglePlay}
          onLoadedData={() => {
            clearStallWatchdog();
            setBuffering(false);
          }}
          onCanPlay={() => {
            clearStallWatchdog();
            setBuffering(false);
          }}
          onCanPlayThrough={() => {
            clearStallWatchdog();
            setBuffering(false);
          }}
          onPlaying={() => {
            clearStallWatchdog();
            setBuffering(false);
            setPausedByUser(false);
            retryCountRef.current = 0;
          }}
          onTimeUpdate={() => {
            if (buffering) {
              clearStallWatchdog();
              setBuffering(false);
            }
          }}
          onPause={() => {
            clearStallWatchdog();
            setBuffering(false);
          }}
          onSuspend={() => {
            const el = videoRef.current;
            if (el && (el.readyState >= 2 || el.paused)) {
              clearStallWatchdog();
              setBuffering(false);
            }
          }}
          onWaiting={() => {
            if (isActive && !videoRef.current?.paused) {
              setBuffering(true);
              armStallWatchdog();
            }
          }}
          onStalled={() => {
            const el = videoRef.current;
            if (isActive && el && !el.paused && el.readyState < 3) {
              setBuffering(true);
              armStallWatchdog();
            }
          }}
          onError={handleVideoError}
        />
      ) : (
        <div
          className="absolute inset-0 h-full w-full bg-cover bg-center"
          style={{ backgroundImage: video.thumbnail ? `url(${video.thumbnail})` : undefined, backgroundColor: "#1a1030" }}
        />
      )}

      {/* Subtle paused indicator when user pauses or autoplay is blocked */}
      {isActive && !playbackError && !sourceLoading && pausedByUser && (
        <button
          type="button"
          onClick={togglePlay}
          aria-label="Putar video"
          className="absolute inset-0 z-10 flex items-center justify-center bg-black/15"
        >
          <span className="flex h-14 w-14 items-center justify-center rounded-full bg-black/55 text-white backdrop-blur">
            <Play className="ml-0.5 h-7 w-7 fill-white" />
          </span>
        </button>
      )}

      {/* Gradient overlay for readability (bottom) */}
      <div className="pointer-events-none absolute inset-x-0 bottom-0 h-[45%] bg-gradient-to-t from-black/70 via-black/20 to-transparent" />
      {/* Top gradient for header legibility */}
      <div className="pointer-events-none absolute inset-x-0 top-0 h-28 bg-gradient-to-b from-black/50 to-transparent" />

      {/* Mute toggle (top-left under header) */}
      <button
        onClick={toggleMute}
        className="absolute top-20 left-4 z-20 h-9 w-9 rounded-full bg-black/40 backdrop-blur flex items-center justify-center text-white"
        aria-label={muted ? "Bunyikan" : "Bisukan"}
      >
        {muted ? <VolumeX className="h-4 w-4" /> : <Volume2 className="h-4 w-4" />}
      </button>

      {/* ── Right action stack ── */}
      <div className="absolute right-3 bottom-32 z-20 flex flex-col items-center gap-5">
        {/* Reward */}
        {showReward && (
          <button onClick={handleRewardClick} className="flex flex-col items-center gap-1">
            <motion.div
              whileTap={{ scale: 0.85 }}
              className={`h-12 w-12 rounded-full flex items-center justify-center shadow-lg ${
                reward.isUnlocked
                  ? "bg-gradient-to-br from-yellow-400 to-orange-400"
                  : "bg-black/50 backdrop-blur"
              }`}
            >
              <Star
                className={`h-6 w-6 ${reward.isUnlocked ? "text-white" : "text-yellow-300"}`}
                fill="currentColor"
              />
            </motion.div>
            <span className="text-xs font-extrabold text-white drop-shadow">{reward.progress}%</span>
          </button>
        )}

        {/* Like */}
        <button onClick={handleLike} className="flex flex-col items-center gap-1">
          <motion.div whileTap={{ scale: 0.85 }} className="h-12 w-12 rounded-full bg-black/50 backdrop-blur flex items-center justify-center shadow-lg">
            <Heart
              className={`h-6 w-6 ${liked ? "text-red-500" : "text-white"}`}
              fill={liked ? "currentColor" : "none"}
            />
          </motion.div>
          <span className="text-xs font-extrabold text-white drop-shadow">{formatCount(likeCount)}</span>
        </button>

        {/* Comment */}
        <button onClick={() => setCommentOpen(true)} className="flex flex-col items-center gap-1">
          <motion.div whileTap={{ scale: 0.85 }} className="h-12 w-12 rounded-full bg-black/50 backdrop-blur flex items-center justify-center shadow-lg">
            <MessageCircle className="h-6 w-6 text-white" />
          </motion.div>
          <span className="text-xs font-extrabold text-white drop-shadow">{formatCount(commentCount)}</span>
        </button>
      </div>

      {/* ── Title & description (bottom-left) ── */}
      <div className="absolute left-4 right-20 bottom-28 z-20">
        <h2 className="text-lg font-extrabold text-white leading-tight drop-shadow line-clamp-2">
          {video.title}
        </h2>
        {video.description && (
          <p className="mt-1 text-sm text-white/85 line-clamp-2 drop-shadow">{video.description}</p>
        )}
      </div>

      {/* Reward modal */}
      <RewardModal
        open={rewardOpen}
        onClose={() => setRewardOpen(false)}
        videoId={video.id}
        reward={reward}
        onClaimed={handleRewardClaimed}
      />

      {/* Comment sheet */}
      <CommentSheet
        open={commentOpen}
        onClose={() => setCommentOpen(false)}
        videoId={video.id}
        count={commentCount}
        onCommented={handleCommented}
      />
    </section>
  );
}
