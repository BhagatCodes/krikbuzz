import http from "http";
import { createApp } from "./app";
import { config } from "./config";
import { connectDB, disconnectDB } from "./db";
import { seedAdmin } from "./seed";

async function main() {
  await connectDB();
  await seedAdmin();

  const app = createApp();
  const server = http.createServer(app);

  // Realtime (WS) is wired in phase 3; the HTTP server exists from day one.
  const { attachRealtime } = await import("./realtime/attach");
  const realtime = attachRealtime(server);
  await realtime.start?.();

  // The demo match is always live: one ball every 2.5 s, looping forever.
  const { startDemoMatch } = await import("./services/simulator");
  await startDemoMatch();

  server.listen(config.port, () => {
    console.log(`[server] Krikbuzz Live API listening on http://localhost:${config.port}`);
  });

  const shutdown = async (signal: string) => {
    console.log(`[server] ${signal} received, shutting down...`);
    server.close();
    await realtime.stop?.();
    // Release the G1 bowler lease so a standby takes over immediately
    // instead of waiting out the lock TTL.
    const { stopAllSimulators } = await import("./services/simulator");
    await stopAllSimulators();
    await disconnectDB();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((err) => {
  console.error("[server] failed to start:", err);
  process.exit(1);
});
