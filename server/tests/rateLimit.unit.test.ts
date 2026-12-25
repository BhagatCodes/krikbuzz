import { describe, it, expect } from "vitest";
import { SlidingWindowRateLimiter } from "../src/middleware/rateLimit";

describe("SlidingWindowRateLimiter", () => {
  it("allows exactly `limit` hits inside the window", () => {
    let t = 1_000_000;
    const rl = new SlidingWindowRateLimiter(5, 10_000, () => t);
    for (let i = 0; i < 5; i++) expect(rl.hit("k")).toBe(true);
    expect(rl.hit("k")).toBe(false);
  });

  it("slides: old hits expire and free up quota", () => {
    let t = 1_000_000;
    const rl = new SlidingWindowRateLimiter(2, 10_000, () => t);
    expect(rl.hit("k")).toBe(true); // hit 1
    expect(rl.hit("k")).toBe(true); // hit 2 - limit reached
    expect(rl.hit("k")).toBe(false); // no quota left
    t += 10_001; // window passes - both hits expire
    expect(rl.hit("k")).toBe(true);
  });

  it("does not slide before the window elapses", () => {
    let t = 1_000_000;
    const rl = new SlidingWindowRateLimiter(2, 10_000, () => t);
    rl.hit("k");
    t += 9_999;
    rl.hit("k");
    expect(rl.hit("k")).toBe(false);
    t += 2;
    expect(rl.hit("k")).toBe(true);
  });

  it("keys are independent", () => {
    let t = 1_000_000;
    const rl = new SlidingWindowRateLimiter(1, 10_000, () => t);
    expect(rl.hit("a")).toBe(true);
    expect(rl.hit("a")).toBe(false);
    expect(rl.hit("b")).toBe(true);
  });

  it("reports Retry-After via retryAfterMs", () => {
    let t = 1_000_000;
    const rl = new SlidingWindowRateLimiter(1, 10_000, () => t);
    rl.hit("k");
    expect(rl.retryAfterMs("k")).toBe(10_000);
    t += 4_000;
    expect(rl.retryAfterMs("k")).toBe(6_000);
  });
});
