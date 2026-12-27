import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { initDb, closeDb } from "./helpers";
import { Ball } from "../src/models/ball";
import { Prediction } from "../src/models/prediction";
import { User } from "../src/models/user";
import { scoreCompletedOver } from "../src/services/predictions";
import { Bucket } from "../src/services/scoring";

const MATCH_ID = "pred-unit";

async function seedOver(matchId: string, gameNo: number, over: number, totals: number[]): Promise<void> {
  // totals = totalRuns of each delivery in the over (extras included)
  const docs = totals.map((totalRuns, i) => ({
    matchId,
    seq: over * 100 + i + 1,
    gameNo,
    over,
    ballInOver: i + 1,
    legal: true,
    batsman: "Batter A",
    nonStriker: "Batter B",
    bowler: "Bowler X",
    runs: totalRuns,
    extra: null,
    extraRuns: 0,
    totalRuns,
    wicket: null,
    ts: new Date(Date.now() + i),
  }));
  await Ball.insertMany(docs);
}

async function seedPrediction(
  matchId: string,
  gameNo: number,
  over: number,
  userId: string,
  bucket: Bucket
): Promise<void> {
  await Prediction.create({ matchId, gameNo, over, innings: 0, userId, bucket });
}

let userId: string;

beforeAll(async () => {
  await initDb();
  const user = await User.create({
    email: `pred-unit-${Date.now()}@test.dev`,
    password: "x",
    name: "Unit Fan",
    role: "fan",
  });
  userId = String(user._id);
});

afterAll(async () => {
  await closeDb();
});

describe("scoreCompletedOver (M4 idempotent scoring)", () => {
  it("awards 10 exact / 3 adjacent / 0 otherwise, extras included", async () => {
    const matchId = "pred-unit-a";
    // over totals: 2+1+0+1+1+0 = 5 runs -> bucket "0-5"
    await seedOver(matchId, 1, 0, [2, 1, 0, 1, 1, 0]);
    await seedPrediction(matchId, 1, 0, userId, "0-5"); // exact
    const other = await User.create({ email: `adj-${Date.now()}@test.dev`, password: "x", name: "Adj", role: "fan" });
    await seedPrediction(matchId, 1, 0, String(other._id), "6-10"); // adjacent
    const third = await User.create({ email: `far-${Date.now()}@test.dev`, password: "x", name: "Far", role: "fan" });
    await seedPrediction(matchId, 1, 0, String(third._id), "11+"); // far (0-5 and 11+ are not adjacent)

    const scored = await scoreCompletedOver(matchId, 1, 0);
    expect(scored).toBe(3);

    const exact = await Prediction.findOne({ matchId, over: 0, userId });
    const adjacent = await Prediction.findOne({ matchId, over: 0, userId: other._id });
    const far = await Prediction.findOne({ matchId, over: 0, userId: third._id });

    expect(exact!.points).toBe(10);
    expect(exact!.exact).toBe(true);
    expect(exact!.scored).toBe(true);
    expect(adjacent!.points).toBe(3);
    expect(adjacent!.exact).toBe(false);
    expect(far!.points).toBe(0);
    expect(far!.scored).toBe(true);
  });

  it("is idempotent: replaying the same over never double-counts", async () => {
    const matchId = "pred-unit-b";
    await seedOver(matchId, 1, 0, [3, 3, 3]); // 9 runs -> "6-10"
    await seedPrediction(matchId, 1, 0, userId, "6-10");

    await scoreCompletedOver(matchId, 1, 0);
    await scoreCompletedOver(matchId, 1, 0); // replay
    await scoreCompletedOver(matchId, 1, 0); // replay again

    const doc = await Prediction.findOne({ matchId, over: 0, userId }).lean();
    expect(doc!.points).toBe(10); // still exactly 10, not 30
    expect(doc!.exact).toBe(true);
  });

  it("scores wides/no-balls as part of the over total", async () => {
    const matchId = "pred-unit-c";
    // 6 runs off bat + 2 wides = 8 total -> "6-10"
    await seedOver(matchId, 1, 0, [1, 1, 1, 1, 1, 1, 2, 2]);
    await seedPrediction(matchId, 1, 0, userId, "6-10");
    await scoreCompletedOver(matchId, 1, 0);
    const doc = await Prediction.findOne({ matchId, over: 0, userId }).lean();
    expect(doc!.points).toBe(10);
  });

  it("scores each over independently", async () => {
    const matchId = "pred-unit-d";
    await seedOver(matchId, 1, 0, [1, 1, 1]); // 3 runs -> 0-5
    await seedOver(matchId, 1, 1, [4, 4, 4]); // 12 runs -> 11+
    await seedPrediction(matchId, 1, 0, userId, "0-5");
    const other = await User.create({ email: `ov2-${Date.now()}@test.dev`, password: "x", name: "Ov2", role: "fan" });
    await Prediction.create({ matchId, gameNo: 1, over: 1, innings: 0, userId: other._id, bucket: "11+" });

    await scoreCompletedOver(matchId, 1, 0);
    await scoreCompletedOver(matchId, 1, 1);

    const over0 = await Prediction.findOne({ matchId, over: 0, userId }).lean();
    const over1 = await Prediction.findOne({ matchId, over: 1, userId: other._id }).lean();
    expect(over0!.points).toBe(10);
    expect(over1!.points).toBe(10);
  });
});
