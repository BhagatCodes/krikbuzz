import { Router } from "express";
import { Match } from "../models/match";
import { optionalAuth } from "../middleware/auth";
import { HttpError } from "../middleware/error";
import { SlidingWindowRateLimiter, keyedLimit } from "../middleware/rateLimit";
import { buildSummaryFacts, generateSummary } from "../services/summary";

export const summaryRouter = Router();

/**
 * The summary is LLM-backed, so it is rate limited like Ask: 10 per minute,
 * keyed per fan (falls back to IP when anonymous).
 */
const summaryLimit = new SlidingWindowRateLimiter(10, 60_000);

const summaryLimiter = keyedLimit(
  summaryLimit,
  (req) => `summary:${req.user?.id ?? req.ip}`,
  "Too many summary requests - try again in a minute."
);

/** Test helper: clear the summary rate-limit window between test files. */
export function resetSummaryRateLimits(): void {
  summaryLimit.reset();
}

/**
 * GET /api/matches/:id/summary -> { summary, fallback, cached, generatedAt }
 *
 * `fallback: true` means the deterministic local template was used instead of
 * the LLM (no key, timeout, or the model's text failed number/name validation).
 */
summaryRouter.get("/matches/:id/summary", optionalAuth, summaryLimiter, async (req, res, next) => {
  try {
    const matchId = String(req.params.id);
    const match = await Match.exists({ _id: matchId });
    if (!match) throw new HttpError(404, "not_found", "Match not found");

    const facts = await buildSummaryFacts(matchId);
    const out = await generateSummary(facts);

    res.json({
      summary: out.summary,
      fallback: out.fallback,
      cached: out.cached,
      generatedAt: new Date().toISOString(),
    });
  } catch (e) {
    next(e);
  }
});
