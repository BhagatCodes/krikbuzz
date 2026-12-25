import { Router } from "express";
import { z } from "zod";
import { User, publicUser, Role } from "../models/user";
import { signToken, requireAuth, requireRole } from "../middleware/auth";
import { SlidingWindowRateLimiter, keyedLimit } from "../middleware/rateLimit";
import { HttpError } from "../middleware/error";

export const authRouter = Router();

const signupSchema = z.object({
  email: z.string().email().max(200),
  password: z.string().min(8).max(200),
  name: z.string().min(1).max(60),
  // NOTE: any `role` in the body is stripped by zod and IGNORED - signup always
  // creates a fan. Admins are seeded from env only (M1).
});

const loginSchema = z.object({
  email: z.string().email().max(200),
  password: z.string().min(1).max(200),
});

// Explicit limiter instances so tests can reset them between files.
const signupLimit = new SlidingWindowRateLimiter(15, 15 * 60 * 1000);
const loginLimit = new SlidingWindowRateLimiter(20, 15 * 60 * 1000);

const signupLimiter = keyedLimit(
  signupLimit,
  (req) => `signup:${req.ip}`,
  "Too many signups from this address. Try again later."
);

const loginLimiter = keyedLimit(
  loginLimit,
  (req) => `login:${req.ip}`,
  "Too many login attempts. Try again later."
);

/** Test helper: clear auth rate-limit windows. */
export function resetAuthRateLimits(): void {
  signupLimit.reset();
  loginLimit.reset();
}

function issue(user: { _id: unknown; email: string; name: string; role: Role }) {
  return {
    token: signToken({ id: String(user._id), email: user.email, role: user.role }),
    user: publicUser(user),
  };
}

authRouter.post("/auth/signup", signupLimiter, async (req, res, next) => {
  try {
    const body = signupSchema.parse(req.body);
    const existing = await User.findOne({ email: body.email.toLowerCase() }).lean();
    if (existing) throw new HttpError(409, "email_taken", "An account with this email already exists.");
    // role is never read from the body: always fan.
    const user = await User.create({ email: body.email, name: body.name, password: body.password, role: "fan" });
    res.status(201).json(issue(user));
  } catch (e) {
    next(e);
  }
});

authRouter.post("/auth/login", loginLimiter, async (req, res, next) => {
  try {
    const body = loginSchema.parse(req.body);
    const user = await User.findOne({ email: body.email.toLowerCase() }).select("+password");
    if (!user) throw new HttpError(401, "invalid_credentials", "Incorrect email or password.");
    const ok = await user.comparePassword(body.password);
    if (!ok) throw new HttpError(401, "invalid_credentials", "Incorrect email or password.");
    res.json(issue(user));
  } catch (e) {
    next(e);
  }
});

// Convenience for the client: who am I?
authRouter.get("/auth/me", requireAuth, async (req, res, next) => {
  try {
    const user = await User.findById(req.user!.id);
    if (!user) throw new HttpError(401, "unauthorized", "Unknown user");
    res.json({ user: publicUser(user) });
  } catch (e) {
    next(e);
  }
});

// Guard used by contract tests to prove role enforcement (M1).
authRouter.get("/auth/admin-only", requireAuth, requireRole("admin"), (_req, res) => {
  res.json({ ok: true });
});
