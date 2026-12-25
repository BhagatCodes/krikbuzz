import mongoose, { Schema, Document, Types } from "mongoose";
import bcrypt from "bcrypt";

export type Role = "fan" | "admin";

export interface IUser extends Document {
  _id: Types.ObjectId;
  email: string;
  name: string;
  password: string;
  role: Role;
  createdAt: Date;
  comparePassword(candidate: string): Promise<boolean>;
}

const userSchema = new Schema<IUser>(
  {
    email: { type: String, required: true, unique: true, lowercase: true, trim: true },
    name: { type: String, required: true, trim: true, maxlength: 60 },
    password: { type: String, required: true, select: false },
    role: { type: String, enum: ["fan", "admin"], default: "fan" },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

userSchema.pre("save", async function (next) {
  if (!this.isModified("password")) return next();
  this.password = await bcrypt.hash(this.password, 10);
  next();
});

userSchema.methods.comparePassword = async function (candidate: string): Promise<boolean> {
  return bcrypt.compare(candidate, this.password);
};

/** Public shape - never includes the password hash. */
export function publicUser(u: { _id: unknown; email: string; name: string; role: Role; createdAt?: Date }) {
  return {
    id: String(u._id),
    email: u.email,
    name: u.name,
    role: u.role,
  };
}

// Idempotent registration: test files share one mongoose instance.
export const User = (mongoose.models.User as mongoose.Model<IUser>) ?? mongoose.model<IUser>("User", userSchema);
