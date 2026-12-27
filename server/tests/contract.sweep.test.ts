import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import http from "http";
import type { AddressInfo } from "net";
import WebSocket from "ws";
import request from "supertest";
import { app, initDb, closeDb, signupFan, loginAdmin, wipeKeepingAdmin } from "./helpers";
import { attachRealtime } from "../src/realtime/attach";
import { Match, ensureDemoMatch } from "../src/models/match";
import { MatchState } from "../src/models/matchState";
import { Ball } from "../src/models/ball";
import { resetAuthRateLimits } from "../src/routes/auth";
import { resetChatRateLimits } from "../src/routes/chat";
import { resetAskRateLimits } from "../src/routes/ask";
import { resetSummaryRateLimits } from "../src/routes/summary";
import { closePubSub } from "../src/redis";

/**
 * Contract sweep (M9): every endpoint of the published API contract in ONE
 * place, asserting the EXACT response shape - no missing keys, no extra keys.
 *
 *   GET  /api/health
 *   POST /api/auth/signup | /api/auth/login
 *   GET  /api/matches | /api/matches/:id
 *   GET  /api/matches/:id/balls?since=
 *   POST /api/matches/:id/predictions   GET /:id/leaderboard
 *   POST /:id/chat                      GET /:id/chat
 *   POST /:id/ask                       POST /:id/simulate (admin)
 *   WS   /ws?matchId&since=
 *
 * Roles, duplicate predictions, 429 and 422 are asserted here as well.
 * Deeper behaviour (scoring, locking, replay, moderation) lives in the
 * dedicated unit/contract files.
 */

const MATCH_ID = "sweep";

/** Sorted key list of a JSON body - the exact contract shape. */
function keys(o: unknown): string[] {
  return Object.keys(o as Record<string, unknown>).sort();
}

const MATCH_VIEW_KEYS = [
  "ballsThisGame", "bowler", "currentOver", "gameNo", "id", "inningsDone",
  "lastCompletedOver", "lastOverRuns", "legalBalls", "maxLegalBalls", "maxOvers",
  "nextBallAt", "nonStriker", "openOver", "overs", "paused", "runRate", "score",
  "seq", "status", "striker", "teams", "title", "venue",
].sort();

const BALL_KEYS = [
  "ballInOver", "batsman", "bowler", "extra", "extraRuns", "gameNo", "legal",
  "nonStriker", "over", "runs", "seq", "totalRuns", "ts", "wicket",
].sort();

/** Every non-2xx body must be this envelope (plus `details` for zod 400s). */
function expectErrorEnvelope(res: request.Response, status: number, code?: string) {
  expect(res.status).toBe(status);
  expect(typeof res.body.error).toBe("string");
  expect(typeof res.body.message).toBe("string");
  if (code) expect(res.body.error).toBe(code);
}

let server: http.Server;
let realtime: ReturnType<typeof attachRealtime>;
let wsBase: string;

beforeAll(async () => {
  await initDb();
  await wipeKeepingAdmin();
  await ensureDemoMatch(); // the contract promises an always-live "demo" match
  await Match.create({
    _id: MATCH_ID,
    title: "Sweep Test",
    teamA: "Alpha",
    teamB: "Beta",
    venue: "Sweep Ground",
    status: "live",
  });
  await MatchState.create({ _id: MATCH_ID, runs: 42, wickets: 2, totalLegalBalls: 30 });
  await Ball.create({
    matchId: MATCH_ID, seq: 1, gameNo: 1, over: 0, ballInOver: 1, legal: true,
    batsman: "Batter A", nonStriker: "Batter B", bowler: "Bowler X",
    runs: 4, extra: null, extraRuns: 0, totalRuns: 4, wicket: null, ts: new Date(),
  });

  server = http.createServer(app);
  realtime = attachRealtime(server);
  await realtime.start();
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const port = (server.address() as AddressInfo).port;
  wsBase = `ws://127.0.0.1:${port}`;
});

afterAll(async () => {
  await realtime.stop();
  await closePubSub();
  server.close();
  await closeDb();
});

beforeEach(() => {
  // Every test starts with a full rate-limit budget.
  resetAuthRateLimits();
  resetChatRateLimits();
  resetAskRateLimits();
  resetSummaryRateLimits();
});

/* ------------------------------------------------------------------ */

describe("GET /api/health", () => {
  it("returns exactly { status: 'ok' }", async () => {
    const res = await request(app).get("/api/health");
    expect(res.status).toBe(200);
    expect(keys(res.body)).toEqual(["status"]);
    expect(res.body).toEqual({ status: "ok" });
  });
});

describe("POST /api/auth/signup | login", () => {
  const USER_KEYS = ["email", "id", "name", "role"].sort();

  it("signup -> exactly { token, user } with a clean public user", async () => {
    const res = await request(app)
      .post("/api/auth/signup")
      .send({ email: `sweep${Date.now()}@t.dev`, password: "Password1", name: "Sweep" });
    expect(res.status).toBe(201);
    expect(keys(res.body)).toEqual(["token", "user"]);
    expect(keys(res.body.user)).toEqual(USER_KEYS);
    expect(typeof res.body.token).toBe("string");
    expect(res.body.token.split(".")).toHaveLength(3); // a real JWT
    expect(JSON.stringify(res.body)).not.toMatch(/\$2[aby]\$/); // no bcrypt hash
    expect(res.body.user.role).toBe("fan");
  });

  it("signup ignores any role in the body (always fan, M1)", async () => {
    const res = await request(app)
      .post("/api/auth/signup")
      .send({ email: `sweep2${Date.now()}@t.dev`, password: "Password1", name: "Evil", role: "admin" });
    expect(res.status).toBe(201);
    expect(res.body.user.role).toBe("fan");
  });

  it("login -> exactly { token, user }", async () => {
    const email = `sweep3${Date.now()}@t.dev`;
    await request(app).post("/api/auth/signup").send({ email, password: "Password1", name: "L" });
    const res = await request(app).post("/api/auth/login").send({ email, password: "Password1" });
    expect(res.status).toBe(200);
    expect(keys(res.body)).toEqual(["token", "user"]);
    expect(keys(res.body.user)).toEqual(USER_KEYS);
    expect(JSON.stringify(res.body)).not.toMatch(/\$2[aby]\$/);
  });

  it("400 validation / 409 duplicate / 401 bad credentials use the error envelope", async () => {
    const bad = await request(app).post("/api/auth/signup").send({ email: "nope", password: "x" });
    expectErrorEnvelope(bad, 400, "validation");
    expect(Array.isArray(bad.body.details)).toBe(true); // zod adds path/message

    const email = `sweep4${Date.now()}@t.dev`;
    await request(app).post("/api/auth/signup").send({ email, password: "Password1", name: "D" });
    const dup = await request(app).post("/api/auth/signup").send({ email, password: "Password1", name: "D2" });
    expectErrorEnvelope(dup, 409, "email_taken");

    const nope = await request(app).post("/api/auth/login").send({ email, password: "WrongPass1" });
    expectErrorEnvelope(nope, 401, "invalid_credentials");
  });
});

describe("GET /api/matches | /api/matches/:id", () => {
  it("list -> exactly { matches: [...] } with the documented view shape", async () => {
    const res = await request(app).get("/api/matches");
    expect(res.status).toBe(200);
    expect(keys(res.body)).toEqual(["matches"]);
    expect(Array.isArray(res.body.matches)).toBe(true);

    const demo = res.body.matches.find((m: { id: string }) => m.id === "demo");
    expect(demo).toBeDefined();
    expect(keys(demo)).toEqual(MATCH_VIEW_KEYS);
    expect(keys(demo.score)).toEqual(["runs", "wickets"]);
    expect(keys(demo.teams)).toEqual(["batting", "bowling"]);
    expect(typeof demo.overs).toBe("string");
    expect(typeof demo.runRate).toBe("number");
    expect(typeof demo.seq).toBe("number");
    // never leaks internals
    expect(JSON.stringify(res.body)).not.toMatch(/password|\$2[aby]\$/i);
  });

  it("single -> exactly { match: [...] } with the same view shape", async () => {
    const res = await request(app).get(`/api/matches/${MATCH_ID}`);
    expect(res.status).toBe(200);
    expect(keys(res.body)).toEqual(["match"]);
    expect(keys(res.body.match)).toEqual(MATCH_VIEW_KEYS);
    expect(res.body.match).toMatchObject({ id: MATCH_ID, score: { runs: 42, wickets: 2 } });

    const ghost = await request(app).get("/api/matches/ghost");
    expectErrorEnvelope(ghost, 404, "not_found");
  });
});

describe("GET /api/matches/:id/balls?since=", () => {
  it("returns exactly { balls: [...] } with the documented ball shape", async () => {
    const res = await request(app).get(`/api/matches/${MATCH_ID}/balls?since=0`);
    expect(res.status).toBe(200);
    expect(keys(res.body)).toEqual(["balls"]);
    expect(keys(res.body.balls[0])).toEqual(BALL_KEYS);
    expect(res.body.balls[0]).toMatchObject({ seq: 1, runs: 4, extra: null, wicket: null });
    expect(typeof res.body.balls[0].ts).toBe("string");
  });

  it("since= is exclusive and defaults to the whole feed", async () => {
    const after = await request(app).get(`/api/matches/${MATCH_ID}/balls?since=1`);
    expect(after.body.balls).toEqual([]);
    const all = await request(app).get(`/api/matches/${MATCH_ID}/balls`);
    expect(all.body.balls).toHaveLength(1);
  });

  it("error envelope: 404 unknown match, 400 bad since", async () => {
    expectErrorEnvelope(await request(app).get("/api/matches/ghost/balls?since=0"), 404, "not_found");
    expectErrorEnvelope(await request(app).get(`/api/matches/${MATCH_ID}/balls?since=abc`), 400, "validation");
  });
});

describe("POST /api/matches/:id/predictions + GET /:id/leaderboard", () => {
  it("401 without a token", async () => {
    const res = await request(app)
      .post(`/api/matches/${MATCH_ID}/predictions`)
      .send({ innings: 0, over: 0, bucket: "0-5" });
    expectErrorEnvelope(res, 401, "unauthorized");
  });

  it("400 on a bucket outside the contract enum", async () => {
    const fan = await signupFan();
    for (const bucket of ["0-4", "12+", "six", 7]) {
      const res = await request(app)
        .post(`/api/matches/${MATCH_ID}/predictions`)
        .set("Authorization", `Bearer ${fan.token}`)
        .send({ innings: 0, over: 0, bucket });
      expectErrorEnvelope(res, 400, "validation");
    }
  });

  it("201 -> exactly { prediction: { innings, over, bucket, points, scored } }", async () => {
    const fan = await signupFan();
    const res = await request(app)
      .post(`/api/matches/${MATCH_ID}/predictions`)
      .set("Authorization", `Bearer ${fan.token}`)
      .send({ innings: 0, over: 0, bucket: "6-10" });
    expect(res.status).toBe(201);
    expect(keys(res.body)).toEqual(["prediction"]);
    expect(keys(res.body.prediction)).toEqual(["bucket", "innings", "over", "points", "scored"]);
    expect(res.body.prediction).toMatchObject({ innings: 0, over: 0, bucket: "6-10", points: 0, scored: false });
  });

  it("409 duplicate for the same fan + over", async () => {
    const fan = await signupFan();
    const body = { innings: 0, over: 0, bucket: "0-5" };
    await request(app)
      .post(`/api/matches/${MATCH_ID}/predictions`)
      .set("Authorization", `Bearer ${fan.token}`)
      .send(body);
    const dup = await request(app)
      .post(`/api/matches/${MATCH_ID}/predictions`)
      .set("Authorization", `Bearer ${fan.token}`)
      .send(body);
    expectErrorEnvelope(dup, 409, "duplicate");
  });

  it("409 locked for an over that is not open", async () => {
    const fan = await signupFan();
    const res = await request(app)
      .post(`/api/matches/${MATCH_ID}/predictions`)
      .set("Authorization", `Bearer ${fan.token}`)
      .send({ innings: 0, over: 19, bucket: "0-5" });
    expectErrorEnvelope(res, 409, "locked");
  });

  it("leaderboard -> exactly { gameNo, leaderboard: [...] } with ranked entries", async () => {
    const res = await request(app).get(`/api/matches/${MATCH_ID}/leaderboard`);
    expect(res.status).toBe(200);
    expect(keys(res.body)).toEqual(["gameNo", "leaderboard"]);
    expect(Array.isArray(res.body.leaderboard)).toBe(true);
    if (res.body.leaderboard.length > 0) {
      expect(keys(res.body.leaderboard[0])).toEqual(
        ["exact", "name", "points", "predictions", "userId"].sort()
      );
    }
    expectErrorEnvelope(await request(app).get("/api/matches/ghost/leaderboard"), 404, "not_found");
  });
});

describe("POST /api/matches/:id/chat + GET /:id/chat", () => {
  const MSG_KEYS = ["id", "name", "text", "ts", "userId"].sort();

  it("401 without a token", async () => {
    expectErrorEnvelope(
      await request(app).post(`/api/matches/${MATCH_ID}/chat`).send({ text: "hi" }),
      401,
      "unauthorized"
    );
  });

  it("201 -> exactly { message: { id, userId, name, text, ts } }", async () => {
    const fan = await signupFan();
    const res = await request(app)
      .post(`/api/matches/${MATCH_ID}/chat`)
      .set("Authorization", `Bearer ${fan.token}`)
      .send({ text: "What a knock!" });
    expect(res.status).toBe(201);
    expect(keys(res.body)).toEqual(["message"]);
    expect(keys(res.body.message)).toEqual(MSG_KEYS);
    expect(typeof res.body.message.ts).toBe("string");
  });

  it("422 flagged text never reaches the store (M5)", async () => {
    const fan = await signupFan();
    const res = await request(app)
      .post(`/api/matches/${MATCH_ID}/chat`)
      .set("Authorization", `Bearer ${fan.token}`)
      .send({ text: "kys you idiot" });
    expectErrorEnvelope(res, 422, "flagged");
    const after = await request(app).get(`/api/matches/${MATCH_ID}/chat`);
    expect(JSON.stringify(after.body)).not.toContain("kys");
  });

  it("429 + Retry-After after 5 messages in 10s (M5)", async () => {
    const fan = await signupFan();
    for (let i = 0; i < 5; i++) {
      const ok = await request(app)
        .post(`/api/matches/${MATCH_ID}/chat`)
        .set("Authorization", `Bearer ${fan.token}`)
        .send({ text: `fine message ${i}` });
      expect(ok.status).toBe(201);
    }
    const blocked = await request(app)
      .post(`/api/matches/${MATCH_ID}/chat`)
      .set("Authorization", `Bearer ${fan.token}`)
      .send({ text: "one too many" });
    expectErrorEnvelope(blocked, 429, "rate_limited");
    expect(Number(blocked.headers["retry-after"])).toBeGreaterThan(0);
  });

  it("history -> exactly { messages: [...] }", async () => {
    const res = await request(app).get(`/api/matches/${MATCH_ID}/chat`);
    expect(res.status).toBe(200);
    expect(keys(res.body)).toEqual(["messages"]);
    expect(res.body.messages.length).toBeGreaterThan(0);
    expect(keys(res.body.messages[0])).toEqual(MSG_KEYS);

    expectErrorEnvelope(await request(app).get("/api/matches/ghost/chat"), 404, "not_found");
  });
});

describe("POST /api/matches/:id/ask", () => {
  it("200 -> exactly { answer: string }", async () => {
    const res = await request(app)
      .post(`/api/matches/${MATCH_ID}/ask`)
      .send({ question: "what is the score?" });
    expect(res.status).toBe(200);
    expect(keys(res.body)).toEqual(["answer"]); // nothing else - no intent leak
    expect(typeof res.body.answer).toBe("string");
    expect(res.body.answer.length).toBeGreaterThan(0);
  });

  it("400 / 404 / 429 use the error envelope", async () => {
    expectErrorEnvelope(
      await request(app).post(`/api/matches/${MATCH_ID}/ask`).send({}),
      400,
      "validation"
    );
    expectErrorEnvelope(
      await request(app).post("/api/matches/ghost/ask").send({ question: "score?" }),
      404,
      "not_found"
    );

    let blocked: request.Response | null = null;
    for (let i = 0; i <= 10 && !blocked; i++) {
      const r = await request(app).post(`/api/matches/${MATCH_ID}/ask`).send({ question: `q ${i}` });
      if (r.status === 429) blocked = r;
    }
    expect(blocked).not.toBeNull();
    expectErrorEnvelope(blocked!, 429, "rate_limited");
    expect(Number(blocked!.headers["retry-after"])).toBeGreaterThan(0);
  });
});

describe("POST /api/matches/:id/simulate (admin only)", () => {
  it("401 anonymous / 403 fan / 200 admin", async () => {
    expectErrorEnvelope(
      await request(app).post(`/api/matches/${MATCH_ID}/simulate`).send({ action: "pause" }),
      401,
      "unauthorized"
    );

    const fan = await signupFan();
    expectErrorEnvelope(
      await request(app)
        .post(`/api/matches/${MATCH_ID}/simulate`)
        .set("Authorization", `Bearer ${fan.token}`)
        .send({ action: "pause" }),
      403,
      "forbidden"
    );

    const admin = await loginAdmin();
    const ok = await request(app)
      .post(`/api/matches/${MATCH_ID}/simulate`)
      .set("Authorization", `Bearer ${admin.token}`)
      .send({ action: "pause" });
    expect(ok.status).toBe(200);
    expect(keys(ok.body).sort()).toContain("ok");

    // leave the sweep match running for the WS test below
    await request(app)
      .post(`/api/matches/${MATCH_ID}/simulate`)
      .set("Authorization", `Bearer ${admin.token}`)
      .send({ action: "resume" });
  });

  it("400 on an unknown action, 404 on an unknown match", async () => {
    const admin = await loginAdmin();
    expectErrorEnvelope(
      await request(app)
        .post(`/api/matches/${MATCH_ID}/simulate`)
        .set("Authorization", `Bearer ${admin.token}`)
        .send({ action: "explode" }),
      400,
      "validation"
    );
    expectErrorEnvelope(
      await request(app)
        .post("/api/matches/ghost/simulate")
        .set("Authorization", `Bearer ${admin.token}`)
        .send({ action: "pause" }),
      404,
      "not_found"
    );
  });
});

describe("GET /api/matches/:id/summary", () => {
  it("returns exactly { summary, fallback, cached, generatedAt }", async () => {
    const res = await request(app).get(`/api/matches/${MATCH_ID}/summary`);
    expect(res.status).toBe(200);
    expect(keys(res.body)).toEqual(["cached", "fallback", "generatedAt", "summary"]);
    expect(typeof res.body.summary).toBe("string");
    expect(res.body.summary.length).toBeGreaterThan(0);
    expect(typeof res.body.fallback).toBe("boolean");
    expect(typeof res.body.cached).toBe("boolean");
    expect(new Date(res.body.generatedAt).toString()).not.toBe("Invalid Date");

    expectErrorEnvelope(await request(app).get("/api/matches/ghost/summary"), 404, "not_found");
  });
});

describe("404 handling", () => {
  it("unknown API route keeps the JSON error envelope", async () => {
    const res = await request(app).get("/api/no-such-route");
    expectErrorEnvelope(res, 404, "not_found");
  });

  it("a browser asking for a page on a wrong path gets an HTML 404", async () => {
    const res = await request(app).get("/wrong-page").set("Accept", "text/html,application/xhtml+xml");
    expect(res.status).toBe(404);
    expect(res.headers["content-type"]).toMatch(/text\/html/);
    expect(res.text).toContain("404");
    expect(res.text).toContain("/wrong-page");
    expect(res.text).not.toContain("<script");
  });

  it("API clients still get JSON even with an HTML Accept header", async () => {
    const res = await request(app).get("/api/no-such-route").set("Accept", "text/html");
    expectErrorEnvelope(res, 404, "not_found");
  });

  it("escapes the requested path before putting it in the page", async () => {
    const res = await request(app)
      .get("/x/%3Cscript%3Ealert(1)%3C/script%3E")
      .set("Accept", "text/html");
    expect(res.status).toBe(404);
    expect(res.text).not.toContain("<script>alert(1)</script>");
    expect(res.text).toContain("&lt;script&gt;");
  });
});

describe("CORS allowlist", () => {
  it("rejects an unlisted Origin with 403 in the standard error envelope", async () => {
    const res = await request(app).get("/api/health").set("Origin", "https://evil.example");
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ error: "forbidden" });
    expect(typeof res.body.message).toBe("string");
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("allows a listed Origin", async () => {
    const res = await request(app).get("/api/health").set("Origin", "http://localhost:5173");
    expect(res.status).toBe(200);
    expect(res.headers["access-control-allow-origin"]).toBe("http://localhost:5173");
  });

  it("allows requests with no Origin (curl / server-to-server)", async () => {
    const res = await request(app).get("/api/health");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: "ok" });
  });
});

describe("WS /ws?matchId&since (contract shape)", () => {
  function connect(query: string): Promise<{ ws: WebSocket; msgs: Record<string, unknown>[] }> {
    const msgs: Record<string, unknown>[] = [];
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`${wsBase}/ws?${query}`);
      ws.on("message", (d) => msgs.push(JSON.parse(d.toString())));
      ws.on("open", () => resolve({ ws, msgs }));
      ws.on("error", reject);
    });
  }

  async function waitFor(msgs: Record<string, unknown>[], pred: (m: Record<string, unknown>) => boolean) {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const hit = msgs.find(pred);
      if (hit) return hit;
      await new Promise((r) => setTimeout(r, 25));
    }
    return null;
  }

  it("replay then ready, with the documented envelope shapes", async () => {
    const { ws, msgs } = await connect(`matchId=${MATCH_ID}&since=0`);
    const ready = await waitFor(msgs, (m) => m.type === "ready");
    expect(ready).not.toBeNull();
    expect(keys(ready!)).toEqual(["lastSeq", "matchId", "type"]);
    expect(ready!.matchId).toBe(MATCH_ID);
    expect(typeof ready!.lastSeq).toBe("number");

    const balls = msgs.filter((m) => m.type === "ball");
    expect(balls.length).toBeGreaterThan(0);
    expect(keys(balls[0])).toEqual([...BALL_KEYS, "sentAt", "type"].sort());
    // strictly increasing, no dupes
    const seqs = balls.map((b) => b.seq as number);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    expect(new Set(seqs).size).toBe(seqs.length);
    expect(typeof balls[0].sentAt).toBe("number");
    ws.close();
  });

  it("4400 without matchId, 4404 for an unknown match", async () => {
    const a = await connect("since=0");
    const codeA = await new Promise<number>((r) => a.ws.on("close", r));
    expect(codeA).toBe(4400);

    const b = await connect("matchId=ghost&since=0");
    const codeB = await new Promise<number>((r) => b.ws.on("close", r));
    expect(codeB).toBe(4404);
  });
});
