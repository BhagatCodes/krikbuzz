import { Prediction } from "../models/prediction";
import { Ball } from "../models/ball";
import { User } from "../models/user";
import { overBucket, bucketPoints, Bucket } from "./scoring";
import { bus, BallEvent } from "../bus";
import { hub } from "../realtime/hub";
import { ballChannel, LeaderboardEnvelope } from "../envelope";

export interface LeaderboardEntry {
  userId: string;
  name: string;
  points: number;
  predictions: number;
  exact: number;
}

const ALL_BUCKETS: Bucket[] = ["0-5", "6-10", "11+"];

/**
 * Score one completed over. Idempotent: every update is guarded by
 * `scored: false`, so replaying the same over never double-counts (M4).
 *
 * - right bucket  -> +10
 * - adjacent      -> +3   (0-5 <-> 6-10 <-> 11+)
 * Over runs INCLUDE extras (totalRuns of every delivery in the over).
 */
export async function scoreCompletedOver(matchId: string, gameNo: number, over: number): Promise<number> {
  const agg = await Ball.aggregate<{ runs: number }>([
    { $match: { matchId, gameNo, over } },
    { $group: { _id: null, runs: { $sum: "$totalRuns" } } },
  ]);
  const overRuns = agg[0]?.runs ?? 0;
  const actual = overBucket(overRuns);
  const adjacent = ALL_BUCKETS.filter((b) => bucketPoints(b, actual) === 3);

  const base = { matchId, gameNo, over, scored: false };
  const exact = await Prediction.updateMany(
    { ...base, bucket: actual },
    { $set: { scored: true, exact: true }, $inc: { points: 10 } }
  );
  const near = await Prediction.updateMany(
    { ...base, bucket: { $in: adjacent } },
    { $set: { scored: true }, $inc: { points: 3 } }
  );
  const rest = await Prediction.updateMany({ ...base }, { $set: { scored: true } });
  return exact.modifiedCount + near.modifiedCount + rest.modifiedCount;
}

/** Points table for the current game of a match. */
export async function buildLeaderboard(matchId: string, gameNo: number): Promise<LeaderboardEntry[]> {
  const rows = await Prediction.aggregate<{ _id: string; points: number; predictions: number; exact: number }>([
    { $match: { matchId, gameNo } },
    {
      $group: {
        _id: "$userId",
        points: { $sum: "$points" },
        predictions: { $sum: 1 },
        exact: { $sum: { $cond: [{ $eq: ["$exact", true] }, 1, 0] } },
      },
    },
    { $sort: { points: -1, exact: -1, _id: 1 } },
  ]);
  if (rows.length === 0) return [];

  const users = await User.find({ _id: { $in: rows.map((r) => r._id) } }).lean();
  const names = new Map(users.map((u) => [String(u._id), u.name]));
  return rows.map((r) => ({
    userId: r._id,
    name: names.get(r._id) ?? "Fan",
    points: r.points,
    predictions: r.predictions,
    exact: r.exact,
  }));
}

/** Push the current leaderboard to every fan of the match. */
export async function broadcastLeaderboard(matchId: string, gameNo: number): Promise<void> {
  const entries = await buildLeaderboard(matchId, gameNo);
  const env: LeaderboardEnvelope = { type: "leaderboard", entries };
  await hub.publish(ballChannel(matchId), env);
}

let registered = false;

/**
 * Runs on the instance that bowled the ball (bus is in-process), so scoring
 * happens exactly once per over even with multiple instances.
 */
export function registerPredictionScoring(): void {
  if (registered) return;
  registered = true;
  bus.onBall((e: BallEvent) => {
    if (!e.overCompleted) return;
    void (async () => {
      await scoreCompletedOver(e.matchId, e.ball.gameNo, e.completedOver);
      await broadcastLeaderboard(e.matchId, e.ball.gameNo);
    })().catch((err) => console.error("[predictions] scoring failed:", err));
  });
}
