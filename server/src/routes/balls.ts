import { Router } from "express";
import { z } from "zod";
import { Match } from "../models/match";
import { Ball, IBall } from "../models/ball";
import { HttpError } from "../middleware/error";
import { requireAuth, requireRole } from "../middleware/auth";
import { getSimulator, getSimulatorSync } from "../services/simulator";

export const ballsRouter = Router();

function ballJson(b: IBall) {
  return {
    seq: b.seq,
    gameNo: b.gameNo,
    over: b.over,
    ballInOver: b.ballInOver,
    legal: b.legal,
    batsman: b.batsman,
    nonStriker: b.nonStriker,
    bowler: b.bowler,
    runs: b.runs,
    extra: b.extra ?? null,
    extraRuns: b.extraRuns,
    totalRuns: b.totalRuns,
    wicket: b.wicket ?? null,
    ts: b.ts instanceof Date ? b.ts.toISOString() : b.ts,
  };
}

/** GET /api/matches/:id/balls?since=<seq> -> all balls after seq, ascending. */
ballsRouter.get("/matches/:id/balls", async (req, res, next) => {
  try {
    const matchId = String(req.params.id);
    const match = await Match.exists({ _id: matchId });
    if (!match) throw new HttpError(404, "not_found", "Match not found");

    const sinceRaw = req.query.since;
    let since = 0;
    if (sinceRaw !== undefined) {
      const n = Number(sinceRaw);
      if (!Number.isFinite(n) || n < 0) {
        throw new HttpError(400, "validation", "since must be a non-negative integer");
      }
      since = Math.floor(n);
    }

    const balls = await Ball.find({ matchId, seq: { $gt: since } })
      .sort({ seq: 1 })
      .limit(20000)
      .lean();

    res.json({ balls: balls.map(ballJson) });
  } catch (e) {
    next(e);
  }
});

/* ------------------------------------------------------------------ */
/* Admin simulator control (contract: POST /api/matches/:id/simulate)  */
/* ------------------------------------------------------------------ */

const simulateSchema = z.object({
  action: z.enum(["start", "pause", "step", "reset"]),
});

ballsRouter.post(
  "/matches/:id/simulate",
  requireAuth,
  requireRole("admin"),
  async (req, res, next) => {
    try {
      const { action } = simulateSchema.parse(req.body);
      const matchId = String(req.params.id);
      const match = await Match.exists({ _id: matchId });
      if (!match) throw new HttpError(404, "not_found", "Match not found");

      const sim = getSimulatorSync(matchId) ?? (await getSimulator(matchId));
      switch (action) {
        case "start":
          await sim.setPaused(false);
          break;
        case "pause":
          await sim.setPaused(true);
          break;
        case "step": {
          const ball = await sim.step(true);
          res.json({ ok: true, action, ballSeq: ball?.seq ?? null });
          return;
        }
        case "reset":
          await sim.newGame();
          break;
      }
      res.json({ ok: true, action });
    } catch (e) {
      next(e);
    }
  }
);
