import { Ball, IBall, ExtraType, IWicket } from "../models/ball";
import { MatchState, DEFAULT_FIELDERS, MAX_OVERS, MAX_WICKETS } from "../models/matchState";
import { Match, ensureDemoMatch, DEMO_MATCH_ID } from "../models/match";
import {
  applyDelivery,
  freshBattingState,
  isLegalDelivery,
  totalRunsFor,
  DeliveryInput,
  BattingState,
  MAX_LEGAL_BALLS,
} from "./scoring";
import { bus } from "../bus";
import { getPubSub } from "../redis";

export const DEFAULT_INTERVAL_MS = 2500; // one ball every 2.5 s

/**
 * G1: leadership lease TTL. Renewed on every tick (<= 500 ms), so a crashed
 * holder releases within this window and a standby takes over on its next tick.
 */
export const SIM_LOCK_TTL_MS = 3000;
/** Lease key: one bowler per match. */
export const simLockKey = (matchId: string) => `kb:sim:${matchId}`;

/** Mirror of the MatchState document kept in memory (single writer per match). */
export interface SimState {
  _id: string;
  seq: number;
  gameNo: number;
  over: number;
  legalBallsInOver: number;
  totalLegalBalls: number;
  ballsThisGame: number;
  runs: number;
  wickets: number;
  runsThisOver: number;
  striker: string;
  nonStriker: string;
  bowler: string;
  nextBatterIdx: number;
  batters: string[];
  bowlers: string[];
  openOver: number;
  lastCompletedOver: number;
  lastOverRuns: number;
  betweenGames: boolean;
  paused: boolean;
  nextBallAt: Date | null;
}

function defaultState(matchId: string): SimState {
  return {
    _id: matchId,
    seq: 0,
    gameNo: 1,
    over: 0,
    legalBallsInOver: 0,
    totalLegalBalls: 0,
    ballsThisGame: 0,
    runs: 0,
    wickets: 0,
    runsThisOver: 0,
    striker: "",
    nonStriker: "",
    bowler: "",
    nextBatterIdx: 2,
    batters: [],
    bowlers: [],
    openOver: 0,
    lastCompletedOver: -1,
    lastOverRuns: 0,
    betweenGames: false,
    paused: false,
    nextBallAt: null,
  };
}

export interface SimulatorOptions {
  matchId: string;
  intervalMs?: number;
  /** Injectable RNG for deterministic tests. */
  rand?: () => number;
}

/**
 * The demo match simulator: one ball every 2.5 s, looping forever.
 *
 * - seq is monotonic and NEVER resets between games (unique per match).
 * - gameNo increments when an innings ends (10 wickets / 20 overs) so old
 *   predictions and stats never mix with the new game.
 * - State is persisted after every delivery; init() reconciles from stored
 *   balls so a server restart resumes correctly.
 */
export class MatchSimulator {
  readonly matchId: string;
  readonly intervalMs: number;
  private readonly rand: () => number;
  private state: SimState | null = null;
  private timer: NodeJS.Timeout | null = null;
  private stepping = false;
  /** True while a full tick (lease + step) is in flight. */
  private ticking = false;
  /** The in-flight tick, awaited by stop() so shutdown never cuts a write. */
  private tickPromise: Promise<void> | null = null;
  /** Our current lease token, or null when another instance is bowling (G1). */
  private lockToken: string | null = null;

  constructor(opts: SimulatorOptions) {
    this.matchId = opts.matchId;
    this.intervalMs = opts.intervalMs ?? DEFAULT_INTERVAL_MS;
    this.rand = opts.rand ?? Math.random;
  }

  /**
   * Tick cadence: fast enough to react promptly, but never tighter than the
   * lease TTL needs. 2.5 s interval -> 500 ms (unchanged from before); test
   * intervals get a proportionally faster clock.
   */
  private get tickMs(): number {
    return Math.min(500, Math.max(25, Math.floor(this.intervalMs / 5)));
  }

  /* ---------------- lifecycle ---------------- */

  async init(): Promise<void> {
    await MatchState.updateOne(
      { _id: this.matchId },
      { $setOnInsert: { _id: this.matchId } },
      { upsert: true }
    );
    const doc = await MatchState.findById(this.matchId).lean<SimState>();
    this.state = doc ? (doc as unknown as SimState) : defaultState(this.matchId);
    await this.reconcile();
  }

  getState(): SimState {
    if (!this.state) throw new Error("simulator not initialised - call init() first");
    return this.state;
  }

  start(): void {
    if (this.timer) return;
    // Every instance ticks; the lease below decides who actually bowls.
    this.timer = setInterval(() => {
      if (this.ticking) return; // a tick is already in flight
      const p = this.tick();
      this.tickPromise = p;
      void p;
    }, this.tickMs);
    this.timer.unref?.();
  }

  /**
   * Stop the local timer, drain any in-flight delivery, then hand the G1 lease
   * over immediately so a standby takes over on its next tick instead of
   * waiting out the lock TTL.
   */
  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    // Let any in-flight delivery finish before the caller tears down the DB.
    await this.tickPromise?.catch(() => undefined);
    const token = this.lockToken;
    this.lockToken = null;
    if (!token) return;
    const key = simLockKey(this.matchId);
    try {
      const ps = await getPubSub();
      await ps.releaseLock(key, token);
    } catch {
      /* the TTL will expire it */
    }
  }

  /**
   * G1: acquire or renew the single-bowler lease.
   *
   * Returns true only when this instance owns it, so exactly one simulator
   * bowls per match at a time. A standby never reads or writes match state.
   * On a genuine acquisition (startup, or taking over from a dead/stepped-down
   * leader) persisted state is reloaded first, because another instance may
   * have bowled while we stood by.
   */
  private async ensureLeader(): Promise<boolean> {
    const ps = await getPubSub();
    const key = simLockKey(this.matchId);

    try {
      if (this.lockToken) {
        if (await ps.renewLock(key, this.lockToken, SIM_LOCK_TTL_MS)) return true;
        this.lockToken = null; // lease lost: expired or taken over
      }
      const token = await ps.acquireLock(key, SIM_LOCK_TTL_MS);
      if (!token) return false; // another instance is bowling
      this.lockToken = token;
      await this.takeLeadership();
      return true;
    } catch (err) {
      // Cannot prove we are the leader -> do not bowl this tick. Safe: the
      // unique {matchId, seq} index would reject a double-bowled ball anyway.
      console.error(`[sim:${this.matchId}] lease error:`, err);
      this.lockToken = null;
      return false;
    }
  }

  /** We just won leadership: our in-memory copy may be behind. Reload + rebuild. */
  private async takeLeadership(): Promise<void> {
    const doc = await MatchState.findById(this.matchId).lean<SimState>();
    if (doc) this.state = doc as unknown as SimState;
    await this.reconcile();
  }

  private async tick(): Promise<void> {
    // Guards the WHOLE tick (lease + step), so overlapping interval fires
    // cannot both acquire-and-bowl while the first is still resolving the lease.
    if (this.ticking) return;
    this.ticking = true;
    try {
      if (!(await this.ensureLeader())) return; // standby: someone else bowls
      const st = this.getState();
      if (st.paused) return;
      if (st.nextBallAt && Date.now() < st.nextBallAt.getTime()) return;
      this.stepping = true;
      try {
        await this.step();
      } catch (err) {
        console.error(`[sim:${this.matchId}] step failed:`, err);
      } finally {
        this.stepping = false;
      }
    } catch (err) {
      console.error(`[sim:${this.matchId}] tick failed:`, err);
    } finally {
      this.ticking = false;
    }
  }

  /* ---------------- admin controls ---------------- */

  async setPaused(paused: boolean): Promise<SimState> {
    const st = this.getState();
    st.paused = paused;
    if (!paused) st.nextBallAt = new Date(Date.now() + this.intervalMs);
    await this.persist();
    return st;
  }

  /** Bowl exactly one ball now (even when paused). */
  async step(force = true): Promise<IBall | null> {    const st = this.getState();
    if (st.paused && !force) return null;
    if (this.stepping && !force) return null;

    if (st.betweenGames) {
      await this.resetGame();
      return null;
    }

    const d = this.rollDelivery(st);
    const seq = st.seq + 1;
    const legal = isLegalDelivery(d.extra);
    const ball = {
      matchId: this.matchId,
      seq,
      gameNo: st.gameNo,
      over: st.over,
      ballInOver: st.legalBallsInOver + 1,
      legal,
      batsman: st.striker,
      nonStriker: st.nonStriker,
      bowler: st.bowler,
      runs: d.runs,
      extra: d.extra,
      extraRuns: d.extraRuns,
      totalRuns: totalRunsFor(d),
      wicket: d.wicket,
      ts: new Date(),
    };

    let created: IBall;
    try {
      created = await Ball.create(ball);
    } catch (err: unknown) {
      if ((err as { code?: number })?.code === 11000) {
        // Duplicate seq: our state fell behind the stored balls - reconcile and retry later.
        console.warn(`[sim:${this.matchId}] duplicate seq ${seq}, reconciling`);
        await this.reconcile();
        return null;
      }
      throw err;
    }

    // Build the post-delivery state via the pure scorer (SimState -> BattingState view).
    const bat: BattingState = {
      runs: st.runs,
      wickets: st.wickets,
      legalBalls: st.totalLegalBalls,
      over: st.over,
      legalBallsInOver: st.legalBallsInOver,
      runsThisOver: st.runsThisOver,
      striker: st.striker,
      nonStriker: st.nonStriker,
      batters: st.batters,
      nextBatterIdx: st.nextBatterIdx,
    };
    const out = applyDelivery(bat, d);
    const after: SimState = {
      ...st,
      batters: [...st.batters],
      bowlers: [...st.bowlers],
      runs: bat.runs,
      wickets: bat.wickets,
      totalLegalBalls: bat.legalBalls,
      over: bat.over,
      legalBallsInOver: bat.legalBallsInOver,
      runsThisOver: bat.runsThisOver,
      striker: bat.striker,
      nonStriker: bat.nonStriker,
      nextBatterIdx: bat.nextBatterIdx,
    };
    after.seq = seq;
    after.ballsThisGame += 1;
    after.openOver = Math.min(ball.over + 1, MAX_OVERS);
    if (out.overCompleted) {
      after.lastCompletedOver = out.completedOver;
      after.lastOverRuns = out.completedOverRuns;
      after.bowler = after.bowlers[after.over % after.bowlers.length]; // new over, new bowler
    }
    after.betweenGames = out.inningsEnded;
    after.nextBallAt = new Date(Date.now() + this.intervalMs);

    this.state = after;
    await this.persist();

    bus.emitBall({
      matchId: this.matchId,
      ball: created,
      overCompleted: out.overCompleted,
      gameEnded: out.inningsEnded,
      completedOver: out.completedOver,
      completedOverRuns: out.completedOverRuns,
    });

    return created;
  }

  /* ---------------- persistence ---------------- */

  private async persist(): Promise<void> {
    const st = this.getState();
    const { _id, ...fields } = st;
    await MatchState.updateOne({ _id }, { $set: fields });
  }

  private async resetGame(): Promise<void> {    const st = this.getState();
    st.gameNo += 1;
    st.over = 0;
    st.legalBallsInOver = 0;
    st.totalLegalBalls = 0;
    st.ballsThisGame = 0;
    st.runs = 0;
    st.wickets = 0;
    st.runsThisOver = 0;
    st.nextBatterIdx = 2;
    st.striker = st.batters[0];
    st.nonStriker = st.batters[1];
    st.bowler = st.bowlers[0];
    st.openOver = 0;
    st.lastCompletedOver = -1;
    st.lastOverRuns = 0;
    st.betweenGames = false;
    st.nextBallAt = new Date(Date.now() + this.intervalMs);
    await this.persist();
  }

  /** Admin action: force the current game to end and start a fresh one. */
  async newGame(): Promise<void> {
    await this.resetGame();
  }

  /**
   * Restart safety: rebuild the in-memory state from stored balls so a crash
   * between "ball persisted" and "state persisted" cannot corrupt seq or score.
   */
  private async reconcile(): Promise<void> {
    const st = this.getState();
    const lastBall = (await Ball.findOne({ matchId: this.matchId }).sort({ seq: -1 }).lean()) as IBall | null;
    if (lastBall && lastBall.seq > st.seq) st.seq = lastBall.seq;

    const balls = (await Ball.find({ matchId: this.matchId, gameNo: st.gameNo })
      .sort({ seq: 1 })
      .lean()) as IBall[];

    if (balls.length > 0) {
      const walk = freshBattingState(st.batters, st.batters[0], st.batters[1]);
      let openOver = 0;
      let lastCompletedOver = -1;
      let lastOverRuns = 0;
      for (const b of balls) {
        const out = applyDelivery(walk, {
          runs: b.runs,
          extra: b.extra,
          extraRuns: b.extraRuns,
          wicket: b.wicket,
        });
        openOver = Math.min(b.over + 1, MAX_OVERS);
        if (out.overCompleted) {
          lastCompletedOver = out.completedOver;
          lastOverRuns = out.completedOverRuns;
        }
      }
      st.over = walk.over;
      st.legalBallsInOver = walk.legalBallsInOver;
      st.totalLegalBalls = walk.legalBalls;
      st.ballsThisGame = balls.length;
      st.runs = walk.runs;
      st.wickets = walk.wickets;
      st.runsThisOver = walk.runsThisOver;
      st.striker = walk.striker;
      st.nonStriker = walk.nonStriker;
      st.nextBatterIdx = walk.nextBatterIdx;
      st.openOver = openOver;
      st.lastCompletedOver = lastCompletedOver;
      st.lastOverRuns = lastOverRuns;

      const last = balls[balls.length - 1];
      st.bowler =
        last.over === walk.over
          ? last.bowler
          : st.bowlers[walk.over % st.bowlers.length];

      st.betweenGames =
        walk.wickets >= MAX_WICKETS || walk.legalBalls >= MAX_LEGAL_BALLS;
      if (st.betweenGames) st.openOver = MAX_OVERS;
    } else if (st.ballsThisGame > 0) {
      // state claims balls that no longer exist (should not happen) - reset counters
      st.ballsThisGame = 0;
    }

    await this.persist();
  }

  /* ---------------- delivery generation ---------------- */

  /**
   * Outcome mix (sums to 1):
   * wide 4%, no-ball 2%, bye 1%, leg-bye 1%, wicket 4%,
   * dot 30%, 1 run 30%, 2 runs 10%, 3 runs 2%, four 11%, six 5%.
   */
  private rollDelivery(st: SimState): DeliveryInput {
    const r = this.rand();
    const fielder = () => DEFAULT_FIELDERS[Math.floor(this.rand() * DEFAULT_FIELDERS.length)];

    if (r < 0.04) return { runs: 0, extra: "wd", extraRuns: 1, wicket: null };
    if (r < 0.06) {
      const nr = this.rand();
      const batRuns = nr < 0.6 ? 0 : nr < 0.9 ? 4 : 6;
      return { runs: batRuns, extra: "nb", extraRuns: 1, wicket: null };
    }
    if (r < 0.07) return { runs: 0, extra: "bye", extraRuns: 1, wicket: null };
    if (r < 0.08) return { runs: 0, extra: "legbye", extraRuns: 1, wicket: null };
    if (r < 0.12) {
      const how = ["bowled", "caught", "lbw", "run out"][Math.floor(this.rand() * 4)] as IWicket["how"];
      const w: IWicket = { player: st.striker, how };
      if (how === "caught" || how === "run out") w.fielder = fielder();
      return { runs: 0, extra: null, extraRuns: 0, wicket: w };
    }
    if (r < 0.42) return { runs: 0, extra: null, extraRuns: 0, wicket: null };
    if (r < 0.72) return { runs: 1, extra: null, extraRuns: 0, wicket: null };
    if (r < 0.82) return { runs: 2, extra: null, extraRuns: 0, wicket: null };
    if (r < 0.84) return { runs: 3, extra: null, extraRuns: 0, wicket: null };
    if (r < 0.95) return { runs: 4, extra: null, extraRuns: 0, wicket: null };
    return { runs: 6, extra: null, extraRuns: 0, wicket: null };
  }
}

/* ---------------- registry ---------------- */

const sims = new Map<string, MatchSimulator>();

export async function getSimulator(matchId: string): Promise<MatchSimulator> {
  let sim = sims.get(matchId);
  if (!sim) {
    sim = new MatchSimulator({ matchId });
    await sim.init();
    sims.set(matchId, sim);
  }
  return sim;
}

export function getSimulatorSync(matchId: string): MatchSimulator | undefined {
  return sims.get(matchId);
}

/** Boot the "demo" match - always live (M: demo loops forever). */
export async function startDemoMatch(): Promise<MatchSimulator> {
  await ensureDemoMatch();
  const sim = await getSimulator(DEMO_MATCH_ID);
  sim.start();
  return sim;
}

export async function stopAllSimulators(): Promise<void> {
  for (const sim of sims.values()) await sim.stop();
  sims.clear();
}
