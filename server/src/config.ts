import path from "path";
import dotenv from "dotenv";

// Load server/.env (repo root .env is loaded first if present).
dotenv.config({ path: path.join(__dirname, "..", "..", ".env") });
dotenv.config({ path: path.join(__dirname, "..", "..", "server", ".env") });

import { randomBytes } from "crypto";

function bool(v: string | undefined, def = false): boolean {
  if (v === undefined || v === "") return def;
  return v === "1" || v.toLowerCase() === "true" || v.toLowerCase() === "yes";
}

const nodeEnv = process.env.NODE_ENV ?? "development";

let jwtSecret = process.env.JWT_SECRET ?? "";
if (!jwtSecret) {
  if (nodeEnv === "production") {
    throw new Error("JWT_SECRET is required in production. Set it in the environment.");
  }
  jwtSecret = randomBytes(32).toString("hex");
  console.warn("[config] JWT_SECRET not set - generated an ephemeral dev secret (tokens die on restart).");
}

export const config = {
  nodeEnv,
  isTest: nodeEnv === "test",
  port: Number(process.env.PORT ?? 4000),
  mongoUri: process.env.MONGODB_URI ?? "",
  redisUrl: process.env.REDIS_URL ?? "",
  jwtSecret,
  jwtExpiresIn: process.env.JWT_EXPIRES_IN ?? "24h",
  adminEmail: process.env.ADMIN_EMAIL ?? "",
  adminPassword: process.env.ADMIN_PASSWORD ?? "",
  // Preview serves the production build on 4173 (see client/vite.config.ts).
  corsOrigins: (process.env.CORS_ORIGIN ?? "http://localhost:5173,http://localhost:4173")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),
  // Serve the built SPA from this process (single-origin deploys, e.g. Render).
  serveClient: bool(process.env.SERVE_CLIENT),
  groqApiKey: process.env.GROQ_API_KEY ?? "",
  groqModel: process.env.GROQ_MODEL ?? "llama-3.3-70b-versatile",
  llmTimeoutMs: Number(process.env.LLM_TIMEOUT_MS ?? 4000),
};

export type AppConfig = typeof config;
