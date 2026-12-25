import { Router } from "express";
import { z } from "zod";
import { Match } from "../models/match";
import { MatchState, MAX_OVERS } from "../models/matchState";
import { Prediction, IPrediction } from "../models/prediction";
import { requireAuth } from "../middleware/auth";
import { HttpError } from "../middleware/error";
import { buildLeaderboard, broadcastLeaderboard } from "../services/predictions";

export const predictionsRouter = Router();

const predictSchema = z.object({
  innings: z.number().int().min(0).max(1),
  over: z.number().int().min(0).max(MAX_OVERS - 1),
  bucket: z.enum(["0-5", "6-10", "11+"]),
});

function predictionJson(p: IPrediction) {
  return { innings: p.innings, over: p.over, bucket: p.bucket, points: p.points, scored: p.scored };
}

/**
 * POST /api/matches/:id/predictions {innings, over, bucket}
 *
 * Open ONLY for the next over (state.openOver); locked the moment the first
 * delivery of that over is bowled. One per fan per over (unique index).
 */
predictionsRouter.post("/matches/:id/predictions", requireAuth, async (req, res, next) => {
  try {
    const body = predictSchema.parse(req.body);
    const matchId = String(req.params.id);

    const match = await Match.exists({ _id: matchId });
    if (!match) throw new HttpError(404, "not_found", "Match not found");

    const state = await MatchState.findById(matchId).lean();
    if (!state) throw new HttpError(404, "not_found", "Match state not found");

    if (state.openOver >= MAX_OVERS || body.over !== state.openOver) {
      throw new HttpError(
        409,
        "locked",
        state.openOver >= MAX_OVERS
          ? "The innings is complete - no over is open for predictions."
          : `Predictions for over ${body.over + 1} are locked. Open now: over ${state.openOver + 1}.`
      );
    }

    let created: IPrediction;
    try {
      created = await Prediction.create({
        matchId,
        gameNo: state.gameNo,
        innings: body.innings,
        over: body.over,
        userId: req.user!.id,
        bucket: body.bucket,
      });
    } catch (err: unknown) {
      if ((err as { code?: number })?.code === 11000) {
        throw new HttpError(409, "duplicate", "You already predicted this over.");
      }
      throw err;
    }

    await broadcastLeaderboard(matchId, state.gameNo);
    res.status(201).json({ prediction: predictionJson(created) });
  } catch (e) {
    next(e);
  }
});

/** GET /api/matches/:id/leaderboard - live points table for the current game. */
predictionsRouter.get("/matches/:id/leaderboard", async (req, res, next) => {
  try {
    const matchId = String(req.params.id);
    const match = await Match.exists({ _id: matchId });
    if (!match) throw new HttpError(404, "not_found", "Match not found");
    const state = await MatchState.findById(matchId).lean();
    const gameNo = state?.gameNo ?? 1;
    const leaderboard = await buildLeaderboard(matchId, gameNo);
    res.json({ leaderboard, gameNo });
  } catch (e) {
    next(e);
  }
});

/** My predictions for the current game (UI helper; extra endpoint). */
predictionsRouter.get("/matches/:id/predictions", requireAuth, async (req, res, next) => {
  try {
    const matchId = String(req.params.id);
    const match = await Match.exists({ _id: matchId });
    if (!match) throw new HttpError(404, "not_found", "Match not found");
    const state = await MatchState.findById(matchId).lean();
    const gameNo = state?.gameNo ?? 1;
    const mine = await Prediction.find({ matchId, gameNo, userId: req.user!.id }).sort({ over: 1 }).lean();
    res.json({
      predictions: mine.map((p) => ({ over: p.over, bucket: p.bucket, points: p.points, scored: p.scored })),
      openOver: state?.openOver ?? 0,
      gameNo,
    });
  } catch (e) {
    next(e);
  }
});
