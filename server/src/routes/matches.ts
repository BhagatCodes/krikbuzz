import { Router } from "express";
import { Match } from "../models/match";
import { MatchState, MAX_OVERS } from "../models/matchState";
import { ballsToOvers, runRate, MAX_LEGAL_BALLS } from "../services/scoring";
import { HttpError } from "../middleware/error";

export const matchesRouter = Router();

function stateView(m: { _id: string; title: string; teamA: string; teamB: string; venue: string; status: string }, s: Record<string, unknown> | null) {
  const runs = (s?.runs as number) ?? 0;
  const wickets = (s?.wickets as number) ?? 0;
  const legalBalls = (s?.totalLegalBalls as number) ?? 0;
  return {
    id: m._id,
    title: m.title,
    venue: m.venue,
    status: m.status,
    teams: { batting: m.teamA, bowling: m.teamB },
    gameNo: (s?.gameNo as number) ?? 1,
    score: { runs, wickets },
    overs: ballsToOvers(legalBalls),
    legalBalls,
    maxLegalBalls: MAX_LEGAL_BALLS,
    runRate: runRate(runs, legalBalls),
    currentOver: (s?.over as number) ?? 0,
    openOver: (s?.openOver as number) ?? 0,
    maxOvers: MAX_OVERS,
    striker: (s?.striker as string) ?? "",
    nonStriker: (s?.nonStriker as string) ?? "",
    bowler: (s?.bowler as string) ?? "",
    lastCompletedOver: (s?.lastCompletedOver as number) ?? -1,
    lastOverRuns: (s?.lastOverRuns as number) ?? 0,
    ballsThisGame: (s?.ballsThisGame as number) ?? 0,
    seq: (s?.seq as number) ?? 0,
    paused: (s?.paused as boolean) ?? false,
    inningsDone: (s?.betweenGames as boolean) ?? false,
    nextBallAt: (s?.nextBallAt as Date) ?? null,
  };
}

matchesRouter.get("/matches", async (_req, res, next) => {
  try {
    const matches = await Match.find().sort({ _id: 1 }).lean();
    const states = await MatchState.find({ _id: { $in: matches.map((m) => m._id) } }).lean();
    const byId = new Map(states.map((s) => [s._id, s]));
    res.json({ matches: matches.map((m) => stateView(m, (byId.get(m._id) as unknown as Record<string, unknown>) ?? null)) });
  } catch (e) {
    next(e);
  }
});

matchesRouter.get("/matches/:id", async (req, res, next) => {
  try {
    const m = await Match.findById(req.params.id).lean();
    if (!m) throw new HttpError(404, "not_found", "Match not found");
    const s = await MatchState.findById(m._id).lean();
    res.json({ match: stateView(m, (s as unknown as Record<string, unknown>) ?? null) });
  } catch (e) {
    next(e);
  }
});
