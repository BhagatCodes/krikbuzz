import { WebSocket, WebSocketServer } from "ws";
import { Envelope, ballChannel } from "../envelope";
import { getPubSub, PubSub } from "../redis";
import { bus, BallEvent } from "../bus";
import { ballEnvelope } from "../envelope";

/** Drop consumers that fall more than 8 MB behind. */
const MAX_BUFFERED_BYTES = 8 * 1024 * 1024;
/** Cap on messages buffered during a replay. */
const MAX_BUFFERED_MESSAGES = 100_000;
/** Heartbeat cadence: ping every 15 s, terminate after 2 missed pongs. */
const HEARTBEAT_MS = 15_000;

interface Client {
  ws: WebSocket;
  matchId: string;
  alive: boolean;
  /** true while the replay (DB catch-up) is in flight */
  buffering: boolean;
  buffer: string[];
}

/**
 * Per-match fan-out hub.
 *
 * - The publisher serializes each envelope ONCE; the hub forwards that same
 *   string to every local socket (no re-serialization).
 * - Sockets that are mid-replay buffer live messages; markLive() flushes the
 *   buffer in arrival order (drop-ball dedupe is done by the replayer).
 * - ping/pong heartbeats terminate dead connections; slow consumers
 *   (bufferedAmount over the cap) are dropped.
 */
export class Hub {
  private rooms = new Map<string, Set<Client>>();
  private clients = new Set<Client>();
  private heartbeat: NodeJS.Timeout | null = null;
  private pubsub: PubSub | null = null;
  private subscribedChannels = new Set<string>();
  private producerAttached = false;

  /* ---------------- connection lifecycle ---------------- */

  add(matchId: string, ws: WebSocket): Client {
    const client: Client = { ws, matchId, alive: true, buffering: true, buffer: [] };
    ws.on("pong", () => {
      client.alive = true;
    });
    ws.on("close", () => this.remove(client));
    ws.on("error", () => this.remove(client));
    let room = this.rooms.get(matchId);
    if (!room) {
      room = new Set();
      this.rooms.set(matchId, room);
    }
    room.add(client);
    this.clients.add(client);
    return client;
  }

  remove(client: Client): void {
    this.clients.delete(client);
    const room = this.rooms.get(client.matchId);
    if (room) {
      room.delete(client);
      if (room.size === 0) this.rooms.delete(client.matchId);
    }
    try {
      client.ws.terminate();
    } catch {
      /* already gone */
    }
  }

  /** Replay finished: flush buffered live messages, then go live. */
  markLive(client: Client, lastSentSeq: number): void {
    const buffered = client.buffer;
    client.buffer = [];
    client.buffering = false;
    for (const raw of buffered) {
      if (this.shouldDropAsDuplicate(raw, lastSentSeq)) continue;
      this.send(client, raw);
    }
  }

  /**
   * A buffered raw message is dropped when it is a ball at or below the last
   * seq already delivered from the DB replay (duplicate seqs are ignored).
   */
  private shouldDropAsDuplicate(raw: string, lastSentSeq: number): boolean {
    // Cheap pre-check: only ball envelopes carry "type":"ball".
    if (raw.indexOf('"type":"ball"') === -1) return false;
    try {
      const env = JSON.parse(raw) as { type?: string; seq?: number };
      if (env.type !== "ball" || typeof env.seq !== "number") return false;
      return env.seq <= lastSentSeq;
    } catch {
      return false;
    }
  }

  /* ---------------- sending ---------------- */

  private send(client: Client, raw: string): void {
    const { ws } = client;
    if (ws.readyState !== WebSocket.OPEN) return;
    if (ws.bufferedAmount > MAX_BUFFERED_BYTES) {
      // Slow consumer: drop rather than stall the fan-out.
      this.remove(client);
      return;
    }
    ws.send(raw);
  }

  /** Fan out one already-serialized envelope to every socket of a match. */
  broadcast(matchId: string, raw: string): void {
    const room = this.rooms.get(matchId);
    if (!room || room.size === 0) return;
    for (const client of room) {
      if (client.buffering) {
        if (client.buffer.length >= MAX_BUFFERED_MESSAGES) {
          this.remove(client); // cannot keep up with the replay
          continue;
        }
        client.buffer.push(raw);
      } else {
        this.send(client, raw);
      }
    }
  }

  clientCount(matchId?: string): number {
    if (matchId) return this.rooms.get(matchId)?.size ?? 0;
    return this.clients.size;
  }

  /* ---------------- pub/sub wiring ---------------- */

  /** Subscribe the match channel once; every instance broadcasts locally. */
  async ensureSubscribed(matchId: string): Promise<void> {
    if (this.subscribedChannels.has(matchId)) return;
    const ps = (this.pubsub ??= await getPubSub());
    await ps.subscribe(ballChannel(matchId), (raw) => this.broadcast(matchId, raw));
    this.subscribedChannels.add(matchId);
  }

  /**
   * Wire the local producer: every ball persisted by this instance is
   * serialized once and published; all instances (including this one)
   * deliver it to their local sockets. Idempotent.
   */
  attachProducer(): void {
    if (this.producerAttached) return;
    this.producerAttached = true;
    bus.onBall((e: BallEvent) => {
      void this.publish(ballChannel(e.matchId), ballEnvelope(e.ball));
    });
  }

  async publish(channel: string, env: Envelope | Record<string, unknown>): Promise<void> {
    const ps = (this.pubsub ??= await getPubSub());
    await ps.publish(channel, JSON.stringify(env));
  }

  /* ---------------- heartbeat ---------------- */

  startHeartbeat(): void {
    if (this.heartbeat) return;
    this.heartbeat = setInterval(() => {
      for (const client of this.clients) {
        if (!client.alive) {
          this.remove(client); // dead connection
          continue;
        }
        client.alive = false;
        try {
          client.ws.ping();
        } catch {
          this.remove(client);
        }
      }
    }, HEARTBEAT_MS);
    this.heartbeat.unref?.();
  }

  stopHeartbeat(): void {
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
  }

  closeAll(): void {
    this.stopHeartbeat();
    for (const client of [...this.clients]) this.remove(client);
    this.rooms.clear();
  }
}

export const hub = new Hub();
