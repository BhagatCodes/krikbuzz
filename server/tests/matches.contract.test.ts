import { describe, it, expect, beforeAll, afterAll } from "vitest";
import request from "supertest";
import { app, initDb, closeDb } from "./helpers";
import { ensureDemoMatch } from "../src/models/match";
import { getSimulator, stopAllSimulators } from "../src/services/simulator";

beforeAll(async () => {
  await initDb();
  await ensureDemoMatch();
  await getSimulator("demo"); // creates state, does NOT start the timer
});
afterAll(async () => {
  await stopAllSimulators();
  await closeDb();
});

describe("GET /api/matches", () => {
  it("returns the always-live demo match with score state", async () => {
    const res = await request(app).get("/api/matches");
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.matches)).toBe(true);
    const demo = res.body.matches.find((m: { id: string }) => m.id === "demo");
    expect(demo).toBeDefined();
    expect(demo).toMatchObject({
      id: "demo",
      status: "live",
      gameNo: 1,
      score: { runs: 0, wickets: 0 },
      overs: "0.0",
      openOver: 0,
      paused: false,
    });
    expect(typeof demo.seq).toBe("number");
    expect(demo.title).toBeTruthy();
  });
});
