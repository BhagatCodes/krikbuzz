import mongoose, { Schema, Document, Types } from "mongoose";

/**
 * A browser push subscription (bonus: Web Push).
 *
 * One document per (match, endpoint): a fan may re-subscribe from a new
 * browser profile, and re-subscribing from the same one must be idempotent.
 * Push always requires an account, so `userId` is mandatory - an anonymous
 * visitor has nowhere to deliver to.
 */
export interface IPushSubscription extends Document {
  _id: Types.ObjectId;
  userId: string;
  matchId: string;
  endpoint: string;
  keys: { p256dh: string; auth: string };
  createdAt: Date;
}

const pushSubscriptionSchema = new Schema<IPushSubscription>(
  {
    userId: { type: String, required: true },
    matchId: { type: String, required: true },
    endpoint: { type: String, required: true },
    keys: {
      p256dh: { type: String, required: true },
      auth: { type: String, required: true },
    },
    createdAt: { type: Date, default: () => new Date() },
  },
  { timestamps: false }
);

// One row per endpoint per match - makes subscribe an upsert and prevents
// duplicate deliveries to the same device.
pushSubscriptionSchema.index({ matchId: 1, endpoint: 1 }, { unique: true });
// Fan-out reads every subscriber of one match.
pushSubscriptionSchema.index({ matchId: 1 });

export const PushSubscription =
  (mongoose.models.PushSubscription as mongoose.Model<IPushSubscription>) ??
  mongoose.model<IPushSubscription>("PushSubscription", pushSubscriptionSchema);
