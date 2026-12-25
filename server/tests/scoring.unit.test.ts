import { describe, it, expect } from "vitest";
import {
  isLegalDelivery,
  totalRunsFor,
  ballsToOvers,
  runRate,
  overBucket,
  bucketPoints,
  applyDelivery,
  freshBattingState,
  BattingState,
  DeliveryInput,
  MAX_LEGAL_BALLS,
} from "../src/services/scoring";

const BATTERS = ["B1", "B2", "B3", "B4", "B5", "B6", "B7", "B8", "B9", "B10", "B11"];

function st(over?: Partial<BattingState>): BattingState {
  return { ...freshBattingState(BATTERS, "B1", "B2"), ...over };
}

describe("legal balls (M2)", () => {
  it("wides and no-balls are not legal deliveries", () => {
    expect(isLegalDelivery("wd")).toBe(false);
    expect(isLegalDelivery("nb")).toBe(false);
    expect(isLegalDelivery("bye")).toBe(true);
    expect(isLegalDelivery("legbye")).toBe(true);
    expect(isLegalDelivery(null)).toBe(true);
  });

  it("wides and no-balls add runs to the total", () => {
    expect(totalRunsFor({ runs: 0, extra: "wd", extraRuns: 1 })).toBe(1);
    expect(totalRunsFor({ runs: 4, extra: "nb", extraRuns: 1 })).toBe(5);
    expect(totalRunsFor({ runs: 0, extra: null, extraRuns: 0 })).toBe(0);
  });
});

describe("overs and run rate", () => {
  it("formats overs from legal balls only", () => {
    expect(ballsToOvers(0)).toBe("0.0");
    expect(ballsToOvers(7)).toBe("1.1");
    expect(ballsToOvers(119)).toBe("19.5");
    expect(ballsToOvers(120)).toBe("20.0");
  });

  it("run rate is exact runs per over", () => {
    expect(runRate(0, 0)).toBe(0);
    expect(runRate(50, 60)).toBe(5); // 10 overs
    expect(runRate(1, 1)).toBe(6); // 1 run off 1 ball = 6.00 rpo
    expect(runRate(10, 3)).toBe(20); // 0.5 overs
  });
});

describe("prediction buckets (M4)", () => {
  it("buckets over runs (extras included)", () => {
    expect(overBucket(0)).toBe("0-5");
    expect(overBucket(5)).toBe("0-5");
    expect(overBucket(6)).toBe("6-10");
    expect(overBucket(10)).toBe("6-10");
    expect(overBucket(11)).toBe("11+");
    expect(overBucket(30)).toBe("11+");
  });

  it("scores 10 for exact, 3 for adjacent, 0 otherwise", () => {
    expect(bucketPoints("0-5", "0-5")).toBe(10);
    expect(bucketPoints("6-10", "6-10")).toBe(10);
    expect(bucketPoints("11+", "11+")).toBe(10);

    expect(bucketPoints("0-5", "6-10")).toBe(3);
    expect(bucketPoints("6-10", "0-5")).toBe(3);
    expect(bucketPoints("6-10", "11+")).toBe(3);
    expect(bucketPoints("11+", "6-10")).toBe(3);

    expect(bucketPoints("0-5", "11+")).toBe(0);
    expect(bucketPoints("11+", "0-5")).toBe(0);
  });
});

describe("applyDelivery - over counting", () => {
  it("counts only legal balls toward the over", () => {
    const s = st();
    applyDelivery(s, { runs: 0, extra: "wd", extraRuns: 1, wicket: null });
    applyDelivery(s, { runs: 1, extra: "nb", extraRuns: 1, wicket: null });
    expect(s.legalBallsInOver).toBe(0);
    expect(s.legalBalls).toBe(0);
    expect(s.runs).toBe(3); // 1 wide + 1 off bat + 1 no-ball penalty
    // now 6 legal balls
    for (let i = 0; i < 6; i++) applyDelivery(s, { runs: 0, extra: null, extraRuns: 0, wicket: null });
    expect(s.legalBallsInOver).toBe(0); // rolled over
    expect(s.over).toBe(1);
    expect(s.runs).toBe(3); // wides did not affect ball counting
  });

  it("completes an over exactly at the 6th legal ball, even with extras mixed in", () => {
    const s = st();
    let completed = 0;
    const deliveries: DeliveryInput[] = [
      { runs: 1, extra: null, extraRuns: 0, wicket: null },
      { runs: 0, extra: "wd", extraRuns: 1, wicket: null },
      { runs: 4, extra: null, extraRuns: 0, wicket: null },
      { runs: 0, extra: null, extraRuns: 0, wicket: null },
      { runs: 2, extra: null, extraRuns: 0, wicket: null },
      { runs: 0, extra: null, extraRuns: 0, wicket: null },
      { runs: 6, extra: null, extraRuns: 0, wicket: null }, // 6th legal ball
    ];
    for (const d of deliveries) {
      const out = applyDelivery(s, d);
      if (out.overCompleted) completed++;
    }
    expect(completed).toBe(1);
    expect(s.over).toBe(1);
    expect(s.legalBallsInOver).toBe(0);
    expect(s.runs).toBe(14); // 1 + 1 wide + 4 + 0 + 2 + 0 + 6
  });

  it("reports completed over runs including extras", () => {
    const s = st();
    let res: { completedOver: number; completedOverRuns: number } | null = null;
    // 7 deliveries: 6 legal + 1 wide in the middle -> over completes
    for (let i = 0; i < 7; i++) {
      const d =
        i === 2
          ? { runs: 0, extra: "wd" as const, extraRuns: 1, wicket: null }
          : { runs: 2, extra: null, extraRuns: 0, wicket: null };
      const out = applyDelivery(s, d);
      if (out.overCompleted) res = { completedOver: out.completedOver, completedOverRuns: out.completedOverRuns };
    }
    expect(res).toEqual({ completedOver: 0, completedOverRuns: 13 }); // 6x2 runs + 1 wide
  });
});

describe("applyDelivery - strike rotation", () => {
  it("rotates on odd runs", () => {
    const s = st();
    applyDelivery(s, { runs: 1, extra: null, extraRuns: 0, wicket: null });
    expect(s.striker).toBe("B2");
    expect(s.nonStriker).toBe("B1");
    applyDelivery(s, { runs: 1, extra: null, extraRuns: 0, wicket: null });
    expect(s.striker).toBe("B1");
  });

  it("does not rotate on even runs", () => {
    const s = st();
    applyDelivery(s, { runs: 2, extra: null, extraRuns: 0, wicket: null });
    expect(s.striker).toBe("B1");
    applyDelivery(s, { runs: 4, extra: null, extraRuns: 0, wicket: null });
    expect(s.striker).toBe("B1");
  });

  it("does not rotate on a wicket; the new batter takes strike", () => {
    const s = st();
    const out = applyDelivery(s, { runs: 0, extra: null, extraRuns: 0, wicket: { player: "B1", how: "bowled" } });
    expect(s.wickets).toBe(1);
    expect(s.striker).toBe("B3"); // next in order
    expect(s.nonStriker).toBe("B2");
    expect(out.newBatter).toBe("B3");
    expect(s.nextBatterIdx).toBe(3);
  });

  it("changes strike at the end of an over", () => {
    const s = st();
    for (let i = 0; i < 6; i++) applyDelivery(s, { runs: 0, extra: null, extraRuns: 0, wicket: null });
    expect(s.striker).toBe("B2");
    expect(s.nonStriker).toBe("B1");
  });
});

describe("applyDelivery - innings end", () => {
  it("ends after 10 wickets", () => {
    const s = st();
    let ended = false;
    for (let i = 0; i < 10; i++) {
      const out = applyDelivery(s, { runs: 0, extra: null, extraRuns: 0, wicket: { player: s.striker, how: "bowled" } });
      ended = out.inningsEnded;
    }
    expect(s.wickets).toBe(10);
    expect(ended).toBe(true);
  });

  it("ends after 120 legal balls (20 overs)", () => {
    const s = st();
    let ended = false;
    for (let i = 0; i < MAX_LEGAL_BALLS; i++) {
      const out = applyDelivery(s, { runs: 0, extra: null, extraRuns: 0, wicket: null });
      ended = out.inningsEnded;
    }
    expect(s.legalBalls).toBe(120);
    expect(s.over).toBe(20);
    expect(ended).toBe(true);
  });

  it("wides at the death do not end the innings early", () => {
    const s = st({ legalBalls: 119, over: 19, legalBallsInOver: 5 });
    const out = applyDelivery(s, { runs: 0, extra: "wd", extraRuns: 1, wicket: null });
    expect(out.inningsEnded).toBe(false); // still only 119 legal balls
    const out2 = applyDelivery(s, { runs: 0, extra: null, extraRuns: 0, wicket: null });
    expect(out2.inningsEnded).toBe(true);
  });
});
