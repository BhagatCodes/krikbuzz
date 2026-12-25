import { describe, it, expect, beforeAll, afterAll } from "vitest";
import http from "http";
import type { AddressInfo } from "net";
import WebSocket from "ws";
import request from "supertest";
import { app, initDb, closeDb, signupFan, wipeKeepingAdmin } from "./helpers";
import { attachRealtime } from "../src/realtime/attach";
import { Match } from "../src/models/match";
import { MatchState, MAX_OVERS } from "../src/models/matchState";
import { Prediction } from "../src/models/prediction";
import { closePubSub } from "../src/redis";

const MATCH_ID = "pred-contract";

let server: http.Server;
let realtime: ReturnType<typeof attachRealtime>;
let wsBase: string;

async function setState(patch: Record<string, unknown>): Promise<void> {
  await MatchState.updateOne({ _id: MATCH_ID }, { $set: patch }, { upsert: true });
}

function connect(query: string): Promise<{ ws: WebSocket; msgs: Record<string, unknown>[] }> {
  const msgs: Record<string, unknown>[] = [];
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${wsBase}/ws?${query}`);
    ws.on("message", (data) => msgs.push(JSON.parse(data.toString())));
    ws.on("open", () => resolve({ ws, msgs }));
    ws.on("error", reject);
  });
}

beforeAll(async () => {
  await initDb();
  await wipeKeepingAdmin();
  await Match.create({
    _id: MATCH_ID,
    title: "Predictions Test",
    teamA: "Alpha",
    teamB: "Beta",
    venue: "Test Ground",
    status: "live",
  });
  await setState({ openOver: 0, gameNo: 1, paused: true });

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

describe("POST /api/matches/:id/predictions (M4 contract)", () => {
  it("401s without a token", async () => {
    const res = await request(app)
      .post(`/api/matches/${MATCH_ID}/predictions`)
      .send({ innings: 0, over: 0, bucket: "0-5" });
    expect(res.status).toBe(401);
  });

  it("400s on an invalid bucket (zod)", async () => {
    const fan = await signupFan("badbucket");
    const res = await request(app)
      .post(`/api/matches/${MATCH_ID}/predictions`)
      .set("Authorization", `Bearer ${fan.token}`)
      .send({ innings: 0, over: 0, bucket: "7-9" });
    expect(res.status).toBe(400);
  });

  it("400s on an out-of-range over", async () => {
    const fan = await signupFan("badover");
    const res = await request(app)
      .post(`/api/matches/${MATCH_ID}/predictions`)
      .set("Authorization", `Bearer ${fan.token}`)
      .send({ innings: 0, over: 99, bucket: "0-5" });
    expect(res.status).toBe(400);
  });

  it("404s for an unknown match", async () => {
    const fan = await signupFan("ghostpred");
    const res = await request(app)
      .post("/api/matches/ghost/predictions")
      .set("Authorization", `Bearer ${fan.token}`)
      .send({ innings: 0, over: 0, bucket: "0-5" });
    expect(res.status).toBe(404);
  });

  it("201s for the open over and broadcasts the leaderboard", async () => {
    const fan = await signupFan("happy");
    const res = await request(app)
      .post(`/api/matches/${MATCH_ID}/predictions`)
      .set("Authorization", `Bearer ${fan.token}`)
      .send({ innings: 0, over: 0, bucket: "6-10" });
    expect(res.status).toBe(201);
    expect(res.body.prediction).toMatchObject({ innings: 0, over: 0, bucket: "6-10", points: 0, scored: false });

    // the leaderboard endpoint reflects the new entry
    const lb = await request(app).get(`/api/matches/${MATCH_ID}/leaderboard`);
    expect(lb.status).toBe(200);
    expect(lb.body.leaderboard).toHaveLength(1);
    expect(lb.body.leaderboard[0]).toMatchObject({ userId: fan.id, points: 0, predictions: 1 });
    expect(typeof lb.body.leaderboard[0].name).toBe("string");
    expect(lb.body.gameNo).toBe(1);
  });

  it("409s on a duplicate prediction for the same over", async () => {
    const fan = await signupFan("dup");
    const first = await request(app)
      .post(`/api/matches/${MATCH_ID}/predictions`)
      .set("Authorization", `Bearer ${fan.token}`)
      .send({ innings: 0, over: 0, bucket: "0-5" });
    expect(first.status).toBe(201);

    const second = await request(app)
      .post(`/api/matches/${MATCH_ID}/predictions`)
      .set("Authorization", `Bearer ${fan.token}`)
      .send({ innings: 0, over: 0, bucket: "11+" });
    expect(second.status).toBe(409);
    expect(second.body.error).toBe("duplicate");

    // still exactly one prediction for this fan/over
    const count = await Prediction.countDocuments({ matchId: MATCH_ID, userId: fan.id, over: 0 });
    expect(count).toBe(1);
  });

  it("409s once the first delivery of the over is bowled (locked)", async () => {
    await setState({ openOver: 1 }); // over 0 now locked, over 1 open
    const fan = await signupFan("late");
    const res = await request(app)
      .post(`/api/matches/${MATCH_ID}/predictions`)
      .set("Authorization", `Bearer ${fan.token}`)
      .send({ innings: 0, over: 0, bucket: "0-5" });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe("locked");

    // but the still-open over accepts predictions
    const ok = await request(app)
      .post(`/api/matches/${MATCH_ID}/predictions`)
      .set("Authorization", `Bearer ${fan.token}`)
      .send({ innings: 0, over: 1, bucket: "0-5" });
    expect(ok.status).toBe(201);
  });

  it("409s with 'locked' when the innings is complete", async () => {
    await setState({ openOver: MAX_OVERS });
    const fan = await signupFan("finished");
    const res = await request(app)
      .post(`/api/matches/${MATCH_ID}/predictions`)
      .set("Authorization", `Bearer ${fan.token}`)
      .send({ innings: 0, over: 19, bucket: "0-5" });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe("locked");
    await setState({ openOver: 0 });
  });
});

describe("GET /api/matches/:id/leaderboard (M4 contract)", () => {
  it("returns entries sorted by points then exact desc", async () => {
    await wipeKeepingAdmin();
    await Match.create({
      _id: MATCH_ID,
      title: "Leaderboard Test",
      teamA: "Alpha",
      teamB: "Beta",
      venue: "Test Ground",
      status: "live",
    }).catch(() => undefined);
    await setState({ openOver: 0, gameNo: 1 });

    // seed predictions directly: A=exact(10 after scoring), B=0 points
    const a = await signupFan("lba");
    const b = await signupFan("lbb");
    await Prediction.create({ matchId: MATCH_ID, gameNo: 1, over: 0, innings: 0, userId: a.id, bucket: "0-5", points: 10, exact: true, scored: true });
    await Prediction.create({ matchId: MATCH_ID, gameNo: 1, over: 1, innings: 0, userId: a.id, bucket: "6-10", points: 3, scored: true });
    await Prediction.create({ matchId: MATCH_ID, gameNo: 1, over: 0, innings: 0, userId: b.id, bucket: "11+", points: 0, scored: true });

    const res = await request(app).get(`/api/matches/${MATCH_ID}/leaderboard`);
    expect(res.status).toBe(200);
    const entries = res.body.leaderboard as { userId: string; points: number; predictions: number; exact: number }[];
    expect(entries).toHaveLength(2);
    expect(entries[0].userId).toBe(a.id);
    expect(entries[0]).toMatchObject({ points: 13, predictions: 2, exact: 1 });
    expect(entries[1]).toMatchObject({ userId: b.id, points: 0, predictions: 1, exact: 0 });
  });

  it("404s for an unknown match", async () => {
    const res = await request(app).get("/api/matches/ghost/leaderboard");
    expect(res.status).toBe(404);
  });
});

describe("GET /api/matches/:id/predictions (mine)", () => {
  it("returns the caller's predictions with openOver", async () => {
    const fan = await signupFan("mine");
    await request(app)
      .post(`/api/matches/${MATCH_ID}/predictions`)
      .set("Authorization", `Bearer ${fan.token}`)
      .send({ innings: 0, over: 0, bucket: "6-10" });

    const res = await request(app)
      .get(`/api/matches/${MATCH_ID}/predictions`)
      .set("Authorization", `Bearer ${fan.token}`);
    expect(res.status).toBe(200);
    expect(res.body.predictions).toHaveLength(1);
    expect(res.body.predictions[0]).toMatchObject({ over: 0, bucket: "6-10" });
    expect(typeof res.body.openOver).toBe("number");
  });

  it("401s without a token", async () => {
    const res = await request(app).get(`/api/matches/${MATCH_ID}/predictions`);
    expect(res.status).toBe(401);
  });
});

describe("leaderboard over WS (M4 live updates)", () => {
  it("pushes a leaderboard envelope when a prediction is placed", async () => {
    await wipeKeepingAdmin();
    await Match.create({
      _id: MATCH_ID,
      title: "WS Leaderboard",
      teamA: "Alpha",
      teamB: "Beta",
      venue: "Test Ground",
      status: "live",
    }).catch(() => undefined);
    await setState({ openOver: 0, gameNo: 1, paused: true });

    const { ws, msgs } = await connect(`matchId=${MATCH_ID}&since=0`);
    await new Promise<void>((resolve) => {
      const t = setInterval(() => {
        if (msgs.some((m) => m.type === "ready")) {
          clearInterval(t);
          resolve();
        }
      }, 20);
      setTimeout(() => {
        clearInterval(t);
        resolve();
      }, 3000);
    });

    const fan = await signupFan("wslb");
    const res = await request(app)
      .post(`/api/matches/${MATCH_ID}/predictions`)
      .set("Authorization", `Bearer ${fan.token}`)
      .send({ innings: 0, over: 0, bucket: "6-10" });
    expect(res.status).toBe(201);

    // wait up to 3s for the leaderboard broadcast
    const deadline = Date.now() + 3000;
    let lb: Record<string, unknown> | undefined;
    while (Date.now() < deadline && !lb) {
      lb = msgs.find((m) => m.type === "leaderboard");
      if (!lb) await new Promise((r) => setTimeout(r, 25));
    }
    expect(lb).toBeTruthy();
    const entries = lb!.entries as { userId: string }[];
    expect(entries.some((e) => e.userId === fan.id)).toBe(true);
    ws.close();
  });
});
