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

export async function getReferralStats(userId: string) {
  const admin = getSupabaseAdmin();
  const { data: codeRow, error: codeErr } = await admin
    .from("referral_codes")
    .select("id,code,is_active")
    .eq("user_id", userId)
    .maybeSingle();
  if (codeErr) throw codeErr;
  if (!codeRow) {
    return {
      code: null,
      isActive: false,
      totalReferred: 0,
      rewardsGranted: 0,
      rewardsPending: 0,
      referrals: [] as Array<{
        referredUserId: string;
        usedAt: string;
        rewardGranted: boolean;
        rewardType: string | null;
        rewardExpiresAt: string | null;
      }>,
    };
  }
  const { data: uses, error: usesErr } = await admin
    .from("referral_uses")
    .select("referred_user_id,used_at,reward_granted,reward_type,reward_expires_at")
    .eq("code_id", codeRow.id)
    .order("used_at", { ascending: false });
  if (usesErr) throw usesErr;
  const referrals = (uses ?? []).map((u) => ({
    referredUserId: u.referred_user_id,
    usedAt: u.used_at,
    rewardGranted: Boolean(u.reward_granted),
    rewardType: u.reward_type ?? null,
    rewardExpiresAt: u.reward_expires_at ?? null,
  }));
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
