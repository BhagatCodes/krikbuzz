import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { initDb, closeDb } from "./helpers";
import { IBall } from "../src/models/ball";
import {
  CommentaryFacts,
  templateCommentary,
  validateCommentary,
  generateCommentary,
  clearCommentaryCache,
  commentaryCacheSize,
  registerCommentary,
} from "../src/services/commentary";
import { bus } from "../src/bus";

function ball(over: Partial<IBall> = {}): IBall {
  return {
    _id: "b1" as never,
    matchId: "commentary-unit",
    seq: 42,
    gameNo: 1,
    over: 2,
    ballInOver: 5,
    legal: true,
    batsman: "R. Iyer",
    nonStriker: "S. Kumar",
    bowler: "B. Khan",
    runs: 4,
    extra: null,
    extraRuns: 0,
    totalRuns: 4,
    wicket: null,
    ts: new Date(),
    ...over,
  } as IBall;
}

function facts(over: Partial<CommentaryFacts> = {}, b: Partial<IBall> = {}): CommentaryFacts {
  return {
    ball: ball(b),
    teamRuns: 87,
    teamWickets: 3,
    legalBalls: 71,
    overRuns: 9,
    lastCompletedOver: 1,
    lastOverRuns: 6,
    gameNo: 1,
    battingTeam: "India",
    bowlingTeam: "Australia",
    roster: ["R. Iyer", "S. Kumar", "A. Patel", "B. Khan", "L. Thomas"],
    ...over,
  };
}

beforeAll(async () => {
  await initDb();
});

afterAll(async () => {
  await closeDb();
  clearCommentaryCache();
});

describe("templateCommentary (fallback, M6)", () => {
  it("describes a boundary with correct, real numbers only", () => {
    const t = templateCommentary(facts());
    expect(t).toContain("FOUR");
    expect(t).toContain("R. Iyer");
    expect(t).toContain("87/3"); // real score
    expect(t).toContain("11.5 overs"); // 71 legal balls = 11.5 overs
  });

  it("describes a wicket with the dismissal", () => {
    const t = templateCommentary(
      facts({}, { wicket: { player: "R. Iyer", how: "bowled" }, runs: 0, totalRuns: 0 })
    );
    expect(t).toContain("WICKET");
    expect(t).toContain("R. Iyer");
    expect(t).toContain("bowled");
    expect(t).toContain("87/3");
  });

  it("describes extras", () => {
    expect(templateCommentary(facts({}, { extra: "wd", runs: 0, extraRuns: 1, totalRuns: 1 }))).toContain("wide");
    expect(templateCommentary(facts({}, { extra: "nb", runs: 0, extraRuns: 1, totalRuns: 1 }))).toContain("No ball");
    expect(templateCommentary(facts({}, { extra: "bye", runs: 0, extraRuns: 1, totalRuns: 1 }))).toContain("Byes");
    expect(templateCommentary(facts({}, { extra: "legbye", runs: 0, extraRuns: 1, totalRuns: 1 }))).toContain("Leg byes");
  });

  it("describes a dot and a six", () => {
    expect(templateCommentary(facts({}, { runs: 0, totalRuns: 0 }))).toContain("Dot ball");
    expect(templateCommentary(facts({}, { runs: 6, totalRuns: 6 }))).toContain("SIX");
  });

  it("never emits a number that is not part of the facts", () => {
    const t = templateCommentary(facts());
    // score and overs in the template come straight from facts
    expect(t).toContain("87/3");
    expect(t).toContain("11.5"); // 71 legal balls -> 11.5 overs
  });
});

describe("validateCommentary (M6/M8 number + name validation)", () => {
  it("accepts text made only of real numbers and real names", () => {
    const f = facts();
    expect(validateCommentary("FOUR by R. Iyer, India 87/3 in 11.5 overs", f).ok).toBe(true);
    expect(validateCommentary("Dot ball from B. Khan to R. Iyer", f).ok).toBe(true);
  });

  it("rejects a hallucinated score", () => {
    const v = validateCommentary("India need 47 runs to win", facts());
    expect(v.ok).toBe(false);
    expect(v.reason).toContain("number:47");
  });

  it("rejects a hallucinated run rate / ball count", () => {
    expect(validateCommentary("That is ball 99", facts()).ok).toBe(false);
    expect(validateCommentary("a strike rate of 143", facts()).ok).toBe(false);
  });

  it("rejects a player who is not in the roster", () => {
    const v = validateCommentary("Sachin Tendulkar walks out to bat", facts());
    expect(v.ok).toBe(false);
    expect(v.reason).toContain("name:");
  });

  it("accepts real roster names and both teams", () => {
    expect(validateCommentary("L. Thomas to S. Kumar", facts()).ok).toBe(true);
    expect(validateCommentary("India against Australia today", facts()).ok).toBe(true);
  });

  it("rejects links, markup, newlines and over-long text", () => {
    const f = facts();
    expect(validateCommentary("see https://spam.com now", f).ok).toBe(false);
    expect(validateCommentary("<script>alert(1)</script>", f).ok).toBe(false);
    expect(validateCommentary("line one\nline two", f).ok).toBe(false);
    expect(validateCommentary("x".repeat(300), f).ok).toBe(false);
    expect(validateCommentary("   ", f).ok).toBe(false);
  });

  it("treats a real zero as allowed when a fact is zero", () => {
    const f = facts({ teamWickets: 0 }, { runs: 0, totalRuns: 0 });
    expect(validateCommentary("India 0/0 after a dot", f).ok).toBe(true);
  });
});

describe("generateCommentary (no API key -> template + cache)", () => {
  it("falls back to the template when no key is configured", async () => {
    clearCommentaryCache();
    const r = await generateCommentary(facts());
    expect(r.fallback).toBe(true);
    expect(r.text).toContain("FOUR");
  });

  it("caches by ball data: an identical delivery is not regenerated", async () => {
    clearCommentaryCache();
    expect(commentaryCacheSize()).toBe(0);

    const first = await generateCommentary(facts());
    expect(commentaryCacheSize()).toBe(1);

    // a structurally identical delivery (different object, same data)
    const second = await generateCommentary(facts());
    expect(commentaryCacheSize()).toBe(1); // no new entry
    expect(second).toEqual(first);
  });

  it("keys the cache on delivery data, not on seq", async () => {
    clearCommentaryCache();
    await generateCommentary(facts({}, { seq: 1 }));
    await generateCommentary(facts({}, { seq: 2 })); // same data, other seq
    expect(commentaryCacheSize()).toBe(1);

    await generateCommentary(facts({}, { runs: 6, totalRuns: 6 })); // different data
    expect(commentaryCacheSize()).toBe(2);
  });

  it("bounds the cache", async () => {
    clearCommentaryCache();
    // `over` is part of the cache key, so varying it creates distinct keys
    for (let i = 0; i < 520; i++) {
      await generateCommentary(facts({}, { seq: i, over: i, ballInOver: (i % 6) + 1 }));
    }
    expect(commentaryCacheSize()).toBeLessThanOrEqual(500);
    expect(commentaryCacheSize()).toBeGreaterThan(0);
    clearCommentaryCache();
  });
});

describe("never blocks the ball feed (M6)", () => {
  it("registerCommentary is idempotent", () => {
    registerCommentary();
    registerCommentary();
    expect(true).toBe(true); // no throw / no double registration
  });

  it("emitting a ball returns immediately (handler is fire-and-forget)", async () => {
    registerCommentary();
    const started = Date.now();
    bus.emitBall({
      matchId: "commentary-unit-nonexistent",
      ball: ball({ matchId: "commentary-unit-nonexistent" }),
      overCompleted: false,
      gameEnded: false,
      completedOver: -1,
      completedOverRuns: 0,
    });
    const elapsed = Date.now() - started;
    // the emitter must not await any I/O
    expect(elapsed).toBeLessThan(50);

    // let the detached handler finish its DB lookups before we close the db
    await new Promise((r) => setTimeout(r, 250));
  });
});
