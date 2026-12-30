import { getSupabaseAdmin } from "./supabase-server";
import { randomBytes } from "node:crypto";
import { logger } from "./logger";

export const REFERRAL_BONUS_DAYS = 7;
export const REFERRAL_BONUS_HOURS = REFERRAL_BONUS_DAYS * 24;

export interface ReferralCodeRow {
  id: number;
  user_id: string;
  code: string;
  is_active: boolean;
  created_at: string;
}

export interface ReferralUseRow {
  id: number;
  code_id: number;
  referrer_user_id: string;
  referred_user_id: string;
  used_at: string;
  reward_granted: boolean;
  reward_type: string | null;
  reward_expires_at: string | null;
}

function generateCode(length = 8): string {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code = "";
  for (let i = 0; i < length; i++) {
    code += chars[randomBytes(1)[0] % chars.length];
  }
  return code;
}

export async function getOrCreateReferralCode(userId: string): Promise<ReferralCodeRow> {
  const admin = getSupabaseAdmin();
  const { data: row, error } = await admin
    .from("referral_codes")
    .select("*")
    .eq("user_id", userId)
    .maybeSingle();
  if (error) throw error;
  if (row) return row as ReferralCodeRow;

  let code = generateCode();
  let attempt = 0;
  while (attempt < 10) {
    const { data: existing, error: chkErr } = await admin
      .from("referral_codes")
      .select("id")
      .eq("code", code)
      .maybeSingle();
    if (chkErr) throw chkErr;
    if (!existing) break;
    code = generateCode();
    attempt++;
  }
  const { data: inserted, error: insErr } = await admin
    .from("referral_codes")
    .insert({ user_id: userId, code })
    .select("*")
    .single();
  if (insErr) throw insErr;
  return inserted as ReferralCodeRow;
}

export interface ReferredUserView {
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

function maskEmail(email: string): string {
  const [local, domain] = email.split("@");
  if (!domain) return "";
  const head = local.slice(0, 2);
  return `${head}${"*".repeat(Math.max(1, Math.min(6, local.length - 2)))}@${domain}`;
}

export async function getReferralStats(userId: string) {
  // Always ensure the user has a code so a shareable link is never "missing".
  const codeRow = await getOrCreateReferralCode(userId);
  const admin = getSupabaseAdmin();

  const { data: uses, error: usesErr } = await admin
    .from("referral_uses")
    .select("referred_user_id,used_at,reward_granted,reward_type,reward_expires_at")
    .eq("code_id", codeRow.id)
    .order("used_at", { ascending: false });
  if (usesErr) throw usesErr;

  const referredIds = [...new Set((uses ?? []).map((u) => u.referred_user_id as string))];
  const now = new Date().toISOString();

  interface ProfileRow {
    user_id: string;
    display_name: string;
    email: string;
    avatar_url: string | null;
    membership_type: string;
    premium_expires_at: string | null;
  }

  const profilesById = new Map<string, ProfileRow>();
  const entitlementById = new Map<string, string>();

  if (referredIds.length) {
    const { data: profiles, error: profileErr } = await admin
      .from("site_access")
      .select("user_id,display_name,email,avatar_url,membership_type,premium_expires_at")
      .in("user_id", referredIds);
    if (profileErr) throw profileErr;
    for (const p of profiles ?? []) profilesById.set(p.user_id as string, p as ProfileRow);

    const { data: ents } = await admin
      .from("user_access_entitlements")
      .select("user_id,expires_at")
      .in("user_id", referredIds)
      .eq("status", "active")
      .gt("expires_at", now);
    for (const e of ents ?? []) entitlementById.set(e.user_id as string, e.expires_at as string);
  }

  const referrals: ReferredUserView[] = (uses ?? []).map((u) => {
    const profile = profilesById.get(u.referred_user_id as string);
    const membershipType = profile?.membership_type === "premium" ? "premium" : "free";
    const premiumActive =
      membershipType === "premium" &&
      (!profile?.premium_expires_at || Date.parse(profile.premium_expires_at) > Date.parse(now));
    const verificationExpiresAt = entitlementById.get(u.referred_user_id as string) ?? null;
    const hasValidVerification = Boolean(verificationExpiresAt);
    const studyStatus: ReferredUserView["studyStatus"] = premiumActive
      ? "ads_free_premium"
      : hasValidVerification
        ? "ads_free_verified"
        : "free";
    return {
      referredUserId: u.referred_user_id as string,
      displayName: profile?.display_name || "Student",
      maskedEmail: profile?.email ? maskEmail(profile.email) : "",
      avatarUrl: profile?.avatar_url ?? null,
      usedAt: u.used_at as string,
      rewardGranted: Boolean(u.reward_granted),
      rewardType: (u.reward_type as string) ?? null,
      rewardExpiresAt: (u.reward_expires_at as string) ?? null,
      adsFree: studyStatus !== "free",
      studyStatus,
      membershipType,
      premiumActive,
      hasValidVerification,
      verificationExpiresAt,
    };
  });

  const totalReferred = referrals.length;
  const rewardsGranted = referrals.filter((r) => r.rewardGranted).length;
  return {
    code: codeRow.code,
    isActive: Boolean(codeRow.is_active),
    totalReferred,
    rewardsGranted,
    rewardsPending: totalReferred - rewardsGranted,
    referrals,
  };
}

export async function applyReferralCode(referredUserId: string, code: string) {
  const admin = getSupabaseAdmin();
  const { data: codeRow, error: codeErr } = await admin
    .from("referral_codes")
    .select("id,user_id,code,is_active")
    .eq("code", code)
    .maybeSingle();
  if (codeErr) throw codeErr;
  if (!codeRow || !codeRow.is_active) {
    throw new Error("REFERRAL_CODE_NOT_FOUND");
  }
  if (codeRow.user_id === referredUserId) {
    throw new Error("OWN_REFERRAL_CODE");
  }
  const { data: existing, error: existErr } = await admin
    .from("referral_uses")
    .select("id")
    .eq("referred_user_id", referredUserId)
    .maybeSingle();
  if (existErr) throw existErr;
  if (existing) {
    throw new Error("REFERRAL_ALREADY_APPLIED");
  }
  const { error: insertErr } = await admin.from("referral_uses").insert({
    code_id: codeRow.id,
    referrer_user_id: codeRow.user_id,
    referred_user_id: referredUserId,
    reward_granted: false,
  });
  if (insertErr) throw insertErr;
  return { referrerUserId: codeRow.user_id, code: codeRow.code };
}

/**
 * Grants the referrer 1 week ads-free premium (or extends existing premium by 1 week)
 * when the referred user purchases premium. Idempotent: only grants once per referral.
 */
export async function grantReferralReward(referredUserId: string) {
  const admin = getSupabaseAdmin();
  const { data: use, error: useErr } = await admin
    .from("referral_uses")
    .select("*")
    .eq("referred_user_id", referredUserId)
    .eq("reward_granted", false)
    .maybeSingle();
  if (useErr) throw useErr;
  if (!use) return { granted: false, reason: "no_pending_reward" };

  const referrerUserId = use.referrer_user_id;

  const { data: record, error: recErr } = await admin
    .from("site_access")
    .select("membership_type,premium_expires_at")
    .eq("user_id", referrerUserId)
    .maybeSingle();
  if (recErr) throw recErr;
  if (!record) throw new Error("REFERRER_NOT_FOUND");

  const now = Date.now();
  const currentExpiry = record.premium_expires_at ? Date.parse(record.premium_expires_at) : null;
  const premiumActive =
    record.membership_type === "premium" && currentExpiry != null && currentExpiry > now;

  const baseExpiry = premiumActive ? currentExpiry : now;
  const newExpiresAt = new Date(baseExpiry + REFERRAL_BONUS_HOURS * 60 * 60 * 1000).toISOString();

  const { error: updErr } = await admin
    .from("site_access")
    .update({ membership_type: "premium", premium_expires_at: newExpiresAt })
    .eq("user_id", referrerUserId);
  if (updErr) throw updErr;

  const { error: markErr } = await admin
    .from("referral_uses")
    .update({
      reward_granted: true,
      reward_type: premiumActive ? "premium_extension" : "ads_free_premium",
      reward_expires_at: newExpiresAt,
    })
    .eq("id", use.id);
  if (markErr) throw markErr;

  logger.info(
    { referrerUserId, referredUserId, rewardType: premiumActive ? "premium_extension" : "ads_free_premium", newExpiresAt },
    "Referral reward granted",
  );
  return {
    granted: true,
    referrerUserId,
    rewardType: premiumActive ? "premium_extension" : "ads_free_premium",
    premiumExpiresAt: newExpiresAt,
    extendedByDays: REFERRAL_BONUS_DAYS,
  };
}
