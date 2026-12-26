import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import request from "supertest";
import { app, initDb, closeDb } from "./helpers";
import { Match } from "../src/models/match";
import { MatchState } from "../src/models/matchState";
import {
  SummaryFacts,
  allowedSummaryNumbers,
  allowedSummaryNames,
  validateSummary,
  templateSummary,
  generateSummary,
  clearSummaryCache,
} from "../src/services/summary";
import { resetSummaryRateLimits } from "../src/routes/summary";
import { closePubSub } from "../src/redis";

/**
 * G2 - AI match summary.
 *
 * The headline guarantee: no number or name reaches the client unless it
 * traces back to live match data, and the endpoint degrades to a deterministic
 * local summary when the LLM is missing (or lies).
 */

const MATCH_ID = "summary-test";

/** Realistic names so NAME_RE actually matches ("R. Iyer", not "Batter A"). */
const FACTS: SummaryFacts = {
  matchId: MATCH_ID,
  title: "Summary Test",
  status: "live",
  battingTeam: "Alpha",
  bowlingTeam: "Beta",
  gameNo: 1,
  runs: 47,
  wickets: 3,
  legalBalls: 44, // 7.2 overs
  maxOvers: 20,
  maxWickets: 10,
  openOver: 7,
  lastCompletedOver: 6,
  lastOverRuns: 8,
  striker: "R. Iyer",
  nonStriker: "S. Khan",
  bowler: "T. Southee",
  topScorer: { name: "R. Iyer", runs: 23, balls: 15 },
  roster: ["R. Iyer", "S. Khan", "T. Southee", "J. Root"],
};

const keys = (o: unknown) => Object.keys(o as Record<string, unknown>).sort();

beforeAll(async () => {
  await initDb();
  await Match.create({
    _id: MATCH_ID,
    title: "Summary Test",
    teamA: "Alpha",
    teamB: "Beta",
    venue: "Summary Ground",
    status: "live",
  });
  await MatchState.create({
    _id: MATCH_ID,
    gameNo: 1,
    runs: 47,
    wickets: 3,
    totalLegalBalls: 44,
    openOver: 7,
    lastCompletedOver: 6,
    lastOverRuns: 8,
    striker: "R. Iyer",
    nonStriker: "S. Khan",
    bowler: "T. Southee",
    batters: ["R. Iyer", "S. Khan"],
    bowlers: ["T. Southee", "J. Root"],
  });
});

beforeEach(() => {
  resetSummaryRateLimits();
  clearSummaryCache();
});

afterAll(async () => {
  await closePubSub();
  await closeDb();
});

/* ------------------------------------------------------------------ */
/* Validation                                                          */
/* ------------------------------------------------------------------ */

describe("summary validation", () => {
  it("allows exactly the numbers and names that are real", () => {
    const nums = allowedSummaryNumbers(FACTS);
    // score, overs, run rate, top scorer, open over, match limits
    expect(nums.has("47")).toBe(true);
    expect(nums.has("3")).toBe(true);
    expect(nums.has("7.2")).toBe(true); // overs display as a whole token
    expect(nums.has("23")).toBe(true);
    expect(nums.has("15")).toBe(true);
    expect(nums.has("8")).toBe(true); // openOver + 1
    expect(nums.has("20")).toBe(true); // MAX_OVERS
    expect(nums.has("10")).toBe(true); // MAX_WICKETS
    expect(nums.has("6.41")).toBe(true); // run rate, exact to 2dp

    // ...and nothing invented
    expect(nums.has("999")).toBe(false);
    expect(nums.has("48")).toBe(false);
    expect(nums.has("6.42")).toBe(false);

    const names = allowedSummaryNames(FACTS);
    expect(names.has("R. Iyer")).toBe(true);
    expect(names.has("T. Southee")).toBe(true);
    expect(names.has("Alpha")).toBe(true);
    expect(names.has("Virat Kohli")).toBe(false);
  });

  it("the local template is real data only, so it validates against itself", () => {
    const template = templateSummary(FACTS);
    expect(template).toContain("Alpha 47/3 after 7.2 overs");
    expect(template).toContain("R. Iyer 23 off 15");
    expect(template).toContain("Over 8 is open for predictions");
    expect(validateSummary(template, FACTS)).toEqual({ ok: true });
  });

  it("rejects an invented number, even a plausible one", () => {
    expect(validateSummary("Alpha are 48/3 after 7.2 overs.", FACTS)).toEqual({
      ok: false,
      reason: "number:48",
    });
    // a rounded run rate is NOT the real one -> rejected, not waved through
    expect(validateSummary("Run rate 6.4 here.", FACTS).ok).toBe(false);
    expect(validateSummary("Need 12 off 6.", FACTS).ok).toBe(false);
  });

  it("rejects an invented player", () => {
    const r = validateSummary("R. Iyer is joined by Virat Kohli at the crease.", FACTS);
    expect(r).toEqual({ ok: false, reason: "name:Virat Kohli" });
  });

  it("rejects links, markup, multi-line, empty and over-long output", () => {
    expect(validateSummary("See https://example.com for scores", FACTS).ok).toBe(false);
    expect(validateSummary("Alpha <b>47/3</b> after 7.2 overs.", FACTS).ok).toBe(false);
    expect(validateSummary("Alpha 47/3.\nBeta are bowling.", FACTS).ok).toBe(false);
    expect(validateSummary("   ", FACTS)).toEqual({ ok: false, reason: "empty" });
    expect(validateSummary("x".repeat(401), FACTS)).toEqual({ ok: false, reason: "too_long" });
  });
});

/* ------------------------------------------------------------------ */
/* Generation                                                          */
/* ------------------------------------------------------------------ */

describe("summary generation", () => {
  it("uses the template when there is no LLM key, and caches by fact data", async () => {
    const first = await generateSummary(FACTS);
    expect(first.fallback).toBe(true);
    expect(first.cached).toBe(false);
    expect(first.summary).toContain("47/3");

    const second = await generateSummary(FACTS);
    expect(second.cached).toBe(true);
    expect(second.summary).toBe(first.summary);

    // a different score is a different cache key
    const other = await generateSummary({ ...FACTS, runs: 48 });
    expect(other.cached).toBe(false);
    expect(other.summary).toContain("48/3");
  });
});

/* ------------------------------------------------------------------ */
/* Contract                                                            */
/* ------------------------------------------------------------------ */

describe("GET /api/matches/:id/summary", () => {
  it("returns exactly { summary, fallback, cached, generatedAt }", async () => {
    const res = await request(app).get(`/api/matches/${MATCH_ID}/summary`);
    expect(res.status).toBe(200);
    expect(keys(res.body)).toEqual(["cached", "fallback", "generatedAt", "summary"]);
    expect(typeof res.body.summary).toBe("string");
    expect(typeof res.body.fallback).toBe("boolean");
    expect(typeof res.body.cached).toBe("boolean");
    expect(new Date(res.body.generatedAt).toString()).not.toBe("Invalid Date");
    expect(res.body.summary).toContain("47/3");
    expect(res.body.fallback).toBe(true); // no GROQ_API_KEY in tests
  });

  it("404 unknown match", async () => {
    const res = await request(app).get("/api/matches/ghost/summary");
    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ error: "not_found" });
    expect(typeof res.body.message).toBe("string");
  });

  it("429 + Retry-After after 10 requests per minute", async () => {
    let blocked: request.Response | null = null;
    for (let i = 0; i <= 10 && !blocked; i++) {
      const r = await request(app).get(`/api/matches/${MATCH_ID}/summary`);
      if (r.status === 429) blocked = r;
    }
    expect(blocked).not.toBeNull();
    expect(blocked!.body).toMatchObject({ error: "rate_limited" });
    expect(Number(blocked!.headers["retry-after"])).toBeGreaterThan(0);
  });
});
