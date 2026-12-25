import { describe, it, expect, beforeAll, afterAll } from "vitest";
import http from "http";
import type { AddressInfo } from "net";
import WebSocket from "ws";
import { app, initDb, closeDb } from "./helpers";
import { attachRealtime } from "../src/realtime/attach";
import { Match } from "../src/models/match";
import { Ball } from "../src/models/ball";
import { getSimulator, stopAllSimulators } from "../src/services/simulator";
import { closePubSub } from "../src/redis";

const MATCH_ID = "wsdemo";

let server: http.Server;
let realtime: ReturnType<typeof attachRealtime>;
let wsBase: string;

/** Collects parsed WS messages and supports predicate waits. */
class Collector {
  msgs: Record<string, unknown>[] = [];
  private waiters: {
    pred: (m: Record<string, unknown>) => boolean;
    resolve: (m: Record<string, unknown>) => void;
    reject: (e: Error) => void;
    timer: NodeJS.Timeout;
  }[] = [];
  closeCode: number | null = null;

  constructor(private ws: WebSocket) {
    ws.on("message", (data) => {
      const m = JSON.parse(data.toString()) as Record<string, unknown>;
      this.msgs.push(m);
      this.waiters = this.waiters.filter((w) => {
        if (w.pred(m)) {
          clearTimeout(w.timer);
          w.resolve(m);
          return false;
        }
        return true;
      });
    });
    ws.on("close", (code) => {
      this.closeCode = code;
    });
  }

  waitFor(pred: (m: Record<string, unknown>) => boolean, timeoutMs = 5000): Promise<Record<string, unknown>> {
    const existing = this.msgs.find(pred);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((w) => w.timer !== timer);
        reject(new Error(`timeout waiting for message; got: ${JSON.stringify(this.msgs)}`));
      }, timeoutMs);
      this.waiters.push({ pred, resolve, reject, timer });
    });
  }

  waitForClose(timeoutMs = 5000): Promise<number> {
    if (this.closeCode !== null) return Promise.resolve(this.closeCode);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timeout waiting for close")), timeoutMs);
      this.ws.on("close", (code) => {
        clearTimeout(timer);
        resolve(code);
      });
    });
  }
}

function connect(query: string): Promise<{ ws: WebSocket; c: Collector }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${wsBase}/ws?${query}`);
    const c = new Collector(ws);
    ws.on("open", () => resolve({ ws, c }));
    ws.on("error", reject);
  });
}

async function insertBall(seq: number, over = 0) {
  await Ball.create({
    matchId: MATCH_ID,
    seq,
    gameNo: 1,
    over,
    ballInOver: ((seq - 1) % 6) + 1,
    legal: true,
    batsman: "Batter A",
    nonStriker: "Batter B",
    bowler: "Bowler X",
    runs: 1,
    extra: null,
    extraRuns: 0,
    totalRuns: 1,
    wicket: null,
    ts: new Date(),
  });
}

beforeAll(async () => {
  await initDb();
  await Match.create({
    _id: MATCH_ID,
    title: "WS Test Match",
    teamA: "Alpha",
    teamB: "Beta",
    venue: "WS Ground",
    status: "live",
  });
  await insertBall(1);
  await insertBall(2);
  await insertBall(3);

  server = http.createServer(app);
  realtime = attachRealtime(server);
  await realtime.start();
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const port = (server.address() as AddressInfo).port;
  wsBase = `ws://127.0.0.1:${port}`;
  await getSimulator(MATCH_ID); // reconciles seq from stored balls, no timer
});

afterAll(async () => {
  await realtime.stop();
  await closePubSub();
  await stopAllSimulators();
  server.close();
  await closeDb();
});

describe("WS /ws?matchId&since (M3 contract)", () => {
  it("replays all balls after since in order, then announces ready", async () => {
    const { ws, c } = await connect(`matchId=${MATCH_ID}&since=0`);
    const ready = await c.waitFor((m) => m.type === "ready");
    expect(ready.lastSeq).toBe(3);

    const balls = c.msgs.filter((m) => m.type === "ball");
    expect(balls.map((b) => b.seq)).toEqual([1, 2, 3]);
    expect(balls[0]).toMatchObject({ seq: 1, type: "ball", legal: true, runs: 1 });
    expect(typeof balls[0].ts).toBe("string");

    // ready comes after every replayed ball
    const readyIdx = c.msgs.findIndex((m) => m.type === "ready");
    expect(readyIdx).toBe(3);
    ws.close();
  });

  it("delivers live balls under1s with increasing seq", async () => {
    const { ws, c } = await connect(`matchId=${MATCH_ID}&since=3`);
    await c.waitFor((m) => m.type === "ready");

    const sim = await getSimulator(MATCH_ID);
    const started = Date.now();
    const ball = await sim.step(true); // bowls seq 4
    expect(ball).not.toBeNull();

    const live = await c.waitFor((m) => m.type === "ball" && m.seq === 4);
    const latency = Date.now() - started;
    expect(live).toBeTruthy();
    expect(latency).toBeLessThan(1000);
    ws.close();
  });

  it("reconnect with since=<last> replays missed balls before live ones (M3)", async () => {
    // client catches up to seq 4, drops the network
    const first = await connect(`matchId=${MATCH_ID}&since=4`);
    await first.c.waitFor((m) => m.type === "ready");
    first.ws.close();

    // two balls bowled while "offline"
    const sim = await getSimulator(MATCH_ID);
    await sim.step(true); // seq 5
    await sim.step(true); // seq 6

    const second = await connect(`matchId=${MATCH_ID}&since=4`);
    const ready = await second.c.waitFor((m) => m.type === "ready");
    expect(ready.lastSeq).toBe(6);

    const replayed = second.c.msgs.filter((m) => m.type === "ball").map((m) => m.seq);
    expect(replayed).toEqual([5, 6]); // exactly the missed balls, in order, no dupes
    // ready is the last replay message
    expect(second.c.msgs[second.c.msgs.length - 1].type).toBe("ready");

    // and it keeps receiving live balls afterwards
    await sim.step(true); // seq 7
    const live = await second.c.waitFor((m) => m.type === "ball" && m.seq === 7);
    expect(live).toBeTruthy();
    second.ws.close();
  });

  it("a client that claims to be ahead of the server is reset to the tip", async () => {
    const { ws, c } = await connect(`matchId=${MATCH_ID}&since=9999`);
    const ready = await c.waitFor((m) => m.type === "ready");
    expect(ready.lastSeq).toBeLessThan(9999);
    expect(c.msgs.filter((m) => m.type === "ball")).toHaveLength(0); // no bogus replay
    ws.close();
  });

  it("a fresh connect without since receives live balls only", async () => {
    const { ws, c } = await connect(`matchId=${MATCH_ID}`);
    const ready = await c.waitFor((m) => m.type === "ready");
    const tip = ready.lastSeq as number;
    expect(c.msgs.filter((m) => m.type === "ball")).toHaveLength(0);

    const sim = await getSimulator(MATCH_ID);
    await sim.step(true);
    const next = (await c.waitFor((m) => m.type === "ball")) as { seq: number };
    expect(next.seq).toBe(tip + 1);
    ws.close();
  });

  it("closes with 4400 when matchId is missing", async () => {
    const { c } = await connect("since=0");
    const code = await c.waitForClose();
    expect(code).toBe(4400);
  });

  it("closes with 4404 for an unknown match", async () => {
    const { c } = await connect("matchId=ghost&since=0");
    const code = await c.waitForClose();
    expect(code).toBe(4404);
  });
});
