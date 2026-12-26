import { bus, BallEvent } from "../bus";
import { hub } from "../realtime/hub";
import { ballChannel, CommentaryEnvelope } from "../envelope";
import { Ball, IBall } from "../models/ball";
import { MatchState, MAX_OVERS, MAX_WICKETS } from "../models/matchState";
import { Match } from "../models/match";
import { complete, hasLlm } from "./llm";

/**
 * AI commentary (M6).
 *
 * Guarantees:
 *  - NEVER blocks the ball feed: the ball envelope is published by the hub's
 *    own bus listener; this module only ever schedules work and returns.
 *  - Every number and player name in the text must be traceable to real match
 *    data (validateCommentary) - otherwise we publish the local template.
 *  - Results are cached by ball data, so the LLM is called at most once per
 *    distinct delivery shape.
 */

export interface CommentaryFacts {
  ball: IBall;
  teamRuns: number;
  teamWickets: number;
  legalBalls: number;
  overRuns: number; // runs in the over that this ball belongs to (after it)
  lastCompletedOver: number;
  lastOverRuns: number;
  gameNo: number;
  battingTeam: string;
  bowlingTeam: string;
  roster: string[];
}

export type CommentaryResult = { text: string; fallback: boolean };

/* ------------------------------------------------------------------ */
/* Validation (pure - unit tested)                                      */
/* ------------------------------------------------------------------ */

const MAX_LEN = 240;
/** Shared name-shaped phrase matcher ("R. Iyer", "Steve Smith"). */
export const NAME_RE = /\b[A-Z][a-z]*\.?\s+[A-Z][a-z]+\b/g;
const NUM_RE = /\b\d+\b/g;

/** Every number in the text must be a real value from the match data. */
export function allowedNumbers(f: CommentaryFacts): Set<number> {
  const b = f.ball;
  const oversCompleted = Math.floor(f.legalBalls / 6);
  const ballsInCurrentOver = f.legalBalls % 6;
  const candidates = [
    b.over, // 0-based over index
    b.over + 1, // 1-based "over 3"
    b.ballInOver,
    b.runs,
    b.totalRuns,
    b.extraRuns,
    b.gameNo,
    f.gameNo,
    f.teamRuns,
    f.teamWickets,
    f.overRuns,
    f.lastOverRuns,
    f.lastCompletedOver, // -1 filtered out below
    f.lastCompletedOver + 1,
    f.legalBalls,
    oversCompleted,
    oversCompleted + 1,
    ballsInCurrentOver,
    MAX_WICKETS, // fixed real match constants (10 wickets, 20 overs)
    MAX_OVERS,
  ];
  // only non-negative integers count as "real match data"
  return new Set<number>(candidates.filter((n) => Number.isInteger(n) && n >= 0));
}

/** Every name-shaped phrase in the text must be a real player or team. */
export function allowedNames(f: CommentaryFacts): Set<string> {
  return new Set<string>([...f.roster, f.battingTeam, f.bowlingTeam, "Krikbuzz"]);
}

export interface ValidationIssue {
  ok: boolean;
  reason?: string;
}

/** Reject anything not traceable to real data (M6/M8). */
export function validateCommentary(text: string, f: CommentaryFacts): ValidationIssue {
  const trimmed = text.trim();
  if (!trimmed) return { ok: false, reason: "empty" };
  if (trimmed.length > MAX_LEN) return { ok: false, reason: "too_long" };
  if (/[\r\n\t]/.test(trimmed)) return { ok: false, reason: "multiline" };
  if (/https?:\/\/|www\./i.test(trimmed)) return { ok: false, reason: "link" };
  if (/[<>]/.test(trimmed)) return { ok: false, reason: "markup" };

  const nums = allowedNumbers(f);
  for (const m of trimmed.matchAll(NUM_RE)) {
    const n = Number(m[0]);
    if (!nums.has(n)) return { ok: false, reason: `number:${m[0]}` };
  }

  const names = allowedNames(f);
  for (const m of trimmed.matchAll(NAME_RE)) {
    if (!names.has(m[0])) return { ok: false, reason: `name:${m[0]}` };
  }

  return { ok: true };
}

/* ------------------------------------------------------------------ */
/* Template fallback (deterministic, correct by construction)           */
/* ------------------------------------------------------------------ */

function oversText(legalBalls: number): string {
  return `${Math.floor(legalBalls / 6)}.${legalBalls % 6}`;
}

/** Local commentary used when the LLM is unavailable or fails validation. */
export function templateCommentary(f: CommentaryFacts): string {
  const b = f.ball;
  const score = `${f.teamRuns}/${f.teamWickets}`;
  const overs = oversText(f.legalBalls);

  if (b.wicket) {
    const how = b.wicket.how;
    const fielder = b.wicket.fielder ? `, taken by ${b.wicket.fielder}` : "";
    return `WICKET! ${b.wicket.player} is ${how}${fielder}. ${f.battingTeam} ${score} in ${overs} overs.`;
  }
  if (b.extra === "wd") return `Down the leg side for a wide - ${f.battingTeam} ${score} in ${overs} overs.`;
  if (b.extra === "nb") {
    const off = b.runs ? `${b.runs} off the bat` : "no run off the bat";
    return `No ball! ${b.bowler} strays in length, ${off}. ${f.battingTeam} ${score}.`;
  }
  if (b.extra === "bye") return `Byes taken - ${b.extraRuns} to the total. ${f.battingTeam} ${score} in ${overs} overs.`;
  if (b.extra === "legbye") return `Leg byes - ${b.extraRuns} run. ${f.battingTeam} ${score} in ${overs} overs.`;
  if (b.runs === 6) return `SIX! ${b.batsman} launches ${b.bowler} into the crowd. ${f.battingTeam} ${score} in ${overs} overs.`;
  if (b.runs === 4) return `FOUR! ${b.batsman} finds the gap - beautiful timing. ${f.battingTeam} ${score} in ${overs} overs.`;
  if (b.runs === 0) return `Dot ball - ${b.bowler} keeps it tight to ${b.batsman}. ${f.battingTeam} ${score} in ${overs} overs.`;
  const word = b.runs === 1 ? "run" : "runs";
  return `${b.runs} ${word} for ${b.batsman} off ${b.bowler}. ${f.battingTeam} ${score} in ${overs} overs.`;
}

/* ------------------------------------------------------------------ */
/* Generation                                                           */
/* ------------------------------------------------------------------ */

function cacheKey(f: CommentaryFacts): string {
  const b = f.ball;
  return [
    b.matchId,
    b.gameNo,
    b.over,
    b.ballInOver,
    b.runs,
    b.extra ?? "-",
    b.extraRuns,
    b.wicket ? `${b.wicket.player}:${b.wicket.how}` : "-",
    b.batsman,
    b.bowler,
  ].join("|");
}

/** Bounded FIFO cache keyed by ball data (M6: "cache by ball data"). */
const CACHE_MAX = 500;
const cache = new Map<string, CommentaryResult>();

export function clearCommentaryCache(): void {
  cache.clear();
}

export function commentaryCacheSize(): number {
  return cache.size;
}

function remember(key: string, value: CommentaryResult): void {
  cache.set(key, value);
  if (cache.size > CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
}

const SYSTEM_PROMPT =
  "You are the ball-by-ball commentator for a live cricket match. " +
  "Write ONE lively sentence of at most 20 words. " +
  "You may ONLY use the player names, team names and numbers given in the facts - " +
  "never invent scores, names, dates or stats. " +
  "Output plain text only: no quotes, no emoji, no line breaks, no links.";

function factsPrompt(f: CommentaryFacts): string {
  const b = f.ball;
  const parts = [
    `Match: ${f.battingTeam} vs ${f.bowlingTeam} (game ${f.gameNo})`,
    `Delivery: over ${b.over + 1}, ball ${b.ballInOver}, ${b.runs} runs off the bat, total ${b.totalRuns} on this delivery, extra=${b.extra ?? "none"}, extraRuns=${b.extraRuns}`,
    `Batsman: ${b.batsman}, non-striker: ${b.nonStriker}, bowler: ${b.bowler}`,
    `Score: ${f.teamRuns}/${f.teamWickets} after ${oversText(f.legalBalls)} overs`,
    `This over so far: ${f.overRuns} runs`,
    f.lastCompletedOver >= 0 ? `Last completed over ${f.lastCompletedOver + 1}: ${f.lastOverRuns} runs` : "No completed over yet",
    b.wicket ? `WICKET: ${b.wicket.player} ${b.wicket.how}${b.wicket.fielder ? `, fielder ${b.wicket.fielder}` : ""}` : "",
    `Allowed players: ${f.roster.join(", ")}`,
  ].filter(Boolean);
  return `<facts>\n${parts.join("\n")}\n</facts>`;
}

/**
 * Produce commentary for one ball. Never throws; always returns something
 * usable. LLM output that fails validation falls back to the template.
 */
export async function generateCommentary(f: CommentaryFacts): Promise<CommentaryResult> {
  const key = cacheKey(f);
  const hit = cache.get(key);
  if (hit) return hit;

  const template = templateCommentary(f);
  let result: CommentaryResult = { text: template, fallback: true };

  if (hasLlm()) {
    const res = await complete({
      system: SYSTEM_PROMPT,
      user: factsPrompt(f),
      maxTokens: 60,
    });
    if (res.ok) {
      const check = validateCommentary(res.text, f);
      if (check.ok) result = { text: res.text.trim(), fallback: false };
      // else: keep the template (hallucinated number/name detected)
    }
  }

  remember(key, result);
  return result;
}

/* ------------------------------------------------------------------ */
/* Wiring: bus -> generate -> WS (strictly non-blocking)                */
/* ------------------------------------------------------------------ */

/** Drop commentary work when the LLM is slower than the feed. */
const MAX_PENDING = 25;
let pending = 0;
let registered = false;

async function handle(e: BallEvent): Promise<void> {
  if (pending >= MAX_PENDING) return; // backpressure: skip rather than queue up
  pending += 1;
  try {
    const [state, match, ball] = await Promise.all([
      MatchState.findById(e.matchId).lean(),
      Match.findById(e.matchId).lean(),
      // use the freshly persisted ball (the event carries the hydrated doc)
      Promise.resolve(e.ball),
    ]);
    if (!state || !match) return;

    const facts: CommentaryFacts = {
      ball,
      teamRuns: state.runs,
      teamWickets: state.wickets,
      legalBalls: state.totalLegalBalls,
      overRuns: state.runsThisOver,
      lastCompletedOver: state.lastCompletedOver,
      lastOverRuns: state.lastOverRuns,
      gameNo: ball.gameNo,
      battingTeam: match.teamA,
      bowlingTeam: match.teamB,
      roster: [...state.batters, ...state.bowlers],
    };

    const { text, fallback } = await generateCommentary(facts);
    const env: CommentaryEnvelope = { type: "commentary", seq: ball.seq, text, fallback };
    await hub.publish(ballChannel(e.matchId), env);
  } catch (err) {
    console.error("[commentary] failed:", err);
  } finally {
    pending -= 1;
  }
}

/**
 * Subscribe to the ball bus. MUST return synchronously: the emitter runs
 * handlers inline, and the ball fan-out happens on the same event.
 */
export function registerCommentary(): void {
  if (registered) return;
  registered = true;
  bus.onBall((e: BallEvent) => {
    void handle(e).catch((err) => console.error("[commentary] handler error:", err));
  });
}

/** Test helper: expose the pending counter. */
export function commentaryPending(): number {
  return pending;
}
