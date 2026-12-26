import { describe, it, expect } from "vitest";
import { SlidingWindowRateLimiter } from "../src/middleware/rateLimit";
import { blocklistCheck, moderateText, setLlmModerator, resetLlmModerator, Verdict } from "../src/services/moderation";

describe("chat sliding budget (5 per 10s, M5)", () => {
  it("lets a fan send exactly 5 messages in the window, then 429s", () => {
    let t = 5_000_000;
    // same construction the route uses
    const rl = new SlidingWindowRateLimiter(5, 10_000, () => t);
    const key = "chat:user-1";
    for (let i = 0; i < 5; i++) expect(rl.hit(key)).toBe(true);
    expect(rl.hit(key)).toBe(false);
  });

  it("is a true sliding window: quota frees as old messages age out", () => {
    let t = 5_000_000;
    const rl = new SlidingWindowRateLimiter(5, 10_000, () => t);
    const key = "chat:user-1";

    // five messages one second apart: t = 5_000_000 ... 5_004_000
    for (let i = 0; i < 5; i++) {
      rl.hit(key);
      t += 1_000;
    }
    t = 5_005_000;
    expect(rl.hit(key)).toBe(false); // all 5 still inside the 10s window

    // 10s after the FIRST message it expires -> exactly one slot frees up
    t = 5_010_001;
    expect(rl.hit(key)).toBe(true);
    expect(rl.hit(key)).toBe(false);

    // once every original message has aged out, the full budget is back
    t = 5_015_001;
    expect(rl.hit(key)).toBe(true);
    expect(rl.hit(key)).toBe(true);
  });

  it("budgets are per fan (one fan flooding does not lock others out)", () => {
    let t = 5_000_000;
    const rl = new SlidingWindowRateLimiter(5, 10_000, () => t);
    for (let i = 0; i < 6; i++) rl.hit("chat:fan-a");
    expect(rl.hit("chat:fan-a")).toBe(false);
    expect(rl.hit("chat:fan-b")).toBe(true);
  });

  it("reports Retry-After for the blocked message", () => {
    let t = 5_000_000;
    const rl = new SlidingWindowRateLimiter(5, 10_000, () => t);
    const key = "chat:user-1";
    for (let i = 0; i < 5; i++) rl.hit(key);
    rl.hit(key); // denied
    expect(rl.retryAfterMs(key)).toBeGreaterThan(0);
    expect(rl.retryAfterMs(key)).toBeLessThanOrEqual(10_000);
  });
});

describe("blocklist (deterministic, offline)", () => {
  it("passes ordinary fan chat", () => {
    expect(blocklistCheck("What a knock by R. Iyer!")).toEqual({ ok: true });
    expect(blocklistCheck("India needs 9 off 6 - tense!")).toEqual({ ok: true });
    expect(blocklistCheck("Check https://example.com for scores")).toEqual({ ok: true }); // 1 link ok
  });

  it("flags abusive language", () => {
    const v = blocklistCheck("you are an idiot");
    expect(v.ok).toBe(false);
    expect((v as { reason: string }).reason).toMatch(/abusive/i);
  });

  it("flags self-harm encouragement", () => {
    expect(blocklistCheck("kys").ok).toBe(false);
    expect(blocklistCheck("just kill yourself").ok).toBe(false);
  });

  it("flags spam and link floods", () => {
    expect(blocklistCheck("free money click now").ok).toBe(false);
    expect(blocklistCheck("see https://a.com and https://b.com").ok).toBe(false);
  });

  it("is case-insensitive and ignores surrounding punctuation", () => {
    expect(blocklistCheck("IDIOT!").ok).toBe(false);
    expect(blocklistCheck("What an Idiot, honestly.").ok).toBe(false);
  });
});

describe("moderation pipeline (fails open, M5/M8)", () => {
  it("short-circuits on the blocklist without calling the LLM", async () => {
    let called = false;
    setLlmModerator(async () => {
      called = true;
      return { ok: true };
    });
    const v = await moderateText("you are an idiot");
    expect(v.ok).toBe(false);
    expect(called).toBe(false); // blocklist ran first - no LLM round trip
    resetLlmModerator();
  });

  it("accepts when the LLM says the message is clean", async () => {
    setLlmModerator(async () => ({ ok: true }));
    expect(await moderateText("nice batting!")).toEqual({ ok: true });
    resetLlmModerator();
  });

  it("rejects when the LLM flags the message (422 path)", async () => {
    setLlmModerator(async (): Promise<Verdict> => ({ ok: false, reason: "Flagged by the model." }));
    const v = await moderateText("some message that only the model dislikes");
    expect(v.ok).toBe(false);
    expect((v as { reason: string }).reason).toBe("Flagged by the model.");
    resetLlmModerator();
  });

  it("FAILS OPEN when the LLM times out (AbortError)", async () => {
    setLlmModerator(async () => {
      const err = new Error("The operation was aborted");
      err.name = "AbortError"; // exactly what fetch rejects with on timeout
      throw err;
    });
    expect(await moderateText("hello")).toEqual({ ok: true });
    resetLlmModerator();
  });

  it("FAILS OPEN when the LLM throws", async () => {
    setLlmModerator(async () => {
      throw new Error("boom");
    });
    expect(await moderateText("hello")).toEqual({ ok: true });
    resetLlmModerator();
  });

  it("never throws out of the pipeline", async () => {
    setLlmModerator(async () => {
      throw new Error("unexpected");
    });
    await expect(moderateText("anything at all")).resolves.toEqual({ ok: true });
    resetLlmModerator();
  });
});
