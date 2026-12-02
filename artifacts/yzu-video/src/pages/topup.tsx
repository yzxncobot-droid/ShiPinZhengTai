import { useState } from "react";
import { Link } from "wouter";
import { AppLayout } from "@/components/layout/AppLayout";
import { ProtectedRoute } from "@/lib/protected-route";
import { useAuth } from "@/lib/auth";
import { useListMyTopups } from "@workspace/api-client-react";
import { Sparkles, Pencil, Star, ChevronRight, Wallet, QrCode, Rocket, Crown, Globe, Coins, Info, Lightbulb } from "lucide-react";
import { ManualTopupModal } from "@/components/topup/ManualTopupModal";
import { WordRevealTitle } from "@/components/motion/WordRevealTitle";
import { MotionCard } from "@/components/motion/MotionCard";

const MIN_TOPUP = 100;

const PRESETS = [
  { amount: 1_000, Icon: Star, color: "text-amber-500", bg: "bg-amber-100" },
  { amount: 3_000, Icon: Sparkles, color: "text-emerald-600", bg: "bg-emerald-100" },
  { amount: 5_000, Icon: Rocket, color: "text-violet-600", bg: "bg-violet-100" },
  { amount: 10_000, Icon: Crown, color: "text-pink-600", bg: "bg-pink-100" },
  { amount: 20_000, Icon: Globe, color: "text-sky-600", bg: "bg-sky-100" },
  { amount: 50_000, Icon: Coins, color: "text-orange-600", bg: "bg-orange-100" },
] as const;

const fmtRp = (n: number) => `Rp ${n.toLocaleString("id-ID")}`;

export default function TopupPage() {
  const { user } = useAuth();
  const { data: topupsData } = useListMyTopups({ limit: 5 });

  const [selected, setSelected] = useState<number | null>(null);
  const [custom, setCustom] = useState<string>("");
  const [modalOpen, setModalOpen] = useState(false);
  const [topupAmount, setTopupAmount] = useState<number>(10_000);

  const balance = user?.walletBalance ?? 0;
  const recentCount = topupsData?.total ?? 0;

  const openModal = (amount: number) => {
    setTopupAmount(amount);
    setModalOpen(true);
  };

  const handlePreset = (amount: number) => {
    setSelected(amount);
    setCustom("");
    setTopupAmount(amount);
  };

  const handleTopupClick = () => {
    const amount = selected || Number(custom);
    if (!amount || amount < MIN_TOPUP) return;
    openModal(amount);
  };

  return (
    <ProtectedRoute>
      <AppLayout>
        <div className="min-h-[calc(100dvh-64px)] pb-8" style={{ background: "linear-gradient(135deg, #eef2ff 0%, #e0e7ff 40%, #dbeafe 100%)" }}>
          <div className="mx-auto max-w-md px-5 pt-6">
            {/* ── Brand tag ──────────────────────────────────────────────── */}
            <div className="mb-4 flex items-center gap-2">
              <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-white shadow-sm">
                <Sparkles className="h-4 w-4 text-violet-500" />
              </span>
              <span className="text-[10px] font-extrabold uppercase tracking-[0.18em] text-violet-500">
                KIDZOO • Play • Learn • Grow
              </span>
            </div>

            {/* ── Hero ───────────────────────────────────────────────────── */}
            <WordRevealTitle
              as="h1"
              text="Top Up Saldo"
              immediate
              className="text-3xl font-extrabold leading-tight"
              style={{ color: "#1e293b" }}
            />
            <p className="mt-2 text-sm font-medium leading-relaxed text-slate-500">
              Isi saldo via QRIS manual — scan QRIS, kirim bukti bayar, dan saldo akan ditambahkan setelah verifikasi admin.
            </p>

            {/* Balance card */}
            <MotionCard index={0} hoverLift={-3} hoverScale={1.01}>
              <div className="relative mt-5 overflow-hidden rounded-3xl p-5 shadow-lg" style={{ background: "linear-gradient(135deg, #4f46e5 0%, #7c3aed 50%, #8b5cf6 100%)" }}>
                <div className="absolute -right-8 -top-10 h-32 w-32 rounded-full border-[14px] border-white/10" />
                <div className="absolute -bottom-12 -left-4 h-28 w-28 rounded-full bg-white/5 blur-2xl" />
                <div className="relative z-10 flex items-center justify-between">
                  <div>
                    <p className="text-[10px] font-extrabold uppercase tracking-[0.18em] text-white/70">
                      SALDO SAAT INI
                    </p>
                    <p className="mt-1 text-3xl font-extrabold text-white tabular-nums">{fmtRp(balance)}</p>
                    <p className="mt-1.5 text-[11px] font-medium text-white/60">
                      Kumpulkan koin, beli video premium
                    </p>
                  </div>
                  <div className="flex h-16 w-16 items-center justify-center rounded-2xl bg-white/15">
                    <Wallet className="h-8 w-8 text-white" />
                  </div>
                </div>
              </div>
            </MotionCard>

            {/* ── Pilih Nominal ──────────────────────────────────────────── */}
            <div className="mt-7 flex items-center gap-2">
              <Star className="h-5 w-5 fill-amber-400 text-amber-400" />
              <WordRevealTitle
                as="h2"
                text="Pilih Nominal Top Up"
                className="text-lg font-extrabold"
                style={{ color: "#1e293b" }}
              />
            </div>
            <div className="mt-3 grid grid-cols-3 gap-3">
              {PRESETS.map(({ amount, Icon, color, bg }, idx) => {
                const active = selected === amount;
                return (
                  <MotionCard key={amount} index={idx}>
                    <button
                      onClick={() => handlePreset(amount)}
                      className={`w-full flex flex-col items-center gap-2 rounded-2xl border-2 bg-white p-3 shadow-sm transition ${
                        active ? "border-violet-500 shadow-md" : "border-slate-100 hover:border-violet-200"
                      }`}
                    >
                      <span className={`flex h-11 w-11 items-center justify-center rounded-full ${bg}`}>
                        <Icon className={`h-5 w-5 ${color}`} />
                      </span>
                      <span className="text-sm font-extrabold tabular-nums" style={{ color: "#1e293b" }}>
                        {fmtRp(amount)}
                      </span>
                    </button>
                  </MotionCard>
                );
              })}
            </div>

            {/* ── Custom nominal ─────────────────────────────────────────── */}
            <div className="mt-6 flex items-center gap-2">
              <Pencil className="h-4 w-4 text-violet-500" />
              <WordRevealTitle
                as="h2"
                text="Nominal Custom"
                className="text-lg font-extrabold"
                style={{ color: "#1e293b" }}
              />
            </div>
            <div className="mt-3 flex items-center gap-2 rounded-2xl border-2 border-slate-100 bg-white p-2 pl-4 shadow-sm">
              <Pencil className="h-4 w-4 shrink-0 text-slate-400" />
              <input
                type="number"
                inputMode="numeric"
                value={custom}
                onChange={(e) => setCustom(e.target.value)}
                placeholder="Masukkan nominal lain"
                className="h-10 w-full bg-transparent text-sm font-bold outline-none placeholder:font-medium placeholder:text-slate-400"
                style={{ color: "#1e293b" }}
              />
              <span className="pr-3 text-sm font-extrabold text-slate-400">Rp</span>
            </div>
            <div className="mt-2 flex items-center gap-2 rounded-xl bg-blue-50 px-3 py-2">
              <Info className="h-3.5 w-3.5 text-blue-600 shrink-0" />
              <span className="text-xs font-medium text-blue-600">Minimal top up adalah {fmtRp(MIN_TOPUP)}</span>
            </div>

            <button
              onClick={handleTopupClick}
              disabled={!(selected || (custom && Number(custom) >= MIN_TOPUP))}
              className="mt-4 flex h-12 w-full items-center justify-center gap-2 rounded-2xl text-sm font-extrabold text-white shadow-lg shadow-violet-500/25 transition hover:opacity-95 active:scale-[0.99] disabled:cursor-not-allowed disabled:opacity-40"
              style={{ background: "linear-gradient(135deg, #4f46e5 0%, #7c3aed 100%)" }}
            >
              <QrCode className="h-4 w-4" />
              Top Up {selected ? fmtRp(selected) : custom && Number(custom) >= MIN_TOPUP ? fmtRp(Number(custom)) : ""}
            </button>

            {/* ── QRIS info card ─────────────────────────────────────────── */}
            <MotionCard index={1} hoverLift={-2} hoverScale={1.01}>
              <div className="mt-7 overflow-hidden rounded-2xl border border-indigo-100 bg-white shadow-sm">
                <div className="flex items-center gap-3 p-4">
                  <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-xl" style={{ background: "linear-gradient(135deg, #4f46e5, #8b5cf6)" }}>
                    <QrCode className="h-6 w-6 text-white" />
                  </div>
                  <div className="flex-1">
                    <p className="text-sm font-extrabold" style={{ color: "#1e293b" }}>
                      Pembayaran QRIS Manual
                    </p>
                    <p className="text-xs font-medium text-slate-500">
                      Scan QRIS yang disediakan, upload bukti transfer, diverifikasi admin
                    </p>
                    <div className="mt-2 flex gap-1.5">
                      <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-[10px] font-bold text-emerald-600">Aman</span>
                      <span className="rounded-full bg-blue-100 px-2 py-0.5 text-[10px] font-bold text-blue-600">Tanpa Biaya</span>
                      <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-bold text-amber-600">Semua Bank</span>
                    </div>
                  </div>
                </div>
              </div>
            </MotionCard>

            {/* ── Riwayat Top Up ─────────────────────────────────────────── */}
            <MotionCard index={2} hoverLift={-2} hoverScale={1.01}>
              <Link
                href="/history"
                className="mt-5 flex items-center justify-between rounded-2xl border border-slate-100 bg-white p-4 shadow-sm transition hover:border-violet-200"
              >
                <div>
                  <p className="text-sm font-extrabold" style={{ color: "#1e293b" }}>
                    Riwayat Top Up
                  </p>
                  <p className="text-xs font-medium text-slate-400">
                    {recentCount} transaksi terakhir
                  </p>
                </div>
                <ChevronRight className="h-5 w-5 text-slate-400" />
              </Link>
            </MotionCard>

            {/* ── Footer tip ─────────────────────────────────────────────── */}
            <div className="mt-4 flex items-center gap-2 rounded-xl bg-blue-50 px-4 py-3">
              <Lightbulb className="h-4 w-4 text-blue-600 shrink-0" />
              <p className="text-xs font-medium text-blue-600">
                Saldo akan diverifikasi dan ditambahkan ke wallet Anda oleh admin
              </p>
            </div>
          </div>
        </div>

        {/* ── Manual QRIS payment modal ──────────────────────────────── */}
        <ManualTopupModal
          open={modalOpen}
          initialAmount={topupAmount}
          onClose={() => setModalOpen(false)}
        />
      </AppLayout>
    </ProtectedRoute>
  );
}
