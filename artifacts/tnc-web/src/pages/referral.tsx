import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useLocation } from "wouter";
import { Copy, ExternalLink, Share2, ArrowLeft, RefreshCw, Clock3, CheckCircle2, Gift } from "lucide-react";
import PageLoader from "@/components/PageLoader";
import { useSiteAuth } from "@/components/SiteAuthProvider";
import { customFetch, ApiError } from "@/lib/api-client/custom-fetch";
import { useToast } from "@/hooks/use-toast";

interface ReferredUser {
  referredUserId: string;
  displayName: string;
  maskedEmail: string;
  avatarUrl: string | null;
  usedAt: string;
  rewardGranted: boolean;
  rewardType: string | null;
  rewardExpiresAt: string | null;
  adsFree: boolean;
  studyStatus: "ads_free_premium" | "ads_free_verified" | "free";
  membershipType: "free" | "premium";
  premiumActive: boolean;
  hasValidVerification: boolean;
  verificationExpiresAt: string | null;
}

interface ReferralStats {
  code: string | null;
  isActive: boolean;
  totalReferred: number;
  rewardsGranted: number;
  rewardsPending: number;
  referrals: ReferredUser[];
}

export default function ReferralPage() {
  const [, setLocation] = useLocation();
  const { session, access, loading } = useSiteAuth();
  const { toast } = useToast();
  const [stats, setStats] = useState<ReferralStats | null>(null);
  const [loadingStats, setLoadingStats] = useState(true);
  const [applyCode, setApplyCode] = useState("");
  const autoAppliedRef = useRef(false);

  useEffect(() => {
    if (loading || !session) return;
    void loadStats();
    // Prefill (and once auto-apply) a referral code delivered via ?ref=.
    const ref = new URLSearchParams(window.location.search).get("ref");
    if (ref && !autoAppliedRef.current) {
      autoAppliedRef.current = true;
      setApplyCode(ref.trim());
      void applyCodeValue(ref.trim(), true);
    }
  }, [loading, session]);

  const loadStats = useCallback(async () => {
    if (!session) return;
    setLoadingStats(true);
    try {
      const result = await customFetch<ReferralStats>("/api/referral/stats", {
        headers: { Authorization: `Bearer ${session.access_token}` },
      });
      setStats(result);
    } catch (cause) {
      toast({ title: "Could not load referral stats", description: cause instanceof ApiError ? cause.message : "Try again.", variant: "destructive" });
    } finally {
      setLoadingStats(false);
    }
  }, [session, toast]);

  async function copyCode() {
    if (!stats?.code) return;
    await navigator.clipboard.writeText(`${window.location.origin}/referral?ref=${stats.code}`);
    toast({ title: "Copied!", description: "Your referral link is on the clipboard." });
  }

  async function shareCode() {
    if (!stats?.code) return;
    const url = `${window.location.origin}/referral?ref=${stats.code}`;
    if (navigator.share) {
      try {
        await navigator.share({ title: "Join TNC Nursing with my referral", text: "Join TNC Nursing using my referral code and we both get rewards.", url });
        return;
      } catch {
        // fall through to copy
      }
    }
    await copyCode();
  }

  async function applyCodeValue(code: string, silent = false) {
    if (!session || !code.trim()) return;
    try {
      await customFetch<{ ok: boolean; referrerUserId: string; code: string }>(
        "/api/referral/apply",
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${session.access_token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ code: code.trim() }),
        },
      );
      toast({ title: "Referral applied", description: "You used a referral code. Rewards will be granted when your friend upgrades." });
      setApplyCode("");
      void loadStats();
    } catch (cause) {
      // When auto-applying from a shared link, "already applied" is expected — stay quiet.
      if (silent && cause instanceof ApiError && /already/i.test(cause.message)) return;
      toast({ title: "Could not apply code", description: cause instanceof ApiError ? cause.message : "Try again.", variant: "destructive" });
    }
  }

  async function handleApply() {
    await applyCodeValue(applyCode);
  }

  if (loading || !session) return <PageLoader />;

  const referralLink = stats?.code ? `${window.location.origin}/referral?ref=${stats.code}` : null;

  return (
    <div className="min-h-[80vh] bg-slate-50 px-4 py-8">
      <div className="max-w-2xl mx-auto">
        <div className="flex items-center justify-between mb-8">
          <Link href="/" className="inline-flex items-center gap-2 text-sm font-semibold text-slate-600 hover:text-slate-950">
            <ArrowLeft size={15} /> Back to home
          </Link>
        </div>

        {/* Your referral code */}
        <section className="mb-8 border border-emerald-200 bg-white rounded-2xl p-6 shadow-sm">
          <div className="flex items-center justify-between mb-4">
            <div>
              <h2 className="text-lg font-black text-slate-950">Your referral code</h2>
              <p className="text-sm text-slate-500">Share with friends. When they buy premium, you get 1 week ads-free premium (or your premium is extended by 1 week).</p>
            </div>
            <button
              type="button"
              onClick={copyCode}
              className="inline-flex items-center gap-2 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs font-semibold text-emerald-800 hover:bg-emerald-100"
              data-testid="btn-copy-referral"
            >
              <Copy size={16} /> Copy link
            </button>
          </div>
          <div className="flex items-center gap-3">
            <span className="flex items-center justify-center w-full max-w-xs rounded-xl border border-slate-200 bg-slate-100 px-4 py-3 text-lg font-black text-slate-950 select-all truncate">
              {stats?.code ?? (loadingStats ? "…" : "—")}
            </span>
            <button type="button" onClick={shareCode} className="rounded-lg bg-emerald-800 px-3 py-3 text-white hover:bg-emerald-900" data-testid="btn-share-referral">
              <Share2 size={18} />
            </button>
          </div>
          {referralLink && (
            <p className="mt-2 text-xs text-slate-400 text-center">{referralLink}</p>
          )}
        </section>

        {/* Apply a referral code */}
        <section className="mb-8 border border-slate-200 bg-white rounded-2xl p-6 shadow-sm">
          <h2 className="text-lg font-black text-slate-950 mb-4">Have a referral code?</h2>
          <p className="text-sm text-slate-500 mb-4">Enter a friend's referral code to support them.</p>
          <div className="flex gap-2">
            <input
              type="text"
              value={applyCode}
              onChange={(e) => setApplyCode(e.target.value)}
              placeholder="Enter referral code"
              className="flex-1 rounded-lg border border-slate-300 bg-white px-4 py-2.5 text-sm focus:ring-2 focus:ring-emerald-500 focus:border-emerald-500 outline-none"
            />
            <button
              type="button"
              onClick={handleApply}
              disabled={!applyCode.trim()}
              className="rounded-lg bg-emerald-800 px-4 py-2.5 text-sm font-semibold text-white disabled:opacity-50 hover:bg-emerald-900"
            >
              Apply
            </button>
          </div>
        </section>

        {/* Stats */}
        {stats && (
          <section className="border border-slate-200 bg-white rounded-2xl p-6 shadow-sm">
            <div className="flex items-center justify-between mb-6">
              <h2 className="text-lg font-black text-slate-950">Referral stats</h2>
              <button
                type="button"
                onClick={loadStats}
                className="inline-flex items-center gap-1 text-xs font-semibold text-slate-500 hover:text-slate-950"
              >
                <RefreshCw size={14} /> Refresh
              </button>
            </div>
            <div className="grid gap-4 sm:grid-cols-3 text-center">
              <div className="p-4 rounded-xl border border-slate-100 bg-slate-50">
                <div className="text-2xl font-black text-slate-950">{stats.totalReferred}</div>
                <div className="text-xs text-slate-500 mt-1">Referred friends</div>
              </div>
              <div className="p-4 rounded-xl border border-emerald-100 bg-emerald-50">
                <div className="text-2xl font-black text-emerald-800">{stats.rewardsGranted}</div>
                <div className="text-xs text-emerald-600 mt-1">Rewards earned</div>
              </div>
              <div className="p-4 rounded-xl border border-amber-100 bg-amber-50">
                <div className="text-2xl font-black text-amber-800">{stats.rewardsPending}</div>
                <div className="text-xs text-amber-600 mt-1">Pending rewards</div>
              </div>
            </div>

            <div className="mt-6 flex items-center justify-between">
              <h3 className="text-sm font-semibold text-slate-700">Referral history</h3>
              {stats.referrals.length === 0 && (
                <p className="text-sm text-slate-500">No referrals yet. Share your code to start earning.</p>
              )}
            </div>
            {stats.referrals.length > 0 && (
              <div className="mt-4 space-y-3">
                {stats.referrals.map((r) => (
                  <div key={r.referredUserId} className="flex items-center justify-between gap-3 p-3 rounded-lg border border-slate-100 bg-white">
                    <div className="flex items-center gap-3 min-w-0">
                      {r.avatarUrl ? (
                        <img src={r.avatarUrl} alt="" className="h-9 w-9 rounded-full object-cover" referrerPolicy="no-referrer" />
                      ) : (
                        <div className="flex h-9 w-9 items-center justify-center rounded-full bg-slate-100 text-slate-500 shrink-0">
                          <Gift size={18} />
                        </div>
                      )}
                      <div className="min-w-0">
                        <div className="text-sm font-semibold text-slate-900 truncate max-w-[220px]">{r.displayName}</div>
                        <div className="text-xs text-slate-500 truncate">{r.maskedEmail || r.referredUserId.slice(-6)}</div>
                      </div>
                    </div>
                    <div className="flex items-center gap-2 text-xs shrink-0">
                      {r.adsFree ? (
                        <span className="inline-flex items-center gap-1 rounded-full bg-emerald-50 px-2 py-1 font-semibold text-emerald-700">
                          <CheckCircle2 size={13} /> Ads-free {r.studyStatus === "ads_free_premium" ? "Premium" : "Study"}
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 rounded-full bg-slate-100 px-2 py-1 font-semibold text-slate-500">
                          Free study
                        </span>
                      )}
                      {r.rewardGranted ? (
                        <span className="hidden sm:flex items-center gap-1 text-emerald-700">
                          <CheckCircle2 size={14} /> +7 days
                        </span>
                      ) : (
                        <span className="hidden sm:inline text-amber-600">Reward pending</span>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>
        )}
      </div>
    </div>
  );
}
