import mongoose from "mongoose";
import { config } from "./config";

let memServer: { stop(): Promise<boolean>; getUri(): string } | null = null;
let connecting: Promise<typeof mongoose> | null = null;

/**
 * Connect to MongoDB.
 * - If MONGODB_URI is set (Atlas / local mongod) use it.
 * - Otherwise (dev/test) boot an embedded mongodb-memory-server instance.
 */
export async function connectDB(): Promise<typeof mongoose> {
  if (connecting) return connecting;
  connecting = (async () => {
    let uri = config.mongoUri;
    if (!uri) {
      const { MongoMemoryServer } = await import("mongodb-memory-server");
      memServer = await MongoMemoryServer.create();
      uri = memServer.getUri();
      console.log("[db] MONGODB_URI not set - using embedded mongodb-memory-server");
    }
    mongoose.set("strictQuery", true);
    return mongoose.connect(uri);
  })();
  try {
    return await connecting;
  } finally {
    connecting = null;
  }
}

export async function disconnectDB(): Promise<void> {
  await mongoose.disconnect();
  if (memServer) {
    await memServer.stop();
    memServer = null;
  }
}
