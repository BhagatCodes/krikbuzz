import http from "http";
import { WebSocketServer, WebSocket } from "ws";
import { Match } from "../models/match";
import { Ball } from "../models/ball";
import { ballEnvelope, ballChannel, Envelope, BallEnvelope } from "../envelope";
import { hub } from "./hub";
import { getPubSub } from "../redis";

/**
 * Pure replay arithmetic - unit-testable without sockets (M3).
 *
 * - `since` is clamped to the server's max seq (a client claiming to be ahead
 *   of the server is reset to the tip instead of stalling forever).
 * - Fresh connects (since === null) start at the tip: live balls only.
 */
export function replayPlan(since: number | null, maxSeq: number): { from: number; lastSent: number } {
  if (since === null) return { from: maxSeq, lastSent: maxSeq };
  const clamped = Math.min(Math.max(since, 0), maxSeq);
  return { from: clamped, lastSent: clamped };
}

/** Decide what to do with an incoming ball during/after replay. */
export function replayDecision(
  seq: number,
  lastSent: number
): "send" | "duplicate" {
  return seq > lastSent ? "send" : "duplicate";
}

function parseSince(raw: string | null): number | null {
  if (raw === null) return null;
  const n = Number(raw);
  if (!Number.isFinite(n)) return 0;
  return n;
}

export function attachRealtime(server: http.Server) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });

  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname !== "/ws") {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
  });

  wss.on("connection", (ws: WebSocket, req: http.IncomingMessage) => {
    void handleConnection(ws, new URL(req.url ?? "/ws", "http://localhost"));
  });

  async function handleConnection(ws: WebSocket, url: URL): Promise<void> {
    const matchId = url.searchParams.get("matchId");
    const closeWith = (code: number, message: string) => {
      try {
        ws.send(JSON.stringify({ type: "error", message }));
      } catch {
        /* ignore */
      }
      ws.close(code, message);
    };

    if (!matchId) return closeWith(4400, "matchId query parameter is required");

    const exists = await Match.exists({ _id: matchId });
    if (!exists) return closeWith(4404, `unknown match: ${matchId}`);

    const since = parseSince(url.searchParams.get("since"));

    // M3 order: (1) subscribe + start buffering live balls,
    //           (2) query the DB, (3) send DB balls, (4) flush buffer,
    //           (5) drop duplicate seqs.
    await hub.ensureSubscribed(matchId);
    const client = hub.add(matchId, ws);

    try {
      const maxDoc = await Ball.findOne({ matchId }).sort({ seq: -1 }).select("seq").lean();
      const maxSeq = maxDoc?.seq ?? 0;
      const { from, lastSent } = replayPlan(since, maxSeq);

      let sent = lastSent;
      if (since !== null) {
        const balls = await Ball.find({ matchId, seq: { $gt: from } })
          .sort({ seq: 1 })
          .lean();
        for (const b of balls) {
          const decision = replayDecision(b.seq, sent);
          if (decision !== "send") continue;
          ws.send(JSON.stringify(ballEnvelope(b)));
          sent = b.seq;
        }
      }

      // (4) flush buffered live balls, dropping seqs we already sent
      hub.markLive(client, sent);

      const ready = { type: "ready", matchId, lastSeq: sent } satisfies Envelope;
      ws.send(JSON.stringify(ready));
    } catch (err) {
      console.error("[ws] replay failed:", err);
      hub.remove(client);
      try {
        ws.close(1011, "replay failed");
      } catch {
        /* ignore */
      }
    }
  }

  return {
    async start() {
      hub.attachProducer();
      hub.startHeartbeat();
      const { registerPredictionScoring } = await import("../services/predictions");
      registerPredictionScoring();
      const { registerCommentary } = await import("../services/commentary");
      registerCommentary();
      const { registerPushNotifications } = await import("../services/push");
      registerPushNotifications(); // no-op unless VAPID keys are configured
      await getPubSub(); // warm up (no-op shim or connect Redis)
    },
    async stop() {
      hub.closeAll();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    },
  };
}

export { ballChannel };
export type { BallEnvelope };
