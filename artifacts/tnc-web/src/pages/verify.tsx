import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useLocation } from "wouter";
import { ArrowLeft, CheckCircle2, Clock3, ExternalLink, LogOut, RefreshCw, ShieldCheck, Sparkles, XCircle } from "lucide-react";
import PageLoader from "@/components/PageLoader";
import { useSiteAuth } from "@/components/SiteAuthProvider";
import { customFetch, ApiError } from "@/lib/api-client/custom-fetch";
import { trackEvent } from "@/lib/analytics";

interface Tier {
  id: string;
  name: string;
  description: string;
  durationHours: number;
  steps: number;
  isDefault: boolean;
}

interface SessionState {
  sessionId: string;
  status: "in_progress" | "completed" | "expired" | "revoked";
  currentStep: number;
  completedSteps: number;
  requiredSteps: number;
  expiresAt: string;
  completedAt: string | null;
  pendingStepUrl: string | null;
}

const ERROR_MESSAGES: Record<string, string> = {
  INVALID_TOKEN: "This verification link is not valid. Please start again.",
  TOKEN_ALREADY_USED: "This verification link has already been used. Please start again.",
  SESSION_NOT_ACTIVE: "This verification session is no longer active. Please start again.",
  SESSION_EXPIRED: "This verification session expired. Please start again.",
  STEP_OUT_OF_ORDER: "Verification steps must be completed in order. Please start again.",
  INTERNAL: "Something went wrong. Please try again.",
  UNKNOWN: "Something went wrong. Please try again.",
};

function formatDuration(hours: number): string {
  if (hours < 24) return `${hours} hour${hours === 1 ? "" : "s"}`;
  const days = Math.round((hours / 24) * 10) / 10;
  return `${days} day${days === 1 ? "" : "s"}`;
}

export default function VerifyPage() {
  const [, setLocation] = useLocation();
  const { session, access, loading, refreshAccess, signOut } = useSiteAuth();
  const [tiers, setTiers] = useState<Tier[]>([]);
  const [tiersLoading, setTiersLoading] = useState(true);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState("");
  const [sessionState, setSessionState] = useState<SessionState | null>(null);
  // Start in the loading state when we arrived here with a session id (returned
  // from a verification step) so the page never flashes the retry view before
  // the session record has been fetched.
  const [sessionLoading, setSessionLoading] = useState(
    () => Boolean(new URLSearchParams(window.location.search).get("session")),
  );
  const [justVerified, setJustVerified] = useState<string | null>(null);
  const trackedConversion = useRef(false);

  useEffect(() => {
    if (justVerified && !trackedConversion.current) {
      trackedConversion.current = true;
      trackEvent("verification_complete");
    }
  }, [justVerified]);

  const params = new URLSearchParams(window.location.search);
  const sessionIdParam = params.get("session");
  const doneParam = params.get("done") === "1";
  const errorParam = params.get("error");
  const nextPath = params.get("next") ?? "/videos";

  // Redirect users who already have access.
  useEffect(() => {
    if (loading) return;
    if (!session) {
      setLocation(`/login?next=${encodeURIComponent(`/verify?next=${encodeURIComponent(nextPath)}`)}`);
      return;
    }
    if (access && (access.premiumActive || access.hasValidVerification) && !sessionIdParam && !doneParam) {
      setLocation(nextPath);
    }
  }, [loading, session, access, setLocation, nextPath, sessionIdParam, doneParam]);

  const loadTiers = useCallback(async () => {
    setTiersLoading(true);
    try {
      const result = await customFetch<{ tiers: Tier[] }>("/api/verification/tiers");
      setTiers(result.tiers);
    } catch {
      setError("Could not load verification options. Please try again.");
    } finally {
      setTiersLoading(false);
    }
  }, []);

  const loadSession = useCallback(async (id: string) => {
    setSessionLoading(true);
    try {
      const result = await customFetch<SessionState>(`/api/verification/session/${encodeURIComponent(id)}`);
      if (result.status === "completed") {
        // Refresh access BEFORE revealing the success view so the entitlement
        // is already reflected in auth state. Otherwise a stale "verification
        // required" status could bounce the user back to /verify right after
        // they successfully verified.
        await refreshAccess();
        setJustVerified(result.expiresAt);
      }
      setSessionState(result);
      return result;
    } catch {
      setError("Could not load your verification progress. Please try again.");
      return null;
    } finally {
      setSessionLoading(false);
    }
  }, [refreshAccess]);

  useEffect(() => {
    if (loading || !session) return;
    if (errorParam) setError(ERROR_MESSAGES[errorParam] ?? "Verification could not be completed. Please try again.");
    if (sessionIdParam) {
      void loadSession(sessionIdParam);
    } else {
      void loadTiers();
    }
  }, [loading, session, sessionIdParam, errorParam, loadSession, loadTiers]);

  // Poll while a session is in progress so the page updates after the ad tab completes.
  useEffect(() => {
    if (!sessionState || sessionState.status !== "in_progress") return;
    const timer = window.setInterval(() => {
      void loadSession(sessionState.sessionId);
    }, 5000);
    return () => window.clearInterval(timer);
  }, [sessionState, loadSession]);

  async function startVerification(tierId: string) {
    setStarting(true);
    setError("");
    trackEvent("begin_verification", { tier_id: tierId });
    try {
      const result = await customFetch<{
        sessionId: string;
        stepNumber: number;
        totalSteps: number;
        shortenedUrl: string | null;
        destinationUrl: string | null;
        vplinkConfigured: boolean;
      }>("/api/verification/start", {
        method: "POST",
        body: JSON.stringify({ tierId }),
      });
      if (result.shortenedUrl) {
        window.open(result.shortenedUrl, "_blank", "noopener,noreferrer");
      } else if (result.destinationUrl) {
        window.open(result.destinationUrl, "_blank", "noopener,noreferrer");
        setError("Verification links are temporarily unavailable. You were given a direct link — complete it to continue.");
      } else {
        setError("Verification is not available right now. Please try again later.");
      }
      await loadSession(result.sessionId);
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.message : "Could not start verification. Please try again.");
    } finally {
      setStarting(false);
    }
  }

  if (loading) return <PageLoader />;
  if (!session) return <PageLoader />;

  // Session mode (the user was redirected back from a verification step).
  // Wait for the session record in ALL session cases (including done=1) so the
  // success view only appears after access has been refreshed; if it cannot be
  // loaded, offer a retry instead of hanging on the loader.
  if (sessionIdParam && !sessionState) {
    if (sessionLoading) return <PageLoader />;
    return (
      <main className="flex min-h-[80vh] items-center justify-center bg-slate-50 px-4 py-12">
        <section className="w-full max-w-lg border border-slate-200 bg-white p-8 text-center shadow-sm">
          <p className="text-sm leading-6 text-slate-600">{error || "We couldn't load your verification progress."}</p>
          <div className="mt-6 flex flex-wrap justify-center gap-3">
            <button type="button" onClick={() => void loadSession(sessionIdParam)} className="inline-flex items-center gap-2 bg-emerald-800 px-4 py-2.5 text-sm font-semibold text-white hover:bg-emerald-900">
              <RefreshCw size={15} /> Try again
            </button>
            <button type="button" onClick={() => { setSessionState(null); void loadTiers(); }} className="inline-flex items-center gap-2 border border-slate-300 px-4 py-2.5 text-sm font-semibold text-slate-700 hover:bg-slate-50">
              Choose another option
            </button>
          </div>
        </section>
      </main>
    );
  }

  // Tier picker mode: wait for the tier list before rendering the picker.
  if (!sessionIdParam && tiersLoading) return <PageLoader />;

  // Success view.
  if (doneParam || sessionState?.status === "completed" || justVerified) {
    const expiry = justVerified ?? sessionState?.expiresAt ?? null;
    return (
      <main className="flex min-h-[80vh] items-center justify-center bg-slate-50 px-4 py-12">
        <section className="w-full max-w-lg border border-emerald-200 bg-white p-8 text-center shadow-sm">
          <div className="mx-auto mb-5 flex h-14 w-14 items-center justify-center rounded-full bg-emerald-100 text-emerald-700">
            <CheckCircle2 size={30} />
          </div>
          <h1 className="text-2xl font-black text-slate-950">Verification Successful!</h1>
          <p className="mt-3 text-sm leading-6 text-slate-600">Your free access has been activated.</p>
          {expiry && (
            <p className="mt-4 inline-flex items-center gap-2 border border-emerald-200 bg-emerald-50 px-4 py-2 text-sm font-semibold text-emerald-900">
              <Clock3 size={15} /> Valid Until: {new Date(expiry).toLocaleString()}
            </p>
          )}
          <div className="mt-7 flex flex-wrap justify-center gap-3">
            <button
              type="button"
              onClick={() => setLocation(nextPath)}
              className="inline-flex items-center gap-2 bg-emerald-800 px-5 py-2.5 text-sm font-semibold text-white hover:bg-emerald-900"
            >
              Continue to Content
            </button>
            <Link href="/videos" className="inline-flex items-center gap-2 border border-slate-300 px-5 py-2.5 text-sm font-semibold text-slate-700 hover:bg-slate-50">
              Browse courses
            </Link>
          </div>
        </section>
      </main>
    );
  }

  // In-progress view.
  if (sessionState && sessionState.status === "in_progress") {
    const progress = Math.round((sessionState.completedSteps / sessionState.requiredSteps) * 100);
    return (
      <main className="flex min-h-[80vh] items-center justify-center bg-slate-50 px-4 py-12">
        <section className="w-full max-w-lg border border-slate-200 bg-white p-8 shadow-sm">
          <div className="mb-5 flex items-center gap-3">
            <div className="flex h-11 w-11 items-center justify-center bg-emerald-100 text-emerald-800"><ShieldCheck size={22} /></div>
            <div>
              <h1 className="text-xl font-black text-slate-950">Verifying your access</h1>
              <p className="text-sm text-slate-500">Step {sessionState.completedSteps} of {sessionState.requiredSteps} completed</p>
            </div>
          </div>

          <div className="h-2 w-full overflow-hidden rounded-full bg-slate-100">
            <div className="h-full rounded-full bg-emerald-700 transition-all" style={{ width: `${progress}%` }} />
          </div>

          {error && (
            <p className="mt-4 flex items-start gap-2 border border-red-200 bg-red-50 p-3 text-sm text-red-800" role="alert">
              <XCircle size={16} className="mt-0.5 shrink-0" /> {error}
            </p>
          )}

          {sessionState.pendingStepUrl ? (
            <div className="mt-6">
              <p className="text-sm text-slate-600">Open the link below to complete the next step. It will bring you back here automatically.</p>
              <a
                href={sessionState.pendingStepUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="mt-4 inline-flex w-full items-center justify-center gap-2 bg-emerald-800 px-5 py-3 text-sm font-semibold text-white hover:bg-emerald-900"
              >
                <ExternalLink size={16} /> Open verification link
              </a>
            </div>
          ) : (
            <p className="mt-6 text-sm text-slate-500">Waiting for the previous step to finish…</p>
          )}

          <div className="mt-6 flex items-center justify-between">
            <button type="button" onClick={() => void loadSession(sessionState.sessionId)} className="inline-flex items-center gap-2 text-sm font-semibold text-slate-600 hover:text-slate-950">
              <RefreshCw size={14} /> Check status
            </button>
            <button type="button" onClick={() => void signOut()} className="inline-flex items-center gap-2 text-sm font-semibold text-slate-500 hover:text-slate-900">
              <LogOut size={14} /> Sign out
            </button>
          </div>
        </section>
      </main>
    );
  }

  // Expired / revoked session view.
  if (sessionState && (sessionState.status === "expired" || sessionState.status === "revoked")) {
    return (
      <main className="flex min-h-[80vh] items-center justify-center bg-slate-50 px-4 py-12">
        <section className="w-full max-w-lg border border-slate-200 bg-white p-8 text-center shadow-sm">
          <div className="mx-auto mb-5 flex h-12 w-12 items-center justify-center rounded-full bg-amber-100 text-amber-700"><Clock3 size={24} /></div>
          <h1 className="text-xl font-black text-slate-950">Your verification session ended</h1>
          <p className="mt-3 text-sm text-slate-600">Start a new verification to continue enjoying free access.</p>
          <button type="button" onClick={() => { setSessionState(null); void loadTiers(); }} className="mt-6 inline-flex items-center gap-2 bg-emerald-800 px-5 py-2.5 text-sm font-semibold text-white hover:bg-emerald-900">
            <RefreshCw size={15} /> Verify again
          </button>
        </section>
      </main>
    );
  }

  // Tier selection view.
  return (
    <main className="min-h-[80vh] bg-slate-50 px-4 py-12">
      <div className="mx-auto max-w-3xl">
        <div className="text-center">
          <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center bg-emerald-100 text-emerald-800"><Sparkles size={24} /></div>
          <h1 className="text-3xl font-black text-slate-950">Unlock Free Access</h1>
          <p className="mx-auto mt-3 max-w-md text-sm leading-6 text-slate-600">
            Verify yourself to continue enjoying free access to our content. Choose how long you would like access for.
          </p>
        </div>

        {error && (
          <p className="mx-auto mt-6 max-w-md border border-red-200 bg-red-50 p-3 text-center text-sm text-red-800" role="alert">{error}</p>
        )}

        <a
          href="https://t.me/c/5720088866/28"
          target="_blank"
          rel="noopener noreferrer"
          className="mx-auto mt-6 flex max-w-md items-center justify-between gap-3 border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm font-semibold text-emerald-900 transition-colors hover:bg-emerald-100"
        >
          <span>How to verify on site (for free users)</span>
          <ExternalLink size={16} className="shrink-0" />
        </a>
        <p className="mx-auto mt-2 max-w-md text-center text-xs leading-5 text-slate-500">
          Link not opening?{" "}
          <a href="https://t.me/+P4WnXFrrtn85MzU9" target="_blank" rel="noopener noreferrer" className="font-semibold text-emerald-800 underline hover:text-emerald-900">Join this channel</a>{" "}
          to watch the video.
        </p>

        <div className="mt-8 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {tiers.map((tier) => (
            <article key={tier.id} className={`flex flex-col border bg-white p-6 shadow-sm ${tier.isDefault ? "border-emerald-600 ring-1 ring-emerald-600" : "border-slate-200"}`}>
              {tier.isDefault && <span className="mb-3 inline-flex w-fit items-center gap-1 bg-emerald-800 px-2 py-0.5 text-[11px] font-bold uppercase tracking-wide text-white">Recommended</span>}
              <h2 className="text-lg font-black text-slate-950">{tier.name}</h2>
              <p className="mt-1 flex items-center gap-1.5 text-sm font-semibold text-emerald-800"><Clock3 size={15} /> {formatDuration(tier.durationHours)} access</p>
              <p className="mt-3 flex-1 text-sm leading-6 text-slate-600">{tier.description}</p>
              <button
                type="button"
                disabled={starting}
                onClick={() => void startVerification(tier.id)}
                className="mt-5 inline-flex w-full items-center justify-center gap-2 bg-emerald-800 px-4 py-2.5 text-sm font-semibold text-white hover:bg-emerald-900 disabled:opacity-50"
              >
                {starting ? "Starting…" : "Verify & Continue"}
              </button>
            </article>
          ))}
          {tiers.length === 0 && !tiersLoading && (
            <p className="col-span-full py-8 text-center text-sm text-slate-500">No verification options are available right now. Please check back later.</p>
          )}
        </div>

        <div className="mt-8 text-center">
          <Link href="/videos" className="inline-flex items-center gap-2 text-sm font-semibold text-slate-600 hover:text-slate-950">
            <ArrowLeft size={15} /> Back to site
          </Link>
        </div>
      </div>
    </main>
  );
}
