import { Router, type Request, type Response, type NextFunction } from "express";
import { getSupabaseAdmin } from "../lib/supabase-server";
import { sendAccessDecisionEmail } from "../lib/access-notifications";
import { listCourseCatalog } from "../lib/course-catalog";

const router = Router();
const ADMIN_EMAIL = "shashanksv2009@gmail.com";
export type SiteAdminRole = "admin" | "super_admin" | null;

router.get("/site-auth/config", (_req: Request, res: Response): void => {
  const supabaseUrl = process.env.SUPABASE_URL?.replace(/\/+$/, "");
  const supabasePublicKey = process.env.SUPABASE_ANON_KEY ?? process.env.SUPABASE_PUBLISHABLE_KEY;
  if (!supabaseUrl || !supabasePublicKey) {
    res.status(503).json({ error: "Public Supabase URL and anon/publishable key are not configured" });
    return;
  }
  res.setHeader("Cache-Control", "public, max-age=300");
  res.json({ supabaseUrl, supabasePublicKey });
});

export interface SiteIdentity {
  id: string;
  email: string;
  name: string;
  avatarUrl: string | null;
}

export interface SiteAccessRecord {
  user_id: string;
  email: string;
  display_name: string;
  avatar_url: string | null;
  status: "pending" | "approved" | "denied" | "blocked";
  requested_at: string;
  approved_until: string | null;
  admin_notified_at: string | null;
  reviewed_at: string | null;
  reviewed_by: string | null;
  denial_reason: string | null;
  blocked_until: string | null;
  blocked_reason: string | null;
  status_before_block: "pending" | "approved" | "denied";
  membership_type: "free" | "premium";
  premium_expires_at: string | null;
  account_status: "active" | "banned";
}

export async function getSiteIdentity(req: Request): Promise<SiteIdentity | null> {
  const authorization = req.header("authorization");
  const bearerToken = authorization?.match(/^Bearer\s+(.+)$/i)?.[1];
  // Media elements (<video>/<iframe>/<img>) cannot send an Authorization header,
  // so allow the same bearer token to be supplied as an `access_token` query param
  // for protected media endpoints (video streaming, media proxy, PDFs).
  const queryToken = typeof req.query.access_token === "string" ? req.query.access_token : undefined;
  const token = bearerToken ?? queryToken;
  if (!token) return null;

  const { data, error } = await getSupabaseAdmin().auth.getUser(token);
  if (error || !data.user?.email) return null;
  const metadata = data.user.user_metadata ?? {};
  const name = typeof metadata.full_name === "string"
    ? metadata.full_name
    : typeof metadata.name === "string" ? metadata.name : "";
  const avatarCandidate = typeof metadata.avatar_url === "string"
    ? metadata.avatar_url
    : typeof metadata.picture === "string" ? metadata.picture : "";
  let avatarUrl: string | null = null;
  try {
    const parsed = new URL(avatarCandidate);
    if (parsed.protocol === "https:" && (parsed.hostname === "googleusercontent.com" || parsed.hostname.endsWith(".googleusercontent.com"))) {
      avatarUrl = parsed.toString();
    }
  } catch {
    // Ignore malformed profile image URLs from auth metadata.
  }
  return { id: data.user.id, email: data.user.email.toLowerCase(), name, avatarUrl };
}

async function ensureAccessRecord(identity: SiteIdentity): Promise<SiteAccessRecord> {
  const admin = getSupabaseAdmin();
  const { data: existing, error: readError } = await admin
    .from("site_access")
    .select("*")
    .eq("user_id", identity.id)
    .maybeSingle();
  if (readError) throw readError;

  if (existing) {
    if (existing.email !== identity.email || existing.display_name !== identity.name || existing.avatar_url !== identity.avatarUrl) {
      const { data, error } = await admin.from("site_access")
        .update({
          email: identity.email,
          display_name: identity.name || existing.display_name,
          avatar_url: identity.avatarUrl,
        })
        .eq("user_id", identity.id)
        .select("*")
        .single();
      if (error) throw error;
      return data as SiteAccessRecord;
    }
    return existing as SiteAccessRecord;
  }

  const { data, error } = await admin.from("site_access")
    .insert({
      user_id: identity.id,
      email: identity.email,
      display_name: identity.name,
      avatar_url: identity.avatarUrl,
      status: "pending",
    })
    .select("*")
    .single();
  if (error) throw error;
  return data as SiteAccessRecord;
}

export async function getSiteAdminRole(identity: SiteIdentity): Promise<SiteAdminRole> {
  if (identity.email === ADMIN_EMAIL) return "super_admin";
  const { data, error } = await getSupabaseAdmin().from("site_admins")
    .select("role")
    .eq("user_id", identity.id)
    .maybeSingle();
  if (error) throw error;
  return data?.role === "admin" ? "admin" : null;
}

export async function effectiveAccessRecord(identity: SiteIdentity): Promise<SiteAccessRecord> {
  if (await getSiteAdminRole(identity)) {
    return {
      user_id: identity.id,
      email: identity.email,
      display_name: "Admin",
      avatar_url: identity.avatarUrl,
      status: "approved",
      requested_at: new Date().toISOString(),
      approved_until: null,
      admin_notified_at: null,
      reviewed_at: null,
      reviewed_by: null,
      denial_reason: null,
      blocked_until: null,
      blocked_reason: null,
      status_before_block: "approved",
      membership_type: "premium",
      premium_expires_at: null,
      account_status: "active",
    };
  }

  let record = await ensureAccessRecord(identity);
  if (record.status === "blocked" && record.blocked_until && Date.parse(record.blocked_until) <= Date.now()) {
    const { data, error } = await getSupabaseAdmin().from("site_access")
      .update({
        status: record.status_before_block,
        blocked_until: null,
        blocked_reason: null,
      })
      .eq("user_id", identity.id)
      .select("*")
      .single();
    if (error) throw error;
    record = data as SiteAccessRecord;
  }
  if (record.status === "approved" && record.approved_until && Date.parse(record.approved_until) <= Date.now()) {
    const { data, error } = await getSupabaseAdmin().from("site_access")
      .update({ status: "pending", approved_until: null })
      .eq("user_id", identity.id)
      .select("*")
      .single();
    if (error) throw error;
    record = data as SiteAccessRecord;
  }
  return record;
}

export interface SiteBatchAccess {
  restricted: boolean;
  courseIds: string[];
  courseNames: Record<string, string>;
}

const UNRESTRICTED_BATCH_ACCESS: SiteBatchAccess = { restricted: false, courseIds: [], courseNames: {} };
const BATCH_CACHE_MS = 30_000;
const batchCache = new Map<string, { access: SiteBatchAccess; cachedAt: number }>();

export function invalidateBatchAccess(userId?: string): void {
  if (userId) batchCache.delete(userId);
  else batchCache.clear();
}

/**
 * Resolve the batches a user may access.
 * Zero granted rows means "all batches" — the default for every existing user.
 */
export async function getUserBatchAccess(userId: string): Promise<SiteBatchAccess> {
  const cached = batchCache.get(userId);
  if (cached && Date.now() - cached.cachedAt < BATCH_CACHE_MS) return cached.access;

  let access: SiteBatchAccess = UNRESTRICTED_BATCH_ACCESS;
  try {
    const { data, error } = await getSupabaseAdmin()
      .from("site_access_batches")
      .select("course_row_id,course_name")
      .eq("user_id", userId);
    if (error) throw error;
    const courseIds = [...new Set((data ?? []).map((row) => String(row.course_row_id ?? "").trim()).filter(Boolean))];
    const courseNames: Record<string, string> = {};
    for (const row of data ?? []) {
      const id = String(row.course_row_id ?? "").trim();
      if (id && row.course_name) courseNames[id] = String(row.course_name);
    }
    access = courseIds.length ? { restricted: true, courseIds, courseNames } : UNRESTRICTED_BATCH_ACCESS;
  } catch {
    // A missing table or transient read error must not lock everyone out.
    access = UNRESTRICTED_BATCH_ACCESS;
  }

  batchCache.set(userId, { access, cachedAt: Date.now() });
  return access;
}

export async function getBatchAccessForRequest(req: Request): Promise<SiteBatchAccess> {
  const identity = (req.res?.locals?.siteIdentity as SiteIdentity | undefined) ?? await getSiteIdentity(req);
  if (!identity) return UNRESTRICTED_BATCH_ACCESS;
  if (await getSiteAdminRole(identity)) return UNRESTRICTED_BATCH_ACCESS;
  return getUserBatchAccess(identity.id);
}

/** Replace a user's granted batches. An empty list means "all batches". */
export async function replaceUserBatches(
  userId: string,
  courseIds: string[],
  grantedBy: string,
  courseNames: Record<string, string> = {},
): Promise<void> {
  const admin = getSupabaseAdmin();
  const uniqueIds = [...new Set(courseIds.map((id) => String(id).trim()).filter(Boolean))];
  const { error: deleteError } = await admin.from("site_access_batches").delete().eq("user_id", userId);
  if (deleteError) throw deleteError;
  if (uniqueIds.length) {
    const { error: insertError } = await admin.from("site_access_batches").insert(
      uniqueIds.map((courseId) => ({
        user_id: userId,
        course_row_id: courseId,
        course_name: courseNames[courseId] ?? "",
        granted_by: grantedBy,
      })),
    );
    if (insertError) throw insertError;
  }
  invalidateBatchAccess(userId);
}

/** Rejects a request that targets a batch the signed-in user was not approved for. */
export async function requireBatchAccess(req: Request, res: Response, courseId: string | null | undefined): Promise<boolean> {
  if (!courseId) return true;
  const access = await getBatchAccessForRequest(req);
  if (!access.restricted || access.courseIds.includes(courseId)) return true;
  res.status(403).json({
    error: "You are not approved for this batch",
    code: "SITE_BATCH_NOT_APPROVED",
    courseId,
  });
  return false;
}

export async function requireApprovedSiteUser(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const identity = await getSiteIdentity(req);
    if (!identity) {
      res.status(401).json({ error: "Sign in with Google to access learning content", code: "SITE_LOGIN_REQUIRED" });
      return;
    }
    if (req.res) req.res.locals.siteIdentity = identity;
    const access = await effectiveAccessRecord(identity);
    if (access.status !== "approved") {
      res.status(403).json({
        error: access.status === "blocked" ? access.blocked_reason ?? "Your account is blocked" : "Learning access is not approved",
        code: access.status === "blocked" ? "SITE_ACCESS_BLOCKED" : `SITE_ACCESS_${access.status.toUpperCase()}`,
        status: access.status,
        reason: access.status === "denied" ? access.denial_reason : access.blocked_reason,
        blockedUntil: access.blocked_until,
      });
      return;
    }
    next();
  } catch (error) {
    res.status(503).json({ error: "Access status could not be checked", code: "SITE_ACCESS_UNAVAILABLE" });
  }
}

async function requireAdmin(req: Request, res: Response, minimumRole: "admin" | "super_admin" = "admin"): Promise<SiteIdentity | null> {
  try {
    const identity = await getSiteIdentity(req);
    const role = identity ? await getSiteAdminRole(identity) : null;
    if (!identity || !role || (minimumRole === "super_admin" && role !== "super_admin")) {
      res.status(403).json({ error: "Admin access is restricted" });
      return null;
    }
    return identity;
  } catch {
    res.status(503).json({ error: "Admin access could not be verified" });
    return null;
  }
}

type TelegramNoticeResult = "sent" | "recent" | "not_configured" | "failed";

async function notifyTelegramAdmins(identity: SiteIdentity, access: SiteAccessRecord): Promise<TelegramNoticeResult> {
  const botToken = process.env.TELEGRAM_BOT_TOKEN ?? process.env.BOT_TOKEN;
  const adminIds = [process.env.ADMIN_CHAT_ID, process.env.ADMIN_TELEGRAM_ID, process.env.TELEGRAM_ADMIN_ID]
    .flatMap((value) => (value ?? "").split(","))
    .map((value) => value.trim())
    .filter((value) => /^-?\d+$/.test(value));
  if (!botToken || adminIds.length === 0) return "not_configured";
  if (access.admin_notified_at && Date.now() - Date.parse(access.admin_notified_at) < 15 * 60 * 1000) return "recent";

  const admin = getSupabaseAdmin();
  const now = new Date().toISOString();
  const { data: claimed, error: claimError } = await admin.from("site_access")
    .update({ admin_notified_at: now })
    .eq("user_id", identity.id)
    .is("admin_notified_at", access.admin_notified_at)
    .select("user_id")
    .maybeSingle();
  if (claimError) throw claimError;
  if (!claimed) return "recent";

  const text = [
    "A student is waiting for TNC Nursing site access approval.",
    `Name: ${identity.name || access.display_name || "Student"}`,
    `Email: ${identity.email}`,
  ].join("\n");
  const delivery = await Promise.all(adminIds.map(async (chatId) => {
    try {
      const response = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: chatId, text }),
        signal: AbortSignal.timeout(8_000),
      });
      return response.ok;
    } catch {
      return false;
    }
  }));
  if (delivery.some(Boolean)) return "sent";
  await admin.from("site_access").update({ admin_notified_at: null }).eq("user_id", identity.id);
  return "failed";
}

router.get("/site-access/status", async (req: Request, res: Response): Promise<void> => {
  try {
    const identity = await getSiteIdentity(req);
    if (!identity) {
      res.status(401).json({ error: "Sign in with Google first" });
      return;
    }
    const access = await effectiveAccessRecord(identity);
    const adminRole = await getSiteAdminRole(identity);
    const batchAccess = adminRole ? UNRESTRICTED_BATCH_ACCESS : await getUserBatchAccess(identity.id);
    if (access.status === "pending" && !access.admin_notified_at && Date.now() - Date.parse(access.requested_at) < 5 * 60 * 1000) {
      try {
        await notifyTelegramAdmins(identity, access);
      } catch {
        // Keep access status available even if the optional Telegram notice fails.
      }
    }
    const banned = access.status === "blocked" || access.account_status === "banned";
    const membershipType = access.membership_type === "premium" ? "premium" : "free";
    const premiumActive =
      membershipType === "premium" &&
      (!access.premium_expires_at || Date.parse(access.premium_expires_at) > Date.now());
    let verificationExpiresAt: string | null = null;
    if (!banned && access.status === "approved" && !premiumActive && adminRole === null) {
      try {
        const { getActiveEntitlement } = await import("../lib/verification");
        const entitlement = await getActiveEntitlement(access.user_id);
        verificationExpiresAt = entitlement?.expires_at ?? null;
      } catch {
        verificationExpiresAt = null;
      }
    }
    res.json({
      userId: access.user_id,
      email: access.email,
      displayName: access.display_name,
      status: access.status,
      adminRole,
      requestedAt: access.requested_at,
      approvedUntil: access.approved_until,
      denialReason: access.denial_reason,
      blockedUntil: access.blocked_until,
      blockedReason: access.blocked_reason,
      batchAccess,
      isAdmin: adminRole !== null,
      banned,
      membershipType,
      premiumActive,
      premiumExpiresAt: access.premium_expires_at,
      accountStatus: access.account_status,
      hasValidVerification: Boolean(verificationExpiresAt),
      verificationExpiresAt,
    });
  } catch {
    res.status(503).json({ error: "Access request could not be created or loaded" });
  }
});

router.get("/admin/site-access/stats", async (req: Request, res: Response): Promise<void> => {
  if (!await requireAdmin(req, res)) return;
  try {
    const statuses = ["pending", "approved", "denied", "blocked"] as const;
    const [totalResult, ...statusResults] = await Promise.all([
      getSupabaseAdmin().from("site_access").select("user_id", { count: "exact", head: true }),
      ...statuses.map((status) => getSupabaseAdmin().from("site_access").select("user_id", { count: "exact", head: true }).eq("status", status)),
    ]);
    const failed = [totalResult, ...statusResults].find((result) => result.error);
    if (failed?.error) throw failed.error;
    res.json({
      total: totalResult.count ?? 0,
      pending: statusResults[0].count ?? 0,
      approved: statusResults[1].count ?? 0,
      denied: statusResults[2].count ?? 0,
      blocked: statusResults[3].count ?? 0,
    });
  } catch {
    res.status(500).json({ error: "Could not load site access statistics" });
  }
});

router.get("/admin/site-admins", async (req: Request, res: Response): Promise<void> => {
  if (!await requireAdmin(req, res, "super_admin")) return;
  try {
    const { data: admins, error } = await getSupabaseAdmin().from("site_admins")
      .select("user_id,granted_by,granted_at")
      .order("granted_at", { ascending: false });
    if (error) throw error;
    const userIds = (admins ?? []).map((admin) => admin.user_id);
    const { data: profiles, error: profilesError } = userIds.length
      ? await getSupabaseAdmin().from("site_access").select("user_id,email,display_name,avatar_url").in("user_id", userIds)
      : { data: [], error: null };
    if (profilesError) throw profilesError;
    const profileById = new Map((profiles ?? []).map((profile) => [profile.user_id, profile]));
    res.json({ admins: (admins ?? []).map((admin) => {
      const profile = profileById.get(admin.user_id);
      return {
        userId: admin.user_id,
        email: profile?.email ?? "",
        displayName: profile?.display_name ?? "",
        avatarUrl: profile?.avatar_url ?? null,
        grantedAt: admin.granted_at,
        grantedBy: admin.granted_by,
      };
    }) });
  } catch {
    res.status(500).json({ error: "Could not load admin accounts" });
  }
});

router.put("/admin/site-admins", async (req: Request, res: Response): Promise<void> => {
  const identity = await requireAdmin(req, res, "super_admin");
  if (!identity) return;
  const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
  const enabled = req.body?.enabled;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || typeof enabled !== "boolean") {
    res.status(400).json({ error: "Provide a valid email and enabled boolean" });
    return;
  }
  if (email === ADMIN_EMAIL) {
    res.status(400).json({ error: "The superadmin role cannot be changed" });
    return;
  }
  try {
    const admin = getSupabaseAdmin();
    const { data: target, error: targetError } = await admin.from("site_access")
      .select("user_id,email")
      .eq("email", email)
      .maybeSingle();
    if (targetError) throw targetError;
    if (!target) {
      res.status(404).json({ error: "No Google site account exists for that email" });
      return;
    }

    if (enabled) {
      const { error } = await admin.from("site_admins").upsert({
        user_id: target.user_id,
        role: "admin",
        granted_by: identity.id,
      });
      if (error) throw error;
    } else {
      const { error } = await admin.from("site_admins").delete().eq("user_id", target.user_id);
      if (error) throw error;
    }

    const { error: auditError } = await admin.from("site_admin_audit").insert({
      actor_user_id: identity.id,
      target_user_id: target.user_id,
      target_email: email,
      action: enabled ? "promote" : "remove",
    });
    if (auditError) throw auditError;
    res.json({ email, admin: enabled });
  } catch {
    res.status(500).json({ error: "Could not update admin role" });
  }
});

router.get("/admin/site-access", async (req: Request, res: Response): Promise<void> => {
  if (!await requireAdmin(req, res)) return;
  const status = typeof req.query.status === "string" ? req.query.status : "all";
  if (!["all", "pending", "approved", "denied", "blocked"].includes(status)) {
    res.status(400).json({ error: "Invalid access status" });
    return;
  }
  try {
    let query = getSupabaseAdmin().from("site_access").select("*").order("requested_at", { ascending: false });
    if (status !== "all") query = query.eq("status", status);
    query = query.limit(1000);
    const { data, error } = await query;
    if (error) throw error;
    const { data: siteAdmins, error: rolesError } = await getSupabaseAdmin().from("site_admins").select("user_id");
    if (rolesError) throw rolesError;
    const adminIds = new Set((siteAdmins ?? []).map((admin) => admin.user_id));
    const { data: batchRows, error: batchError } = await getSupabaseAdmin()
      .from("site_access_batches")
      .select("user_id,course_row_id,course_name");
    if (batchError) throw batchError;
    const batchesByUser = new Map<string, Array<{ courseId: string; courseName: string }>>();
    for (const batch of batchRows ?? []) {
      const list = batchesByUser.get(batch.user_id) ?? [];
      list.push({ courseId: String(batch.course_row_id), courseName: String(batch.course_name ?? "") });
      batchesByUser.set(batch.user_id, list);
    }
    res.json({ users: (data ?? []).map((user) => ({
      userId: user.user_id,
      email: user.email,
      displayName: user.display_name,
      avatarUrl: user.avatar_url,
      status: user.status,
      adminRole: user.email.toLowerCase() === ADMIN_EMAIL ? "super_admin" : adminIds.has(user.user_id) ? "admin" : null,
      requestedAt: user.requested_at,
      reviewedAt: user.reviewed_at,
      reviewedBy: user.reviewed_by,
      approvedUntil: user.approved_until,
      denialReason: user.denial_reason,
      blockedUntil: user.blocked_until,
      blockedReason: user.blocked_reason,
      statusBeforeBlock: user.status_before_block,
      membershipType: user.membership_type === "premium" ? "premium" : "free",
      premiumExpiresAt: user.premium_expires_at ?? null,
      accountStatus: user.account_status === "banned" ? "banned" : "active",
      banned: user.status === "blocked" || user.account_status === "banned",
      batches: batchesByUser.get(user.user_id) ?? [],
      allBatches: (batchesByUser.get(user.user_id) ?? []).length === 0,
    })) });
  } catch {
    res.status(500).json({ error: "Could not load site access requests" });
  }
});

router.get("/site-activity", async (req: Request, res: Response): Promise<void> => {
  try {
    const identity = await getSiteIdentity(req);
    if (!identity) {
      res.status(401).json({ error: "Sign in with Google to load saved activity" });
      return;
    }
    const { data, error } = await getSupabaseAdmin().from("site_user_activity")
      .select("watch_history,study_data,favorites,updated_at")
      .eq("user_id", identity.id)
      .maybeSingle();
    if (error) throw error;
    res.json(data ?? { watch_history: {}, study_data: {}, favorites: { courses: [], quizzes: [] }, updated_at: null });
  } catch {
    res.status(500).json({ error: "Could not load saved study activity" });
  }
});

router.post("/site-activity/sync", async (req: Request, res: Response): Promise<void> => {
  try {
    const identity = await getSiteIdentity(req);
    if (!identity) {
      res.status(401).json({ error: "Sign in with Google to save study activity" });
      return;
    }
    const { watchHistory, studyData, favorites } = req.body ?? {};
    const isObject = (value: unknown): value is Record<string, unknown> =>
      Boolean(value) && typeof value === "object" && !Array.isArray(value);
    if (!isObject(watchHistory) || !isObject(studyData) || !isObject(favorites)) {
      res.status(400).json({ error: "Activity snapshot must contain watchHistory, studyData, and favorites objects" });
      return;
    }
    if (JSON.stringify({ watchHistory, studyData, favorites }).length > 250_000) {
      res.status(413).json({ error: "Activity snapshot exceeds the allowed size" });
      return;
    }
    const { error } = await getSupabaseAdmin().rpc("sync_site_user_activity", {
      p_user_id: identity.id,
      p_watch_history: watchHistory,
      p_study_data: studyData,
      p_favorites: favorites,
    });
    if (error) throw error;
    res.json({ saved: true });
  } catch {
    res.status(500).json({ error: "Could not save study activity" });
  }
});

router.get("/admin/site-access/:userId/activity", async (req: Request, res: Response): Promise<void> => {
  if (!await requireAdmin(req, res, "super_admin")) return;
  try {
    const { data, error } = await getSupabaseAdmin().from("site_user_activity")
      .select("watch_history,study_data,favorites,updated_at")
      .eq("user_id", req.params.userId)
      .maybeSingle();
    if (error) throw error;
    res.json(data ?? { watch_history: {}, study_data: {}, favorites: {}, updated_at: null });
  } catch {
    res.status(500).json({ error: "Could not load user study activity" });
  }
});

router.post("/site-access/notify-admin", async (req: Request, res: Response): Promise<void> => {
  try {
    const identity = await getSiteIdentity(req);
    if (!identity) {
      res.status(401).json({ error: "Sign in with Google first" });
      return;
    }
    const access = await effectiveAccessRecord(identity);
    if (access.status !== "pending") {
      res.status(409).json({ error: "Only pending requests can notify the administrator" });
      return;
    }

    const result = await notifyTelegramAdmins(identity, access);
    if (result === "not_configured") {
      res.status(503).json({ error: "Telegram admin notifications are not configured" });
      return;
    }
    if (result === "recent") {
      res.status(429).json({ error: "The administrator was notified recently. Please wait before notifying again." });
      return;
    }
    if (result === "failed") {
      res.status(502).json({ error: "The Telegram notification could not be delivered" });
      return;
    }
    res.json({ notified: true });
  } catch {
    res.status(500).json({ error: "Could not notify the administrator" });
  }
});

router.post("/admin/site-access/:userId/decision", async (req: Request, res: Response): Promise<void> => {
  const identity = await requireAdmin(req, res);
  if (!identity) return;
  const status = req.body?.status;
  const reason = typeof req.body?.reason === "string" ? req.body.reason.trim().slice(0, 1000) : "";
  const requestedDuration = req.body?.durationHours;
  const durationHours = requestedDuration === null
    ? null
    : requestedDuration === undefined
      ? 720
      : Number(requestedDuration);
  if (status !== "approved" && status !== "denied" && status !== "pending") {
    res.status(400).json({ error: "Decision must be approved, denied, or pending" });
    return;
  }
  if (status === "approved" && durationHours !== null && (!Number.isInteger(durationHours) || durationHours < 1 || durationHours > 8760)) {
    res.status(400).json({ error: "Approval duration must be from 1 to 8760 hours, or null for permanent access" });
    return;
  }
  try {
    const approvedUntil = status === "approved" && durationHours !== null
      ? new Date(Date.now() + durationHours * 60 * 60 * 1000).toISOString()
      : null;
    const { data, error } = await getSupabaseAdmin().from("site_access")
      .update({
        status,
        approved_until: approvedUntil,
        reviewed_at: new Date().toISOString(),
        reviewed_by: identity.email,
        denial_reason: status === "denied" ? reason || null : null,
        blocked_until: null,
        blocked_reason: null,
      })
      .eq("user_id", req.params.userId)
      .select("*")
      .single();
    if (error) throw error;

    const requestedCourseIds = Array.isArray(req.body?.courseIds)
      ? req.body.courseIds.filter((id: unknown): id is string => typeof id === "string")
      : [];
    if (status === "approved") {
      const catalog = await listCourseCatalog();
      const names = Object.fromEntries(catalog.map((course) => [course.rowId, course.name]));
      await replaceUserBatches(data.user_id, requestedCourseIds, identity.email, names);
    } else {
      await replaceUserBatches(data.user_id, [], identity.email);
    }

    const email = await sendAccessDecisionEmail({
      email: data.email,
      displayName: data.display_name,
      decision: status === "pending" ? "unapproved" : status,
      reason: status === "denied" || status === "pending" ? reason || null : null,
      approvedUntil,
    });
    res.json({ user: data, emailSent: email.sent, emailReason: email.sent ? null : email.reason });
  } catch {
    res.status(500).json({ error: "Could not update the access request" });
  }
});

router.get("/admin/batches", async (req: Request, res: Response): Promise<void> => {
  if (!await requireAdmin(req, res)) return;
  try {
    const catalog = await listCourseCatalog();
    res.json({ batches: catalog });
  } catch {
    res.status(500).json({ error: "Could not load batches" });
  }
});

router.get("/admin/site-access/:userId/batches", async (req: Request, res: Response): Promise<void> => {
  if (!await requireAdmin(req, res)) return;
  try {
    const access = await getUserBatchAccess(String(req.params.userId));
    res.json({ restricted: access.restricted, courseIds: access.courseIds, courseNames: access.courseNames });
  } catch {
    res.status(500).json({ error: "Could not load batch access" });
  }
});

router.put("/admin/site-access/:userId/batches", async (req: Request, res: Response): Promise<void> => {
  const identity = await requireAdmin(req, res);
  if (!identity) return;
  const courseIds = Array.isArray(req.body?.courseIds)
    ? req.body.courseIds.filter((id: unknown): id is string => typeof id === "string")
    : null;
  if (!courseIds) {
    res.status(400).json({ error: "courseIds must be an array of batch IDs" });
    return;
  }
  try {
    const catalog = await listCourseCatalog();
    const names = Object.fromEntries(catalog.map((course) => [course.rowId, course.name]));
    await replaceUserBatches(String(req.params.userId), courseIds, identity.email, names);
    const access = await getUserBatchAccess(String(req.params.userId));
    res.json({ restricted: access.restricted, courseIds: access.courseIds, courseNames: access.courseNames });
  } catch {
    res.status(500).json({ error: "Could not update batch access" });
  }
});

router.post("/admin/site-access/:userId/block", async (req: Request, res: Response): Promise<void> => {
  const identity = await requireAdmin(req, res);
  if (!identity) return;
  const reason = typeof req.body?.reason === "string" ? req.body.reason.trim().slice(0, 1000) : "";
  const durationHours = req.body?.durationHours;
  if (!reason || (durationHours !== null && (!Number.isInteger(durationHours) || durationHours < 1 || durationHours > 8760))) {
    res.status(400).json({ error: "Provide a reason and a valid duration in hours, or null for a permanent block" });
    return;
  }
  try {
    const admin = getSupabaseAdmin();
    const { data: current, error: readError } = await admin.from("site_access")
      .select("status,status_before_block,email")
      .eq("user_id", req.params.userId)
      .single();
    if (readError) throw readError;
    if (current.email?.toLowerCase() === ADMIN_EMAIL) {
      res.status(400).json({ error: "The site administrator cannot be blocked here" });
      return;
    }
    const blockedUntil = durationHours === null ? null : new Date(Date.now() + durationHours * 60 * 60 * 1000).toISOString();
    const { data, error } = await admin.from("site_access")
      .update({
        status: "blocked",
        status_before_block: current.status === "blocked" ? current.status_before_block : current.status,
        blocked_until: blockedUntil,
        blocked_reason: reason,
        account_status: "banned",
      })
      .eq("user_id", req.params.userId)
      .select("*")
      .single();
    if (error) throw error;
    await admin.from("user_bans").insert({
      user_id: req.params.userId,
      reason,
      banned_by: identity.email,
    });
    const email = await sendAccessDecisionEmail({
      email: data.email,
      displayName: data.display_name,
      decision: "blocked",
      reason: data.blocked_reason,
      blockedUntil,
    });
    res.json({ user: data, emailSent: email.sent, emailReason: email.sent ? null : email.reason });
  } catch {
    res.status(500).json({ error: "Could not block this user" });
  }
});

router.post("/admin/site-access/:userId/unblock", async (req: Request, res: Response): Promise<void> => {
  if (!await requireAdmin(req, res)) return;
  try {
    const admin = getSupabaseAdmin();
    const { data: current, error: readError } = await admin.from("site_access")
      .select("status,status_before_block,blocked_reason,email,display_name")
      .eq("user_id", req.params.userId)
      .single();
    if (readError) throw readError;
    if (current.status !== "blocked") {
      res.status(400).json({ error: "This user is not blocked" });
      return;
    }
    const { data, error } = await admin.from("site_access")
      .update({ status: current.status_before_block, blocked_until: null, blocked_reason: null, account_status: "active" })
      .eq("user_id", req.params.userId)
      .select("*")
      .single();
    if (error) throw error;
    await admin.from("user_bans")
      .update({ unbanned_at: new Date().toISOString() })
      .eq("user_id", req.params.userId)
      .is("unbanned_at", null);
    const email = await sendAccessDecisionEmail({
      email: data.email,
      displayName: data.display_name,
      decision: "unblocked",
      reason: current.blocked_reason,
      restoredStatus: data.status,
    });
    res.json({ user: data, emailSent: email.sent, emailReason: email.sent ? null : email.reason });
  } catch {
    res.status(500).json({ error: "Could not unblock this user" });
  }
});

export default router;