import mongoose, { Schema, Document } from "mongoose";

export interface IMatch extends Document<string> {
  _id: string;
  title: string;
  teamA: string;
  teamB: string;
  venue: string;
  status: "live" | "completed";
}

const matchSchema = new Schema<IMatch>(
  {
    _id: String,
    title: { type: String, required: true },
    teamA: { type: String, required: true },
    teamB: { type: String, required: true },
    venue: { type: String, default: "" },
    status: { type: String, enum: ["live", "completed"], default: "live" },
  },
  { timestamps: true }
);

export const Match = (mongoose.models.Match as mongoose.Model<IMatch>) ?? mongoose.model<IMatch>("Match", matchSchema);

export const DEMO_MATCH_ID = "demo";

/** The demo match always exists (M: "Match id demo is always live"). */
export async function ensureDemoMatch(): Promise<void> {
  await Match.updateOne(
    { _id: DEMO_MATCH_ID },
    {
      $setOnInsert: {
        _id: DEMO_MATCH_ID,
        title: "India vs Australia (Demo)",
        teamA: "India",
        teamB: "Australia",
        venue: "Krikbuzz Stadium",
        status: "live",
      },
    },
    { upsert: true }
  );
}
