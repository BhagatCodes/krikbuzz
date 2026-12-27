import webpush from "web-push";
import { Types } from "mongoose";
import { bus, BallEvent } from "../bus";
import { PushSubscription } from "../models/pushSubscription";
import { Match } from "../models/match";
import { MatchState } from "../models/matchState";

/**
 * Web Push (bonus).
 *
 * Two hard rules carry over from commentary (M6):
 *  1. NEVER block the ball feed. The bus handler below returns synchronously
 *     and does all its work in a detached promise; failures are logged, not
 *     thrown, because a broken push service must not cost us a delivery.
 *  2. Every number in the notification comes from the database - the payload
 *     is assembled server-side from Match/MatchState, never from client input.
 *
 * VAPID credentials are read lazily so a deployment without keys reports
 * "unconfigured" (503 + a disabled UI toggle) instead of crashing, and so
 * tests can turn push on and off without reloading the config module.
 */

export interface PushPayload {
  title: string;
  body: string;
  /** Deep link back into the app; the SW turns this into a notification URL. */
  url: string;
  /** OS-level coalescing key: a newer notification replaces an older one. */
  tag: string;
}

export interface PushTarget {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

/** Overridable in tests so no real push service is ever contacted. */
export type PushSender = (target: PushTarget, payload: PushPayload) => Promise<void>;

const DEFAULT_SUBJECT = "mailto:admin@krikbuzz.local";

function vapid(): { publicKey: string; privateKey: string; subject: string } | null {
  const publicKey = process.env.VAPID_PUBLIC_KEY?.trim();
  const privateKey = process.env.VAPID_PRIVATE_KEY?.trim();
  if (!publicKey || !privateKey) return null;
  return { publicKey, privateKey, subject: process.env.VAPID_SUBJECT?.trim() || DEFAULT_SUBJECT };
}

/** True when both VAPID keys are present - gates the endpoint and the UI. */
export function pushConfigured(): boolean {
  return vapid() !== null;
}

/** The public half, safe to hand to the browser. */
export function pushPublicKey(): string | null {
  return vapid()?.publicKey ?? null;
}

async function defaultSender(target: PushTarget, payload: PushPayload): Promise<void> {
  const v = vapid();
  if (!v) throw new Error("VAPID keys are not configured");
  webpush.setVapidDetails(v.subject, v.publicKey, v.privateKey);
  await webpush.sendNotification(
    { endpoint: target.endpoint, keys: target.keys },
    JSON.stringify(payload),
    { TTL: 120, urgency: "normal" }
  );
}

let sender: PushSender = defaultSender;

/** Test hook: inject a fake transport (pass null to restore the real one). */
export function setPushSender(fn: PushSender | null): void {
  sender = fn ?? defaultSender;
}

/** Test hook: reset the module-level registration guard. */
export function resetPushRegistration(): void {
  registered = false;
}

/* ------------------------------------------------------------------ */
/* Fan-out                                                             */
/* ------------------------------------------------------------------ */

/** Bounded so a thousand subscribers cannot open a thousand sockets at once. */
const CONCURRENCY = 5;

/**
 * Deliver `payload` to every subscriber of `matchId`.
 * Resolves with the number of successful deliveries; never throws.
 */
export async function notifyMatch(matchId: string, payload: PushPayload): Promise<number> {
  if (!pushConfigured()) return 0;

  let subs: Array<{ _id: unknown; endpoint: string; keys: { p256dh: string; auth: string } }>;
  try {
    subs = await PushSubscription.find({ matchId }).lean();
  } catch (err) {
    console.error("[push] could not read subscriptions:", err);
    return 0;
  }
  if (subs.length === 0) return 0;

  let sent = 0;
  for (let i = 0; i < subs.length; i += CONCURRENCY) {
    const batch = subs.slice(i, i + CONCURRENCY);
    const results = await Promise.allSettled(
      batch.map(async (sub) => {
        await sender({ endpoint: sub.endpoint, keys: sub.keys }, payload);
        sent += 1;
      })
    );
    // Prune subscriptions the push service has retired (404/410). Anything
    // else is transient: keep the row and retry on the next event.
    await Promise.all(
      results.map((r, j) => {
        if (r.status === "fulfilled") return Promise.resolve();
        const status = (r.reason as { statusCode?: number } | undefined)?.statusCode;
        if (status === 404 || status === 410) {
          return PushSubscription.deleteOne({ _id: batch[j]._id as Types.ObjectId }).exec().catch(() => undefined);
        }
        console.error("[push] delivery failed:", r.reason);
        return Promise.resolve();
      })
    );
  }
  return sent;
}

/* ------------------------------------------------------------------ */
/* Event -> payload                                                    */
/* ------------------------------------------------------------------ */

/**
 * Build the notification for a delivery, or null when it is not worth
 * interrupting anyone (a normal run-scoring ball).
 *
 * Numbers are read from MatchState, which `step()` persists BEFORE emitting,
 * so the score shown is the score after this ball.
 */
export async function buildPayload(e: BallEvent): Promise<PushPayload | null> {
  const isWicket = Boolean(e.ball.wicket);
  if (!isWicket && !e.overCompleted) return null;

  try {
    const [match, state] = await Promise.all([
      Match.findById(e.matchId).lean(),
      MatchState.findById(e.matchId).lean(),
    ]);
    if (!match) return null;

    const s = state as unknown as { runs?: number; wickets?: number } | null;
    const score = `${s?.runs ?? 0}/${s?.wickets ?? 0}`;
    const url = `/?match=${encodeURIComponent(e.matchId)}`;

    if (isWicket) {
      const w = e.ball.wicket!;
      return {
        title: "WICKET!",
        body: `${w.player} ${w.how}${w.fielder ? `, ${w.fielder}` : ""} - ${match.teamA} ${score}`,
        url,
        tag: `wicket:${e.ball.seq}`,
      };
    }

    return {
      title: `Over ${e.completedOver + 1} complete`,
      body: `${e.completedOverRuns} runs - ${match.teamA} ${score}`,
      url,
      tag: `over:${e.matchId}:${e.completedOver}`,
    };
  } catch (err) {
    console.error("[push] could not build payload:", err);
    return null;
  }
}

/**
 * Awaitable version used by tests. Returns the number of deliveries attempted.
 */
export async function handleBallForPush(e: BallEvent): Promise<number> {
  if (!pushConfigured()) return 0;
  const payload = await buildPayload(e);
  if (!payload) return 0;
  return notifyMatch(e.matchId, payload);
}

let registered = false;

/**
 * Subscribe to the ball bus. MUST return synchronously - the emitter runs
 * handlers inline, on the same event as the fan-out (same contract as
 * registerCommentary).
 */
export function registerPushNotifications(): void {
  if (registered) return;
  registered = true;
  bus.onBall((e: BallEvent) => {
    void handleBallForPush(e).catch((err) => console.error("[push] handler error:", err));
  });
}
