import { Router } from "express";
import { z } from "zod";
import { requireAuth } from "../middleware/auth";
import { HttpError } from "../middleware/error";
import { Match } from "../models/match";
import { PushSubscription } from "../models/pushSubscription";
import { pushConfigured, pushPublicKey } from "../services/push";

export const pushRouter = Router();

/**
 * Web Push (bonus).
 *
 * Every route except the public key requires an account: there is nowhere to
 * deliver a notification for an anonymous visitor. The public key is the one
 * exception - it is public by definition (RFC 8291) and needed before the
 * browser will even ask for permission.
 */

/** Push is unavailable until VAPID keys are configured - never a 500. */
function requirePush(): void {
  if (!pushConfigured()) {
    throw new HttpError(
      503,
      "push_unconfigured",
      "Web push is not configured - set VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY."
    );
  }
}

// A push endpoint is an https URL owned by the browser's push service.
// `http://localhost` is accepted so a local secure-context test can run.
const endpointSchema = z
  .string()
  .trim()
  .min(1)
  .max(2048)
  .refine(
    (v) => /^https:\/\/.+/.test(v) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//.test(v),
    "Endpoint must be an https URL."
  );

const subscribeSchema = z.object({
  endpoint: endpointSchema,
  keys: z.object({
    p256dh: z.string().trim().min(1).max(512),
    auth: z.string().trim().min(1).max(512),
  }),
});

const unsubscribeSchema = z.object({
  endpoint: endpointSchema,
});

/**
 * GET /api/matches/:id/push/public-key -> { publicKey }
 * 503 push_unconfigured when no VAPID keys are set.
 */
pushRouter.get("/matches/:id/push/public-key", async (req, res, next) => {
  try {
    const matchId = String(req.params.id);
    const match = await Match.exists({ _id: matchId });
    if (!match) throw new HttpError(404, "not_found", "Match not found");
    requirePush();
    res.json({ publicKey: pushPublicKey() });
  } catch (e) {
    next(e);
  }
});

/** POST /api/matches/:id/push/subscribe -> 201 { ok: true } (idempotent) */
pushRouter.post("/matches/:id/push/subscribe", requireAuth, async (req, res, next) => {
  try {
    const matchId = String(req.params.id);
    const match = await Match.exists({ _id: matchId });
    if (!match) throw new HttpError(404, "not_found", "Match not found");
    requirePush();

    const { endpoint, keys } = subscribeSchema.parse(req.body);

    // Upsert on (matchId, endpoint): re-subscribing from the same browser is
    // a refresh of the keys, not a second row.
    await PushSubscription.updateOne(
      { matchId, endpoint },
      { $set: { userId: String(req.user!.id), keys } },
      { upsert: true }
    );

    res.status(201).json({ ok: true });
  } catch (e) {
    next(e);
  }
});

/** POST /api/matches/:id/push/unsubscribe -> 200 { ok: true } (idempotent) */
pushRouter.post("/matches/:id/push/unsubscribe", requireAuth, async (req, res, next) => {
  try {
    const matchId = String(req.params.id);
    const { endpoint } = unsubscribeSchema.parse(req.body);
    // Only the owner may remove their own subscription.
    await PushSubscription.deleteOne({
      matchId,
      endpoint,
      userId: String(req.user!.id),
    });
    res.json({ ok: true });
  } catch (e) {
    next(e);
  }
});
