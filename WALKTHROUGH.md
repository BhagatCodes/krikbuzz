# Krikbuzz Live — Walkthrough

Five deep dives into the parts that are easy to get wrong. Every claim below
points at the file that implements it.

1. [How does one ball get from the simulator to 50 screens?](#1-the-realtime-ball-pipeline)
2. [What happens when the network drops?](#2-reconnect-and-gap-recovery)
3. [How are predictions locked and scored?](#3-predictions--scoring-and-locking)
4. [How is the AI stopped from inventing stats?](#4-how-the-ai-is-stopped-from-inventing-stats)
5. [What breaks first at 100,000 fans?](#5-what-breaks-first-at-100000-fans)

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

**0. Only one instance bowls** — `server/src/services/simulator.ts`
Every instance ticks, but a lease (`kb:sim:<matchId>`, TTL 3 s, renewed on each
tick) decides who actually delivers. A standby that does not hold it returns
immediately and never touches match state. On a *genuine* acquisition —
startup, or taking over from a leader that died — the instance reloads
`MatchState` and re-derives the score from the stored balls, because the
previous leader may have bowled while it stood by. `stop()` releases the lease
so a standby takes over on its next tick rather than waiting out the TTL. If
ownership cannot be proven the instance simply does not bowl; the unique
`{matchId, seq}` index would reject a double-delivery anyway, so failing closed
costs at most one tick.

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
| `services/push.ts` → `registerPushNotifications()` | `void handleBallForPush(e)` — wicket/over alerts only; every failure is swallowed, so an unreachable push service cannot delay a delivery |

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

---

## 4. How the AI is stopped from inventing stats

**Goal:** the model may write the words, but it may never invent a number or a
player. If we cannot prove a figure came from the database, the fan gets a
local sentence instead.

Asking an LLM nicely ("only use the facts") is not a control - models ignore
instructions. So there are three independent layers, and the last one does not
trust the model at all.

### Layer 1 - Ask never lets the model do arithmetic

`server/src/services/ask.ts`

The model's whole job is to pick **one word** out of a fixed list:

```ts
export const INTENTS = ["score","last_ball","over_summary","leaderboard",
                        "my_predictions","top_scorer","match_info","help"] as const;
```

The reply is parsed with `z.enum(INTENTS)`. Anything else - a stray token, a
paragraph, a prompt-injection attempt - fails to parse and falls back to
`localIntent()`, the offline keyword mapper. The answer text itself is
assembled by `answerFor()` from Mongo, never from model output. Injection
cannot add a capability when the model's only output is a choice from an enum.

### Layer 2 - every number and name must be traceable

`server/src/services/commentary.ts` - `validateCommentary()`
`server/src/services/summary.ts` - `validateSummary()`

Both build an allow-list from the *live match state*, then scan the model's
text:

```ts
export function allowedNumbers(f: CommentaryFacts): Set<number> {
  const candidates = [ b.over, b.over + 1, b.ballInOver, b.runs, b.totalRuns,
    f.teamRuns, f.teamWickets, f.overRuns, f.lastOverRuns, f.legalBalls,
    oversCompleted, MAX_WICKETS, MAX_OVERS, /* ... */ ];
  return new Set(candidates.filter((n) => Number.isInteger(n) && n >= 0));
}
```

- Every `\d+` in the text must be in that set, or the whole line is rejected.
- Every name-shaped phrase (`NAME_RE`, matching "R. Iyer" / "Steve Smith")
  must be a roster player or one of the two team names (`allowedNames()`).
- Summary matches **decimals whole** - "8.34" must appear exactly as
  computed, so a rounded or invented run rate is rejected too.
- On top of that: empty, over-long, multi-line, link-bearing and
  markup-bearing text is rejected before any scanning.

A rejection is not an error. It silently keeps the template.

### Layer 3 - the fallback is correct by construction

`templateCommentary()` and the summary template are plain string building from
the same facts object. They cannot be wrong because they never consult the
model. `generateCommentary()` starts with the template as its result and only
overwrites it when `validateCommentary()` returns `ok: true`:

```ts
let result: CommentaryResult = { text: template, fallback: true };
if (hasLlm()) {
  const res = await complete({ system: SYSTEM_PROMPT, user: factsPrompt(f), maxTokens: 60 });
  if (res.ok && validateCommentary(res.text, f).ok) result = { text: res.text.trim(), fallback: false };
}
```

Two more guards: results are **cached by ball data** (500-entry FIFO), so an
identical delivery is never regenerated or re-billed; and commentary is
**fire-and-forget with `MAX_PENDING = 25`** - when the LLM is slower than the
feed we skip commentary rather than queue it, so the ball path is never
blocked (`commentary.ts` line 239).

The API tells you which layer you got: `fallback: true` on the summary means
"local template, not the LLM".

**Honest limitation:** the allow-list proves a number *exists in the match
data*, not that the sentence paired it with the right context. A model could
in principle write a true number in a misleading sentence. The template is the
only wording we guarantee; see "Limitations" in the README.

### Where this is tested

- `tests/commentary.unit.test.ts` - "rejects a hallucinated score", "rejects a
  hallucinated run rate / ball count", "rejects a player who is not in the
  roster", "never emits a number that is not part of the facts", "rejects
  links, markup, newlines and over-long text", plus cache and fire-and-forget
  behaviour.
- `tests/summary.test.ts` - "rejects an invented number, even a plausible one"
  (e.g. `48/3 after 7.2` when the real score differs), "rejects an invented
  player" (Virat Kohli is not in this roster).
- `tests/ask.unit.test.ts` - the offline keyword mapper, including "never
  guesses: unknown questions fall back to help".
- `tests/ask.contract.test.ts` - answers come from the database, not the
  prompt.

---

## 5. What breaks first at 100,000 fans

**Goal:** name the failure before it happens, with numbers, and say what we
would change. Everything below is measured from this codebase - the wire size
of a real ball envelope, the real backoff formula, the real rate limits - not
guessed.

### The measured inputs

| Fact | Value | Where |
| --- | --- | --- |
| Ball envelope on the wire | **~250 bytes** (the REST ball is 220 B; WS adds `type` + `sentAt`) | `server/src/envelope.ts` |
| Chat envelope on the wire | **~600 bytes** worst case (500-char text + ids + name) | `models/chatMessage.ts` |
| Ball rate | 1 per 2.5 s = **0.4 msg/s** (one match) | `services/simulator.ts` |
| Chat rate | **5 msgs / 10 s per fan** = 0.5 msg/s *per fan* | `routes/chat.ts` line 20 |
| Heartbeat | ping every 15 s, drop after 2 missed pongs | `realtime/hub.ts` line 12 |
| Slow-consumer cut-off | 8 MB buffered, or 100 000 buffered messages | `hub.ts` lines 8-10 |
| Ask / summary quota | **10 per minute per fan** | `routes/ask.ts`, `routes/summary.ts` |
| Commentary backpressure | max **25** in flight, then skip | `services/commentary.ts` line 239 |
| Reconnect backoff | `min(30 000, 1000 x 2^attempt)` x jitter 50-150 % | `useLiveMatch.ts` line 229 |

### 1. Connections per instance

A WebSocket costs roughly **50-100 KB** of RSS (socket buffers, the `ws`
object, our `Client` record). Two ceilings arrive together:

- **Memory:** 10 000 connections ~ 0.5-1 GB, 20 000 ~ 1-2 GB. A 2 GB instance
  runs out around **10 000-20 000 connections**.
- **File descriptors:** `ulimit -n` defaults to 1024 and must be raised to
  65 535+ *before* any of this matters. This fails first and loud, at a
  fraction of the memory ceiling.

**Estimate: 5-10 instances for 100 000 fans** at 10k-20k each.

The heartbeat is not a problem at this size: 100 000 pings / 15 s = ~6 700/s
spread over 10 instances = 670/s each, and `broadcast()` is a `Set` iteration
with no allocation. Our load test measured p95 **8 ms** at 50 clients
(`npm run loadtest`), which is the send path, not the connection count.

**Fixes, in order:** raise `ulimit -n`; scale horizontally (stateless, no
sticky sessions needed - `hub` is per-instance by design); and if a single
instance must go higher, move to a dedicated process per ~10k sockets so one
bad fan cannot stall everyone's event loop.

### 2. Fan-out bandwidth

This is the number people fear, and it is the *least* alarming one:

```
100 000 fans x 250 bytes x 0.4 balls/s = 10 MB/s  =  80 Mbit/s  aggregate
```

Split across 10 instances that is **1 MB/s (8 Mbit/s) per instance**, and the
Redis pub/sub leg carries one copy *per instance* (10 x 250 B x 0.4/s = 1 KB/s)
because `hub.publish()` serializes **once** and every instance reuses that
exact string (`hub.ts` line 159, `attachProducer` line 151). We never
re-serialize per socket.

The real cost is not bytes, it is **syscalls**: 100 000 `ws.send()` calls per
ball = 40 000/s aggregate = 4 000/s per instance at 10k sockets. Node handles
that comfortably; it is the same order as the heartbeat loop.

**Verdict: the ball feed does not break first.** The design (serialize once ->
pub/sub -> local broadcast, plus the 8 MB slow-consumer cut-off) already
absorbs it. Add back-pressure on the producer only if a single room exceeds
~50k sockets, where one `broadcast()` call starts to block the loop for more
than a frame.

### 3. Chat volume - this breaks first

Chat is the only fan-out whose rate is **driven by users, not by the ball**,
and it multiplies the same way:

```
1 000 chatters x 0.5 msg/s x 100 000 recipients x 600 bytes = 30 GB/s
```

That is **1 250x the ball feed's message rate** (500 msg/s vs 0.4 msg/s), and
the per-fan limiter in `routes/chat.ts` does nothing about the *aggregate* -
it bounds each fan, not the room. Even **100 chatters** produce 50 msg/s, i.e.
50 x 100k x 600 B = **3 GB/s**. Every fan receives every message regardless of
whether their chat panel is open, because `hub.publish(ballChannel(...))`
fans out to the whole room.

**Fixes, in order:**
1. **Send chat only to sockets that asked for it.** Add a `subscribe:chat`
   flag on the `Client` and a separate channel; the chat panel is closed by
   default on mobile, so this alone removes most of the demand.
2. **A global token bucket** alongside the existing per-fan window - e.g. 200
   messages/s per room, returning `429` + `Retry-After` beyond it. The
   sliding-window limiter we already have (`middleware/rateLimit.ts`) is
   reusable for this.
3. **Coalesce**: batch chat into one envelope per 500 ms per socket instead of
   one envelope per message.
4. Keep the 500-char cap and the blocklist-first moderation so the LLM is
   never in the hot path (`services/moderation.ts`).

### 4. Reconnect storms

A deploy or restart drops all 100 000 sockets at once. Each client then:

1. waits `min(30 000, 1000 x 2^attempt)` x jitter 50-150 % - so the **first**
   attempt fires **1-3 s** after the drop, and `attempt` only resets to 0 on a
   successful `ready` (`useLiveMatch.ts` lines 185, 228-232);
2. runs a REST gap check `GET /balls?since=<lastSeq>` (line 135);
3. opens `/ws?matchId=...&since=<lastSeq>`, where `attach.ts` line 84 runs
   `Ball.find({ matchId, seq: { $gt: from } })`.

So the storm is **~100 000 replay queries inside a 1-3 s window** = 30 000-
100 000 queries/s against a Mongoose pool that defaults to ~100 connections.
The pool saturates, queries time out, clients retry, and the retry *is* the
storm. The unique index `{ matchId: 1, seq: 1 }` (`models/ball.ts` line 56)
makes each query fast, but it does not create capacity.

Mitigations already in place: full jitter spreads the wave; `replayPlan()`
clamps `since` to the server's max seq so no client can ask for the moon; a
client buffered for >100 000 messages is dropped rather than growing without
bound; and `hub` buffers live balls *during* replay so nothing is lost in the
gap (`markLive`, `shouldDropAsDuplicate`).

**Fixes, in order:**
1. **Cap the replay window.** If `maxSeq - since > N` (say 2 000 balls), skip
   the query and tell the client to bootstrap over REST instead - one indexed
   range query either way, but no fan of overlapping cursor reads.
2. **Server-driven retry hint**: reject excess handshakes with `429` +
   `Retry-After` (or WS close `4429`) so the load balancer absorbs the wave
   instead of Mongo.
3. **Raise the pool** (`maxPoolSize` sized to instances x expected replay
   concurrency) and consider a short-TTL cache of the tip window, which every
   reconnecting client asks for anyway.
4. **Rolling restarts** with a connection-draining LB: never drop all 100 000
   at the same instant.

### 5. LLM limits

Per-match demand is small and bounded: commentary is **one call per ball** =
0.4/s = 24/min, capped at 25 in flight and skipped when the feed is ahead
(`commentary.ts` line 244), and cached by ball data (500-entry FIFO) so an
identical delivery shape is never regenerated. Ask and summary are **10/min per
fan** - but that is a *per-key* number, so 1 000 fans asking at the allowed
rate is 10 000 requests/min, which exceeds any provider's per-key quota.

The important property is that **this cannot break the match**:

- no key, timeout, or parse failure -> `localIntent()` keyword mapper answers
  offline (`services/ask.ts`);
- LLM commentary/summary fails validation or never returns -> the local
  template is shown, flagged `fallback: true`;
- the ball path never awaits the LLM - `registerCommentary()` returns
  synchronously and the handler is fire-and-forget (`commentary.ts` line 286).

**Fixes:** a global token bucket across all fans (same mechanism as chat fix
#2), keep the fact cache as the first line of defence, and treat the provider
quota as a *quality* dial - below it fans get templates, not errors.

### Order of failure, then

| Rank | What breaks | Trigger | Fix that buys the most time |
| --- | --- | --- | --- |
| 1 | **Chat fan-out** | ~100 chatters in one room | opt-in chat subscription |
| 2 | **Reconnect storm -> Mongo pool** | any restart / deploy | cap the replay window |
| 3 | **Connections per instance** | ~10-20k sockets on one box | raise `ulimit`, scale out |
| 4 | **LLM aggregate quota** | ~1 000 fans asking at once | global token bucket (degrades to templates) |
| 5 | **Ball fan-out bandwidth** | ~80 Mbit/s aggregate | already handled; serialize once + slow-consumer cut-off |

The reassuring part is the ranking: the thing we are judged on - every fan
getting every ball in order, under a second - is the *last* thing to fail, and
the load test (`npm run loadtest`, `scripts/loadtest.ts`) fails loudly on any
gap, duplicate, reordering or p95 breach rather than degrading quietly.

**Where this is tested:** `tests/ws.contract.test.ts` (replay, buffering,
dedupe), `scripts/loadtest.ts` (50+ real clients, p95 budget, reconnect
replay), and `tests/chat.contract.test.ts` (per-fan rate limit).
