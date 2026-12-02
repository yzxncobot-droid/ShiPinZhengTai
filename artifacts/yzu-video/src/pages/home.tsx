import { useState } from "react";
import { useLocation, Link } from "wouter";
import { useQuery } from "@tanstack/react-query";
import {
  Bell,
  MoreVertical,
  Play,
  Flame,
  Film,
  Smile,
  Clapperboard,
  Sparkles,
  BookOpen,
  ChevronRight,
  Share2,
  Sun,
  Cloud,
} from "lucide-react";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Skeleton } from "@/components/ui/skeleton";
import { adminFetch } from "@/lib/admin-api";
import { useAuth } from "@/lib/auth";
import { BottomNav } from "@/components/layout/BottomNav";
import { WordRevealTitle } from "@/components/motion/WordRevealTitle";
import { MotionCard } from "@/components/motion/MotionCard";
import { useGetSettings } from "@workspace/api-client-react";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useToast } from "@/hooks/use-toast";

interface VideoItem {
  id: string;
  title: string;
  description?: string;
  thumbnail?: string;
  duration?: number;
  views?: number;
  likes?: number;
  createdAt?: string;
  displayOn?: string;
  price?: number;
}

const CATEGORIES = [
  { id: "all", label: "Popular", Icon: Flame },
  { id: "kids", label: "Kids", Icon: Smile },
  { id: "animation", label: "Animation", Icon: Clapperboard },
  { id: "movies", label: "Movies", Icon: Film },
  { id: "cartoons", label: "Cartoons", Icon: Sparkles },
  { id: "educational", label: "Edukasi", Icon: BookOpen },
] as const;

function formatTime(seconds?: number): string {
  if (!seconds || seconds <= 0) return "03:45";
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${m.toString().padStart(2, "0")}:${s.toString().padStart(2, "0")}`;
}

function formatDate(dateStr?: string): string {
  if (!dateStr) return "Baru saja";
  try {
    const d = new Date(dateStr);
    return d.toLocaleDateString("id-ID", { month: "short", day: "numeric" });
  } catch {
    return "Baru saja";
  }
}

export default function Home() {
  const [, setLocation] = useLocation();
  const { user } = useAuth();
  const { toast } = useToast();
  const { data: settings } = useGetSettings();
  const [activeCategory, setActiveCategory] = useState("all");

  // Fetch free videos assigned to Home (or displayOn !== 'Shop')
  const { data: videosData, isLoading } = useQuery<{ data: VideoItem[]; total: number }>({
    queryKey: ["home-videos", activeCategory],
    queryFn: () => adminFetch<{ data: VideoItem[]; total: number }>(`/videos?displayOn=Home&visibility=public&limit=50`),
  });

  const videos = videosData?.data ?? [];

  const handleShare = (video: VideoItem, e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (navigator.share) {
      navigator.share({
        title: video.title,
        url: `${window.location.origin}/videos/${video.id}`,
      }).catch(() => {});
    } else {
      navigator.clipboard.writeText(`${window.location.origin}/videos/${video.id}`);
      toast({ title: "Link video disalin!" });
    }
  };

  return (
    <div className="min-h-screen bg-[#fbf9ff] pb-24 text-slate-800">
      {/* ── Top Header ── */}
      <div className="relative overflow-hidden bg-gradient-to-b from-purple-100/90 via-violet-50/60 to-[#fbf9ff] pt-3 pb-4 px-4 border-b border-purple-100/50">
        <div className="absolute top-0 right-10 w-28 h-12 bg-white/70 rounded-full blur-[1px] pointer-events-none" />
        <div className="absolute top-2 right-6 w-16 h-10 bg-white/80 rounded-full blur-[1px] pointer-events-none" />
        <div className="absolute top-4 left-40 w-20 h-9 bg-white/50 rounded-full blur-[1px] pointer-events-none" />

        <div className="relative z-10 max-w-5xl mx-auto flex items-center justify-between">
          {/* Logo: Yzu视频 with Play badge */}
          <Link href="/" className="flex items-center gap-2 select-none group">
            <div className="h-9 w-9 rounded-2xl bg-gradient-to-tr from-purple-600 to-violet-500 flex items-center justify-center shadow-md shadow-purple-500/20 group-hover:scale-105 transition-transform">
              <Play className="h-4.5 w-4.5 text-white fill-white ml-0.5" />
            </div>
            <div className="flex flex-col">
              <span className="text-xl font-black tracking-tight text-slate-900 leading-none">
                Yzu<span className="text-purple-600 font-extrabold ml-0.5">视频</span>
              </span>
              <span className="text-[9px] font-bold text-purple-500 tracking-wider uppercase leading-tight mt-0.5">
                Play • Learn • Fun
              </span>
            </div>
          </Link>

          {/* Right Header: Notification Bell + User Avatar */}
          <div className="flex items-center gap-3">
            <button
              onClick={() => setLocation(user ? "/notifications" : "/login")}
              className="relative h-10 w-10 rounded-full bg-white/80 hover:bg-white border border-purple-100 flex items-center justify-center text-slate-600 hover:text-purple-600 transition-colors shadow-sm"
              aria-label="Notifikasi"
            >
              <Bell className="h-4.5 w-4.5" />
            </button>

            <button
              onClick={() => setLocation(user ? "/profile" : "/login")}
              className="h-10 w-10 rounded-full overflow-hidden border-2 border-purple-200 bg-white shadow-sm hover:border-purple-400 transition-colors"
              aria-label="Profil"
            >
              <Avatar className="h-full w-full">
                <AvatarImage src={user?.avatar ?? undefined} />
                <AvatarFallback className="h-full w-full text-xs font-black text-white bg-gradient-to-tr from-purple-600 to-violet-500">
                  {user?.username?.charAt(0).toUpperCase() ?? "Y"}
                </AvatarFallback>
              </Avatar>
            </button>
          </div>
        </div>
      </div>

      <div className="px-4 space-y-5 pt-4 max-w-5xl mx-auto">
        {/* ── Hero Promotional Banner ── */}
        <section className="relative">
          <div className="relative w-full aspect-[2.1/1] sm:aspect-[3/1] rounded-3xl overflow-hidden shadow-lg shadow-purple-500/10 border border-purple-100">
            {settings?.banner ? (
              <img
                src={settings.banner}
                alt="Promotional Banner"
                className="w-full h-full object-cover"
              />
            ) : (
              <div className="w-full h-full bg-gradient-to-br from-sky-400 via-indigo-400 to-purple-600 relative flex flex-col justify-end p-5 sm:p-7 text-white">
                {/* Clean Vector Atmospheric Accents */}
                <Sun className="absolute top-4 right-8 h-12 w-12 text-amber-300 fill-amber-300/90 drop-shadow-[0_0_20px_rgba(252,211,77,0.7)] pointer-events-none" />
                <Cloud className="absolute top-6 right-20 h-9 w-9 text-white/60 fill-white/40 pointer-events-none" />
                <Cloud className="absolute top-3 left-6 h-8 w-8 sm:top-4 sm:left-8 sm:h-10 sm:w-10 text-white/40 fill-white/30 pointer-events-none" />
                <Sparkles className="hidden sm:block absolute bottom-8 right-12 h-7 w-7 text-white/60 pointer-events-none" />

                <div className="relative z-10 max-w-md space-y-1.5">
                  <span className="inline-flex items-center gap-1.5 text-[11px] font-extrabold tracking-wider uppercase text-white/90">
                    <Sparkles className="h-3.5 w-3.5 text-amber-200" /> Pilihan Utama
                  </span>
                  <WordRevealTitle
                    as="h1"
                    text="Petualangan Seru Yzu视频"
                    immediate
                    className="text-lg sm:text-2xl font-black leading-tight drop-shadow-sm"
                  />
                  <p className="text-xs sm:text-sm text-white/90 font-medium line-clamp-2">
                    Tonton kartun favorit dan belajar hal baru setiap hari bersama keluarga!
                  </p>
                </div>
              </div>
            )}
          </div>
        </section>

        {/* ── Horizontal Scrollable Category Tabs (Consistent Lucide Icons) ── */}
        <section className="relative">
          <div className="flex gap-2.5 overflow-x-auto pb-1 hide-scrollbar">
            {CATEGORIES.map(({ id, label, Icon }) => {
              const active = activeCategory === id;
              return (
                <button
                  key={id}
                  onClick={() => setActiveCategory(id)}
                  className={`shrink-0 flex items-center gap-2 px-4 py-2.5 rounded-full text-xs font-extrabold transition-all shadow-sm whitespace-nowrap ${
                    active
                      ? "bg-gradient-to-r from-purple-600 to-violet-600 text-white shadow-purple-500/30 scale-[1.02]"
                      : "bg-white text-slate-600 hover:text-purple-600 border border-purple-100 hover:border-purple-200"
                  }`}
                >
                  <Icon className={`h-3.5 w-3.5 shrink-0 ${active ? "text-white" : "text-purple-500"}`} />
                  <span>{label}</span>
                </button>
              );
            })}
          </div>
        </section>

        {/* ── Free Videos Section ("Video Gratis") ── */}
        <section className="space-y-3.5 pt-1">
          <div className="flex items-center justify-between px-1">
            <div className="flex items-center gap-2.5">
              <span className="flex h-7 w-7 items-center justify-center rounded-full bg-purple-100 text-purple-600">
                <Play className="h-3.5 w-3.5 fill-current ml-0.5" />
              </span>
              <WordRevealTitle
                as="h2"
                text="Video Gratis"
                className="text-lg sm:text-xl font-black tracking-tight text-slate-900"
              />
            </div>
            <Link href="/shop" className="text-xs font-bold text-purple-600 hover:text-purple-700 flex items-center whitespace-nowrap">
              Lihat Shop <ChevronRight className="h-3.5 w-3.5 ml-0.5" />
            </Link>
          </div>

          {isLoading ? (
            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3 sm:gap-4">
              {Array.from({ length: 8 }).map((_, i) => (
                <div key={i} className="bg-white rounded-2xl p-2.5 border border-purple-100 space-y-2.5">
                  <Skeleton className="w-full aspect-[16/10] rounded-xl" />
                  <Skeleton className="h-3.5 w-3/4" />
                  <Skeleton className="h-3 w-1/2" />
                </div>
              ))}
            </div>
          ) : videos.length === 0 ? (
            <div className="py-14 text-center bg-white rounded-3xl border border-purple-100/70 p-6 shadow-sm">
              <div className="h-16 w-16 mx-auto mb-3 rounded-full bg-purple-50 flex items-center justify-center">
                <Film className="h-8 w-8 text-purple-500" />
              </div>
              <h3 className="font-extrabold text-slate-800 text-base">Belum Ada Video Gratis</h3>
              <p className="text-xs text-slate-400 mt-1 max-w-xs mx-auto">
                Video gratis untuk Home page akan segera hadir. Upload video baru melalui Owner Dashboard!
              </p>
            </div>
          ) : (
            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3 sm:gap-4">
              {videos.map((video, idx) => (
                <MotionCard key={video.id} index={idx}>
                  <div className="group bg-white rounded-2xl overflow-hidden border border-purple-100/80 shadow-[0_2px_12px_rgba(139,92,246,0.06)] hover:shadow-lg hover:shadow-purple-500/12 transition-shadow flex flex-col h-full">
                    {/* Thumbnail Container */}
                    <Link href={`/videos/${video.id}`} className="relative block aspect-[16/10] w-full overflow-hidden bg-slate-100">
                      {video.thumbnail ? (
                        <img
                          src={video.thumbnail}
                          alt={video.title}
                          className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300"
                          loading="lazy"
                        />
                      ) : (
                        <div className="w-full h-full flex items-center justify-center bg-purple-50">
                          <Play className="h-7 w-7 text-purple-400 fill-purple-400" />
                        </div>
                      )}
                      {/* Duration label */}
                      <span className="absolute bottom-2 right-2 px-1.5 py-0.5 rounded-md bg-black/75 backdrop-blur-sm text-[10px] font-bold text-white tabular-nums tracking-tight">
                        {formatTime(video.duration)}
                      </span>
                    </Link>

                    {/* Video Meta Info */}
                    <div className="p-2.5 flex-1 flex flex-col justify-between">
                      <div className="flex items-start justify-between gap-1">
                        <Link href={`/videos/${video.id}`} className="flex-1 min-w-0">
                          <h3 className="text-xs sm:text-sm font-black text-slate-800 line-clamp-2 leading-snug group-hover:text-purple-600 transition-colors">
                            {video.title}
                          </h3>
                        </Link>

                        {/* Three-Dot Menu */}
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <button
                              className="h-7 w-7 rounded-full flex items-center justify-center text-slate-400 hover:text-slate-700 hover:bg-slate-100 shrink-0 -mr-1"
                              aria-label="Menu"
                            >
                              <MoreVertical className="h-3.5 w-3.5" />
                            </button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="end" className="w-40 rounded-xl">
                            <DropdownMenuItem onClick={(e) => handleShare(video, e)} className="text-xs cursor-pointer">
                              <Share2 className="h-3.5 w-3.5 mr-2" /> Bagikan
                            </DropdownMenuItem>
                            <DropdownMenuItem onClick={() => setLocation(`/videos/${video.id}`)} className="text-xs cursor-pointer">
                              <Play className="h-3.5 w-3.5 mr-2" /> Tonton Sekarang
                            </DropdownMenuItem>
                          </DropdownMenuContent>
                        </DropdownMenu>
                      </div>

                      {/* View count & upload date */}
                      <div className="flex items-center justify-between text-[10px] font-semibold text-slate-400 mt-2 pt-1.5 border-t border-slate-50 tabular-nums">
                        <span>{(video.views ?? 0).toLocaleString()} views</span>
                        <span>{formatDate(video.createdAt)}</span>
                      </div>
                    </div>
                  </div>
                </MotionCard>
              ))}
            </div>
          )}
        </section>
      </div>

      {/* Floating 5-item Bottom Navigation */}
      <BottomNav />
    </div>
  );
}

