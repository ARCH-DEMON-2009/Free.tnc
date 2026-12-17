import { Router, type Request, type Response } from "express";
import { getSupabaseAdmin } from "../lib/supabase-server";
import { getSiteIdentity, getSiteAdminRole, type SiteIdentity } from "../routes/site-access";
import { logger } from "../lib/logger";

const router = Router();

async function requireAdmin(req: Request, res: Response): Promise<SiteIdentity | null> {
  try {
    const identity = await getSiteIdentity(req);
    const role = identity ? await getSiteAdminRole(identity) : null;
    if (!identity || !role) {
      res.status(403).json({ error: "Admin access is restricted" });
      return null;
    }
    return identity;
  } catch {
    res.status(503).json({ error: "Admin access could not be verified" });
    return null;
  }
}

async function audit(
  adminId: string,
  userId: string | null,
  action: string,
  oldValue: string | null,
  newValue: string | null,
  reason: string | null = null,
): Promise<void> {
  try {
    await getSupabaseAdmin().from("membership_audit_logs").insert({
      user_id: userId,
      admin_id: adminId,
      action,
      old_value: oldValue,
      new_value: newValue,
      reason,
    });
  } catch (error) {
    logger.error({ err: error }, "Membership audit log failed");
  }
}

function parseDurationHours(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const hours = Number(value);
  if (!Number.isInteger(hours) || hours < 1 || hours > 8760) return null;
  return hours;
}

// ---------------------------------------------------------------------------
// Membership management
// ---------------------------------------------------------------------------

router.post("/admin/membership/users/:userId/premium", async (req: Request<{ userId: string }>, res: Response): Promise<void> => {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  const durationHours = parseDurationHours(req.body?.durationHours);
  if (req.body?.durationHours !== undefined && req.body?.durationHours !== null && durationHours === null) {
    res.status(400).json({ error: "durationHours must be 1-8760 or null for permanent" });
    return;
  }
  try {
    const adminDb = getSupabaseAdmin();
    const { data: current, error: readError } = await adminDb.from("site_access")
      .select("membership_type,premium_expires_at")
      .eq("user_id", req.params.userId)
      .maybeSingle();
    if (readError) throw readError;
    if (!current) {
      res.status(404).json({ error: "User not found" });
      return;
    }
    const premiumExpiresAt = durationHours === null
      ? null
      : new Date(Date.now() + durationHours * 60 * 60 * 1000).toISOString();
    const { error } = await adminDb.from("site_access")
      .update({ membership_type: "premium", premium_expires_at: premiumExpiresAt })
      .eq("user_id", req.params.userId);
    if (error) throw error;
    await audit(admin.id, req.params.userId, "membership_upgrade", current.membership_type, "premium");
    res.json({ ok: true, membership: "premium", premiumExpiresAt });
  } catch {
    res.status(500).json({ error: "Could not upgrade membership" });
  }
});

router.post("/admin/membership/users/:userId/free", async (req: Request<{ userId: string }>, res: Response): Promise<void> => {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  try {
    const adminDb = getSupabaseAdmin();
    const { data: current, error: readError } = await adminDb.from("site_access")
      .select("membership_type")
      .eq("user_id", req.params.userId)
      .maybeSingle();
    if (readError) throw readError;
    if (!current) {
      res.status(404).json({ error: "User not found" });
      return;
    }
    const { error } = await adminDb.from("site_access")
      .update({ membership_type: "free", premium_expires_at: null })
      .eq("user_id", req.params.userId);
    if (error) throw error;
    await audit(admin.id, req.params.userId, "membership_downgrade", current.membership_type, "free");
    res.json({ ok: true, membership: "free" });
  } catch {
    res.status(500).json({ error: "Could not downgrade membership" });
  }
});

router.post("/admin/membership/users/:userId/reset-verification", async (req: Request<{ userId: string }>, res: Response): Promise<void> => {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  try {
    const adminDb = getSupabaseAdmin();
    const { error: sessionError } = await adminDb.from("verification_sessions")
      .update({ status: "revoked" })
      .eq("user_id", req.params.userId)
      .eq("status", "in_progress");
    if (sessionError) throw sessionError;
    const { error: entitlementError } = await adminDb.from("user_access_entitlements")
      .update({ status: "revoked" })
      .eq("user_id", req.params.userId)
      .eq("status", "active");
    if (entitlementError) throw entitlementError;
    await audit(admin.id, req.params.userId, "verification_reset", "active", "revoked");
    res.json({ ok: true });
  } catch {
    res.status(500).json({ error: "Could not reset verification" });
  }
});

router.post("/admin/membership/users/:userId/extend-verification", async (req: Request<{ userId: string }>, res: Response): Promise<void> => {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  const extraHours = parseDurationHours(req.body?.hours);
  if (extraHours === null) {
    res.status(400).json({ error: "hours must be an integer from 1 to 8760" });
    return;
  }
  try {
    const adminDb = getSupabaseAdmin();
    const { data: entitlement, error: readError } = await adminDb.from("user_access_entitlements")
      .select("id,expires_at")
      .eq("user_id", req.params.userId)
      .eq("status", "active")
      .order("expires_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (readError) throw readError;
    if (!entitlement) {
      res.status(404).json({ error: "No active verification to extend" });
      return;
    }
    const currentExpiry = Math.max(Date.now(), Date.parse(entitlement.expires_at));
    const newExpiry = new Date(currentExpiry + extraHours * 60 * 60 * 1000).toISOString();
    const { error } = await adminDb.from("user_access_entitlements")
      .update({ expires_at: newExpiry })
      .eq("id", entitlement.id);
    if (error) throw error;
    await audit(admin.id, req.params.userId, "verification_extend", entitlement.expires_at, newExpiry);
    res.json({ ok: true, expiresAt: newExpiry });
  } catch {
    res.status(500).json({ error: "Could not extend verification" });
  }
});

router.post("/admin/membership/users/:userId/revoke-verification", async (req: Request<{ userId: string }>, res: Response): Promise<void> => {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  try {
    const { error } = await getSupabaseAdmin().from("user_access_entitlements")
      .update({ status: "revoked" })
      .eq("user_id", req.params.userId)
      .eq("status", "active");
    if (error) throw error;
    await audit(admin.id, req.params.userId, "verification_revoke", "active", "revoked");
    res.json({ ok: true });
  } catch {
    res.status(500).json({ error: "Could not revoke verification" });
  }
});

// ---------------------------------------------------------------------------
// Verification tier management
// ---------------------------------------------------------------------------

router.get("/admin/membership/tiers", async (req: Request, res: Response): Promise<void> => {
  if (!await requireAdmin(req, res)) return;
  try {
    const { data, error } = await getSupabaseAdmin()
      .from("verification_tiers")
      .select("*")
      .order("duration_hours", { ascending: true });
    if (error) throw error;
    res.json({ tiers: data ?? [] });
  } catch {
    res.status(500).json({ error: "Could not load tiers" });
  }
});

router.post("/admin/membership/tiers", async (req: Request, res: Response): Promise<void> => {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
  const description = typeof req.body?.description === "string" ? req.body.description.trim().slice(0, 300) : "";
  const durationHours = Number(req.body?.durationHours);
  const steps = Number(req.body?.shorteningSteps);
  const isActive = req.body?.isActive !== false;
  const isDefault = req.body?.isDefault === true;

  if (!name || name.length > 60) {
    res.status(400).json({ error: "A tier name of 1-60 characters is required" });
    return;
  }
  if (!Number.isInteger(durationHours) || durationHours < 1 || durationHours > 8760) {
    res.status(400).json({ error: "durationHours must be an integer from 1 to 8760" });
    return;
  }
  if (!Number.isInteger(steps) || steps < 1 || steps > 20) {
    res.status(400).json({ error: "shorteningSteps must be an integer from 1 to 20" });
    return;
  }

  try {
    const adminDb = getSupabaseAdmin();
    if (isDefault) {
      await adminDb.from("verification_tiers").update({ is_default: false }).eq("is_default", true);
    }
    const { data, error } = await adminDb.from("verification_tiers")
      .insert({
        name,
        description,
        duration_hours: durationHours,
        shortening_steps: steps,
        is_active: isActive,
        is_default: isDefault,
      })
      .select("*")
      .single();
    if (error) throw error;
    await audit(admin.id, null, "tier_create", null, name);
    res.json({ tier: data });
  } catch (error) {
    const message = String(error instanceof Error ? error.message : "");
    if (message.includes("duplicate key")) {
      res.status(409).json({ error: "A tier with that name already exists" });
      return;
    }
    res.status(500).json({ error: "Could not create tier" });
  }
});

router.patch("/admin/membership/tiers/:tierId", async (req: Request<{ tierId: string }>, res: Response): Promise<void> => {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  try {
    const adminDb = getSupabaseAdmin();
    const updates: Record<string, unknown> = { updated_at: new Date().toISOString() };

    if (typeof req.body?.name === "string" && req.body.name.trim()) {
      const name = req.body.name.trim().slice(0, 60);
      if (name.length < 1) {
        res.status(400).json({ error: "Tier name cannot be empty" });
        return;
      }
      updates.name = name;
    }
    if (typeof req.body?.description === "string") {
      updates.description = req.body.description.trim().slice(0, 300);
    }
    if (req.body?.durationHours !== undefined) {
      const durationHours = Number(req.body.durationHours);
      if (!Number.isInteger(durationHours) || durationHours < 1 || durationHours > 8760) {
        res.status(400).json({ error: "durationHours must be an integer from 1 to 8760" });
        return;
      }
      updates.duration_hours = durationHours;
    }
    if (req.body?.shorteningSteps !== undefined) {
      const steps = Number(req.body.shorteningSteps);
      if (!Number.isInteger(steps) || steps < 1 || steps > 20) {
        res.status(400).json({ error: "shorteningSteps must be an integer from 1 to 20" });
        return;
      }
      updates.shortening_steps = steps;
    }
    if (typeof req.body?.isActive === "boolean") updates.is_active = req.body.isActive;
    if (typeof req.body?.isDefault === "boolean") {
      if (req.body.isDefault) {
        await adminDb.from("verification_tiers").update({ is_default: false }).eq("is_default", true);
      }
      updates.is_default = req.body.isDefault;
    }

    const { data, error } = await adminDb.from("verification_tiers")
      .update(updates)
      .eq("id", req.params.tierId)
      .select("*")
      .maybeSingle();
    if (error) throw error;
    if (!data) {
      res.status(404).json({ error: "Tier not found" });
      return;
    }
    await audit(admin.id, null, "tier_update", null, data.name);
    res.json({ tier: data });
  } catch {
    res.status(500).json({ error: "Could not update tier" });
  }
});

router.delete("/admin/membership/tiers/:tierId", async (req: Request<{ tierId: string }>, res: Response): Promise<void> => {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  try {
    const adminDb = getSupabaseAdmin();
    const { count, error: usageError } = await adminDb.from("verification_sessions")
      .select("id", { count: "exact", head: true })
      .eq("tier_id", req.params.tierId);
    if (usageError) throw usageError;
    if ((count ?? 0) > 0) {
      res.status(409).json({ error: "This tier has verification history and cannot be deleted. Disable it instead." });
      return;
    }
    const { error } = await adminDb.from("verification_tiers").delete().eq("id", req.params.tierId);
    if (error) throw error;
    await audit(admin.id, null, "tier_delete", null, req.params.tierId);
    res.json({ ok: true });
  } catch {
    res.status(500).json({ error: "Could not delete tier" });
  }
});

// ---------------------------------------------------------------------------
// Analytics + audit logs + stats
// ---------------------------------------------------------------------------

router.get("/admin/membership/stats", async (req: Request, res: Response): Promise<void> => {
  if (!await requireAdmin(req, res)) return;
  try {
    const adminDb = getSupabaseAdmin();
    const now = new Date().toISOString();
    const [total, free, premium, pending, rejected, banned, activeVerifications, expiredVerifications] = await Promise.all([
      adminDb.from("site_access").select("user_id", { count: "exact", head: true }),
      adminDb.from("site_access").select("user_id", { count: "exact", head: true }).eq("membership_type", "free").eq("status", "approved"),
      adminDb.from("site_access").select("user_id", { count: "exact", head: true }).eq("membership_type", "premium").eq("status", "approved"),
      adminDb.from("site_access").select("user_id", { count: "exact", head: true }).eq("status", "pending"),
      adminDb.from("site_access").select("user_id", { count: "exact", head: true }).eq("status", "denied"),
      adminDb.from("site_access").select("user_id", { count: "exact", head: true }).eq("account_status", "banned"),
      adminDb.from("user_access_entitlements").select("id", { count: "exact", head: true }).eq("status", "active").gt("expires_at", now),
      adminDb.from("user_access_entitlements").select("id", { count: "exact", head: true }).eq("status", "active").lte("expires_at", now),
    ]);
    res.json({
      total: total.count ?? 0,
      free: free.count ?? 0,
      premium: premium.count ?? 0,
      pending: pending.count ?? 0,
      rejected: rejected.count ?? 0,
      banned: banned.count ?? 0,
      activeVerifications: activeVerifications.count ?? 0,
      expiredVerifications: expiredVerifications.count ?? 0,
    });
  } catch {
    res.status(500).json({ error: "Could not load membership statistics" });
  }
});

router.get("/admin/membership/analytics", async (req: Request, res: Response): Promise<void> => {
  if (!await requireAdmin(req, res)) return;
  try {
    const adminDb = getSupabaseAdmin();
    const [sessions, completed, failed, expired, tiers] = await Promise.all([
      adminDb.from("verification_sessions").select("id,tier_id,status,created_at"),
      adminDb.from("verification_sessions").select("id", { count: "exact", head: true }).eq("status", "completed"),
      adminDb.from("verification_sessions").select("id", { count: "exact", head: true }).eq("status", "revoked"),
      adminDb.from("verification_sessions").select("id", { count: "exact", head: true }).eq("status", "expired"),
      adminDb.from("verification_tiers").select("id,name,duration_hours,shortening_steps"),
    ]);

    const allSessions = sessions.data ?? [];
    const tierStats = (tiers.data ?? []).map((tier) => {
      const tierSessions = allSessions.filter((session) => session.tier_id === tier.id);
      const tierCompleted = tierSessions.filter((session) => session.status === "completed").length;
      return {
        tierId: tier.id,
        tierName: tier.name,
        durationHours: tier.duration_hours,
        steps: tier.shortening_steps,
        total: tierSessions.length,
        completed: tierCompleted,
        completionRate: tierSessions.length ? Math.round((tierCompleted / tierSessions.length) * 100) : 0,
      };
    });

    res.json({
      totalSessions: allSessions.length,
      successful: completed.count ?? 0,
      failed: failed.count ?? 0,
      expired: expired.count ?? 0,
      completionRate: allSessions.length
        ? Math.round(((completed.count ?? 0) / allSessions.length) * 100)
        : 0,
      tierStats,
    });
  } catch {
    res.status(500).json({ error: "Could not load verification analytics" });
  }
});

router.get("/admin/membership/audit", async (req: Request, res: Response): Promise<void> => {
  if (!await requireAdmin(req, res)) return;
  try {
    const limit = Math.min(Number(req.query.limit ?? 100) || 100, 500);
    const { data, error } = await getSupabaseAdmin()
      .from("membership_audit_logs")
      .select("*")
      .order("created_at", { ascending: false })
      .limit(limit);
    if (error) throw error;
    res.json({ logs: data ?? [] });
  } catch {
    res.status(500).json({ error: "Could not load audit logs" });
  }
});

router.get("/admin/membership/users/:userId/history", async (req: Request<{ userId: string }>, res: Response): Promise<void> => {
  if (!await requireAdmin(req, res)) return;
  try {
    const adminDb = getSupabaseAdmin();
    const [sessions, entitlements, bans] = await Promise.all([
      adminDb.from("verification_sessions")
        .select("id,tier_id,status,required_steps,completed_steps,created_at,completed_at")
        .eq("user_id", req.params.userId)
        .order("created_at", { ascending: false })
        .limit(50),
      adminDb.from("user_access_entitlements")
        .select("id,expires_at,status,created_at")
        .eq("user_id", req.params.userId)
        .order("created_at", { ascending: false })
        .limit(50),
      adminDb.from("user_bans")
        .select("id,reason,banned_at,unbanned_at")
        .eq("user_id", req.params.userId)
        .order("banned_at", { ascending: false })
        .limit(20),
    ]);
    res.json({
      sessions: sessions.data ?? [],
      entitlements: entitlements.data ?? [],
      bans: bans.data ?? [],
    });
  } catch {
    res.status(500).json({ error: "Could not load user history" });
  }
});

export default router;