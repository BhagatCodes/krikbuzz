import path from "path";
import fs from "fs";
import express from "express";
import helmet from "helmet";
import cors from "cors";
import { config } from "./config";
import { healthRouter } from "./routes/health";
import { authRouter } from "./routes/auth";
import { matchesRouter } from "./routes/matches";
import { ballsRouter } from "./routes/balls";
import { predictionsRouter } from "./routes/predictions";
import { chatRouter } from "./routes/chat";
import { askRouter } from "./routes/ask";
import { summaryRouter } from "./routes/summary";
import { pushRouter } from "./routes/push";
import { notFoundHandler, errorHandler, HttpError } from "./middleware/error";

/**
 * Single-origin deploys (SERVE_CLIENT) load the page from this process, so
 * helmet's default CSP gets an explicit connect-src for the same-origin
 * WebSocket: `default-src 'self'` does not reliably match ws:/wss: in every
 * browser, and a blocked socket would silently kill the live feed.
 */
const SPA_HELMET = {
  contentSecurityPolicy: {
    directives: { "connect-src": ["'self'", "ws:", "wss:"] },
  },
};

/** Find client/dist whether we run from source (server/src) or the build (server/dist/src). */
function resolveClientDist(): string | null {
  const candidates = [
    path.join(__dirname, "..", "..", "..", "client", "dist"), // server/dist/src -> <root>
    path.join(__dirname, "..", "..", "client", "dist"), // server/src -> <root>
    path.join(process.cwd(), "..", "client", "dist"), // cwd = server/
    path.join(process.cwd(), "client", "dist"), // cwd = <root>
  ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, "index.html"))) return dir;
  }
  console.warn("[app] SERVE_CLIENT=1 but client/dist/index.html was not found - serving the API only");
  return null;
}

export function createApp() {
  const app = express();

  app.disable("x-powered-by");
  const clientDist = config.serveClient ? resolveClientDist() : null;
  app.use(helmet(clientDist ? SPA_HELMET : undefined));
  app.use(
    cors({
      origin(origin, cb) {
        // allowlist: no Origin (curl / server-to-server) and listed origins pass.
        // A rejection must be a clean 403 in our error envelope - handing a bare
        // Error to Express would surface as a 500 "internal".
        if (!origin || config.corsOrigins.includes(origin)) cb(null, true);
        else cb(new HttpError(403, "forbidden", `CORS origin not allowed: ${origin}`));
      },
      credentials: false,
    })
  );
  app.use(express.json({ limit: "64kb" }));

  app.use("/api", healthRouter);
  app.use("/api", authRouter);
  app.use("/api", matchesRouter);
  app.use("/api", ballsRouter);
  app.use("/api", predictionsRouter);
  app.use("/api", chatRouter);
  app.use("/api", askRouter);
  app.use("/api", summaryRouter);
  app.use("/api", pushRouter);

  // Single-origin deploy: serve the built SPA and fall back to its shell for
  // client routes - the same contract as try_files in client/nginx.conf.
  // API paths are skipped so unknown /api routes keep the JSON 404 envelope.
  if (clientDist) {
    app.use(
      express.static(clientDist, {
        index: "index.html",
        setHeaders(res, filePath) {
          if (filePath.includes(`${path.sep}assets${path.sep}`)) {
            res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
          } else if (filePath.endsWith(".html") || filePath.endsWith(".webmanifest")) {
            res.setHeader("Cache-Control", "no-cache");
          }
        },
      })
    );
    app.use((req, res, next) => {
      if (req.method !== "GET" && req.method !== "HEAD") return next();
      if (req.path === "/api" || req.path.startsWith("/api/") || req.path.startsWith("/ws")) return next();
      res.setHeader("Cache-Control", "no-cache");
      res.sendFile(path.join(clientDist, "index.html"), (err) => {
        if (err) next(err);
      });
    });
  }

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
