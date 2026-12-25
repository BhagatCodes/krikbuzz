import mongoose, { Schema, Document, Types } from "mongoose";

export type ExtraType = "wd" | "nb" | "bye" | "legbye" | null;

export interface IWicket {
  player: string;
  how: "bowled" | "caught" | "lbw" | "run out" | "stumped" | "hit wicket";
  fielder?: string;
}

export interface IBall {
  _id: Types.ObjectId;
  matchId: string;
  seq: number;
  gameNo: number;
  over: number; // 0-based over index of this delivery
  ballInOver: number; // 1..6 = legal-ball position (illegal balls repeat a number)
  legal: boolean;
  batsman: string; // striker facing this delivery
  nonStriker: string;
  bowler: string;
  runs: number; // runs off the bat
  extra: ExtraType;
  extraRuns: number; // penalty / bye / leg-bye runs
  totalRuns: number; // runs charged to the team for this delivery
  wicket: IWicket | null;
  ts: Date;
}

const ballSchema = new Schema<IBall>(
  {
    matchId: { type: String, required: true, index: true },
    seq: { type: Number, required: true },
    gameNo: { type: Number, required: true, index: true },
    over: { type: Number, required: true },
    ballInOver: { type: Number, required: true },
    legal: { type: Boolean, required: true },
    batsman: { type: String, required: true },
    nonStriker: { type: String, required: true },
    bowler: { type: String, required: true },
    runs: { type: Number, required: true },
    extra: { type: String, enum: ["wd", "nb", "bye", "legbye", null], default: null },
    extraRuns: { type: Number, default: 0 },
    totalRuns: { type: Number, required: true },
    wicket: {
      type: { player: String, how: String, fielder: String },
      default: null,
      _id: false,
    },
    ts: { type: Date, default: () => new Date() },
  },
  { timestamps: false }
);

// M2: every delivery stored with a seq unique per match.
ballSchema.index({ matchId: 1, seq: 1 }, { unique: true });
// Fast "balls of one game / one over" queries.
ballSchema.index({ matchId: 1, gameNo: 1, seq: 1 });

export const Ball = (mongoose.models.Ball as mongoose.Model<IBall>) ?? mongoose.model<IBall>("Ball", ballSchema);
