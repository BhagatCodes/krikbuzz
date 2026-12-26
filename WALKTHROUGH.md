# Krikbuzz Live — Walkthrough

Three deep dives into the parts that are easy to get wrong. Every claim below
points at the file that implements it.

1. [How does one ball get from the simulator to 50 screens?](#1-the-realtime-ball-pipeline)
2. [What happens when the network drops?](#2-reconnect-and-gap-recovery)
3. [How are predictions locked and scored?](#3-predictions--scoring-and-locking)

---

## 1. The realtime ball pipeline

**Goal:** a delivery appears on every connected fan's screen in well under a
second, in order, exactly once — while commentary, scoring and persistence all
happen without slowing that path down.

### Step by step

```
simulator ──▶ persist Ball ──▶ MatchState ──▶ bus.emitBall ──┬─▶ hub.attachProducer ─▶ serialize ONCE ─▶ Redis pub/sub
   ▲                                                         │                                              │
   └── 500 ms timer checks nextBallAt                        ├─▶ prediction scoring (over completed?)         ▼
                                                             └─▶ commentary (fire-and-forget)        hub.broadcast ─▶ every socket
```

**1. Tick and bowl** — `server/src/services/simulator.ts`
A 500 ms timer checks `nextBallAt`; when it is due the instance calls `step()`:

- builds a `DeliveryInput` and applies it through the **pure** scoring core
  (`services/scoring.ts` → `applyDelivery`) — wides and no-balls add runs but
  `isLegalDelivery()` returns false, so they never count toward the six balls
  of an over;
- **persists the `Ball` document first**, with a unique index on
  `{matchId, seq}` — `seq` is monotonic and *never* resets between games
  (`gameNo` separates the loops), and on restart the simulator reconciles its
  in-memory `seq` from the stored balls, so a crash can never re-issue a seq;
- updates `MatchState` (score, wickets, over, strike rotation, new bowler);
- emits on the in-process bus:
  `bus.emitBall({ matchId, ball, overCompleted, gameEnded, … })`.

**2. One synchronous bus, three independent consumers** — `server/src/bus.ts`
`bus` is a thin `EventEmitter` subclass (`emitBall` / `onBall`), so `emit()`
invokes every listener **synchronously and inline**. That is a deliberate
constraint: each handler must return immediately and do its work detached,
otherwise one slow consumer would stall the fan-out for everyone.

| Consumer | Behaviour |
| --- | --- |
| `realtime/hub.ts` → `attachProducer()` | builds the envelope and publishes it |
| `services/predictions.ts` → `registerPredictionScoring()` | scores the over only if `overCompleted`, then broadcasts the leaderboard |
| `services/commentary.ts` → `registerCommentary()` | `void handle(e)` — schedules async work and returns; capped at 25 in flight so a slow LLM is *dropped*, never queued |

**3. Serialize once** — `envelope.ts` → `ballEnvelope(ball)`
The payload (including `sentAt`, the server clock, which the load test uses to
measure latency) is turned into a **string exactly once per broadcast**. The
hub forwards that same string to every socket; it is never re-serialized per
client.

**4. Fan out through Redis** — `redis.ts` → `hub.publish()` → `hub.broadcast()`
Pub/sub reaches every instance; each broadcasts only to its *local* sockets.
For each socket:

- mid-replay? push the raw string into that client's buffer (bounded: 100 000
  messages / 8 MB);
- otherwise `ws.send(raw)` — and if `bufferedAmount` exceeds 8 MB the client is
  **dropped as a slow consumer** rather than allowed to stall the room;
- a heartbeat pings every 15 s and terminates connections that miss two pongs.

**5. Ordered replay on connect** — `realtime/hub.ts`
This is what makes `since=<seq>` correct rather than racy:

1. **subscribe to the channel first** and mark the client `buffering`, so any
   ball bowled while we read the database is buffered, not lost;
2. read the missed balls from Mongo and send them in ascending `seq`;
3. `markLive()` flushes the buffer **in arrival order**, dropping any envelope
   whose `seq` is already ≤ what the replay sent (dedupe);
4. send `{ type: "ready", lastSeq }`.

The client therefore always sees: replayed balls → `ready` → live balls.

### Evidence

`npm run loadtest` (50 clients) on this machine:

```
latency p50 / p95 : 5ms / 8ms        budget: p95 <= 1000ms
gaps 0 · dupes 0 · ordering violations 0 · reconnect failures 0
```

---

## 2. Reconnect and gap recovery

**Goal:** a fan on a flaky mobile connection sees every ball exactly once —
no duplicates, no permanently missing deliveries, and no stuck UI.

Everything lives in `client/src/useLiveMatch.ts`.

### The client's bookkeeping

`lastSeqRef` holds the highest `seq` the client has *applied*. It is the single
source of truth: the WebSocket URL, the duplicate check and the gap check all
read it.

### 1. Close → exponential backoff with full jitter

```ts
ws.onclose = () => { setStatus("reconnecting"); scheduleReconnect(); };

const base  = Math.min(30_000, 1000 * 2 ** Math.min(attempt, 5)); // 1s,2s,4s,8s,16s,30s…
const delay = base * (0.5 + Math.random() * 0.5);                  // full jitter: 50–150%
```

`attempt` resets to `0` only when the server actually says `ready`, so a
server that accepts connections but never completes the handshake still backs
off. The jitter is *full* (50–150 % of base), not a small offset, so a
restarting server is not hit by a synchronised thundering herd.

### 2. Reconnect with `since=<lastSeq>`

```ts
new WebSocket(wsUrl(`/ws?matchId=${id}&since=${lastSeqRef.current}`))
```

The server replays **exactly** the balls after that `seq`, then sends `ready`.
The client's `ready` handler:

- resets the backoff attempt counter;
- detects **rollback** — if `msg.lastSeq < lastSeqRef.current` the server has
  lost data (e.g. a fresh database), so the client rewinds `lastSeq` and trims
  its local feed to the server's tip instead of waiting forever for seqs that
  will never arrive;
- re-syncs the scoreboard over REST, because batter/bowler changes are not in
  the ball envelope.

### 3. Every incoming ball is classified

```ts
if (b.seq <= lastSeqRef.current) return;              // duplicate → ignore (M3)

if (b.seq === lastSeqRef.current + 1) { /* apply */ } // in order → normal path

/* otherwise: a GAP */
```

### 4. Gap recovery

When a `seq` is skipped:

1. set `gapRef = true` and push every subsequent ball into `pendingRef` —
   arrivals keep working, they just queue;
2. `GET /api/matches/:id/balls?since=<lastSeq>` — the server's ordered,
   authoritative feed;
3. apply every returned ball with `seq > lastSeq`, advancing `lastSeq`;
4. clear `gapRef` and **drain the queue** through the same classifier, so a
   ball that raced the refetch is either applied or recognised as a duplicate.

Because the queue is drained *after* the refetch resolves, ordering is
preserved even if live balls arrive while the REST call is in flight.

### 5. Bootstrap is the same idea

On mount the hook fetches REST first (match → last ~100 balls → leaderboard →
chat history), dedupes by `seq`, sets `lastSeq` to the tip, and only then
opens the socket. A reload therefore never replays the whole match, and the
`since` it sends is already correct.

### Where this is tested

- `tests/replay.unit.test.ts` — the pure `replayPlan`/`replayDecision` helpers
  (`since` ahead of the tip, `null`, negative, at the tip).
- `tests/ws.contract.test.ts` — real sockets: replay ordering, reconnect with
  `since=<last>` producing exactly the missed balls before live ones, `since`
  ahead of the tip resetting to the tip, `4400`/`4404` close codes.
- `npm run loadtest` — drops 10 of 50 clients mid-stream, bows balls while
  they are offline, then reconnects them with `since=<lastSeq>` and **fails**
  unless each receives precisely `offlineAt+1 … tip` with no gap and no dupe.

---

## 3. Predictions — scoring and locking

**Goal:** one prediction per fan per over, frozen the instant that over's first
delivery is bowled, scored exactly once, with a leaderboard that is always
current.

### The open window and the lock

`MatchState.openOver` is the over currently accepting predictions. After **every**
delivery the simulator writes:

```ts
after.openOver = Math.min(ball.over + 1, MAX_OVERS);   // services/simulator.ts
```

So over *N* accepts predictions until its **first delivery** is bowled, at
which point `openOver` becomes *N+1* and the route rejects it. The lock is a
single integer comparison — no lock table, no timeouts, and it survives a
restart because it is persisted state.

`POST /api/matches/:id/predictions` then enforces three things, in order:

1. **`400` validation** — zod: `innings` int 0–1, `over` 0–19, and
   `bucket ∈ {"0-5","6-10","11+"}`. Anything else never reaches the database.
2. **`409 locked`** — `over !== openOver`, or `openOver >= MAX_OVERS`
   (innings complete). Also the case where the fan was too slow and the first
   ball of that over has already gone.
3. **`409 duplicate`** — the real guarantee is the database:
   ```ts
   predictionSchema.index({ matchId: 1, gameNo: 1, over: 1, userId: 1 }, { unique: true });
   ```
   Two simultaneous requests for the same fan+over cannot both succeed; the
   loser's `create()` throws `11000`, which the route converts to `409
   duplicate`. The check-then-insert race is closed by the index, not by
   application code.

### Scoring an over

When the sixth **legal** ball of an over is bowled, `applyDelivery` reports
`overCompleted`, the bus emits it, and `registerPredictionScoring()` runs —
always on the instance that bowled the ball (the bus is in-process), so the
over is scored exactly once even with several instances running.

```ts
const overRuns = Σ totalRuns for { matchId, gameNo, over };   // includes extras
const actual   = overBucket(overRuns);                        // ≤5 → 0-5, ≤10 → 6-10, else 11+
```

Points are assigned in three sweeps, **every one of them guarded by
`scored: false`**:

| Sweep | Match | Effect |
| --- | --- | --- |
| exact | `bucket === actual` | `+10`, `scored: true`, `exact: true` |
| adjacent | `0-5 ↔ 6-10 ↔ 11+` (the one next to `actual`) | `+3`, `scored: true` |
| rest | everything still `scored: false` | `0`, `scored: true` |

Because the filter always includes `scored: false`, re-running the same over —
a restart, a replayed bus event, a duplicate tick — modifies **zero** documents
the second time. That is the whole idempotency story: no separate "already
scored" flag to get out of sync, the update itself is the guard.

Note that `overBucket` sees the *total* runs of the over including wides and
no-balls, so a fan predicting "11+" is rewarded for an over that went big on
extras as well as boundaries.

### The leaderboard

`buildLeaderboard(matchId, gameNo)` aggregates predictions per user
(`$sum points`, `$sum 1`, `$sum exact`) and sorts by **points desc → exact
desc → userId asc**, so ties are stable and deterministic. The result is
published as a `leaderboard` envelope from two places:

- after an over is scored (the scoring handler above), and
- immediately after a successful `POST /predictions`, so the fan who just
  predicted sees the table move without waiting for the over to finish.

The client also fetches it once on bootstrap; WS pushes take it from there.

### Where this is tested

- `tests/predictions.unit.test.ts` — bucket math, adjacency, idempotent
  re-scoring, one-per-fan-per-over.
- `tests/predictions.contract.test.ts` — `400`/`401`/`404`/`409 locked`/
  `409 duplicate`, leaderboard ordering and points.
- `tests/contract.sweep.test.ts` — the exact response key set for every one of
  these endpoints.
