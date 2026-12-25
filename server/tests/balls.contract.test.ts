import { describe, it, expect, beforeAll, afterAll } from "vitest";
import request from "supertest";
import { app, initDb, closeDb } from "./helpers";
import { Match } from "../src/models/match";
import { Ball } from "../src/models/ball";

const MATCH_ID = "balls-contract";

beforeAll(async () => {
  await initDb();
  await Match.create({
    _id: MATCH_ID,
    title: "Balls Test",
    teamA: "Alpha",
    teamB: "Beta",
    venue: "Test Ground",
    status: "live",
  });
  const docs = [];
  for (let seq = 1; seq <= 10; seq++) {
    docs.push({
      matchId: MATCH_ID,
      seq,
      gameNo: 1,
      over: Math.floor((seq - 1) / 6),
      ballInOver: ((seq - 1) % 6) + 1,
      legal: true,
      batsman: "Batter A",
      nonStriker: "Batter B",
      bowler: "Bowler X",
      runs: seq % 2,
      extra: null,
      extraRuns: 0,
      totalRuns: seq % 2,
      wicket: null,
      ts: new Date(Date.now() + seq),
    });
  }
  await Ball.insertMany(docs);
});
afterAll(async () => {
  await closeDb();
});

describe("GET /api/matches/:id/balls (M2/M3 contract)", () => {
  it("returns all balls after since=0 in ascending seq order", async () => {
    const res = await request(app).get(`/api/matches/${MATCH_ID}/balls?since=0`);
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.balls)).toBe(true);
    expect(res.body.balls).toHaveLength(10);
    expect(res.body.balls.map((b: { seq: number }) => b.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });

  it("returns only balls strictly after `since`", async () => {
    const res = await request(app).get(`/api/matches/${MATCH_ID}/balls?since=7`);
    expect(res.status).toBe(200);
    expect(res.body.balls.map((b: { seq: number }) => b.seq)).toEqual([8, 9, 10]);
  });

  it("returns [] when since is at the tip", async () => {
    const res = await request(app).get(`/api/matches/${MATCH_ID}/balls?since=10`);
    expect(res.status).toBe(200);
    expect(res.body.balls).toEqual([]);
  });

  it("omitting since returns the full feed", async () => {
    const res = await request(app).get(`/api/matches/${MATCH_ID}/balls`);
    expect(res.status).toBe(200);
    expect(res.body.balls).toHaveLength(10);
  });

  it("each ball carries the contract fields with correct types", async () => {
    const res = await request(app).get(`/api/matches/${MATCH_ID}/balls?since=0`);
    const b = res.body.balls[0];
    expect(typeof b.seq).toBe("number");
    expect(typeof b.over).toBe("number");
    expect(typeof b.ballInOver).toBe("number");
    expect(typeof b.legal).toBe("boolean");
    expect(typeof b.runs).toBe("number");
    expect(typeof b.totalRuns).toBe("number");
    expect(b.extra).toBeNull();
    expect(b.wicket).toBeNull();
    expect(typeof b.batsman).toBe("string");
    expect(typeof b.bowler).toBe("string");
    expect(typeof b.ts).toBe("string");
  });

  it("404s for an unknown match", async () => {
    const res = await request(app).get("/api/matches/no-such-match/balls?since=0");
    expect(res.status).toBe(404);
  });

  it("400s for an invalid since", async () => {
    const res = await request(app).get(`/api/matches/${MATCH_ID}/balls?since=abc`);
    expect(res.status).toBe(400);
  });
});

describe("POST /api/matches/:id/simulate (admin only, contract)", () => {
  it("403 for a fan", async () => {
    const { signupFan } = await import("./helpers");
    const fan = await signupFan();
    const res = await request(app)
      .post(`/api/matches/${MATCH_ID}/simulate`)
      .set("Authorization", `Bearer ${fan.token}`)
      .send({ action: "pause" });
    expect(res.status).toBe(403);
  });

  it("401 without a token", async () => {
    const res = await request(app).post(`/api/matches/${MATCH_ID}/simulate`).send({ action: "pause" });
    expect(res.status).toBe(401);
  });

  it("rejects an unknown action with 400 (zod)", async () => {
    const { loginAdmin } = await import("./helpers");
    const admin = await loginAdmin();
    const res = await request(app)
      .post(`/api/matches/${MATCH_ID}/simulate`)
      .set("Authorization", `Bearer ${admin.token}`)
      .send({ action: "explode" });
    expect(res.status).toBe(400);
  });

  it("404s for an unknown match", async () => {
    const { loginAdmin } = await import("./helpers");
    const admin = await loginAdmin();
    const res = await request(app)
      .post("/api/matches/ghost/simulate")
      .set("Authorization", `Bearer ${admin.token}`)
      .send({ action: "pause" });
    expect(res.status).toBe(404);
  });
});
