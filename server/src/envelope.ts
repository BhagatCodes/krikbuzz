import { IBall } from "./models/ball";

/** Outbound WS envelope kinds. The contract requires "ball" and "commentary". */
export type Envelope =
  | BallEnvelope
  | CommentaryEnvelope
  | ReadyEnvelope
  | LeaderboardEnvelope
  | ChatEnvelope
  | ErrorEnvelope;

export interface BallEnvelope {
  type: "ball";
  seq: number;
  gameNo: number;
  over: number;
  ballInOver: number;
  legal: boolean;
  batsman: string;
  nonStriker: string;
  bowler: string;
  runs: number;
  extra: string | null;
  extraRuns: number;
  totalRuns: number;
  wicket: { player: string; how: string; fielder?: string } | null;
  ts: string;
  /** Server clock at publish time - used by the load test for latency. */
  sentAt: number;
}

export interface CommentaryEnvelope {
  type: "commentary";
  seq: number;
  text: string;
  /** true when the template fallback was used instead of the LLM */
  fallback?: boolean;
}

export interface ReadyEnvelope {
  type: "ready";
  matchId: string;
  lastSeq: number;
}

export interface LeaderboardEnvelope {
  type: "leaderboard";
  entries: unknown[];
}

export interface ChatEnvelope {
  type: "chat";
  id: string;
  userId: string;
  name: string;
  text: string;
  ts: string;
}

export interface ErrorEnvelope {
  type: "error";
  message: string;
}

/** Build the ball envelope - serialized exactly ONCE per broadcast. */
export function ballEnvelope(ball: IBall): BallEnvelope {
  return {
    type: "ball",
    seq: ball.seq,
    gameNo: ball.gameNo,
    over: ball.over,
    ballInOver: ball.ballInOver,
    legal: ball.legal,
    batsman: ball.batsman,
    nonStriker: ball.nonStriker,
    bowler: ball.bowler,
    runs: ball.runs,
    extra: ball.extra ?? null,
    extraRuns: ball.extraRuns,
    totalRuns: ball.totalRuns,
    wicket: ball.wicket
      ? { player: ball.wicket.player, how: ball.wicket.how, ...(ball.wicket.fielder ? { fielder: ball.wicket.fielder } : {}) }
      : null,
    ts: ball.ts instanceof Date ? ball.ts.toISOString() : String(ball.ts),
    sentAt: Date.now(),
  };
}

/** Channel names (one per match for outbound traffic). */
export function ballChannel(matchId: string): string {
  return `kb:m:${matchId}`;
}
