import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { initDb, closeDb } from "./helpers";
import { Match } from "../src/models/match";
import { Ball } from "../src/models/ball";
import { MatchSimulator, simLockKey } from "../src/services/simulator";
import { getPubSub, closePubSub } from "../src/redis";

/**
 * G1 - one bowler per match across instances.
 *
 * The lease protocol (acquire / renew / release) is verified directly against
 * the pub/sub abstraction, then exercised end-to-end with TWO MatchSimulator
 * objects for the same matchId: they share one lease exactly the way two
 * server processes share a Redis key.
 *
 * Under REDIS_URL the same code path runs against real Redis; the in-process
 * shim used in dev/test has identical semantics but is scoped to one process.
 */

const MATCH_ID = "g1-lock";
const KEY = simLockKey(MATCH_ID);
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

let simA: MatchSimulator;
let simB: MatchSimulator;

async function seqs(): Promise<number[]> {
  const balls = (await Ball.find({ matchId: MATCH_ID }).sort({ seq: 1 }).lean()) as { seq: number }[];
  return balls.map((b) => b.seq);
}

/** Contiguous 1..N with no duplicates. */
function expectContiguous(s: number[]) {
  expect(s.length).toBeGreaterThan(0);
  expect(new Set(s).size).toBe(s.length);
  expect(s).toEqual(s.map((_, i) => i + 1));
}

beforeAll(async () => {
  await initDb();
  await Match.create({
    _id: MATCH_ID,
    title: "G1 Lock Test",
    teamA: "Alpha",
    teamB: "Beta",
    venue: "Lock Ground",
    status: "live",
  });
});

afterAll(async () => {
  await simB?.stop();
  await simA?.stop();
  await closePubSub();
  await closeDb();
});

/* ------------------------------------------------------------------ */

describe("lease primitives", () => {
  const K = "kb:sim:test-lease";

  it("is exclusive: only one holder at a time", async () => {
    const ps = await getPubSub();
    const t1 = await ps.acquireLock(K, 1000);
    expect(t1).not.toBeNull();
    expect(await ps.acquireLock(K, 1000)).toBeNull();

    // only the owner may renew
    expect(await ps.renewLock(K, "some-other-token", 1000)).toBe(false);
    expect(await ps.renewLock(K, t1!, 1000)).toBe(true);

    // only the owner may release
    await ps.releaseLock(K, "some-other-token");
    expect(await ps.acquireLock(K, 1000)).toBeNull();
    await ps.releaseLock(K, t1!);
    expect(await ps.acquireLock(K, 1000)).not.toBeNull();
  });

  it("expires: an abandoned lease can be taken over", async () => {
    const ps = await getPubSub();
    const K2 = `${K}-ttl`;
    const t1 = await ps.acquireLock(K2, 40);
    expect(t1).not.toBeNull();

    await sleep(70); // past the TTL

    // renewal by the old owner fails once the lease has lapsed
    expect(await ps.renewLock(K2, t1!, 1000)).toBe(false);
    // and someone else can take it
    const t2 = await ps.acquireLock(K2, 1000);
    expect(t2).not.toBeNull();
    expect(t2).not.toBe(t1);
    await ps.releaseLock(K2, t2!);
  });
});

/* ------------------------------------------------------------------ */

describe("G1: two instances, one bowler", () => {
  beforeAll(async () => {
    simA = new MatchSimulator({ matchId: MATCH_ID, intervalMs: 60 });
    await simA.init();
  });

  it("the running instance takes the lease", async () => {
    simA.start();
    await sleep(400); // several ticks at 12 ms cadence

    const ps = await getPubSub();
    const probe = await ps.acquireLock(KEY, 500);
    if (probe) {
      // A never claimed it - hand it straight back so the story can continue,
      // then fail with a clear message rather than a confusing downstream error.
      await ps.releaseLock(KEY, probe);
      throw new Error("instance A never acquired the bowler lease");
    }

    expect((await seqs()).length).toBeGreaterThan(1);
  });

  it("a standby joining does not double the rate or break seq order", async () => {
    simB = new MatchSimulator({ matchId: MATCH_ID, intervalMs: 60 });
    await simB.init();
    simB.start();

    const before = (await seqs()).length;
    await sleep(1400);

    const s = await seqs();
    expectContiguous(s);

    const added = s.length - before;
    // 1400 ms at ~60 ms/ball => ~23 balls for a single bowler. Two independent
    // bowlers would approach double that; the lease must prevent it.
    expect(added).toBeGreaterThan(10);
    expect(added).toBeLessThan(35);
  });

  it("stopping the leader hands over promptly, with no seq gap", async () => {
    // A must still be the holder right up to the stop, otherwise the
    // handover below would be proving nothing.
    const ps = await getPubSub();
    expect(await ps.acquireLock(KEY, 500)).toBeNull();

    const before = (await seqs()).length;
    await simA.stop();

    // A released its lease on stop - well inside the 3000 ms TTL - so the
    // standby must be able to bowl again almost immediately. If A had merely
    // abandoned the key, B would be stuck until the TTL lapsed.
    await sleep(700);
    const s = await seqs();
    expect(s.length).toBeGreaterThan(before);
    expectContiguous(s);
  });
});
