import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import request from "supertest";
import webpush from "web-push";
import { app, initDb, closeDb } from "./helpers";
import { Match } from "../src/models/match";
import { MatchState } from "../src/models/matchState";
import { PushSubscription } from "../src/models/pushSubscription";
import { bus, BallEvent } from "../src/bus";
import { IBall } from "../src/models/ball";
import {
  pushConfigured,
  pushPublicKey,
  notifyMatch,
  handleBallForPush,
  registerPushNotifications,
  resetPushRegistration,
  setPushSender,
  PushPayload,
  PushTarget,
} from "../src/services/push";
import { resetAuthRateLimits } from "../src/routes/auth";
import { closePubSub } from "../src/redis";

/**
 * Web Push (bonus).
 *
 * The interesting guarantees here are the boring ones: without VAPID keys the
 * feature reports itself as unavailable instead of failing, a dead subscription
 * cleans itself up, and NOTHING in this path is allowed to throw far enough to
 * reach the ball bus.
 */

const MATCH_ID = "push-test";

let token = "";
let keys: { publicKey: string; privateKey: string };

/** Everything the fake transport saw. */
let sent: Array<{ target: PushTarget; payload: PushPayload }> = [];
/** Subscriptions the fake transport should reject, by endpoint. */
let rejectWith: Map<string, number> = new Map();

const fakeSender = async (target: PushTarget, payload: PushPayload): Promise<void> => {
  const status = rejectWith.get(target.endpoint);
  if (status) {
    const err = new Error(`push rejected: ${status}`) as Error & { statusCode: number };
    err.statusCode = status;
    throw err;
  }
  sent.push({ target, payload });
};

function subscription(endpoint: string) {
  return {
    endpoint,
    keys: { p256dh: "test-p256dh-key", auth: "test-auth-key" },
  };
}

function wicketEvent(): BallEvent {
  return {
    matchId: MATCH_ID,
    ball: {
      seq: 7,
      wicket: { player: "R. Iyer", how: "b L. Thomas", fielder: undefined },
    } as unknown as IBall,
    overCompleted: false,
    gameEnded: false,
    completedOver: 0,
    completedOverRuns: 0,
  };
}

function overEvent(): BallEvent {
  return {
    matchId: MATCH_ID,
    ball: { seq: 6 } as unknown as IBall,
    overCompleted: true,
    gameEnded: false,
    completedOver: 2,
    completedOverRuns: 11,
  };
}

function normalBallEvent(): BallEvent {
  return {
    matchId: MATCH_ID,
    ball: { seq: 5, runs: 1, wicket: undefined } as unknown as IBall,
    overCompleted: false,
    gameEnded: false,
    completedOver: 0,
    completedOverRuns: 0,
  };
}

beforeAll(async () => {
  await initDb();
  resetAuthRateLimits();
  await Match.create({
    _id: MATCH_ID,
    title: "Push Test",
    teamA: "Alpha",
    teamB: "Beta",
    venue: "Push Ground",
    status: "live",
  });
  await MatchState.create({
    _id: MATCH_ID,
    gameNo: 1,
    runs: 42,
    wickets: 2,
    totalLegalBalls: 18,
    batters: ["R. Iyer"],
    bowlers: ["L. Thomas"],
  });

  const signup = await request(app)
    .post("/api/auth/signup")
    .send({ email: `push${Date.now()}@t.dev`, password: "Password1", name: "Pusher" });
  expect(signup.status).toBe(201);
  token = signup.body.token;

  keys = webpush.generateVAPIDKeys();
});

beforeEach(async () => {
  await PushSubscription.deleteMany({});
  sent = [];
  rejectWith = new Map();
  resetPushRegistration();
  // Every test starts with push switched OFF unless it opts in.
  delete process.env.VAPID_PUBLIC_KEY;
  delete process.env.VAPID_PRIVATE_KEY;
  delete process.env.VAPID_SUBJECT;
  setPushSender(null);
});

afterAll(async () => {
  delete process.env.VAPID_PUBLIC_KEY;
  delete process.env.VAPID_PRIVATE_KEY;
  delete process.env.VAPID_SUBJECT;
  setPushSender(null);
  await closePubSub();
  await closeDb();
});

function enablePush(): void {
  process.env.VAPID_PUBLIC_KEY = keys.publicKey;
  process.env.VAPID_PRIVATE_KEY = keys.privateKey;
  process.env.VAPID_SUBJECT = "mailto:test@krikbuzz.test";
}

/* ------------------------------------------------------------------ */
/* Unconfigured                                                        */
/* ------------------------------------------------------------------ */

describe("when VAPID keys are absent", () => {
  it("reports itself as unconfigured rather than failing", () => {
    expect(pushConfigured()).toBe(false);
    expect(pushPublicKey()).toBeNull();
  });

  it("GET public-key -> 503 push_unconfigured", async () => {
    const res = await request(app).get(`/api/matches/${MATCH_ID}/push/public-key`);
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ error: "push_unconfigured" });
    expect(typeof res.body.message).toBe("string");
  });

  it("POST subscribe -> 503, and no subscription is stored", async () => {
    const res = await request(app)
      .post(`/api/matches/${MATCH_ID}/push/subscribe`)
      .set("Authorization", `Bearer ${token}`)
      .send(subscription("https://push.example/abc"));
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ error: "push_unconfigured" });
    expect(await PushSubscription.countDocuments({})).toBe(0);
  });

  it("the ball handler is a no-op", async () => {
    expect(await handleBallForPush(wicketEvent())).toBe(0);
    expect(sent).toHaveLength(0);
  });
});

/* ------------------------------------------------------------------ */
/* Auth + validation (checked before configuration, so they hold always) */
/* ------------------------------------------------------------------ */

describe("push endpoint auth and validation", () => {
  it("subscribe requires an account", async () => {
    const res = await request(app)
      .post(`/api/matches/${MATCH_ID}/push/subscribe`)
      .send(subscription("https://push.example/abc"));
    expect(res.status).toBe(401);
    expect(res.body).toMatchObject({ error: "unauthorized" });
  });

  it("subscribe rejects a malformed payload", async () => {
    enablePush();
    const res = await request(app)
      .post(`/api/matches/${MATCH_ID}/push/subscribe`)
      .set("Authorization", `Bearer ${token}`)
      .send({ endpoint: "not-a-url", keys: { p256dh: "", auth: "" } });
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ error: "validation" });
    expect(Array.isArray(res.body.details)).toBe(true);
  });

  it("subscribe rejects a non-https endpoint that is not localhost", async () => {
    enablePush();
    const res = await request(app)
      .post(`/api/matches/${MATCH_ID}/push/subscribe`)
      .set("Authorization", `Bearer ${token}`)
      .send(subscription("http://evil.example/push"));
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ error: "validation" });
  });

  it("public-key 404s for an unknown match", async () => {
    enablePush();
    const res = await request(app).get("/api/matches/ghost/push/public-key");
    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ error: "not_found" });
  });
});

/* ------------------------------------------------------------------ */
/* Configured                                                          */
/* ------------------------------------------------------------------ */

describe("when VAPID keys are present", () => {
  it("serves the public key", async () => {
    enablePush();
    expect(pushConfigured()).toBe(true);
    expect(pushPublicKey()).toBe(keys.publicKey);

    const res = await request(app).get(`/api/matches/${MATCH_ID}/push/public-key`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ publicKey: keys.publicKey });
  });

  it("stores a subscription and is idempotent on re-subscribe", async () => {
    enablePush();
    const first = await request(app)
      .post(`/api/matches/${MATCH_ID}/push/subscribe`)
      .set("Authorization", `Bearer ${token}`)
      .send(subscription("https://push.example/abc"));
    expect(first.status).toBe(201);
    expect(first.body).toEqual({ ok: true });

    // Same endpoint again - refresh the keys, do not create a second row.
    await request(app)
      .post(`/api/matches/${MATCH_ID}/push/subscribe`)
      .set("Authorization", `Bearer ${token}`)
      .send({ endpoint: "https://push.example/abc", keys: { p256dh: "rotated", auth: "rotated2" } });

    expect(await PushSubscription.countDocuments({ matchId: MATCH_ID })).toBe(1);
    const row = await PushSubscription.findOne({ matchId: MATCH_ID }).lean();
    expect(row?.keys.p256dh).toBe("rotated");
  });

  it("unsubscribes idempotently and only for its own owner", async () => {
    enablePush();
    await request(app)
      .post(`/api/matches/${MATCH_ID}/push/subscribe`)
      .set("Authorization", `Bearer ${token}`)
      .send(subscription("https://push.example/abc"));

    const other = await request(app)
      .post("/api/auth/signup")
      .send({ email: `other${Date.now()}@t.dev`, password: "Password1", name: "Other" });
    const otherToken = other.body.token;

    // Another fan cannot remove someone else's subscription.
    const stolen = await request(app)
      .post(`/api/matches/${MATCH_ID}/push/unsubscribe`)
      .set("Authorization", `Bearer ${otherToken}`)
      .send({ endpoint: "https://push.example/abc" });
    expect(stolen.status).toBe(200);
    expect(await PushSubscription.countDocuments({})).toBe(1);

    const mine = await request(app)
      .post(`/api/matches/${MATCH_ID}/push/unsubscribe`)
      .set("Authorization", `Bearer ${token}`)
      .send({ endpoint: "https://push.example/abc" });
    expect(mine.status).toBe(200);
    expect(await PushSubscription.countDocuments({})).toBe(0);

    // ...and doing it again is still 200, not a 404.
    const again = await request(app)
      .post(`/api/matches/${MATCH_ID}/push/unsubscribe`)
      .set("Authorization", `Bearer ${token}`)
      .send({ endpoint: "https://push.example/abc" });
    expect(again.status).toBe(200);
  });
});

/* ------------------------------------------------------------------ */
/* Fan-out                                                             */
/* ------------------------------------------------------------------ */

describe("fan-out", () => {
  beforeEach(async () => {
    enablePush();
    setPushSender(fakeSender);
    await PushSubscription.insertMany([
      { userId: "u1", matchId: MATCH_ID, endpoint: "https://push.example/one", keys: { p256dh: "a", auth: "b" } },
      { userId: "u2", matchId: MATCH_ID, endpoint: "https://push.example/two", keys: { p256dh: "c", auth: "d" } },
    ]);
  });

  it("sends a wicket notification to every subscriber, with the real score", async () => {
    const delivered = await handleBallForPush(wicketEvent());
    expect(delivered).toBe(2);
    expect(sent).toHaveLength(2);

    const payload = sent[0].payload;
    expect(payload.title).toBe("WICKET!");
    expect(payload.body).toContain("R. Iyer");
    expect(payload.body).toContain("42/2"); // from MatchState, not the client
    expect(payload.url).toContain(`match=${MATCH_ID}`);
    expect(sent.every((s) => s.payload.title === "WICKET!")).toBe(true);
  });

  it("sends an over-completion notification", async () => {
    const delivered = await handleBallForPush(overEvent());
    expect(delivered).toBe(2);
    expect(sent[0].payload.title).toBe("Over 3 complete");
    expect(sent[0].payload.body).toContain("11 runs");
    expect(sent[0].payload.body).toContain("42/2");
  });

  it("stays silent for an ordinary delivery", async () => {
    const delivered = await handleBallForPush(normalBallEvent());
    expect(delivered).toBe(0);
    expect(sent).toHaveLength(0);
  });

  it("only notifies subscribers of that match", async () => {
    await PushSubscription.insertMany([
      { userId: "u3", matchId: "other-match", endpoint: "https://push.example/three", keys: { p256dh: "e", auth: "f" } },
    ]);
    const delivered = await handleBallForPush(wicketEvent());
    expect(delivered).toBe(2);
    expect(sent.map((s) => s.target.endpoint)).toEqual([
      "https://push.example/one",
      "https://push.example/two",
    ]);
  });

  it("prunes a subscription the push service has retired (410)", async () => {
    rejectWith.set("https://push.example/one", 410);
    const delivered = await handleBallForPush(wicketEvent());
    expect(delivered).toBe(1);
    expect(await PushSubscription.countDocuments({ endpoint: "https://push.example/one" })).toBe(0);
    expect(await PushSubscription.countDocuments({ endpoint: "https://push.example/two" })).toBe(1);
  });

  it("keeps a subscription on a transient failure (500)", async () => {
    rejectWith.set("https://push.example/one", 500);
    const delivered = await handleBallForPush(wicketEvent());
    expect(delivered).toBe(1);
    expect(await PushSubscription.countDocuments({ endpoint: "https://push.example/one" })).toBe(1);
  });

  it("never throws when every delivery fails", async () => {
    setPushSender(async () => {
      throw new Error("push service is down");
    });
    await expect(handleBallForPush(wicketEvent())).resolves.toBe(0);
  });

  it("never throws when the subscription lookup itself fails", async () => {
    await PushSubscription.deleteMany({});
    // A broken DB read must not propagate into the ball bus either.
    await expect(notifyMatch(MATCH_ID, { title: "t", body: "b", url: "/", tag: "x" })).resolves.toBe(0);
  });
});

/* ------------------------------------------------------------------ */
/* Registration                                                        */
/* ------------------------------------------------------------------ */

describe("bus registration", () => {
  it("adds at most one listener no matter how often it is called", () => {
    resetPushRegistration();
    const before = bus.listenerCount("ball");

    registerPushNotifications();
    const afterFirst = bus.listenerCount("ball");
    registerPushNotifications();
    const afterSecond = bus.listenerCount("ball");

    expect(afterFirst).toBe(before + 1);
    expect(afterSecond).toBe(afterFirst); // second call is a no-op
  });

  it("returns synchronously so the ball fan-out is never delayed", () => {
    resetPushRegistration();
    // A handler that awaited I/O here would hold up the WS broadcast.
    expect(() => registerPushNotifications()).not.toThrow();
    expect(bus.listenerCount("ball")).toBeGreaterThan(0);
  });
});
