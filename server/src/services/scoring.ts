/**
 * Pure cricket scoring logic (M2). No I/O - fully unit-testable.
 * All functions are deterministic and exact.
 */
import { ExtraType, IWicket } from "../models/ball";

export interface DeliveryInput {
  runs: number; // runs off the bat
  extra: ExtraType;
  extraRuns: number;
  wicket: IWicket | null;
}

/** Wides and no-balls add runs but are NOT legal balls (M2). */
export function isLegalDelivery(extra: ExtraType): boolean {
  return extra !== "wd" && extra !== "nb";
}

/** Runs charged to the batting team for this delivery. */
export function totalRunsFor(d: Pick<DeliveryInput, "runs" | "extra" | "extraRuns">): number {
  return d.runs + d.extraRuns;
}

/** Runs actually run by the batsmen (bye/legbye runs count, penalties do not). */
function runsRunByBatsmen(d: DeliveryInput): number {
  if (d.extra === "bye" || d.extra === "legbye") return d.extraRuns;
  return d.runs;
}

/** "12.3" style overs display from legal balls. */
export function ballsToOvers(legalBalls: number): string {
  return `${Math.floor(legalBalls / 6)}.${legalBalls % 6}`;
}

/** Current run rate - runs per over, exact to 2dp (0 before any ball). */
export function runRate(runs: number, legalBalls: number): number {
  if (legalBalls === 0) return 0;
  return Number((runs / (legalBalls / 6)).toFixed(2));
}

/* ------------------------------------------------------------------ */
/* Predictions (M4)                                                    */
/* ------------------------------------------------------------------ */

export type Bucket = "0-5" | "6-10" | "11+";

export function overBucket(overRuns: number): Bucket {
  if (overRuns <= 5) return "0-5";
  if (overRuns <= 10) return "6-10";
  return "11+";
}

const ADJACENT: Record<Bucket, Bucket[]> = {
  "0-5": ["6-10"],
  "6-10": ["0-5", "11+"],
  "11+": ["6-10"],
};

/** 10 for the right bucket, 3 for an adjacent one, 0 otherwise. */
export function bucketPoints(selected: Bucket, actual: Bucket): number {
  if (selected === actual) return 10;
  if (ADJACENT[selected].includes(actual)) return 3;
  return 0;
}

/* ------------------------------------------------------------------ */
/* Innings state machine                                               */
/* ------------------------------------------------------------------ */

export interface BattingState {
  runs: number;
  wickets: number;
  legalBalls: number;
  over: number; // current over index
  legalBallsInOver: number;
  runsThisOver: number;
  striker: string;
  nonStriker: string;
  batters: string[];
  nextBatterIdx: number;
}

export interface ApplyOutcome {
  /** True when this delivery completed the 6th legal ball of the over. */
  overCompleted: boolean;
  /** Over index that just completed (-1 when none). */
  completedOver: number;
  /** Runs including extras in the just-completed over (0 when none). */
  completedOverRuns: number;
  /** True when the innings is over (10 wickets or 20 overs = 120 legal balls). */
  inningsEnded: boolean;
  /** Runs the new batter made coming in (for tests/logs). */
  newBatter?: string;
}

export const MAX_OVERS = 20;
export const MAX_WICKETS = 10;
export const LEGAL_BALLS_PER_OVER = 6;
export const MAX_LEGAL_BALLS = MAX_OVERS * LEGAL_BALLS_PER_OVER; // 120

function swap(state: BattingState): void {
  const t = state.striker;
  state.striker = state.nonStriker;
  state.nonStriker = t;
}

/**
 * Apply one delivery to the batting state (pure: mutates the given state).
 *
 * Order of operations (exact over counting, M2):
 *  1. add all runs (bat + extras) to the team total and the over total
 *  2. if legal, count it toward the over (6 legal balls = over complete)
 *  3. wicket: the dismissed batter is replaced by the next in the order
 *     (new batter takes strike if the striker was out)
 *  4. odd runs run by the batsmen rotate the strike
 *  5. end of over: strike changes ends, next over begins
 */
export function applyDelivery(state: BattingState, d: DeliveryInput): ApplyOutcome {
  const legal = isLegalDelivery(d.extra);
  const outcome: ApplyOutcome = { overCompleted: false, completedOver: -1, completedOverRuns: 0, inningsEnded: false };

  state.runs += totalRunsFor(d);
  state.runsThisOver += totalRunsFor(d);

  if (legal) {
    state.legalBalls += 1;
    state.legalBallsInOver += 1;
  }

  if (d.wicket) {
    state.wickets += 1;
    const out = d.wicket.player;
    if (out === state.striker && state.nextBatterIdx < state.batters.length) {
      state.striker = state.batters[state.nextBatterIdx];
      outcome.newBatter = state.striker;
      state.nextBatterIdx += 1;
    } else if (out === state.nonStriker && state.nextBatterIdx < state.batters.length) {
      state.nonStriker = state.batters[state.nextBatterIdx];
      outcome.newBatter = state.nonStriker;
      state.nextBatterIdx += 1;
    }
    // no odd-run rotation on a wicket ball
  } else if (runsRunByBatsmen(d) % 2 === 1) {
    swap(state);
  }

  if (legal && state.legalBallsInOver === LEGAL_BALLS_PER_OVER) {
    outcome.overCompleted = true;
    outcome.completedOver = state.over;
    outcome.completedOverRuns = state.runsThisOver; // includes this ball's runs
    swap(state); // strike changes ends at the end of an over
    state.over += 1;
    state.legalBallsInOver = 0;
    state.runsThisOver = 0;
  }

  if (state.wickets >= MAX_WICKETS || state.legalBalls >= MAX_LEGAL_BALLS) {
    outcome.inningsEnded = true;
  }

  return outcome;
}

/** Fresh state for walking a game's balls from scratch (restart reconcile). */
export function freshBattingState(batters: string[], striker: string, nonStriker: string): BattingState {
  return {
    runs: 0,
    wickets: 0,
    legalBalls: 0,
    over: 0,
    legalBallsInOver: 0,
    runsThisOver: 0,
    striker,
    nonStriker,
    batters,
    nextBatterIdx: 2,
  };
}
