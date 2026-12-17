import type { Request, Response, NextFunction } from "express";
import {
  getSiteIdentity,
  getSiteAdminRole,
  effectiveAccessRecord,
  type SiteIdentity,
  type SiteAdminRole,
} from "../routes/site-access";
import { getActiveEntitlement } from "./verification";

/**
 * Centralized authorization for all protected content.
 *
 * Access priority (enforced here, never trusted from the client):
 *   1. Banned            -> deny
 *   2. Pending approval  -> deny protected content
 *   3. Rejected approval -> deny protected content
 *   4. Approved + Premium          -> allow
 *   5. Approved + Free + valid verification -> allow
 *   6. Approved + Free + no/expired verification -> require verification
 *
 * Premium never bypasses approval or a ban. Verification never bypasses
 * approval. Site administrators bypass all checks.
 */

export type ApprovalStatus = "pending" | "approved" | "rejected";

export interface AccessState {
  identity: SiteIdentity | null;
  adminRole: SiteAdminRole;
  isAdmin: boolean;
  banned: boolean;
  approvalStatus: ApprovalStatus;
  membershipType: "free" | "premium";
  premiumActive: boolean;
  premiumExpiresAt: string | null;
  hasValidVerification: boolean;
  verificationExpiresAt: string | null;
  allowed: boolean;
  reason:
    | "ok"
    | "not_authenticated"
    | "banned"
    | "pending"
    | "rejected"
    | "verification_required";
}

export async function resolveAccessState(req: Request): Promise<AccessState> {
  const identity = await getSiteIdentity(req);
  if (!identity) {
    return {
      identity: null,
      adminRole: null,
      isAdmin: false,
      banned: false,
      approvalStatus: "pending",
      membershipType: "free",
      premiumActive: false,
      premiumExpiresAt: null,
      hasValidVerification: false,
      verificationExpiresAt: null,
      allowed: false,
      reason: "not_authenticated",
    };
  }

  const adminRole = await getSiteAdminRole(identity);
  const isAdmin = adminRole !== null;

  const record = await effectiveAccessRecord(identity);

  // A ban is independent of approval: it can come from the legacy `blocked`
  // status or the new `account_status` column.
  const banned = record.status === "blocked" || record.account_status === "banned";

  const approvalStatus: ApprovalStatus =
    record.status === "approved" ? "approved" : record.status === "denied" ? "rejected" : "pending";

  const membershipType = record.membership_type === "premium" ? "premium" : "free";
  const premiumExpiresAt = record.premium_expires_at ?? null;
  const premiumActive =
    membershipType === "premium" && (!premiumExpiresAt || Date.parse(premiumExpiresAt) > Date.now());

  const base: AccessState = {
    identity,
    adminRole,
    isAdmin,
    banned,
    approvalStatus,
    membershipType,
    premiumActive,
    premiumExpiresAt,
    hasValidVerification: false,
    verificationExpiresAt: null,
    allowed: false,
    reason: "pending",
  };

  // 1. Ban always wins.
  if (banned) return { ...base, reason: "banned" };

  // 2/3. Approval must precede membership and verification.
  if (approvalStatus !== "approved") {
    return { ...base, reason: approvalStatus === "rejected" ? "rejected" : "pending" };
  }

  // 4. Premium members get direct access (no verification).
  if (premiumActive) {
    return { ...base, allowed: true, reason: "ok" };
  }

  // 5/6. Free members need a valid verification entitlement.
  const entitlement = await getActiveEntitlement(identity.id);
  if (entitlement) {
    return {
      ...base,
      hasValidVerification: true,
      verificationExpiresAt: entitlement.expires_at,
      allowed: true,
      reason: "ok",
    };
  }

  return { ...base, reason: "verification_required" };
}

/**
 * Express middleware enforcing full content access. Replaces the old
 * approval-only check on protected content routes.
 */
export async function requireContentAccess(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const state = await resolveAccessState(req);

    if (!state.identity) {
      res.status(401).json({
        error: "Sign in with Google to access learning content",
        code: "SITE_LOGIN_REQUIRED",
      });
      return;
    }

    if (req.res) req.res.locals.siteIdentity = state.identity;

    if (state.isAdmin) {
      next();
      return;
    }

    if (state.banned) {
      res.status(403).json({
        error: "Your account is restricted",
        code: "SITE_ACCESS_BLOCKED",
        status: "blocked",
      });
      return;
    }

    if (state.approvalStatus === "pending") {
      res.status(403).json({
        error: "Learning access is not approved",
        code: "SITE_ACCESS_PENDING",
        status: "pending",
      });
      return;
    }

    if (state.approvalStatus === "rejected") {
      res.status(403).json({
        error: "Learning access was denied",
        code: "SITE_ACCESS_DENIED",
        status: "denied",
      });
      return;
    }

    if (!state.allowed) {
      res.status(403).json({
        error: "Free access requires verification",
        code: "SITE_VERIFICATION_REQUIRED",
        status: "approved",
        membership: state.membershipType,
      });
      return;
    }

    next();
  } catch {
    res.status(503).json({ error: "Access status could not be checked", code: "SITE_ACCESS_UNAVAILABLE" });
  }
}