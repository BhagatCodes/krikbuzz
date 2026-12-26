import mongoose from "mongoose";
import request from "supertest";
import { createApp } from "../src/app";
import { connectDB, disconnectDB } from "../src/db";
import { seedAdmin } from "../src/seed";
import { resetAuthRateLimits } from "../src/routes/auth";
import { resetChatRateLimits } from "../src/routes/chat";
import { resetAskRateLimits } from "../src/routes/ask";

export const app = createApp();

export async function initDb() {
  await connectDB();
  await seedAdmin();
  resetAuthRateLimits();
  resetChatRateLimits();
  resetAskRateLimits();
}

export async function closeDb() {
  await disconnectDB();
}

export async function wipeAll() {
  const collections = await mongoose.connection.db!.collections();
  await Promise.all(collections.map((c) => c.deleteMany({})));
}

/** Wipe data but keep the seeded admin (role checks depend on it). */
export async function wipeKeepingAdmin() {
  const collections = await mongoose.connection.db!.collections();
  await Promise.all(collections.map((c) => c.deleteMany({})));
  await seedAdmin();
  resetAuthRateLimits();
  resetChatRateLimits();
  resetAskRateLimits();
}

export interface AuthedUser {
  token: string;
  id: string;
  email: string;
  role: string;
}

let fanCounter = 0;

export async function signupFan(prefix = "fan"): Promise<AuthedUser> {
  fanCounter += 1;
  const email = `${prefix}${fanCounter}-${Date.now()}@test.dev`;
  const password = "FanPass123!";
  const res = await request(app).post("/api/auth/signup").send({ email, password, name: `Fan ${fanCounter}` });
  if (res.status !== 201) throw new Error(`signup failed: ${res.status} ${JSON.stringify(res.body)}`);
  return { token: res.body.token, id: res.body.user.id, email, role: res.body.user.role };
}

export async function loginAs(email: string, password: string): Promise<AuthedUser> {
  const res = await request(app).post("/api/auth/login").send({ email, password });
  if (res.status !== 200) throw new Error(`login failed: ${res.status} ${JSON.stringify(res.body)}`);
  return { token: res.body.token, id: res.body.user.id, email, role: res.body.user.role };
}

export async function loginAdmin(): Promise<AuthedUser> {
  return loginAs("admin@krikbuzz.test", "AdminPass123!");
}
