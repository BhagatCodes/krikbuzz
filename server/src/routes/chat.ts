import { Router } from "express";
import { z } from "zod";
import { Match } from "../models/match";
import { User } from "../models/user";
import { ChatMessage, chatJson } from "../models/chatMessage";
import { requireAuth } from "../middleware/auth";
import { HttpError } from "../middleware/error";
import { SlidingWindowRateLimiter, keyedLimit } from "../middleware/rateLimit";
import { moderateText } from "../services/moderation";
import { hub } from "../realtime/hub";
import { ballChannel, ChatEnvelope } from "../envelope";

export const chatRouter = Router();

/**
 * M5: 5 messages per 10 seconds, sliding window, keyed per fan.
 * Placed AFTER auth (needs the user id) and BEFORE moderation/DB so a
 * flood never reaches the LLM or the database.
 */
const chatLimit = new SlidingWindowRateLimiter(5, 10_000);

const chatLimiter = keyedLimit(
  chatLimit,
  (req) => `chat:${req.user?.id ?? req.ip}`,
  "You are sending messages too quickly. Wait a moment and try again."
);

/** Test helper: clear chat rate-limit windows between test files. */
export function resetChatRateLimits(): void {
  chatLimit.reset();
}

const chatSchema = z.object({
  text: z.string().trim().min(1, "Message cannot be empty.").max(500, "Keep messages under 500 characters."),
});

/**
 * POST /api/matches/:id/chat {text}
 * 401 unauthenticated · 429 over 5/10s · 422 moderation · 201 on success.
 * Broadcast to every fan of the match over WS (`chat` envelope).
 */
chatRouter.post("/matches/:id/chat", requireAuth, chatLimiter, async (req, res, next) => {
  try {
    const body = chatSchema.parse(req.body);
    const matchId = String(req.params.id);

    const match = await Match.exists({ _id: matchId });
    if (!match) throw new HttpError(404, "not_found", "Match not found");

    const user = await User.findById(req.user!.id);
    if (!user) throw new HttpError(401, "unauthorized", "Unknown user");

    const verdict = await moderateText(body.text);
    if (!verdict.ok) throw new HttpError(422, "flagged", verdict.reason);

    const doc = await ChatMessage.create({
      matchId,
      userId: String(user._id),
      name: user.name,
      text: body.text,
    });

    const message = chatJson(doc);
    const env: ChatEnvelope = { type: "chat", ...message };
    await hub.publish(ballChannel(matchId), env);

    res.status(201).json({ message });
  } catch (e) {
    next(e);
  }
});

/** GET /api/matches/:id/chat - recent history (extra endpoint for bootstrap). */
chatRouter.get("/matches/:id/chat", async (req, res, next) => {
  try {
    const matchId = String(req.params.id);
    const match = await Match.exists({ _id: matchId });
    if (!match) throw new HttpError(404, "not_found", "Match not found");

    const docs = await ChatMessage.find({ matchId }).sort({ ts: -1, _id: -1 }).limit(100).lean();
    res.json({ messages: docs.reverse().map((d) => chatJson(d)) });
  } catch (e) {
    next(e);
  }
});
