import mongoose, { Schema, Document, Types } from "mongoose";
import { Bucket } from "../services/scoring";

export interface IPrediction extends Document {
  _id: Types.ObjectId;
  matchId: string;
  gameNo: number;
  innings: number;
  over: number;
  userId: Types.ObjectId | string;
  bucket: Bucket;
  points: number;
  exact: boolean;
  scored: boolean;
  createdAt: Date;
}

const predictionSchema = new Schema<IPrediction>(
  {
    matchId: { type: String, required: true },
    gameNo: { type: Number, required: true },
    innings: { type: Number, required: true, default: 0 },
    over: { type: Number, required: true },
    userId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    bucket: { type: String, enum: ["0-5", "6-10", "11+"], required: true },
    points: { type: Number, default: 0 },
    exact: { type: Boolean, default: false },
    scored: { type: Boolean, default: false },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

// M4: one prediction per fan per over per game (unique index).
predictionSchema.index({ matchId: 1, gameNo: 1, over: 1, userId: 1 }, { unique: true });
predictionSchema.index({ matchId: 1, gameNo: 1 });

export const Prediction =
  (mongoose.models.Prediction as mongoose.Model<IPrediction>) ??
  mongoose.model<IPrediction>("Prediction", predictionSchema);
