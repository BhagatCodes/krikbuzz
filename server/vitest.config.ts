import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
    globalSetup: ["tests/globalSetup.ts"],
    testTimeout: 30000,
    hookTimeout: 60000,
    // Belt-and-suspenders: ensure every worker sees these (globalSetup also sets them).
    env: {
      NODE_ENV: "test",
      JWT_SECRET: "test-secret-key-for-contract-tests",
      ADMIN_EMAIL: "admin@krikbuzz.test",
      ADMIN_PASSWORD: "AdminPass123!",
      MONGODB_URI: "",
      REDIS_URL: "",
    },
    // Contract tests share one mongod; run files sequentially for determinism.
    pool: "forks",
    poolOptions: { forks: { singleFork: true } },
  },
});
