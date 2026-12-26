/**
 * Krikbuzz Live load test.
 *
 * Spawns N WebSocket clients against a RUNNING server, then measures:
 *   - end-to-end fan-out latency (p50 / p95 / p99 / max) from the server's
 *     `sentAt` stamp to the moment the client socket receives the envelope
 *   - ordering: strictly increasing seq per client (no reordering)
 *   - gaps: every seq between the first and last one a client sees
 *   - dupes: a seq delivered twice to the same client
 *   - reconnect replay: a subset of clients drops mid-stream, reconnects with
 *     `since=<lastSeq>` and must receive EXACTLY the missed balls, in order,
 *     then resume live
 *
 * Usage (with the dev server running on :4000):
 *   npm run loadtest                       # 50 clients, 20 s steady state
 *   LOADTEST_CLIENTS=100 npm run loadtest
 *
 * Exits non-zero when a contract guarantee is violated.
 */
import WebSocket from "ws";

/* ----------------------------- configuration ---------------------------- */

const cfg = {
  http: process.env.LOADTEST_URL ?? "http://localhost:4000",
  ws: process.env.LOADTEST_WS ?? "ws://localhost:4000",
  matchId: process.env.LOADTEST_MATCH ?? "demo",
  clients: Number(process.env.LOADTEST_CLIENTS ?? 50),
  steadySeconds: Number(process.env.LOADTEST_SECONDS ?? 20),
  reconnectCount: Number(process.env.LOADTEST_RECONNECT ?? 10),
  /** M3 requires delivery in under 1 s; p95 must respect it. */
  p95BudgetMs: Number(process.env.LOADTEST_P95_MS ?? 1000),
  maxBudgetMs: Number(process.env.LOADTEST_MAX_MS ?? 3000),
  /** Balls bowled while the reconnecting clients are "offline". */
  offlineBalls: Number(process.env.LOADTEST_OFFLINE_BALLS ?? 3),
};

/* -------------------------------- helpers ------------------------------- */

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function pct(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.max(0, Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

/** Missing seqs inside a contiguous window (sorted, strictly increasing input). */
function findGaps(seqs: number[]): number[] {
  const gaps: number[] = [];
  for (let i = 1; i < seqs.length; i++) {
    for (let s = seqs[i - 1] + 1; s < seqs[i]; s++) gaps.push(s);
  }
  return gaps;
}

async function api<T>(path: string): Promise<T> {
  const res = await fetch(cfg.http + path, { headers: { Accept: "application/json" } });
  if (!res.ok) throw new Error(`GET ${path} -> ${res.status}`);
  return (await res.json()) as T;
}

/* -------------------------------- client -------------------------------- */

interface BallMsg {
  type: string;
  seq: number;
  sentAt?: number;
  lastSeq?: number;
}

/**
 * One simulated viewer. Tracks per-connection "segments": a reconnect starts a
 * new segment so a deliberate offline window is never mistaken for a gap.
 */
class LoadClient {
  readonly id: number;
  readonly reconnecting: boolean;
  ws: WebSocket | null = null;
  ready = false;
  maxSeq = 0;
  /** Last seq seen before the deliberate drop (the `since` for the replay). */
  offlineAtSeq: number | null = null;
  segments: number[][] = [];
  /** Latency of LIVE messages only (post-`ready`), in ms. */
  latencies: number[] = [];
  orderingViolations: number[] = [];
  dupes: number[] = [];
  gaps: number[] = [];
  errors: string[] = [];
  received = 0;
  private liveSegment = false;

  constructor(id: number, reconnecting: boolean) {
    this.id = id;
    this.reconnecting = reconnecting;
  }

  connect(since: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`${cfg.ws}/ws?matchId=${cfg.matchId}&since=${since}`);
      this.ws = ws;
      this.ready = false;
      this.liveSegment = false;
      const timer = setTimeout(() => reject(new Error(`client ${this.id}: connect timeout`)), 15000);

      ws.on("open", () => {
        this.segments.push([]); // a new segment per (re)connection
      });
      ws.on("error", (e) => {
        this.errors.push(String(e.message ?? e));
      });
      ws.on("close", () => {
        /* deliberate or unexpected close - handled by the caller */
      });
      ws.on("message", (raw) => {
        let msg: BallMsg;
        try {
          msg = JSON.parse(raw.toString()) as BallMsg;
        } catch {
          this.errors.push("unparseable frame");
          return;
        }
        if (msg.type === "ready") {
          this.ready = true;
          this.liveSegment = true;
          clearTimeout(timer);
          resolve();
          return;
        }
        if (msg.type !== "ball") return; // commentary/leaderboard/chat are not seq traffic

        this.received += 1;
        const seg = this.segments[this.segments.length - 1];
        const prev = seg[seg.length - 1];

        if (prev !== undefined) {
          if (msg.seq === prev) this.dupes.push(msg.seq);
          else if (msg.seq < prev) this.orderingViolations.push(msg.seq);
          else if (msg.seq > prev + 1) {
            // hole inside a single connection segment
            for (let s = prev + 1; s < msg.seq; s++) this.gaps.push(s);
          }
        }
        seg.push(msg.seq);
        if (msg.seq > this.maxSeq) this.maxSeq = msg.seq;

        // Only post-`ready` traffic is a fair latency sample: replayed balls
        // carry the `sentAt` of their original broadcast.
        if (this.liveSegment && typeof msg.sentAt === "number") {
          this.latencies.push(Date.now() - msg.sentAt);
        }
      });

      ws.on("unexpected-response", (_req, res) => {
        clearTimeout(timer);
        reject(new Error(`client ${this.id}: HTTP ${res.statusCode}`));
      });
    });
  }

  close(): void {
    // Remember the tip so the reconnect can be validated against it later.
    if (this.maxSeq > 0) this.offlineAtSeq = this.maxSeq;
    try {
      this.ws?.close();
    } catch {
      /* ignore */
    }
    this.ws = null;
    this.liveSegment = false;
  }
}

/* --------------------------------- main --------------------------------- */

async function main(): Promise<void> {
  console.log("=== Krikbuzz Live load test ===");
  console.log(`server      : ${cfg.http}`);
  console.log(`match       : ${cfg.matchId}`);
  console.log(`clients     : ${cfg.clients} (${cfg.reconnectCount} will reconnect mid-stream)`);
  console.log(`steady state: ${cfg.steadySeconds}s`);
  console.log(`budgets     : p95 <= ${cfg.p95BudgetMs}ms, max <= ${cfg.maxBudgetMs}ms`);
  console.log("");

  // Fail fast if the server is not up.
  const health = await api<{ status: string }>("/api/health").catch((e: Error) => {
    console.error(`Cannot reach the server at ${cfg.http}: ${e.message}`);
    console.error("Start it first:  npm run dev   (from the repo root)");
    process.exit(2);
  });
  if (health.status !== "ok") {
    console.error("Health check did not return {status:'ok'}");
    process.exit(2);
  }

  const matches = await api<{ matches: { id: string; seq: number }[] }>("/api/matches");
  const match = matches.matches.find((m) => m.id === cfg.matchId);
  if (!match) {
    console.error(`Match "${cfg.matchId}" not found. Available: ${matches.matches.map((m) => m.id).join(", ")}`);
    process.exit(2);
  }
  const tipAtStart = match.seq;
  console.log(`health OK, match tip seq = ${tipAtStart}`);

  const step = Math.max(1, Math.floor(cfg.clients / Math.max(1, cfg.reconnectCount)));
  const clients: LoadClient[] = Array.from(
    { length: cfg.clients },
    (_, i) => new LoadClient(i, i % step === 0)
  );
  const reconnecting = clients.filter((c) => c.reconnecting);
  const steady = clients.filter((c) => !c.reconnecting);

  // ---- connect everyone at the live tip (no replay: pure live traffic) ----
  const t0 = Date.now();
  for (const c of clients) {
    await c.connect(tipAtStart);
    await sleep(10); // gentle stagger so the accept loop is not a bottleneck
  }
  console.log(`all ${cfg.clients} clients connected in ${Date.now() - t0}ms`);

  // ------------------------------ steady state -----------------------------
  console.log(`running steady state for ${cfg.steadySeconds}s...`);
  await sleep(cfg.steadySeconds * 1000);

  const tipBeforeDrop = Math.max(...clients.map((c) => c.maxSeq));
  console.log(`tip before dropping clients: ${tipBeforeDrop}`);

  // --------------------------- reconnect scenario --------------------------
  for (const c of reconnecting) c.close();
  console.log(`${reconnecting.length} clients dropped at seq ${tipBeforeDrop}`);

  // Wait for the ball(s) bowled while they are offline.
  const offlineDeadline = Date.now() + 60_000;
  let tipWhileOffline = tipBeforeDrop;
  while (tipWhileOffline < tipBeforeDrop + cfg.offlineBalls && Date.now() < offlineDeadline) {
    await sleep(250);
    tipWhileOffline = Math.max(...steady.map((c) => c.maxSeq), tipWhileOffline);
  }
  if (tipWhileOffline < tipBeforeDrop + cfg.offlineBalls) {
    console.warn(
      `warning: only ${tipWhileOffline - tipBeforeDrop} balls bowled while offline (wanted ${cfg.offlineBalls})`
    );
  }
  console.log(`replaying ${tipWhileOffline - tipBeforeDrop} missed ball(s) per client...`);

  for (const c of reconnecting) {
    await c.connect(c.maxSeq); // since = last seq seen -> exact-miss replay
  }

  // Let live traffic resume so post-reconnect ordering can be checked.
  await sleep(6000);

  // -------------------------------- report --------------------------------

  // Per-client segment checks.
  let totalGaps = 0;
  let totalDupes = 0;
  let totalOrdering = 0;
  for (const c of clients) {
    totalGaps += c.gaps.length;
    totalDupes += c.dupes.length;
    totalOrdering += c.orderingViolations.length;
  }

  // Reconnect replay: the first segment after reconnect must be exactly
  // [offlineAt+1 ..] contiguous, with nothing stale replayed.
  const replayFailures: string[] = [];
  for (const c of reconnecting) {
    const offlineAt = c.offlineAtSeq;
    const segs = c.segments;
    if (offlineAt === null) {
      replayFailures.push(`client ${c.id}: never recorded a pre-drop tip`);
      continue;
    }
    if (segs.length < 2) {
      replayFailures.push(`client ${c.id}: expected 2 segments, got ${segs.length}`);
      continue;
    }
    const post = segs[segs.length - 1];
    if (post.length === 0) {
      replayFailures.push(`client ${c.id}: no balls after reconnect`);
      continue;
    }
    const gaps = findGaps(post);
    if (gaps.length > 0) replayFailures.push(`client ${c.id}: replay gap at seqs ${gaps.join(",")}`);
    if (post[0] !== offlineAt + 1) {
      replayFailures.push(`client ${c.id}: replay started at ${post[0]}, expected ${offlineAt + 1}`);
    }
    if (c.maxSeq <= offlineAt) {
      replayFailures.push(`client ${c.id}: did not resume live traffic after reconnect`);
    }
  }

  // Every client must have seen the same tip by the end (fan-out consistency).
  const finalTips = clients.map((c) => c.maxSeq);
  const minTip = Math.min(...finalTips);
  const maxTip = Math.max(...finalTips);

  // Latency across all clients (live traffic only).
  const allLat = clients.flatMap((c) => c.latencies).sort((a, b) => a - b);
  const p50 = pct(allLat, 50);
  const p95 = pct(allLat, 95);
  const p99 = pct(allLat, 99);
  const max = allLat.length ? allLat[allLat.length - 1] : 0;
  const mean = allLat.length ? Math.round((allLat.reduce((s, v) => s + v, 0) / allLat.length) * 100) / 100 : 0;

  const totalBalls = clients.reduce((s, c) => s + c.received, 0);
  const totalErrors = clients.reduce((s, c) => s + c.errors.length, 0);

  console.log("");
  console.log("=== results ===");
  console.log(`balls received      : ${totalBalls} across ${cfg.clients} clients`);
  console.log(`seq range observed  : ${minTip} .. ${maxTip}`);
  console.log(`latency samples     : ${allLat.length} (live messages only)`);
  console.log(`latency p50 / p95   : ${p50}ms / ${p95}ms   (budget p95 <= ${cfg.p95BudgetMs}ms)`);
  console.log(`latency p99 / max   : ${p99}ms / ${max}ms   (budget max <= ${cfg.maxBudgetMs}ms)`);
  console.log(`latency mean        : ${mean}ms`);
  console.log(`gaps                : ${totalGaps}`);
  console.log(`dupes               : ${totalDupes}`);
  console.log(`ordering violations : ${totalOrdering}`);
  console.log(`reconnect clients   : ${reconnecting.length}`);
  console.log(`reconnect failures  : ${replayFailures.length}`);
  console.log(`socket errors       : ${totalErrors}`);

  const failures: string[] = [];
  if (totalGaps > 0) failures.push(`${totalGaps} gap(s) in delivered seqs`);
  if (totalDupes > 0) failures.push(`${totalDupes} duplicate delivery(ies)`);
  if (totalOrdering > 0) failures.push(`${totalOrdering} out-of-order delivery(ies)`);
  if (p95 > cfg.p95BudgetMs) failures.push(`p95 latency ${p95}ms exceeds ${cfg.p95BudgetMs}ms`);
  if (max > cfg.maxBudgetMs) failures.push(`max latency ${max}ms exceeds ${cfg.maxBudgetMs}ms`);
  if (replayFailures.length > 0) failures.push(`${replayFailures.length} reconnect replay failure(s)`);
  if (totalErrors > 0) failures.push(`${totalErrors} socket error(s)`);
  if (clients.some((c) => c.received === 0)) {
    failures.push(`${clients.filter((c) => c.received === 0).length} client(s) received no balls`);
  }
  // All clients joined at the same tip, so after the reconnect window they
  // must be within a ball or two of each other - a wide spread means fan-out
  // silently dropped for someone.
  if (maxTip - minTip > cfg.offlineBalls + 7) {
    failures.push(`fan-out spread too wide (${minTip}..${maxTip})`);
  }

  for (const f of replayFailures.slice(0, 10)) console.log(`  - ${f}`);

  console.log("");
  if (failures.length) {
    console.error("LOADTEST FAIL:");
    for (const f of failures) console.error(`  - ${f}`);
    process.exit(1);
  }
  console.log("LOADTEST PASS");
  process.exit(0);
}

main().catch((e: unknown) => {
  console.error("LOADTEST ERROR:", e instanceof Error ? e.message : e);
  process.exit(1);
});
