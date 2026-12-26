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

export function createApp() {
  const app = express();

  app.disable("x-powered-by");
  app.use(helmet());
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

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
