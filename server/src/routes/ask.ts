import { Router } from "express";
import { z } from "zod";
import { Match } from "../models/match";
import { optionalAuth } from "../middleware/auth";
import { HttpError } from "../middleware/error";
import { SlidingWindowRateLimiter, keyedLimit } from "../middleware/rateLimit";
import { ask } from "../services/ask";

export const askRouter = Router();

/**
 * Ask is LLM-backed, so it is rate limited (M8: rate limit login/signup/ask).
 * 10 questions per minute, keyed per fan (falls back to IP when anonymous).
 */
const askLimit = new SlidingWindowRateLimiter(10, 60_000);

const askLimiter = keyedLimit(
  askLimit,
  (req) => `ask:${req.user?.id ?? req.ip}`,
  "Too many questions - take a breather and try again in a minute."
);

/** Test helper: clear the ask rate-limit window between test files. */
export function resetAskRateLimits(): void {
  askLimit.reset();
}

// The contract names the endpoint, not the body field: accept either
// `question` (natural) or `text` (consistent with chat).
const askSchema = z
  .object({
    question: z.string().trim().min(1).max(400).optional(),
    text: z.string().trim().min(1).max(400).optional(),
  })
  .refine((v) => Boolean(v.question ?? v.text), {
    message: "Provide a question (or text) field.",
  });

/**
 * POST /api/matches/:id/ask -> { answer }
 * The LLM only picks an intent; every number in the answer is computed
 * server-side from the database (M6).
 */
askRouter.post("/matches/:id/ask", optionalAuth, askLimiter, async (req, res, next) => {
  try {
    const body = askSchema.parse(req.body);
    const matchId = String(req.params.id);

    const match = await Match.exists({ _id: matchId });
    if (!match) throw new HttpError(404, "not_found", "Match not found");

    const question = (body.question ?? body.text ?? "").trim();
    const answer = await ask(question, { matchId, userId: req.user?.id });
    res.json({ answer });
  } catch (e) {
    next(e);
  }
});
