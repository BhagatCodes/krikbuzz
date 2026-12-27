/*
 * Deploy-build helper (Render): make sure the embedded MongoDB binary is
 * downloaded AND can actually start before the first boot, so a cold start
 * never spends its boot timeout on a ~90 MB download.
 *
 * Harmless outside CI: it downloads to node_modules/.cache (already the
 * runtime default location on most machines) and stops the instance again.
 */
const fs = require("fs");
const path = require("path");

// Repo root = the directory that holds both workspaces (works from
// server/scripts regardless of build vs. source layout).
let dir = __dirname;
while (dir !== path.dirname(dir) && !(fs.existsSync(path.join(dir, "client")) && fs.existsSync(path.join(dir, "server")))) {
  dir = path.dirname(dir);
}
if (!(fs.existsSync(path.join(dir, "client")) && fs.existsSync(path.join(dir, "server")))) {
  console.error("[warm] repo root not found from", __dirname);
  process.exit(1);
}
// Same path db.ts picks at runtime on Render (see the RENDER guard in db.ts).
process.env.MONGOMS_DOWNLOAD_DIR = process.env.MONGOMS_DOWNLOAD_DIR || path.join(dir, "node_modules", ".cache", "mongodb-binaries");

(async () => {
  const { MongoMemoryServer } = require("mongodb-memory-server");
  const started = Date.now();
  const server = await MongoMemoryServer.create();
  console.log(`[warm] mongod ready in ${Date.now() - started}ms -> ${server.getUri()}`);
  await server.stop();
})().catch((err) => {
  console.error("[warm] failed to start the embedded mongod:", err);
  process.exit(1);
});
