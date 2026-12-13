import { useEffect, useState } from "react";
import { Link } from "wouter";
import { Trophy, Medal, Clock3, RefreshCw, ShieldCheck, Flame, ListChecks, ChevronRight } from "lucide-react";
import Layout from "@/components/Layout";
import { useSeo } from "@/lib/seo";
import { getStreakData } from "@/lib/streak";

const BASE = import.meta.env.BASE_URL?.replace(/\/$/, "") ?? "";
const FEATURED_VISITOR_ROW_ID = "web_fp_v2_5363fd62d30899e6bbb8f15b1eb619f7";

type LeaderboardPeriod = "daily" | "weekly" | "monthly" | "alltime";

const PERIOD_TABS: Array<{ id: LeaderboardPeriod; label: string; hint: string }> = [
  { id: "daily", label: "Daily", hint: "Today only · resets at 00:00 IST" },
  { id: "weekly", label: "Weekly", hint: "This week · resets Monday 00:00 IST" },
  { id: "monthly", label: "Monthly", hint: "This month · resets on the 1st, 00:00 IST" },
  { id: "alltime", label: "All Time", hint: "Lifetime study totals" },
];

const IST_TIME_ZONE = "Asia/Kolkata";

function formatIstWindow(period: LeaderboardPeriod): string {
  if (period === "alltime") return "All-time totals";
  const now = new Date();
  const istParts = new Intl.DateTimeFormat("en-CA", {
    timeZone: IST_TIME_ZONE,
    year: "numeric",
    month: "short",
    day: "numeric",
  }).formatToParts(now);
  const get = (type: string) => istParts.find((part) => part.type === type)?.value ?? "";
  const day = Number(get("day"));
  const month = get("month");
  if (period === "daily") return `Today, ${day} ${month} (IST)`;
  if (period === "monthly") return `${month} ${get("year")} (IST)`;
  const weekday = new Intl.DateTimeFormat("en-US", { timeZone: IST_TIME_ZONE, weekday: "long" }).format(now);
  const dayOfWeek = now.getDay();
  const offset = (dayOfWeek + 6) % 7;
  const monday = new Date(now.getTime() - offset * 86_400_000);
  const mondayLabel = new Intl.DateTimeFormat("en-CA", {
    timeZone: IST_TIME_ZONE,
    day: "numeric",
    month: "short",
  }).format(monday);
  return `${weekday}, week of ${mondayLabel} (IST)`;
}

interface LeaderboardRow {
  telegramId: string;
  firstName: string;
  username: string | null;
  adminRole?: "admin" | "super_admin" | null;
  seconds: number;
  sessions: number;
}

function formatStudyTime(seconds: number): string {
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

function isLeaderboardRow(value: unknown): value is LeaderboardRow {
  if (!value || typeof value !== "object") return false;
  const row = value as Partial<LeaderboardRow>;
  return typeof row.telegramId === "string" && typeof row.firstName === "string" &&
    typeof row.seconds === "number" && Number.isFinite(row.seconds) && row.seconds >= 0 &&
    typeof row.sessions === "number" && Number.isFinite(row.sessions) && row.sessions >= 0;
}

export default function LeaderboardPage() {
  useSeo({
    title: "Nursing Study Leaderboard — TNC Nursing Community",
    description: "See the most consistent nursing exam aspirants. Track your study streak and climb the TNC Nursing study leaderboard.",
    path: "/leaderboard",
  });
  const [rows, setRows] = useState<LeaderboardRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [lastUpdated, setLastUpdated] = useState<Date | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const [streak, setStreak] = useState(() => getStreakData());
  const [period, setPeriod] = useState<LeaderboardPeriod>("daily");

  useEffect(() => {
    const refreshStreak = () => setStreak(getStreakData());
    refreshStreak();
    window.addEventListener("tnc-watched-videos-updated", refreshStreak);
    window.addEventListener("storage", refreshStreak);
    return () => {
      window.removeEventListener("tnc-watched-videos-updated", refreshStreak);
      window.removeEventListener("storage", refreshStreak);
    };
  }, []);

  useEffect(() => {
    let active = true;
    const loadLeaderboard = async () => {
      setLoading(true);
      try {
        const response = await fetch(
          `${BASE}/api/bot/study/leaderboard?limit=100&googleOnly=true&period=${period}`,
          { cache: "no-store" },
        );
        if (!response.ok) throw new Error("Failed to load leaderboard");
        const data: unknown = await response.json();
        if (!Array.isArray(data)) throw new Error("Invalid leaderboard response");
        const validRows = data.filter(isLeaderboardRow).sort((a, b) => b.seconds - a.seconds);
        if (!active) return;
        setRows(validRows);
        setError(false);
        setLastUpdated(new Date());
      } catch {
        if (!active) return;
        setRows([]);
        setError(true);
      } finally {
        if (active) setLoading(false);
      }
    };

    void loadLeaderboard();
    const refreshTimer = window.setInterval(() => { void loadLeaderboard(); }, 60_000);
    return () => {
      active = false;
      window.clearInterval(refreshTimer);
    };
  }, [refreshKey, period]);

  function retry() {
    setRefreshKey((value) => value + 1);
  }

  return (
    <Layout>
      <div className="tnc-hero-gradient text-white px-4 py-10">
        <div className="max-w-3xl mx-auto flex items-center gap-4">
          <div className="w-14 h-14 rounded-2xl bg-white/15 flex items-center justify-center">
            <Trophy size={28} className="text-yellow-300" />
          </div>
          <div>
            <h1 className="text-2xl md:text-3xl font-black">Study Leaderboard</h1>
            <p className="text-white/70 text-sm mt-1">Celebrate consistent study time with the TNC community.</p>
          </div>
        </div>
      </div>
      <div className="max-w-3xl mx-auto px-4 py-8">
        <div className="mb-5 overflow-hidden rounded-2xl border border-amber-100 bg-gradient-to-r from-amber-50 to-orange-50 p-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-amber-100 text-amber-700"><Flame size={22} /></div>
              <div>
                <p className="text-lg font-black text-gray-900">
                  {streak.currentStreak} day{streak.currentStreak === 1 ? "" : "s"} streak
                </p>
                <p className="text-xs text-gray-600">
                  {streak.currentStreak === 0
                    ? "Start studying today to begin your streak."
                    : `Best ${streak.longestStreak} days · ${streak.todayVideos + streak.todayQuizzes} activities today`}
                </p>
              </div>
            </div>
            <Link
              href="/revision"
              className="inline-flex items-center gap-1.5 rounded-lg bg-amber-600 px-3 py-2 text-xs font-semibold text-white hover:bg-amber-700"
            >
              <ListChecks size={14} /> Open study plan <ChevronRight size={13} />
            </Link>
          </div>
        </div>
        <div className="mb-5">
          <div
            role="tablist"
            aria-label="Leaderboard period"
            className="grid grid-cols-4 gap-1 rounded-2xl border border-gray-100 bg-white p-1 shadow-sm"
          >
            {PERIOD_TABS.map((tab) => {
              const active = tab.id === period;
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setPeriod(tab.id)}
                  className={`rounded-xl px-2 py-2 text-xs font-bold transition sm:text-sm ${
                    active
                      ? "bg-blue-600 text-white shadow-sm"
                      : "text-gray-500 hover:bg-gray-50 hover:text-gray-700"
                  }`}
                >
                  {tab.label}
                </button>
              );
            })}
          </div>
          <p className="mt-2 text-center text-[11px] text-gray-400">
            {formatIstWindow(period)} · {PERIOD_TABS.find((tab) => tab.id === period)?.hint}
          </p>
        </div>
        {loading ? (
          <div className="space-y-3">
            {[1, 2, 3, 4, 5].map((item) => <div key={item} className="h-16 skeleton rounded-2xl" />)}
          </div>
        ) : error ? (
          <div className="bg-white rounded-2xl border border-red-100 p-12 text-center text-gray-500">
            <Trophy size={42} className="mx-auto text-red-200 mb-3" />
            <p className="font-semibold">Leaderboard is temporarily unavailable</p>
            <button type="button" onClick={retry} className="mt-4 rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white">Try again</button>
          </div>
        ) : rows.length === 0 ? (
          <div className="bg-white rounded-2xl border border-gray-100 p-12 text-center text-gray-500">
            <Trophy size={42} className="mx-auto text-gray-200 mb-3" />
            <p className="font-semibold">No study activity in this period</p>
            <p className="text-sm text-gray-400 mt-1">Start a lesson and your time will appear here.</p>
          </div>
        ) : (
          <>
            <div className="mb-3 flex items-center justify-between text-xs text-gray-500">
              <span>{lastUpdated ? `Updated ${lastUpdated.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}` : ""}</span>
              <button type="button" onClick={retry} className="inline-flex items-center gap-1.5 rounded-lg border border-gray-200 bg-white px-3 py-1.5 font-semibold text-gray-600 hover:bg-gray-50">
                <RefreshCw size={13} /> Refresh
              </button>
            </div>
            <div className="bg-white rounded-2xl border border-gray-100 shadow-sm overflow-hidden">
            {rows.map((row, index) => {
              const isFeaturedVisitor = row.telegramId === FEATURED_VISITOR_ROW_ID;
              const isSuperAdmin = row.adminRole === "super_admin";
              const isAdmin = row.adminRole === "admin";
              return (
              <div key={row.telegramId} className={`flex items-center gap-3 border-b border-gray-50 px-5 py-4 last:border-0 ${isSuperAdmin ? "border-l-4 border-l-amber-500 bg-amber-50/80" : isAdmin ? "border-l-4 border-l-blue-500 bg-blue-50/60" : isFeaturedVisitor ? "bg-amber-50" : ""}`}>
                <div className={`w-9 h-9 rounded-xl flex items-center justify-center font-black ${
                  index === 0 ? "bg-yellow-100 text-yellow-700" : index === 1 ? "bg-gray-100 text-gray-600" : index === 2 ? "bg-orange-100 text-orange-700" : "bg-blue-50 text-blue-600"
                }`}>
                  {index < 3 ? <Medal size={17} /> : index + 1}
                </div>
                <div className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-white font-bold text-gray-500 ${isSuperAdmin ? "ring-2 ring-amber-500 ring-offset-2" : isAdmin ? "ring-2 ring-blue-500 ring-offset-2" : "border border-gray-200"}`}>
                  {row.firstName.slice(0, 1).toUpperCase() || "S"}
                </div>
                <div className="flex-1 min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <p className={`font-semibold truncate ${isFeaturedVisitor ? "text-amber-700" : "text-gray-900"}`}>{row.firstName || "Student"}</p>
                    {row.adminRole && <span className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-bold uppercase ${isSuperAdmin ? "bg-amber-200 text-amber-950" : "bg-blue-100 text-blue-900"}`}><ShieldCheck size={11} />{isSuperAdmin ? "Super Admin" : "Admin"}</span>}
                  </div>
                  {row.username && <p className="text-xs text-gray-400">@{row.username}</p>}
                </div>
                <div className="text-right">
                  <div className="flex items-center justify-end gap-1.5 text-sm font-bold text-blue-700">
                    <Clock3 size={15} />
                    {formatStudyTime(row.seconds)}
                  </div>
                  <div className="text-[11px] text-gray-400 mt-0.5">{row.sessions} sessions</div>
                </div>
              </div>
              );
            })}
            </div>
          </>
        )}
      </div>
    </Layout>
  );
}