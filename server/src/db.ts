import mongoose from "mongoose";
import path from "path";
import fs from "fs";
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
      // Render keeps the project snapshot between build and runtime but not
      // $HOME: pin the mongod cache inside the repo so the binary downloaded
      // during the build (postinstall / warm script) is found on first boot
      // instead of being re-downloaded inside the boot timeout.
      if (process.env.RENDER && !process.env.MONGOMS_DOWNLOAD_DIR) {
        let dir = __dirname;
        while (
          dir !== path.dirname(dir) &&
          !(fs.existsSync(path.join(dir, "client")) && fs.existsSync(path.join(dir, "server")))
        ) {
          dir = path.dirname(dir);
        }
        if (fs.existsSync(path.join(dir, "client")) && fs.existsSync(path.join(dir, "server"))) {
          process.env.MONGOMS_DOWNLOAD_DIR = path.join(dir, "node_modules", ".cache", "mongodb-binaries");
        }
      }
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
