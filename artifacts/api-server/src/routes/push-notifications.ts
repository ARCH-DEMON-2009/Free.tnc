import { Router, type Request, type Response } from "express";
// @ts-ignore - web-push has no bundled TS declarations
import { sendNotification, setVapidDetails } from "web-push";
import { getSupabaseAdmin } from "../lib/supabase-server";
import { getSiteIdentity, getSiteAdminRole, type SiteIdentity } from "../routes/site-access";
import { logger } from "../lib/logger";

const router = Router();

const VAPID_PUBLIC_KEY = process.env.VAPID_PUBLIC_KEY ?? "";
const VAPID_PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY ?? "";
const VAPID_SUBJECT = process.env.VAPID_SUBJECT ?? "mailto:admin@tncc.sunlo.xyz";

if (VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY) {
  setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
}

const vapidConfigured = Boolean(VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY);

function toPushSubscription(row: { endpoint: string; p256dh_key: string; auth_key: string }): any {
  return {
    endpoint: row.endpoint,
    keys: { p256dh: row.p256dh_key, auth: row.auth_key },
  };
}

/** GET /api/push/vapid-public-key — public key the frontend needs to subscribe. */
router.get("/push/vapid-public-key", (_req: Request, res: Response): void => {
  res.json({ vapidPublicKey: VAPID_PUBLIC_KEY, configured: vapidConfigured });
});

async function requireIdentity(req: Request, res: Response): Promise<SiteIdentity | null> {
  const identity = await getSiteIdentity(req);
  if (!identity) {
    res.status(401).json({ error: "Sign in with Google first", code: "SITE_LOGIN_REQUIRED" });
    return null;
  }
  return identity;
}

async function requireAdmin(req: Request, res: Response): Promise<SiteIdentity | null> {
  const identity = await getSiteIdentity(req);
  const role = identity ? await getSiteAdminRole(identity) : null;
  if (!identity || !role) {
    res.status(403).json({ error: "Admin access is restricted" });
    return null;
  }
  return identity;
}

/** POST /api/push/subscribe — store the signed-in user's push subscription. */
router.post("/push/subscribe", async (req: Request, res: Response): Promise<void> => {
  const identity = await requireIdentity(req, res);
  if (!identity) return;
  if (!vapidConfigured) {
    res.status(503).json({ error: "Push notifications are not configured on the server" });
    return;
  }
  const { endpoint, keys, userAgent } = req.body ?? {};
  if (!endpoint || !keys || !keys.p256dh || !keys.auth) {
    res.status(400).json({ error: "A valid push subscription is required" });
    return;
  }
  const admin = getSupabaseAdmin();
  try {
    const { error } = await admin.from("push_subscriptions")
      .upsert({
        user_id: identity.id,
        endpoint,
        p256dh_key: keys.p256dh,
        auth_key: keys.auth,
        user_agent: typeof userAgent === "string" ? userAgent : null,
        updated_at: new Date().toISOString(),
      }, { onConflict: "endpoint" });
    if (error) throw error;
    res.json({ subscribed: true });
  } catch (error) {
    logger.error({ err: error, userId: identity.id }, "Push subscribe failed");
    res.status(500).json({ error: "Could not subscribe to push notifications" });
  }
});

/** POST /api/push/unsubscribe — remove the signed-in user's push subscription. */
router.post("/push/unsubscribe", async (req: Request, res: Response): Promise<void> => {
  const identity = await requireIdentity(req, res);
  if (!identity) return;
  const { endpoint } = req.body ?? {};
  const admin = getSupabaseAdmin();
  try {
    if (endpoint) {
      const { error } = await admin.from("push_subscriptions")
        .delete()
        .eq("user_id", identity.id)
        .eq("endpoint", endpoint);
      if (error) throw error;
    } else {
      const { error } = await admin.from("push_subscriptions").delete().eq("user_id", identity.id);
      if (error) throw error;
    }
    res.json({ unsubscribed: true });
  } catch (error) {
    logger.error({ err: error, userId: identity.id }, "Push unsubscribe failed");
    res.status(500).json({ error: "Could not unsubscribe from push notifications" });
  }
});

/**
 * POST /api/admin/push/notify — send a push notification to all subscribed users (admin only).
 * Body: { title, body, url?, data? }
 */
router.post("/admin/push/notify", async (req: Request, res: Response): Promise<void> => {
  const identity = await requireAdmin(req, res);
  if (!identity) return;
  if (!vapidConfigured) {
    res.status(503).json({ error: "Push notifications are not configured on the server" });
    return;
  }
  const { title, body, url, data } = req.body ?? {};
  if (!title || !body) {
    res.status(400).json({ error: "title and body are required" });
    return;
  }
  const admin = getSupabaseAdmin();
  const { data: rows, error: listErr } = await admin.from("push_subscriptions")
    .select("endpoint,p256dh_key,auth_key,user_id");
  if (listErr) throw listErr;
  const subscriptions = (rows ?? []) as Array<{ endpoint: string; p256dh_key: string; auth_key: string; user_id: string }>;

  const payload = JSON.stringify({
    title,
    body,
    url: url ?? "/",
    data: data ?? {},
    timestamp: Date.now(),
  });

  const results = await Promise.allSettled(subscriptions.map(async (sub) => {
    try {
      await sendNotification(toPushSubscription(sub), payload, {
        TTL: 86400,
        vapidDetails: { subject: VAPID_SUBJECT, publicKey: VAPID_PUBLIC_KEY, privateKey: VAPID_PRIVATE_KEY },
      });
      return { userId: sub.user_id, ok: true };
    } catch (err: any) {
      const statusCode = err.statusCode ?? err.status;
      if (statusCode === 410 || statusCode === 404) {
        await admin.from("push_subscriptions").delete().eq("endpoint", sub.endpoint);
      }
      logger.warn({ err: err.message, userId: sub.user_id }, "Push send failed for a subscription");
      return { userId: sub.user_id, ok: false, error: err.message };
    }
  }));

  const sent = results.filter((r) => r.status === "fulfilled" && (r as { status: string; value: { ok: boolean } }).value.ok).length;
  const failed = results.length - sent;
  res.json({ sent, failed, total: results.length });
});

export default router;
