import mongoose, { Schema, Document, Types } from "mongoose";

export interface IChatMessage extends Document {
  _id: Types.ObjectId;
  matchId: string;
  userId: string;
  /** Display name captured at send time (survives profile renames). */
  name: string;
  text: string;
  ts: Date;
}

const chatMessageSchema = new Schema<IChatMessage>(
  {
    matchId: { type: String, required: true },
    userId: { type: String, required: true },
    name: { type: String, required: true },
    text: { type: String, required: true },
    ts: { type: Date, default: () => new Date() },
  },
  { timestamps: false }
);

// Recent history of one match, newest first.
chatMessageSchema.index({ matchId: 1, ts: -1 });

export const ChatMessage =
  (mongoose.models.ChatMessage as mongoose.Model<IChatMessage>) ??
  mongoose.model<IChatMessage>("ChatMessage", chatMessageSchema);

/** Shape shared by hydrated docs, lean docs and the WS envelope. */
export interface ChatJson {
  id: string;
  userId: string;
  name: string;
  text: string;
  ts: string;
}

export function chatJson(m: {
  _id: unknown;
  userId: string;
  name: string;
  text: string;
  ts: Date | string;
}): ChatJson {
  return {
    id: String(m._id),
    userId: m.userId,
    name: m.name,
    text: m.text,
    ts: (m.ts instanceof Date ? m.ts : new Date(m.ts)).toISOString(),
  };
}
