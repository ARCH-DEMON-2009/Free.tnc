import { Router, type Request, type Response } from "express";
import { resolveAccessState } from "../lib/access-control";
import {
  listActiveTiers,
  startVerification,
  completeStep,
  finalizeSession,
  getSession,
  getPendingStepUrl,
} from "../lib/verification";
import { logger } from "../lib/logger";

const router = Router();

/** Public tier list for the verification page. Requires a signed-in user. */
router.get("/verification/tiers", async (_req: Request, res: Response): Promise<void> => {
  try {
    const tiers = await listActiveTiers();
    res.json({
      tiers: tiers.map((tier) => ({
        id: tier.id,
        name: tier.name,
        description: tier.description,
        durationHours: tier.duration_hours,
        steps: tier.shortening_steps,
        isDefault: tier.is_default,
      })),
    });
  } catch {
    res.status(500).json({ error: "Could not load verification tiers" });
  }
});

/** Start a verification session for an approved Free member. */
router.post("/verification/start", async (req: Request, res: Response): Promise<void> => {
  try {
    const state = await resolveAccessState(req);
    if (!state.identity) {
      res.status(401).json({ error: "Sign in with Google first", code: "SITE_LOGIN_REQUIRED" });
      return;
    }
    if (state.banned) {
      res.status(403).json({ error: "Your account is restricted", code: "SITE_ACCESS_BLOCKED" });
      return;
    }
    if (state.approvalStatus !== "approved") {
      res.status(403).json({ error: "Approval is required before verification", code: "SITE_ACCESS_NOT_APPROVED" });
      return;
    }
    if (state.premiumActive) {
      res.status(400).json({ error: "Premium members do not need verification", code: "PREMIUM_NO_VERIFICATION" });
      return;
    }

    const tierId = typeof req.body?.tierId === "string" ? req.body.tierId : null;
    if (!tierId) {
      res.status(400).json({ error: "A tierId is required" });
      return;
    }

    const result = await startVerification(state.identity.id, tierId);
    res.json({
      sessionId: result.session.id,
      tier: {
        id: result.tier.id,
        name: result.tier.name,
        durationHours: result.tier.duration_hours,
      },
      stepNumber: result.stepNumber,
      totalSteps: result.totalSteps,
      shortenedUrl: result.shortenedUrl,
      // Never expose the raw destination URL (it embeds the single-use step
      // token) while VPLINK is working. Only hand it out as a fallback when
      // shortening failed, so the token cannot be lifted from the response to
      // complete a step without going through the shortened link.
      destinationUrl: result.shortenedUrl ? null : result.destinationUrl,
      vplinkConfigured: Boolean(result.shortenedUrl),
      vplinkError: result.vplinkError,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (message === "TIER_NOT_FOUND") {
      res.status(404).json({ error: "Verification tier not found", code: "TIER_NOT_FOUND" });
      return;
    }
    logger.error({ err: message }, "Verification start failed");
    res.status(500).json({ error: "Could not start verification" });
  }
});

/** Current session state for the verification page. */
router.get("/verification/session/:id", async (req: Request<{ id: string }>, res: Response): Promise<void> => {
  try {
    const state = await resolveAccessState(req);
    if (!state.identity) {
      res.status(401).json({ error: "Sign in with Google first", code: "SITE_LOGIN_REQUIRED" });
      return;
    }

    const session = await getSession(req.params.id);
    if (!session || session.user_id !== state.identity.id) {
      res.status(404).json({ error: "Verification session not found" });
      return;
    }

    const pendingUrl =
      session.status === "in_progress"
        ? await getPendingStepUrl(session.id, session.current_step)
        : null;

    res.json({
      sessionId: session.id,
      status: session.status,
      currentStep: session.current_step,
      completedSteps: session.completed_steps,
      requiredSteps: session.required_steps,
      expiresAt: session.expires_at,
      completedAt: session.completed_at,
      pendingStepUrl: pendingUrl,
    });
  } catch {
    res.status(500).json({ error: "Could not load verification session" });
  }
});

/**
 * Step validation endpoint. This is the destination the VPLINK short link
 * redirects to. It is reached by the browser without an Authorization header,
 * so the single-use step token is the only proof. On success it redirects the
 * user back to the frontend verification page.
 */
router.get("/verification/step/:token", async (req: Request<{ token: string }>, res: Response): Promise<void> => {
  const token = req.params.token;
  try {
    const result = await completeStep(token);
    const base = process.env.PUBLIC_BASE_URL ?? process.env.PUBLIC_APP_URL ?? process.env.RENDER_URL ?? "";
    const frontendBase = base.replace(/\/+$/, "");

    if (!result.ok) {
      const code = result.error ?? "INVALID_TOKEN";
      res.redirect(302, `${frontendBase}/verify?error=${encodeURIComponent(code)}`);
      return;
    }

    if (result.completed && result.session) {
      res.redirect(302, `${frontendBase}/verify?session=${result.session.id}&done=1`);
      return;
    }

    if (result.session) {
      res.redirect(302, `${frontendBase}/verify?session=${result.session.id}&step=${result.session.completed_steps}`);
    } else {
      res.redirect(302, `${frontendBase}/verify?error=UNKNOWN`);
    }
  } catch {
    const base = process.env.PUBLIC_BASE_URL ?? process.env.PUBLIC_APP_URL ?? process.env.RENDER_URL ?? "";
    res.redirect(302, `${base.replace(/\/+$/, "")}/verify?error=INTERNAL`);
  }
});

/** Explicitly redeem a completed session (idempotent). */
router.post("/verification/finalize", async (req: Request, res: Response): Promise<void> => {
  try {
    const state = await resolveAccessState(req);
    if (!state.identity) {
      res.status(401).json({ error: "Sign in with Google first", code: "SITE_LOGIN_REQUIRED" });
      return;
    }
    if (state.banned) {
      res.status(403).json({ error: "Your account is restricted", code: "SITE_ACCESS_BLOCKED" });
      return;
    }

    const sessionId = typeof req.body?.sessionId === "string" ? req.body.sessionId : null;
    if (!sessionId) {
      res.status(400).json({ error: "A sessionId is required" });
      return;
    }

    const result = await finalizeSession(state.identity.id, sessionId);
    if (!result.ok) {
      const status = result.error === "SESSION_INCOMPLETE" ? 409 : 400;
      res.status(status).json({ error: "Verification could not be completed", code: result.error });
      return;
    }

    res.json({ verified: true, expiresAt: result.expiresAt });
  } catch {
    res.status(500).json({ error: "Could not finalize verification" });
  }
});

export default router;