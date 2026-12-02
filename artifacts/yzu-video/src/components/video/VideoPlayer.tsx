/**
 * SmartVideoPlayer — production video player supporting:
 * - Progressive MP4/WebM streaming with HTTP Range seeking
 * - Real HLS (.m3u8) adaptive streaming via hls.js / native Safari HLS
 *   (NEVER treats ordinary MP4 URLs as HLS)
 * - Always-mounted <video> element so async ticket loads, retries, and
 *   autoplay rejections never orphan videoRef or leave spinners stuck
 * - Initial + mid-stream/seek stall detection with bounded recovery
 */
import { useEffect, useRef, useState, useCallback, type SyntheticEvent } from "react";
import Hls from "hls.js";
import { AlertCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { probeStreamError } from "@/lib/probe-stream-error";
import { describeVideoPlaybackError } from "@/lib/video-playback-error";

export interface SmartVideoPlayerProps {
  src: string | null;
  poster?: string;
  autoPlay?: boolean;
  controls?: boolean;
  muted?: boolean;
  loop?: boolean;
  preload?: "auto" | "metadata" | "none";
  isHls?: boolean;
  resumeAt?: number;
  className?: string;
  controlsList?: string;
  externalLoading?: boolean;
  externalError?: string | null;
  onTransientError?: (resumePos: number) => Promise<boolean> | boolean;
  onManualRetry?: (resumePos: number) => void;
  onInspectSource?: () => Promise<string | null>;
}

function detectHlsSource(src: string, explicitHls?: boolean): boolean {
  if (explicitHls === true) return true;
  if (explicitHls === false) return false;
  try {
    const parsed = new URL(src, window.location.origin);
    return /\.m3u8$/i.test(parsed.pathname);
  } catch {
    return /\.m3u8(\?|$)/i.test(src);
  }
}

export function SmartVideoPlayer({
  src,
  poster,
  autoPlay = false,
  controls = true,
  muted = false,
  loop = false,
  preload = "auto",
  isHls,
  resumeAt = 0,
  className = "h-full w-full object-contain",
  controlsList,
  externalLoading = false,
  externalError = null,
  onTransientError,
  onManualRetry,
  onInspectSource,
}: SmartVideoPlayerProps) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const hlsRef = useRef<Hls | null>(null);
  const retryCountRef = useRef(0);
  const stallRetryRef = useRef(0);
  const watchdogRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const waitingWatchdogRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const appliedResumeRef = useRef(false);
  const attachedSrcRef = useRef<string | null>(null);
  const lastKnownPosRef = useRef(0);

  const [internalError, setInternalError] = useState<string | null>(null);
  const [buffering, setBuffering] = useState(false);
  const [manualReloadNonce, setManualReloadNonce] = useState(0);

  const activeError = externalError || internalError;
  const activeErrorRef = useRef<string | null>(activeError);
  activeErrorRef.current = activeError;

  const externalLoadingRef = useRef<boolean>(externalLoading);
  externalLoadingRef.current = externalLoading;

  const srcRef = useRef<string | null>(src);
  srcRef.current = src;

  const resumeAtRef = useRef<number>(resumeAt);
  resumeAtRef.current = resumeAt;

  const onInspectSourceRef = useRef(onInspectSource);
  onInspectSourceRef.current = onInspectSource;

  const onTransientErrorRef = useRef(onTransientError);
  onTransientErrorRef.current = onTransientError;

  const clearWatchdog = useCallback(() => {
    if (watchdogRef.current) {
      clearTimeout(watchdogRef.current);
      watchdogRef.current = null;
    }
  }, []);

  const clearWaitingWatchdog = useCallback(() => {
    if (waitingWatchdogRef.current) {
      clearTimeout(waitingWatchdogRef.current);
      waitingWatchdogRef.current = null;
    }
  }, []);

  const syncBuffering = useCallback((el: HTMLVideoElement | null) => {
    if (!el || !srcRef.current || activeErrorRef.current || externalLoadingRef.current) {
      setBuffering(false);
      return;
    }
    if (el.ended || el.readyState >= 3 || (el.paused && !el.seeking && el.readyState >= 2)) {
      clearWaitingWatchdog();
      setBuffering(false);
    }
  }, [clearWaitingWatchdog]);

  const startWaitingWatchdog = useCallback((el: HTMLVideoElement | null) => {
    clearWaitingWatchdog();
    if (!el || !srcRef.current || activeErrorRef.current || externalLoadingRef.current) return;

    waitingWatchdogRef.current = setTimeout(async () => {
      const currentEl = videoRef.current;
      const activeSrc = srcRef.current;
      if (!currentEl || !activeSrc || activeErrorRef.current || externalLoadingRef.current) return;
      if (currentEl.ended || currentEl.readyState >= 3 || (currentEl.paused && !currentEl.seeking)) {
        setBuffering(false);
        return;
      }

      if (onInspectSourceRef.current) {
        const serverMsg = await onInspectSourceRef.current().catch(() => null);
        if (serverMsg) {
          setBuffering(false);
          setInternalError(serverMsg);
          return;
        }
      }

      const probed = await probeStreamError(activeSrc);
      if (probed) {
        setBuffering(false);
        setInternalError(probed);
        return;
      }

      const pos = currentEl.currentTime || lastKnownPosRef.current || 0;
      if (stallRetryRef.current < 2) {
        stallRetryRef.current += 1;
        if (onTransientErrorRef.current) {
          const handled = await Promise.resolve(onTransientErrorRef.current(pos)).catch(() => false);
          if (handled) return;
        }
        appliedResumeRef.current = false;
        resumeAtRef.current = pos;
        currentEl.load();
        return;
      }

      setBuffering(false);
      setInternalError("Pemutaran video terhenti karena respons server lambat. Tekan Coba Lagi untuk melanjutkan.");
    }, 24_000);
  }, [clearWaitingWatchdog]);

  // Reset per-source state when src changes
  useEffect(() => {
    setInternalError(null);
    appliedResumeRef.current = false;
    stallRetryRef.current = 0;
    if (!src) {
      lastKnownPosRef.current = 0;
    }
  }, [src]);

  // Attach HLS ONLY for actual HLS playlists, otherwise attach native progressive src.
  // Because <video> stays mounted in the DOM, transitions across externalLoading,
  // activeError clears, and manual retries always find videoRef.current ready.
  useEffect(() => {
    const videoEl = videoRef.current;
    if (!videoEl) return;

    if (hlsRef.current) {
      hlsRef.current.destroy();
      hlsRef.current = null;
    }
    clearWatchdog();
    clearWaitingWatchdog();

    const hasError = Boolean(activeError);
    if (!src || externalLoading || hasError) {
      if (attachedSrcRef.current !== null) {
        videoEl.pause();
        videoEl.removeAttribute("src");
        videoEl.load();
        attachedSrcRef.current = null;
      }
      setBuffering(false);
      return;
    }

    setBuffering(true);
    const useHls = detectHlsSource(src, isHls);
    const needsExplicitReload = attachedSrcRef.current === src;
    attachedSrcRef.current = src;

    if (useHls) {
      if (videoEl.canPlayType("application/vnd.apple.mpegurl")) {
        videoEl.src = src;
        if (needsExplicitReload) videoEl.load();
      } else if (Hls.isSupported()) {
        const hls = new Hls({
          enableWorker: true,
          lowLatencyMode: false,
          maxBufferLength: 30,
        });
        hlsRef.current = hls;
        hls.on(Hls.Events.ERROR, (_event, data) => {
          if (data.fatal) {
            if (data.type === Hls.ErrorTypes.NETWORK_ERROR && retryCountRef.current < 1) {
              retryCountRef.current += 1;
              hls.startLoad();
              return;
            }
            if (data.type === Hls.ErrorTypes.MEDIA_ERROR && retryCountRef.current < 1) {
              retryCountRef.current += 1;
              hls.recoverMediaError();
              return;
            }
            hls.destroy();
            hlsRef.current = null;
            setBuffering(false);
            setInternalError(
              data.details === "manifestLoadError"
                ? "Gagal memuat playlist HLS video."
                : "Stream HLS gagal diputar oleh browser.",
            );
          }
        });
        hls.loadSource(src);
        hls.attachMedia(videoEl);
      } else {
        setBuffering(false);
        setInternalError("Browser tidak mendukung pemutaran HLS.");
        return;
      }
    } else {
      videoEl.src = src;
      if (needsExplicitReload || videoEl.networkState === 0) {
        videoEl.load();
      }
    }

    watchdogRef.current = setTimeout(async () => {
      if (videoEl.readyState === 0 && !activeErrorRef.current && !externalLoadingRef.current) {
        if (onInspectSourceRef.current) {
          const serverMsg = await onInspectSourceRef.current().catch(() => null);
          if (serverMsg) {
            setBuffering(false);
            setInternalError(serverMsg);
            return;
          }
        }
        const probed = await probeStreamError(src);
        setBuffering(false);
        if (probed) {
          setInternalError(probed);
          return;
        }
        setInternalError("Video lambat merespons dari server. Periksa koneksi lalu coba lagi.");
      }
    }, 30_000);

    return () => {
      clearWatchdog();
      clearWaitingWatchdog();
      if (hlsRef.current) {
        hlsRef.current.destroy();
        hlsRef.current = null;
      }
    };
  }, [src, isHls, externalLoading, activeError, manualReloadNonce, clearWatchdog, clearWaitingWatchdog]);

  const applyResumeIfNeeded = (el: HTMLVideoElement | null) => {
    const target = resumeAtRef.current;
    if (
      el &&
      !appliedResumeRef.current &&
      target > 0 &&
      Number.isFinite(el.duration) &&
      el.duration > 1
    ) {
      appliedResumeRef.current = true;
      el.currentTime = Math.min(target, Math.max(0, el.duration - 0.5));
    }
  };

  const handleLoadedMetadata = () => {
    clearWatchdog();
    const el = videoRef.current;
    applyResumeIfNeeded(el);
    if (el && (preload === "none" || (el.paused && el.readyState >= 1))) {
      if (preload === "none") setBuffering(false);
    }
  };

  const handleLoadedData = () => {
    clearWatchdog();
    clearWaitingWatchdog();
    const el = videoRef.current;
    applyResumeIfNeeded(el);
    if (el && (el.readyState >= 2 && (el.paused || autoPlay === false))) {
      setBuffering(false);
    } else {
      syncBuffering(el);
    }
  };

  const handleCanPlay = () => {
    clearWatchdog();
    clearWaitingWatchdog();
    const el = videoRef.current;
    applyResumeIfNeeded(el);
    setBuffering(false);
    if (autoPlay && el && el.paused) {
      el.play()
        .then(() => {
          clearWaitingWatchdog();
          syncBuffering(el);
        })
        .catch(() => {
          clearWaitingWatchdog();
          setBuffering(false);
        });
    }
  };

  const handleCanPlayThrough = () => {
    clearWatchdog();
    clearWaitingWatchdog();
    setBuffering(false);
  };

  const handlePlaying = () => {
    clearWatchdog();
    clearWaitingWatchdog();
    setBuffering(false);
    retryCountRef.current = 0;
    stallRetryRef.current = 0;
  };

  const handleTimeUpdate = () => {
    const el = videoRef.current;
    if (!el) return;
    if (el.currentTime > 0 && Number.isFinite(el.currentTime)) {
      lastKnownPosRef.current = el.currentTime;
    }
    if (buffering && (el.readyState >= 3 || el.paused)) {
      clearWaitingWatchdog();
      setBuffering(false);
    }
  };

  const handlePause = () => {
    const el = videoRef.current;
    if (el && !el.seeking) {
      clearWaitingWatchdog();
      setBuffering(false);
    }
  };

  const handleEnded = () => {
    clearWatchdog();
    clearWaitingWatchdog();
    setBuffering(false);
  };

  const handleSuspend = () => {
    const el = videoRef.current;
    if (el && (el.readyState >= 2 || (el.paused && el.readyState >= 1))) {
      clearWatchdog();
      clearWaitingWatchdog();
      setBuffering(false);
    }
  };

  const handleWaiting = () => {
    const el = videoRef.current;
    if (!el || el.ended) return;
    if (el.paused && !el.seeking && el.readyState >= 2) {
      setBuffering(false);
      return;
    }
    setBuffering(true);
    startWaitingWatchdog(el);
  };

  const handleSeeking = () => {
    const el = videoRef.current;
    if (!el) return;
    if (el.readyState < 3 || el.seeking) {
      setBuffering(true);
      startWaitingWatchdog(el);
    }
  };

  const handleSeeked = () => {
    clearWaitingWatchdog();
    setBuffering(false);
  };

  const handleStalled = () => {
    const el = videoRef.current;
    if (!el || el.paused || el.ended || el.readyState >= 3) return;
    setBuffering(true);
    startWaitingWatchdog(el);
  };

  const handleError = async (event: SyntheticEvent<HTMLVideoElement>) => {
    clearWatchdog();
    clearWaitingWatchdog();
    const el = event.currentTarget;
    // Ignore spurious error events after we intentionally cleared src
    if (!srcRef.current || !el.getAttribute("src")) return;

    const code = el.error?.code;
    const currentPos = el.currentTime || lastKnownPosRef.current || 0;
    setBuffering(true);

    if (onInspectSourceRef.current) {
      const serverMsg = await onInspectSourceRef.current().catch(() => null);
      if (serverMsg) {
        setBuffering(false);
        setInternalError(serverMsg);
        return;
      }
    }

    if ((code === 2 || code === 4) && retryCountRef.current < 2 && onTransientErrorRef.current) {
      retryCountRef.current += 1;
      const handled = await Promise.resolve(onTransientErrorRef.current(currentPos)).catch(() => false);
      if (handled) return;
    }

    if (srcRef.current) {
      const probed = await probeStreamError(srcRef.current);
      if (probed) {
        setBuffering(false);
        setInternalError(probed);
        return;
      }
    }

    setBuffering(false);
    setInternalError(describeVideoPlaybackError(code));
  };

  const handleRetryClick = () => {
    const pos = videoRef.current?.currentTime || lastKnownPosRef.current || 0;
    retryCountRef.current = 0;
    stallRetryRef.current = 0;
    setInternalError(null);
    if (onManualRetry) {
      onManualRetry(pos);
      return;
    }
    setBuffering(true);
    setManualReloadNonce((n) => n + 1);
  };

  const showErrorOverlay = Boolean(activeError);

  return (
    <div className="relative h-full min-h-[220px] w-full bg-black">
      <video
        ref={videoRef}
        controls={controls}
        autoPlay={autoPlay}
        playsInline
        muted={muted}
        loop={loop}
        preload={preload}
        poster={poster}
        controlsList={controlsList}
        className={`${className} ${showErrorOverlay ? "opacity-0 pointer-events-none" : "opacity-100"}`}
        onLoadedMetadata={handleLoadedMetadata}
        onLoadedData={handleLoadedData}
        onCanPlay={handleCanPlay}
        onCanPlayThrough={handleCanPlayThrough}
        onPlaying={handlePlaying}
        onTimeUpdate={handleTimeUpdate}
        onPause={handlePause}
        onEnded={handleEnded}
        onSuspend={handleSuspend}
        onWaiting={handleWaiting}
        onSeeking={handleSeeking}
        onSeeked={handleSeeked}
        onStalled={handleStalled}
        onError={handleError}
      />

      {activeError ? (
        <div className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-3 bg-black px-4 py-10 text-center">
          {poster && (
            <img
              src={poster}
              alt="Video thumbnail"
              className="absolute inset-0 h-full w-full object-contain opacity-30"
              onError={(e) => { e.currentTarget.style.display = "none"; }}
            />
          )}
          <div className="relative z-10 flex max-w-md flex-col items-center gap-3">
            <AlertCircle className="h-10 w-10 text-red-500" />
            <p className="text-sm font-semibold text-white">Video gagal diputar.</p>
            <p className="text-xs leading-relaxed text-white/75">{activeError}</p>
            <Button
              size="sm"
              variant="secondary"
              disabled={externalLoading}
              onClick={handleRetryClick}
            >
              {externalLoading ? "Memuat..." : "Coba Lagi"}
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
