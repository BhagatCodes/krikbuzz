import { Ball } from "../models/ball";
import { Match } from "../models/match";
import { MatchState, MAX_OVERS, MAX_WICKETS } from "../models/matchState";
import { runRate } from "./scoring";
import { complete, hasLlm } from "./llm";
import { NAME_RE } from "./commentary";

/**
 * AI match summary (G2).
 *
 * Same discipline as commentary (M6/M8): the model may only restate facts we
 * hand it, and every number and name in its output is checked against the live
 * match data before we show it. Anything that does not trace back to the
 * database is discarded in favour of the deterministic template, so a
 * hallucinated figure can never reach the screen.
 *
 * Unlike commentary this is on-demand (HTTP GET), so it may be awaited - but it
 * is still bounded by the LLM timeout in `llm.ts` and cached by fact data so
 * repeated refreshes do not re-bill.
 */

export interface SummaryTopScorer {
  name: string;
  runs: number;
  balls: number;
}

export interface SummaryFacts {
  matchId: string;
  title: string;
  status: string;
  battingTeam: string;
  bowlingTeam: string;
  gameNo: number;
  runs: number;
  wickets: number;
  legalBalls: number;
  maxOvers: number;
  maxWickets: number;
  openOver: number;
  lastCompletedOver: number;
  lastOverRuns: number;
  striker: string;
  nonStriker: string;
  bowler: string;
  topScorer: SummaryTopScorer | null;
  roster: string[];
}

export interface SummaryResult {
  summary: string;
  fallback: boolean;
  cached: boolean;
}

export interface ValidationIssue {
  ok: boolean;
  reason?: string;
}

const MAX_LEN = 400;

/* ------------------------------------------------------------------ */
/* Validation (pure - unit tested)                                      */
/* ------------------------------------------------------------------ */

/** Overs display, e.g. "7.2" from 44 legal balls. */
function oversText(legalBalls: number): string {
  return `${Math.floor(legalBalls / 6)}.${legalBalls % 6}`;
}

/**
 * Every numeric token the summary may contain, derived ONLY from live match
 * data. Decimals are matched whole ("8.34", "7.2"), so a rounded or invented
 * figure is rejected rather than silently accepted.
 */
export function allowedSummaryNumbers(f: SummaryFacts): Set<string> {
  const overIdx = Math.floor(f.legalBalls / 6);
  const ballInOver = f.legalBalls % 6;
  const rr = runRate(f.runs, f.legalBalls);

  const candidates: (string | number | null | undefined)[] = [
    f.runs,
    f.wickets,
    f.legalBalls,
    overIdx,
    overIdx + 1,
    ballInOver,
    oversText(f.legalBalls),
    // The run rate is allowed ONLY at its exact precision: a rounded or
    // truncated figure is a different number, so it must fall back instead.
    rr.toFixed(2),
    f.gameNo,
    f.maxOvers,
    f.maxWickets,
    f.openOver + 1,
    f.lastCompletedOver + 1,
    f.lastOverRuns,
    f.topScorer?.runs,
    f.topScorer?.balls,
  ];

  const out = new Set<string>();
  for (const c of candidates) {
    if (c === null || c === undefined) continue;
    const s = String(c);
    if (s.startsWith("-") || s === "NaN") continue; // -1 "no completed over" etc.
    out.add(s);
  }
  return out;
}

/** Every name-shaped phrase must be a real player or team. */
export function allowedSummaryNames(f: SummaryFacts): Set<string> {
  return new Set<string>([...f.roster, f.battingTeam, f.bowlingTeam, "Krikbuzz"]);
}

/** Reject anything not traceable to real match data. */
export function validateSummary(text: string, f: SummaryFacts): ValidationIssue {
  const trimmed = text.trim();
  if (!trimmed) return { ok: false, reason: "empty" };
  if (trimmed.length > MAX_LEN) return { ok: false, reason: "too_long" };
  if (/[\r\n\t]/.test(trimmed)) return { ok: false, reason: "multiline" };
  if (/https?:\/\/|www\./i.test(trimmed)) return { ok: false, reason: "link" };
  if (/[<>]/.test(trimmed)) return { ok: false, reason: "markup" };

  const nums = allowedSummaryNumbers(f);
  for (const m of trimmed.matchAll(/\b\d+(?:\.\d+)?\b/g)) {
    if (!nums.has(m[0])) return { ok: false, reason: `number:${m[0]}` };
  }

  const names = allowedSummaryNames(f);
  for (const m of trimmed.matchAll(NAME_RE)) {
    if (!names.has(m[0])) return { ok: false, reason: `name:${m[0]}` };
  }

  return { ok: true };
}

/* ------------------------------------------------------------------ */
/* Template fallback (deterministic, correct by construction)           */
/* ------------------------------------------------------------------ */

/** Local summary used when the LLM is unavailable or fails validation. */
export function templateSummary(f: SummaryFacts): string {
  const overs = oversText(f.legalBalls);
  const rr = runRate(f.runs, f.legalBalls).toFixed(2);

  const parts: string[] = [
    `${f.battingTeam} ${f.runs}/${f.wickets} after ${overs} overs against ${f.bowlingTeam}.`,
  ];
  if (f.topScorer) parts.push(`${f.topScorer.name} ${f.topScorer.runs} off ${f.topScorer.balls}.`);
  parts.push(`Run rate ${rr}.`);
  if (f.striker && f.bowler) parts.push(`${f.striker} on strike, ${f.bowler} bowling.`);
  parts.push(
    f.openOver >= MAX_OVERS
      ? "The innings is complete."
      : `Over ${f.openOver + 1} is open for predictions.`
  );
  return parts.join(" ");
}

/* ------------------------------------------------------------------ */
/* Generation                                                           */
/* ------------------------------------------------------------------ */

/** Bounded FIFO cache keyed by the facts the text was derived from. */
const CACHE_MAX = 200;
const cache = new Map<string, { summary: string; fallback: boolean }>();

export function clearSummaryCache(): void {
  cache.clear();
}

export function summaryCacheSize(): number {
  return cache.size;
}

function summaryKey(f: SummaryFacts): string {
  return [
    f.matchId,
    f.gameNo,
    f.runs,
    f.wickets,
    f.legalBalls,
    f.openOver,
    f.lastCompletedOver,
    f.lastOverRuns,
    f.topScorer ? `${f.topScorer.name}:${f.topScorer.runs}:${f.topScorer.balls}` : "-",
    f.striker,
    f.bowler,
  ].join("|");
}

function remember(key: string, value: { summary: string; fallback: boolean }): void {
  cache.set(key, value);
  if (cache.size > CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
}

const SYSTEM_PROMPT =
  "You write a two-sentence summary of a live cricket match for fans. " +
  "Use ONLY the numbers and names in the facts - never invent scores, stats, " +
  "dates or players, and never round or recalculate anything. " +
  "Output plain text only: no quotes, no emoji, no line breaks, no links.";

function factsPrompt(f: SummaryFacts): string {
  const parts = [
    `Match: ${f.title} - ${f.battingTeam} vs ${f.bowlingTeam} (${f.status}, game ${f.gameNo})`,
    `Score: ${f.runs}/${f.wickets} after ${oversText(f.legalBalls)} overs`,
    `Run rate: ${runRate(f.runs, f.legalBalls).toFixed(2)}`,
    `Last completed over: ${f.lastCompletedOver >= 0 ? `${f.lastCompletedOver + 1} (${f.lastOverRuns} runs)` : "none yet"}`,
    f.topScorer
      ? `Top scorer: ${f.topScorer.name} ${f.topScorer.runs} runs off ${f.topScorer.balls} balls`
      : "Top scorer: none yet",
    `At the crease: ${f.striker}, non-striker: ${f.nonStriker}; bowling: ${f.bowler}`,
    `Next over open for predictions: ${f.openOver + 1} of ${MAX_OVERS}`,
    `Allowed players: ${f.roster.join(", ")}`,
    `Allowed teams: ${f.battingTeam}, ${f.bowlingTeam}`,
    `Match limits: ${MAX_OVERS} overs, ${MAX_WICKETS} wickets`,
  ];
  return `<facts>\n${parts.join("\n")}\n</facts>`;
}

/**
 * Produce the summary. Never throws; always returns something usable. LLM
 * output that fails validation falls back to the template.
 */
export async function generateSummary(f: SummaryFacts): Promise<SummaryResult> {
  const key = summaryKey(f);
  const hit = cache.get(key);
  if (hit) return { ...hit, cached: true };

  const template = templateSummary(f);
  let result = { summary: template, fallback: true };

  if (hasLlm()) {
    const res = await complete({
      system: SYSTEM_PROMPT,
      user: factsPrompt(f),
      maxTokens: 140,
    });
    if (res.ok) {
      const check = validateSummary(res.text, f);
      if (check.ok) result = { summary: res.text.trim(), fallback: false };
      // else: keep the template (hallucinated number/name detected)
    }
  }

  remember(key, result);
  return { ...result, cached: false };
}

/* ------------------------------------------------------------------ */
/* Fact loading                                                         */
/* ------------------------------------------------------------------ */

/** Load everything the summary may restate, in one pass over live data. */
export async function buildSummaryFacts(matchId: string): Promise<SummaryFacts> {
  const [match, state] = await Promise.all([
    Match.findById(matchId).lean(),
    MatchState.findById(matchId).lean(),
  ]);
  if (!match) throw new Error(`match ${matchId} not found`);

  const s = state as unknown as
    | {
        gameNo: number;
        runs: number;
        wickets: number;
        totalLegalBalls: number;
        openOver: number;
        lastCompletedOver: number;
        lastOverRuns: number;
        striker: string;
        nonStriker: string;
        bowler: string;
        batters: string[];
        bowlers: string[];
      }
    | null;

  const gameNo = s?.gameNo ?? 1;

  // Runs off the bat (`runs`) sum exactly; balls faced counts legal deliveries.
  const [top] = await Ball.aggregate<{ _id: string; runs: number; balls: number }>([
    { $match: { matchId, gameNo } },
    {
      $group: {
        _id: "$batsman",
        runs: { $sum: "$runs" },
        balls: { $sum: { $cond: ["$legal", 1, 0] } },
      },
    },
    { $sort: { runs: -1, _id: 1 } },
    { $limit: 1 },
  ]);

  return {
    matchId,
    title: match.title,
    status: match.status,
    battingTeam: match.teamA,
    bowlingTeam: match.teamB,
    gameNo,
    runs: s?.runs ?? 0,
    wickets: s?.wickets ?? 0,
    legalBalls: s?.totalLegalBalls ?? 0,
    maxOvers: MAX_OVERS,
    maxWickets: MAX_WICKETS,
    openOver: s?.openOver ?? 0,
    lastCompletedOver: s?.lastCompletedOver ?? -1,
    lastOverRuns: s?.lastOverRuns ?? 0,
    striker: s?.striker ?? "",
    nonStriker: s?.nonStriker ?? "",
    bowler: s?.bowler ?? "",
    topScorer: top ? { name: top._id, runs: top.runs, balls: top.balls } : null,
    roster: [...(s?.batters ?? []), ...(s?.bowlers ?? [])],
  };
}
