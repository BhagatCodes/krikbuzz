import path from "path";
import { MongoMemoryServer } from "mongodb-memory-server";

/**
 * One embedded mongod for the whole test run.
 * MONGODB_URI is left unset in tests so server code paths are identical to dev.
 */
let mongod: MongoMemoryServer | undefined;

export async function setup() {
  process.env.NODE_ENV = "test";
  process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret-key-for-contract-tests";
  process.env.ADMIN_EMAIL = "admin@krikbuzz.test";
  process.env.ADMIN_PASSWORD = "AdminPass123!";
  process.env.MONGODB_URI = "";
  process.env.REDIS_URL = "";
  mongod = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongod.getUri("krikbuzz_test");
}

export async function teardown() {
  if (mongod) await mongod.stop();
}
