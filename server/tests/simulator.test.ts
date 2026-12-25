import { describe, it, expect, beforeEach, beforeAll, afterAll } from "vitest";
import mongoose from "mongoose";
import { MatchSimulator } from "../src/services/simulator";
import { Ball } from "../src/models/ball";
import { MatchState } from "../src/models/matchState";
import { initDb, closeDb } from "./helpers";

let counter = 0;
function newMatchId(): string {
  counter += 1;
  return `simtest-${Date.now()}-${counter}`;
}

/** Always returns the same roll -> deterministic outcome. */
const fixed = (r: number) => () => r;

beforeAll(async () => {
  await initDb();
});
afterAll(async () => {
  await closeDb();
});

beforeEach(async () => {
  const collections = await mongoose.connection.db!.collections();
  await Promise.all(collections.map((c) => c.deleteMany({})));
});

describe("simulator basics", () => {
  it("bowls one ball at a time with strictly increasing seq", async () => {
    const id = newMatchId();
    const sim = new MatchSimulator({ matchId: id, rand: fixed(0.2) }); // 0.2 => dot ball
    await sim.init();

    const seqs: number[] = [];
    for (let i = 0; i < 5; i++) {
      const ball = await sim.step();
      expect(ball).not.toBeNull();
      seqs.push(ball!.seq);
    }
    expect(seqs).toEqual([1, 2, 3, 4, 5]);
    expect(sim.getState().runs).toBe(0);
    expect(sim.getState().ballsThisGame).toBe(5);
  });

  it("wides add runs but never count as legal balls (M2)", async () => {
    const id = newMatchId();
    const sim = new MatchSimulator({ matchId: id, rand: fixed(0.01) }); // always wide
    await sim.init();
    for (let i = 0; i < 4; i++) await sim.step();
    const st = sim.getState();
    expect(st.runs).toBe(4);
    expect(st.totalLegalBalls).toBe(0);
    expect(st.legalBallsInOver).toBe(0);
    expect(st.over).toBe(0);
    expect(st.openOver).toBe(1); // over 0 is locked after its first delivery
  });

  it("counts overs exactly: 6 legal balls complete an over", async () => {
    const id = newMatchId();
    const sim = new MatchSimulator({ matchId: id, rand: fixed(0.2) }); // dots
    await sim.init();
    for (let i = 0; i < 6; i++) await sim.step();
    const st = sim.getState();
    expect(st.over).toBe(1);
    expect(st.legalBallsInOver).toBe(0);
    expect(st.totalLegalBalls).toBe(6);
    expect(st.lastCompletedOver).toBe(0);
    expect(st.openOver).toBe(1);
  });
});

describe("simulator games (M: looping demo)", () => {
  it("ends an innings after 20 overs and starts a new game without resetting seq", async () => {
    const id = newMatchId();
    const sim = new MatchSimulator({ matchId: id, rand: fixed(0.2) }); // dots forever
    await sim.init();

    for (let i = 0; i < 120; i++) await sim.step();
    expect(sim.getState().betweenGames).toBe(true); // innings done, awaiting reset
    const seqAtEnd = sim.getState().seq;
    expect(seqAtEnd).toBe(120);

    await sim.step(); // the reset tick
    const st = sim.getState();
    expect(st.gameNo).toBe(2);
    expect(st.runs).toBe(0);
    expect(st.wickets).toBe(0);
    expect(st.over).toBe(0);
    expect(st.seq).toBe(120); // seq NEVER resets between loops

    const ball = await sim.step();
    expect(ball!.seq).toBe(121);
    expect(ball!.gameNo).toBe(2);

    // old game's balls are untouched
    const oldBalls = await Ball.find({ matchId: id, gameNo: 1 }).sort({ seq: 1 });
    expect(oldBalls.length).toBe(120);
    expect(oldBalls[0].seq).toBe(1);
  });

  it("ends an innings after 10 wickets", async () => {
    const id = newMatchId();
    // sequence: first roll always produces a wicket (0.08 <= r < 0.12)
    const rolls = [0.1];
    let i = 0;
    const sim = new MatchSimulator({ matchId: id, rand: () => rolls[i++ % rolls.length] ?? 0.1 });
    await sim.init();
    for (let b = 0; b < 10; b++) await sim.step();
    expect(sim.getState().wickets).toBe(10);
    expect(sim.getState().betweenGames).toBe(true);
  });
});

describe("simulator restart resume (M: resume after server restart)", () => {
  it("rebuilds state from stored balls when state falls behind", async () => {
    const id = newMatchId();
    const simA = new MatchSimulator({ matchId: id, rand: fixed(0.7) }); // 1 run each
    await simA.init();
    for (let i = 0; i < 7; i++) await simA.step();
    expect(simA.getState().seq).toBe(7);
    expect(simA.getState().runs).toBe(7);

    // Simulate a crash between "ball persisted" and "state persisted":
    // roll the state doc back to seq 3 / 0 runs.
    await MatchState.updateOne({ _id: id }, { $set: { seq: 3, runs: 0, ballsThisGame: 3, totalLegalBalls: 0 } });

    const simB = new MatchSimulator({ matchId: id, rand: fixed(0.7) });
    await simB.init();
    const st = simB.getState();
    expect(st.seq).toBe(7); // reconciled forward from stored balls
    expect(st.runs).toBe(7); // score rebuilt exactly
    expect(st.ballsThisGame).toBe(7);

    const next = await simB.step();
    expect(next!.seq).toBe(8); // continues, no gap, no duplicate
  });

  it("resumes cleanly after a normal restart (same persisted state)", async () => {
    const id = newMatchId();
    const simA = new MatchSimulator({ matchId: id, rand: fixed(0.2) });
    await simA.init();
    for (let i = 0; i < 6; i++) await simA.step(); // exactly one over

    const simB = new MatchSimulator({ matchId: id, rand: fixed(0.2) });
    await simB.init();
    const st = simB.getState();
    expect(st.over).toBe(1);
    expect(st.totalLegalBalls).toBe(6);
    expect(st.seq).toBe(6);

    const ball = await simB.step();
    expect(ball!.seq).toBe(7);
    expect(ball!.over).toBe(1);
    expect(ball!.gameNo).toBe(1);
  });

  it("prediction lock state (openOver) survives a restart", async () => {
    const id = newMatchId();
    const simA = new MatchSimulator({ matchId: id, rand: fixed(0.2) });
    await simA.init();
    await simA.step(); // first delivery of over 0
    expect(simA.getState().openOver).toBe(1);

    const simB = new MatchSimulator({ matchId: id, rand: fixed(0.2) });
    await simB.init();
    expect(simB.getState().openOver).toBe(1);
  });
});

describe("admin controls", () => {
  it("pause stops bowling; resume restarts it", async () => {
    const id = newMatchId();
    const sim = new MatchSimulator({ matchId: id, rand: fixed(0.2) });
    await sim.init();
    await sim.setPaused(true);
    expect(await sim.step(false)).toBeNull();
    await sim.setPaused(false);
    expect(await sim.step(false)).not.toBeNull();
  });
});
