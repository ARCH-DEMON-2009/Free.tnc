import { Router, type Request, type Response } from "express";
import { getSiteIdentity } from "../routes/site-access";
import { logger } from "../lib/logger";
import {
  getOrCreateReferralCode,
  getReferralStats,
  applyReferralCode,
  grantReferralReward,
} from "../lib/referral";

const router = Router();

async function requireIdentity(req: Request, res: Response): Promise<{ id: string; email: string } | null> {
  const identity = await getSiteIdentity(req);
  if (!identity) {
    res.status(401).json({ error: "Sign in with Google first", code: "SITE_LOGIN_REQUIRED" });
    return null;
  }
  return { id: identity.id, email: identity.email };
}

/** GET /api/referral/code — return (or create) the signed-in user's referral code. */
router.get("/referral/code", async (req: Request, res: Response): Promise<void> => {
  const identity = await requireIdentity(req, res);
  if (!identity) return;
  try {
    const row = await getOrCreateReferralCode(identity.id);
    res.json({ code: row.code, isActive: Boolean(row.is_active), createdAt: row.created_at });
  } catch (error) {
    logger.error({ err: error }, "Referral code lookup failed");
    res.status(500).json({ error: "Could not load referral code" });
  }
});

/** GET /api/referral/stats — referral stats for the signed-in user. */
router.get("/referral/stats", async (req: Request, res: Response): Promise<void> => {
  const identity = await requireIdentity(req, res);
  if (!identity) return;
  try {
    res.json(await getReferralStats(identity.id));
  } catch (error) {
    logger.error({ err: error }, "Referral stats lookup failed");
    res.status(500).json({ error: "Could not load referral stats" });
  }
});

/** POST /api/referral/apply — apply a referrer's code (signed-in user is the referee). */
router.post("/referral/apply", async (req: Request, res: Response): Promise<void> => {
  const identity = await requireIdentity(req, res);
  if (!identity) return;
  const code = typeof req.body?.code === "string" ? req.body.code.trim() : "";
  if (!code) {
    res.status(400).json({ error: "A referral code is required" });
    return;
  }
  try {
    const result = await applyReferralCode(identity.id, code);
    res.json({ ok: true, referrerUserId: result.referrerUserId, code: result.code });
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (message === "REFERRAL_CODE_NOT_FOUND") {
      res.status(404).json({ error: "Referral code not found or inactive" });
      return;
    }
    if (message === "OWN_REFERRAL_CODE") {
      res.status(400).json({ error: "You cannot use your own referral code" });
      return;
    }
    if (message === "REFERRAL_ALREADY_APPLIED") {
      res.status(409).json({ error: "You have already applied a referral code" });
      return;
    }
    logger.error({ err: error }, "Referral apply failed");
    res.status(500).json({ error: "Could not apply referral code" });
  }
});

/**
 * POST /api/referral/grant-reward
 * Grants the referrer 1 week ads-free premium (or extends existing premium by 1 week)
 * when the referred user purchases premium. Intended to be called after a purchase.
 * Body: { referredUserId: string }
 */
router.post("/referral/grant-reward", async (req: Request, res: Response): Promise<void> => {
  const referredUserId = typeof req.body?.referredUserId === "string" ? req.body.referredUserId : "";
  if (!referredUserId) {
    res.status(400).json({ error: "referredUserId is required" });
    return;
  }
  try {
    const result = await grantReferralReward(referredUserId);
    if (!result.granted) {
      res.status(404).json({ error: "No pending referral reward for this user" });
      return;
    }
    res.json({
      ok: true,
      referrerUserId: result.referrerUserId,
      rewardType: result.rewardType,
      premiumExpiresAt: result.premiumExpiresAt,
      extendedByDays: result.extendedByDays,
    });
  } catch (error) {
    logger.error({ err: error, referredUserId }, "Referral reward grant failed");
    res.status(500).json({ error: "Could not grant referral reward" });
  }
});

export default router;
