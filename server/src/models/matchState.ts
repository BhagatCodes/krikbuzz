import mongoose, { Schema, Document } from "mongoose";

export const DEFAULT_BATTERS = [
  "R. Iyer",
  "S. Kumar",
  "A. Patel",
  "V. Singh",
  "M. Rao",
  "D. Joseph",
  "K. Nair",
  "P. Menon",
  "T. Das",
  "N. Reddy",
  "J. Fernandes",
];

export const DEFAULT_BOWLERS = ["B. Khan", "L. Thomas", "O. Mbeki", "C. Perera", "Y. Tanaka"];

export const DEFAULT_FIELDERS = ["R. Iyer", "S. Kumar", "A. Patel", "V. Singh", "M. Rao", "D. Joseph"];

export const MAX_OVERS = 20;
export const MAX_WICKETS = 10;

/**
 * Mutable playing state for one match. Persisted after every delivery so a
 * server restart resumes exactly where it left off (seq never resets).
 */
export interface IMatchState extends Document<string> {
  _id: string;
  seq: number; // last issued ball seq (monotonic across games)
  gameNo: number; // internal game number - old predictions/stats belong to old games
  over: number; // current over being bowled (0-based)
  legalBallsInOver: number;
  totalLegalBalls: number; // legal balls in the current game
  ballsThisGame: number; // all deliveries in the current game (incl. extras)
  runs: number;
  wickets: number;
  runsThisOver: number;
  striker: string;
  nonStriker: string;
  bowler: string;
  nextBatterIdx: number;
  batters: string[];
  bowlers: string[];
  openOver: number; // over currently open for predictions; locked at first delivery
  lastCompletedOver: number; // -1 when none yet
  lastOverRuns: number; // runs (incl. extras) in the last completed over
  betweenGames: boolean; // innings done, resetting before the next game
  paused: boolean;
  nextBallAt: Date | null;
}

const matchStateSchema = new Schema<IMatchState>(
  {
    _id: String,
    seq: { type: Number, default: 0 },
    gameNo: { type: Number, default: 1 },
    over: { type: Number, default: 0 },
    legalBallsInOver: { type: Number, default: 0 },
    totalLegalBalls: { type: Number, default: 0 },
    ballsThisGame: { type: Number, default: 0 },
    runs: { type: Number, default: 0 },
    wickets: { type: Number, default: 0 },
    runsThisOver: { type: Number, default: 0 },
    striker: { type: String, default: DEFAULT_BATTERS[0] },
    nonStriker: { type: String, default: DEFAULT_BATTERS[1] },
    bowler: { type: String, default: DEFAULT_BOWLERS[0] },
    nextBatterIdx: { type: Number, default: 2 },
    batters: { type: [String], default: DEFAULT_BATTERS },
    bowlers: { type: [String], default: DEFAULT_BOWLERS },
    openOver: { type: Number, default: 0 },
    lastCompletedOver: { type: Number, default: -1 },
    lastOverRuns: { type: Number, default: 0 },
    betweenGames: { type: Boolean, default: false },
    paused: { type: Boolean, default: false },
    nextBallAt: { type: Date, default: null },
  },
  { timestamps: true }
);

export const MatchState =
  (mongoose.models.MatchState as mongoose.Model<IMatchState>) ??
  mongoose.model<IMatchState>("MatchState", matchStateSchema);
