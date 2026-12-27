# Architecture — Krikbuzz Live

A mobile-first, real-time cricket match centre: a simulated live match is
persisted ball-by-ball, fanned out over WebSockets to every connected screen,
and enriched with commentary, predictions, chat, and push notifications.

**Stack:** React 18 + Vite + Tailwind (client) · Node 20 + Express + TypeScript
(server) · MongoDB (documents) · Redis (pub/sub + lock, optional) · native
`ws` (realtime) · Jest-free test story: Vitest (unit + contract).

Related documents: [README.md](README.md) (API/WS contract, quick start) ·
[WALKTHROUGH.md](WALKTHROUGH.md) (deep dives into the tricky parts).

---

## 1. High-level shape

```
 browser ──HTTP──▶ Express (/api/*)                 browser ──WS──▶ ws upgrade (attach.ts)
    │                  │  zod · JWT · rate limits                          │
    │                  ▼                                                   ▼
    │             MongoDB (Match, Ball, MatchState,             hub.add() → room of sockets
    │              Prediction, ChatMessage, User)                        │
    │                  ▲                                                  │ broadcast(raw)
    │                  │ persist                                          │
    │   ┌──────────────┴─────────────┐                                   │
    │   │ simulator (G1 lease: one   │──bus.emitBall──┬──────────────────┤
    │   │ instance bowls at a time)  │                │                  │
    │   └────────────────────────────┘                ▼                  │
    │                                    ┌────────────┴───────────┐      │
    │                                    │ scoring · predictions  │      │
    │                                    │ commentary (fire&forget)│      │
    │                                    │ push fan-out           │      │
    │                                    └────────────┬───────────┘      │
    │                                                 │ hub.publish()    │
    │                                                 ▼                  │
    │                                    Redis pub/sub (JSON once)───────┘
    │                                    every instance re-broadcasts locally
    └── the client keeps lastSeq and reconnects with since=<lastSeq>
```

Two properties fall out of this shape:

- **The ball path never waits on anything slow.** Scoring, commentary, LLM
  calls and push are *subscribers* of the in-process bus, not steps in the
  send path. The hub serializes each envelope **once** and hands the same
  string to every socket.
- **One writer, many readers.** A Redis lock elects a single simulator
  instance; persistence happens where the ball was bowled; fan-out crosses
  instances only through pub/sub.

---

## 2. Data model (MongoDB)

| Collection | Purpose | Key constraints |
| --- | --- | --- |
| `users` | Accounts (`fan` / `admin`), bcrypt hash | `email` unique, lowercase; `password` `select: false` |
| `matches` | Match metadata (id `demo`, teams, status) | `_id` is the public match id |
| `balls` | Every delivery, append-only | unique `{matchId, seq}` — a double-bowled ball is rejected at the index |
| `matchstates` | Derived score snapshot (denormalized for O(1) reads) | one per match; re-derivable from `balls` |
| `predictions` | Fan picks per over (`0-5` / `6-10` / `11+`) | unique `{matchId, gameNo, over, userId}` — one pick per fan per over |
| `chatmessages` | Chat history per match | indexed by `{matchId, ts}` |
| `pushsubscriptions` | Web Push endpoints | unique `{matchId, endpoint}` — re-subscribe is idempotent |

Everything the client displays is either a document or derived from documents;
there is no in-memory source of truth. On leader takeover the score is
recomputed from stored balls (see `services/simulator.ts`).

---

## 3. Server components

```
server/src/
├── app.ts                 # express app: helmet → cors → json → routers → static/404 → error
├── index.ts               # boot: connectDB → seedAdmin → createApp → attachRealtime → simulator
├── config.ts              # env-driven config; ephemeral JWT secret in dev, required in prod
├── db.ts                  # MONGODB_URI or embedded mongodb-memory-server (dev/test)
├── redis.ts               # real Redis pub/sub, or in-process shim when REDIS_URL is blank
├── bus.ts                 # in-process EventEmitter: the side-effect fan-out point
├── envelope.ts            # the WS wire contract (ball, commentary, ready, leaderboard, chat, error)
├── routes/                # health, auth, matches, balls, predictions, chat, ask, summary, push
├── middleware/            # auth (JWT + roles), rateLimit (sliding window), error (envelope)
├── services/              # simulator, scoring, predictions, commentary, ask, llm,
│                          # moderation, push, summary
├── models/                # mongoose schemas (one file per collection)
└── realtime/              # hub (rooms, broadcast, heartbeat) + attach (upgrade, replay)
```

**Request pipeline** (`app.ts`): `helmet` → `cors` (allowlist; a rejected
origin gets a clean 403 envelope, never a 500) → `express.json` (64 kb cap) →
routers mounted under `/api` → static SPA (only when `SERVE_CLIENT=1`) →
`notFoundHandler` (JSON envelope for APIs, self-contained HTML 404 page for
browsers) → `errorHandler` (Zod → 400, `HttpError` → its status, everything
else → logged 500).

**Auth** (`middleware/auth.ts`): stateless JWTs (`sub`, `email`, `role`),
`requireAuth` / `requireRole("admin")` / `optionalAuth`. Signup always creates
a `fan` — any `role` in the body is stripped by Zod; admins are seeded from
env (`ADMIN_EMAIL` / `ADMIN_PASSWORD`).

**Rate limiting** (`middleware/rateLimit.ts`): in-memory sliding window keyed
by IP (e.g. login 20 / 15 min), responding `429` with `Retry-After`.

---

## 4. The ball pipeline (hot path)

```
simulator tick ──▶ step() ──▶ persist Ball + MatchState ──▶ bus.emitBall(event)
                                                        │
        ┌───────────────┬───────────────┬───────────────┼──────────────────┐
        ▼               ▼               ▼               ▼                  ▼
   scoring        predictions      commentary         push            hub.attachProducer
   (update        (score the       (LLM with          (wicket/over     (serialize ONCE →
    totals)        completed over,  template           fan-out,          broadcast locally
                   update points)   fallback,          VAPID-gated)     + publish to Redis)
                                    fire-and-forget)
```

- **Exactly one instance bowls.** Every instance ticks, but a Redis lease
  (`kb:sim:<matchId>`, TTL 3 s, renewed each tick) decides who actually
  delivers. Standbys return immediately; on genuine acquisition the leader
  reloads `MatchState` and re-derives the score from stored balls; `stop()`
  releases the lease so a standby takes over on its next tick.
- **Side effects never block the feed.** Each consumer subscribes to `bus`
  and runs detached; failures are logged, not thrown — a broken LLM or push
  service must not cost a delivery.
- **Prediction scoring** triggers only when a delivery completed an over
  (`overCompleted` + `completedOverRuns` on the event), against the unique
  per-fan index, so a replayed ball cannot double-score.

---

## 5. Realtime protocol (`/ws`)

**Upgrade** (`realtime/attach.ts`): only `/ws` is accepted (anything else is
destroyed), `matchId` query param required (`4400`), unknown match → `4404`,
max payload 64 KB.

**Envelope kinds** (`envelope.ts`): `ball`, `commentary`, `ready`,
`leaderboard`, `chat`, `error`. The ball envelope carries a monotonic `seq`
plus `sentAt` (server clock) for latency measurement.

**Connect / reconnect / gap recovery** — the ordering is deliberate:

1. subscribe to the room and start **buffering** live balls,
2. query the DB for balls `seq > since`,
3. send them in order,
4. flush the buffer, dropping `seq` already sent (`replayDecision`),

so no ball is lost and none is duplicated. `since` is clamped to the server's
max seq — a client claiming to be ahead is reset to the tip instead of
stalling forever. Fresh connects (`since` absent) start at the tip: live only.
The server finishes with `ready { lastSeq }`; the client stores it and passes
`since=<lastSeq>` on the next `ws://…?matchId=…&since=…`.

**Heartbeat**: the hub pings periodically and drops sockets that do not
pong, so dead consumers are pruned without waiting for a write to fail.

**Cross-instance fan-out**: the producer serializes the envelope **once**,
broadcasts that string to its local room, and publishes it to Redis channel
`kb:m:<matchId>`; every other instance re-broadcasts to its own room. Without
Redis (`REDIS_URL` blank) the same code runs over an in-process shim, so dev,
tests and single-instance deploys need no external services.

---

## 6. Client architecture

```
client/src/
├── App.tsx                # route gate + AuthProvider + layout
├── auth.tsx               # AuthProvider: login/signup/logout, token restore via /auth/me
├── api.ts                 # fetch wrapper → ApiError(status, code, message); VITE_API_URL aware
├── useLiveMatch.ts        # WS lifecycle: connect, lastSeq, reconnect + gap recovery, visibility
├── components/            # Scoreboard, BallFeed, SummaryBar, ChatPanel, PredictionsPanel,
│                          # LeaderboardPanel, AskPanel, StatusBanner, NotificationToggle, AuthPage
├── speech.ts              # opt-in read-aloud ball feed + Ask dictation (never auto-submits)
└── public/sw.js           # offline SHELL only — live scores are never cached
```

- **One source of truth for freshness:** `useLiveMatch` owns the socket and
  `lastSeq`; a stale score is treated as worse than no score, so the service
  worker caches only the app shell/assets and the UI shows its own
  "reconnecting" state instead of a frozen number.
- **Errors are typed:** every non-2xx response throws `ApiError` with the
  server's `{ error, message }` envelope, so the UI renders real reasons
  (401 invalid credentials, 409 email taken, 429 rate limited, …).
- **PWA:** manifest + hashed-asset caching + navigation fallback to the
  cached shell; API/WS requests are explicitly excluded from caching.

---

## 7. Security & AI guardrails

- **Injection/validation:** every request body goes through a Zod schema;
  path params (match ids, sequence numbers) are validated before touching
  Mongo. Unknown fields are stripped, not trusted.
- **AuthN/Z:** bcrypt (cost 10), JWT with expiry, role gate for admin
  surfaces, admin credentials only from env — never from a request body.
- **Abuse controls:** per-IP sliding-window limits on signup/login/chat/ask,
  helmet headers, CORS allowlist, JSON body size cap, WS payload cap.
- **LLM containment** (`services/llm.ts`, `commentary.ts`, `ask.ts`): Groq is
  called server-side only (the key never reaches the browser), with a hard
  timeout and a **template fallback**, so the feed keeps working without it.
  Generated numbers/names are validated against the actual match state and
  Ask intents are enum-restricted — the model can narrate, never invent a
  score. Chat text passes through moderation before fan-out.

---

## 8. Deployment topologies

| | Development | Docker Compose | Render (free) |
| --- | --- | --- | --- |
| Command | `npm run dev` | `docker compose up --build` | blueprint (`render.yaml`) |
| MongoDB | embedded (`mongodb-memory-server`) | `mongo:7` volume | embedded (demo; resets on restart) |
| Redis | in-process shim | `redis:7` volume | in-process shim (single instance) |
| Client | Vite dev server (:5173, proxies `/api` + `/ws`) | nginx → static `client/dist` + proxy | served by the API process (`SERVE_CLIENT=1`) |
| Secrets | dev-only ephemeral JWT secret | `JWT_SECRET` from host env | `generateValue: true` (Render-managed) |

The single-origin Render mode extends Helmet's CSP with
`connect-src 'self' ws: wss:` so the same-origin socket is never blocked, and
pins the mongod binary cache inside the repo so a cold boot never spends its
boot timeout on a download (`server/scripts/warm-mongod.cjs` runs at build).

Horizontal scaling (multi-instance): ball persistence and prediction scoring
run on the instance that bowled the ball; fan-out crosses instances via Redis
pub/sub; the `kb:sim:` lease keeps a single simulator bowling.

---

## 9. Testing strategy (Vitest, 231 tests)

- **Unit:** pure logic with no sockets or DB — replay arithmetic
  (`replayPlan` / `replayDecision`), scoring, prediction points, rate-limit
  windows, commentary text shaping.
- **Contract:** supertest against the real Express app + embedded MongoDB,
  asserting the *exact* response shapes of every endpoint and the WS
  envelopes, including error envelopes (401/403/404/409/429), role
  enforcement, and rate limits.
- **Load:** `npm run loadtest` — 50 WS clients measuring p95/max latency,
  gap/dupe/ordering, and reconnect replay.

The contract tests are what make the envelope in `envelope.ts` and the error
format in `middleware/error.ts` safe to change: a breaking change fails the
suite before it reaches a browser.
