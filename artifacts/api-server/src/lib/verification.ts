import { createHash, randomBytes, randomUUID } from "node:crypto";
import { getSupabaseAdmin } from "./supabase-server";
import { shortenUrl } from "./vplink";
import { logger } from "./logger";

/**
 * Multi-step verification engine.
 *
 * Security model:
 *  - Every step token is 32 cryptographically-random bytes, base64url-encoded.
 *  - Only the SHA-256 hash is stored; the plaintext token exists only in the
 *    one-time destination URL handed to the client.
 *  - Tokens are bound to a session (and therefore a user) and are single-use:
 *    a step flips pending -> completed atomically, so reuse is impossible.
 *  - Step order is enforced server-side: a step can only be completed when it
 *    is the session's current step.
 *  - Durations and step counts are read from the tier record, never from the
 *    client.
 */

export interface VerificationTier {
  id: string;
  name: string;
  description: string;
  duration_hours: number;
  shortening_steps: number;
  is_active: boolean;
  is_default: boolean;
}

export interface VerificationSession {
  id: string;
  user_id: string;
  tier_id: string;
  required_steps: number;
  completed_steps: number;
  current_step: number;
  status: "in_progress" | "completed" | "expired" | "revoked";
  created_at: string;
  expires_at: string;
  completed_at: string | null;
}

export interface ActiveEntitlement {
  id: string;
  expires_at: string;
}

const SESSION_TTL_HOURS = 1;
const STEP_TOKEN_BYTES = 32;

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function generateToken(): string {
  return randomBytes(STEP_TOKEN_BYTES).toString("base64url");
}

function publicBaseUrl(): string {
  const configured = process.env.PUBLIC_BASE_URL ?? process.env.PUBLIC_APP_URL ?? process.env.RENDER_URL ?? process.env.APP_URL;
  if (configured) return configured.replace(/\/+$/, "");
  return "";
}

export async function listActiveTiers(): Promise<VerificationTier[]> {
  const { data, error } = await getSupabaseAdmin()
    .from("verification_tiers")
    .select("*")
    .eq("is_active", true)
    .order("duration_hours", { ascending: true });
  if (error) throw error;
  return (data ?? []) as VerificationTier[];
}

export async function getTier(tierId: string): Promise<VerificationTier | null> {
  const { data, error } = await getSupabaseAdmin()
    .from("verification_tiers")
    .select("*")
    .eq("id", tierId)
    .eq("is_active", true)
    .maybeSingle();
  if (error) throw error;
  return (data as VerificationTier) ?? null;
}

export async function getActiveEntitlement(userId: string): Promise<ActiveEntitlement | null> {
  const { data, error } = await getSupabaseAdmin()
    .from("user_access_entitlements")
    .select("id,expires_at")
    .eq("user_id", userId)
    .eq("status", "active")
    .gt("expires_at", new Date().toISOString())
    .order("expires_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  return (data as ActiveEntitlement) ?? null;
}

export interface StartResult {
  session: VerificationSession;
  tier: VerificationTier;
  stepNumber: number;
  totalSteps: number;
  shortenedUrl: string | null;
  destinationUrl: string | null;
  vplinkError: string | null;
}

/**
 * Create a verification session and issue the first step.
 * Returns the shortened URL the user must open, or null when VPLINK is
 * unavailable (the destination URL is still returned so the flow can be
 * completed manually in environments without VPLINK).
 */
export async function startVerification(userId: string, tierId: string): Promise<StartResult> {
  const tier = await getTier(tierId);
  if (!tier) throw new Error("TIER_NOT_FOUND");

  const now = new Date();
  const expiresAt = new Date(now.getTime() + SESSION_TTL_HOURS * 60 * 60 * 1000);

  const { data: session, error: sessionError } = await getSupabaseAdmin()
    .from("verification_sessions")
    .insert({
      user_id: userId,
      tier_id: tierId,
      token_hash: hashToken(randomUUID()),
      required_steps: tier.shortening_steps,
      completed_steps: 0,
      current_step: 1,
      status: "in_progress",
      expires_at: expiresAt.toISOString(),
    })
    .select("*")
    .single();
  if (sessionError) throw sessionError;

  return issueStep(session as VerificationSession, tier, 1);
}

async function issueStep(session: VerificationSession, tier: VerificationTier, stepNumber: number): Promise<StartResult> {
  const token = generateToken();
  const base = publicBaseUrl();
  const destinationUrl = base ? `${base}/api/verification/step/${token}` : null;
  const alias = `tncv-${randomBytes(6).toString("hex")}`;

  let shortenedUrl: string | null = null;
  let vplinkError: string | null = null;

  if (destinationUrl) {
    const result = await shortenUrl(destinationUrl, alias);
    if (result.ok) {
      shortenedUrl = result.shortenedUrl;
    } else {
      vplinkError = result.error ?? "VPLINK unavailable";
    }
  }

  const { error: stepError } = await getSupabaseAdmin()
    .from("verification_step_events")
    .insert({
      session_id: session.id,
      step_number: stepNumber,
      step_token_hash: hashToken(token),
      status: "pending",
      shortened_url: shortenedUrl,
    });
  if (stepError) throw stepError;

  return {
    session,
    tier,
    stepNumber,
    totalSteps: tier.shortening_steps,
    shortenedUrl,
    destinationUrl,
    vplinkError,
  };
}

export interface StepResult {
  ok: boolean;
  error?: string;
  session?: VerificationSession;
  nextStep?: StartResult;
  completed?: boolean;
}

/**
 * Validate a step token and advance the session.
 * The token is the only proof required here (the browser reaches this endpoint
 * via the VPLINK redirect, without an Authorization header). The token is
 * bound to the session, single-use, and order-enforced.
 */
export async function completeStep(rawToken: string): Promise<StepResult> {
  const tokenHash = hashToken(rawToken);

  const { data: step, error: stepError } = await getSupabaseAdmin()
    .from("verification_step_events")
    .select("*")
    .eq("step_token_hash", tokenHash)
    .maybeSingle();
  if (stepError) throw stepError;
  if (!step) return { ok: false, error: "INVALID_TOKEN" };

  if (step.status !== "pending") {
    return { ok: false, error: "TOKEN_ALREADY_USED" };
  }

  const { data: session, error: sessionError } = await getSupabaseAdmin()
    .from("verification_sessions")
    .select("*")
    .eq("id", step.session_id)
    .maybeSingle();
  if (sessionError) throw sessionError;
  if (!session) return { ok: false, error: "SESSION_NOT_FOUND" };

  if (session.status !== "in_progress") {
    return { ok: false, error: "SESSION_NOT_ACTIVE" };
  }

  if (new Date(session.expires_at).getTime() <= Date.now()) {
    await getSupabaseAdmin().from("verification_sessions").update({ status: "expired" }).eq("id", session.id);
    return { ok: false, error: "SESSION_EXPIRED" };
  }

  if (step.step_number !== session.current_step) {
    return { ok: false, error: "STEP_OUT_OF_ORDER" };
  }

  // Atomically mark this step completed only if it is still pending.
  const { data: claimed, error: claimError } = await getSupabaseAdmin()
    .from("verification_step_events")
    .update({ status: "completed", completed_at: new Date().toISOString() })
    .eq("id", step.id)
    .eq("status", "pending")
    .select("id")
    .maybeSingle();
  if (claimError) throw claimError;
  if (!claimed) return { ok: false, error: "TOKEN_ALREADY_USED" };

  const completedSteps = session.completed_steps + 1;
  const isLast = completedSteps >= session.required_steps;

  // Increment progress but keep the session 'in_progress'. The redeem RPC is the
  // single point that flips it to 'completed' and grants the entitlement, so it
  // must still see status='in_progress' here.
  const { data: updated, error: updateError } = await getSupabaseAdmin()
    .from("verification_sessions")
    .update({
      completed_steps: completedSteps,
      current_step: session.current_step + 1,
    })
    .eq("id", session.id)
    .eq("status", "in_progress")
    .select("*")
    .maybeSingle();
  if (updateError) throw updateError;
  if (!updated) return { ok: false, error: "SESSION_NOT_ACTIVE" };

  if (isLast) {
    // All steps done — atomically redeem the session into an access entitlement.
    const finalize = await finalizeSession(session.user_id, session.id);
    if (!finalize.ok) {
      logger.error({ err: finalize.error, sessionId: session.id }, "Verification finalize failed after last step");
    }
    return { ok: true, session: updated as VerificationSession, completed: true };
  }

  const { data: tier } = await getSupabaseAdmin()
    .from("verification_tiers")
    .select("*")
    .eq("id", session.tier_id)
    .maybeSingle();

  const nextStep = await issueStep(updated as VerificationSession, tier as VerificationTier, completedSteps + 1);
  return { ok: true, session: updated as VerificationSession, nextStep };
}

export interface FinalizeResult {
  ok: boolean;
  error?: string;
  expiresAt?: string;
}

/**
 * Redeem a completed session into an access entitlement.
 * Uses the atomic redeem_verification_session RPC so duplicate redemption is
 * impossible even under concurrent requests.
 */
export async function finalizeSession(userId: string, sessionId: string): Promise<FinalizeResult> {
  const { data, error } = await getSupabaseAdmin().rpc("redeem_verification_session", {
    p_session_id: sessionId,
    p_user_id: userId,
  });
  if (error) {
    const message = String(error.message ?? "");
    if (message.includes("SESSION_NOT_FOUND")) return { ok: false, error: "SESSION_NOT_FOUND" };
    if (message.includes("SESSION_NOT_REDEEMABLE")) return { ok: false, error: "SESSION_NOT_REDEEMABLE" };
    if (message.includes("SESSION_EXPIRED")) return { ok: false, error: "SESSION_EXPIRED" };
    if (message.includes("SESSION_INCOMPLETE")) return { ok: false, error: "SESSION_INCOMPLETE" };
    logger.error({ err: message }, "Verification redemption failed");
    return { ok: false, error: "REDEMPTION_FAILED" };
  }
  const row = Array.isArray(data) ? data[0] : data;
  if (!row) return { ok: false, error: "REDEMPTION_FAILED" };
  return { ok: true, expiresAt: row.expires_at };
}

export async function getSession(sessionId: string): Promise<VerificationSession | null> {
  const { data, error } = await getSupabaseAdmin()
    .from("verification_sessions")
    .select("*")
    .eq("id", sessionId)
    .maybeSingle();
  if (error) throw error;
  return (data as VerificationSession) ?? null;
}

export async function getPendingStepUrl(sessionId: string, currentStep: number): Promise<string | null> {
  const { data, error } = await getSupabaseAdmin()
    .from("verification_step_events")
    .select("shortened_url")
    .eq("session_id", sessionId)
    .eq("step_number", currentStep)
    .eq("status", "pending")
    .maybeSingle();
  if (error) throw error;
  return data?.shortened_url ?? null;
}
