# Krikbuzz Live

A mobile-first, real-time cricket match centre. One live demo match streams a
ball every 2.5 seconds over WebSockets; fans can follow the feed, place one
bucket prediction per over, climb a live leaderboard, chat (moderated), and ask
the match assistant questions answered from live data.

**Stack:** React 18 + Vite + TypeScript + Tailwind (client) · Node + Express +
TypeScript + `ws` (server) · MongoDB + Mongoose · Redis pub/sub + distributed
locks · `zod` validation · JWT + bcrypt.

```
Krikbuzz/
├── client/          React SPA (Vite, TS, Tailwind)
│   └── src/
│       ├── useLiveMatch.ts        # bootstrap, WS, backoff, gap recovery
│       ├── auth.ts, api.ts        # JWT session, typed fetch wrapper
│       └── components/            # Scoreboard, BallFeed, Predictions, …
├── server/
│   ├── src/
│   │   ├── routes/                # health, auth, matches, balls, predictions, chat, ask
│   │   ├── services/              # simulator, scoring, predictions, commentary, ask, llm
│   │   ├── realtime/              # hub (fan-out), attach (WS upgrade)
│   │   ├── models/                # Match, Ball, MatchState, Prediction, ChatMessage, User
│   │   ├── middleware/            # auth, rateLimit, error
│   │   ├── bus.ts, envelope.ts, redis.ts, config.ts
│   │   └── app.ts, index.ts
│   ├── tests/                     # 188 vitest tests (unit + contract)
│   └── scripts/                   # smoke*.cjs, loadtest.ts
├── .env.example
├── README.md
└── WALKTHROUGH.md
```

---

## Quick start

```bash
npm install          # once, at the repo root (npm workspaces)
npm run dev          # server :4000  +  client :5173
```

Open <http://localhost:5173>, sign up (any email + password ≥ 8 chars) and you
are watching the live demo match.

| Command | What it does |
| --- | --- |
| `npm run dev` | Both workspaces in watch mode |
| `npm test` | Full vitest suite (server; embedded MongoDB, no external services) |
| `npm run build` | `tsc` for the server, `tsc -b && vite build` for the client |
| `npm run loadtest` | 50 WS clients → latency percentiles, gap/dupe/ordering, reconnect replay |

### Environment

Copy `.env.example` to `server/.env`. **Every value has a working default for
development — you do not need any of them to run locally.**

| Variable | Dev default | Production |
| --- | --- | --- |
| `PORT` | `4000` | as configured |
| `MONGODB_URI` | *(blank)* → embedded `mongodb-memory-server` | Atlas connection string |
| `REDIS_URL` | *(blank)* → in-process pub/sub + lock shim | managed Redis URL |
| `JWT_SECRET` | *(blank)* → random ephemeral secret | **required**, stable value |
| `JWT_EXPIRES_IN` | `24h` | e.g. `2h` |
| `ADMIN_EMAIL` / `ADMIN_PASSWORD` | seeded admin (change it) | own credentials |
| `CORS_ORIGIN` | `http://localhost:5173` | comma-separated allowlist |
| `GROQ_API_KEY` | *(blank)* → template commentary + keyword Ask | Groq key |
| `GROQ_MODEL` | `llama-3.3-70b-versatile` | your choice |

> **No secrets are hard-coded.** `.env` is git-ignored; only `.env.example` is
> committed, and it contains placeholders only.

---

## API contract

All bodies are JSON. Errors always use the same envelope:

```jsonc
{ "error": "code_from_a_fixed_set", "message": "human readable" }
// zod validation failures add: "details": [{ "path": "bucket", "message": "…" }]
```

| Method | Path | Success body | Notes |
| --- | --- | --- | --- |
| `GET` | `/api/health` | `{ status: "ok" }` | exact shape, no extras |
| `POST` | `/api/auth/signup` | `201 { token, user }` | `role` in the body is ignored → always `fan` |
| `POST` | `/api/auth/login` | `{ token, user }` | `user = { id, email, name, role }`, never a hash |
| `GET` | `/api/matches` | `{ matches: [MatchView] }` | includes the always-live `demo` |
| `GET` | `/api/matches/:id` | `{ match: MatchView }` | |
| `GET` | `/api/matches/:id/balls?since=` | `{ balls: [Ball] }` | strictly after `since`, ascending |
| `POST` | `/api/matches/:id/predictions` | `201 { prediction }` | `{innings, over, bucket}` · `bucket ∈ {"0-5","6-10","11+"}` |
| `GET` | `/api/matches/:id/leaderboard` | `{ leaderboard, gameNo }` | live, also pushed over WS |
| `GET` | `/api/matches/:id/predictions` | `{ predictions, openOver, gameNo }` | the caller's own |
| `POST` | `/api/matches/:id/chat` | `201 { message }` | `{text}` 1–500 chars |
| `GET` | `/api/matches/:id/chat` | `{ messages }` | last 100, oldest-first |
| `POST` | `/api/matches/:id/ask` | `{ answer }` | exactly one key |
| `POST` | `/api/matches/:id/simulate` | `{ ok, action, ballSeq? }` | **admin only** |

**Status codes:** `400` zod validation · `401` missing/invalid token ·
`403` insufficient role · `404` unknown match · `409` `locked` / `duplicate` /
`email_taken` · `422` `flagged` (chat moderation) · `429` `rate_limited`
(always with `Retry-After`).

### WebSocket contract

```
ws://<host>/ws?matchId=<id>&since=<seq>
```

Server → client envelopes:

| `type` | Payload | When |
| --- | --- | --- |
| `ball` | full delivery + `seq`, `sentAt` | every delivery, `seq` strictly increases and never resets |
| `commentary` | `{ seq, text, fallback }` | async, after the ball; `fallback:true` = template text |
| `ready` | `{ lastSeq }` | after replay completes — live from here on |
| `leaderboard` | `{ entries }` | any fan predicts, or an over is scored |
| `chat` | `{ id, userId, name, text, ts }` | after a message passes moderation |
| `error` | `{ message }` | recoverable server-side notice |

Close codes: **`4400`** missing `matchId`, **`4404`** unknown match.
`since` is exclusive; omitting it means *live only* (a reconnect should always
send `since=<last seq you saw>`).

---

## Testing

```bash
npm test                  # 188 tests across 17 files
npm test -- --run tests/contract.sweep.test.ts
```

- **Unit** — scoring (wides/no-balls are not legal deliveries), over counting,
  bucket/points, rate-limit window, replay planning, prediction locking,
  commentary validation, Ask intent mapping.
- **Contract** — `contract.sweep.test.ts` walks every endpoint asserting the
  *exact* key set of each response, plus roles, duplicate predictions, `429`,
  `422`, and the WS envelope shapes. Deeper behaviour lives in the per-feature
  contract files (`auth`, `balls`, `predictions`, `chat`, `ask`, `ws`, `roles`).
- **Smoke (manual)** — `node server/scripts/smoke*.cjs` against running dev
  servers: health/auth, live feed, predictions, chat, ask + commentary.

The suite needs **no external services**: tests boot an embedded MongoDB and
the in-process pub/sub shim. Production swaps in real Mongo and Redis through
`MONGODB_URI` / `REDIS_URL` only.

## Load test

```bash
npm run dev                # terminal 1 — server must be up
npm run loadtest           # terminal 2
LOADTEST_CLIENTS=100 LOADTEST_SECONDS=30 npm run loadtest
```

Reports p50/p95/p99/max fan-out latency, and **fails** on any gap, duplicate,
out-of-order delivery, reconnect-replay mismatch, or budget breach
(`LOADTEST_P95_MS`, default 1000 ms).

Recent local run — 50 clients, 0 gaps, 0 dupes, 10/10 reconnect replays exact:

```
latency p50 / p95   : 5ms / 8ms      (budget p95 <= 1000ms)
latency p99 / max   : 9ms / 9ms
gaps 0  ·  dupes 0  ·  ordering violations 0
LOADTEST PASS
```

---

## Security notes

- **Auth** — bcrypt password hashes are never returned; JWTs expire
  (`JWT_EXPIRES_IN`); `role` is always read from the database, never the body.
- **Rate limits** — login/signup, chat (5 / 10 s per fan), ask (10 / min per
  fan), all keyed per user (or IP when anonymous) and all returning `429` +
  `Retry-After`.
- **HTTP hardening** — `helmet`, CORS allowlist (rejects unknown origins),
  `express.json({ limit: "64kb" })`, zod on every body and query.
- **Prompt-injection care** — the LLM never produces numbers. Commentary output
  is validated so every number and player name must be traceable to real match
  data (otherwise a local template is published); Ask only ever returns a
  `z.enum` intent, and the server computes all figures itself.
- **Chat moderation** — deterministic blocklist first (offline, authoritative),
  LLM second with a hard timeout; a moderator outage fails *open* so chat never
  breaks, but the blocklist always applies.

## Deployment

1. `npm ci && npm run build`
2. Set `MONGODB_URI`, `REDIS_URL`, `JWT_SECRET`, `ADMIN_*`, `CORS_ORIGIN`.
3. `npm start` (serves the API + WS from `server/dist`).
4. Serve `client/dist` as static files (or `npm run preview`).

Multiple instances are supported: ball persistence and prediction scoring run
on the instance that bowled the ball (in-process bus), while fan-out goes
through Redis pub/sub; a Redis lock keeps a single simulator running (`G1`).

### Assumptions

- One game = one innings; the demo is a T20 (20 overs, 10 wickets) and loops
  forever under the id `demo`, with `seq` increasing across loops and `gameNo`
  separating them.
- Without `since`, a socket receives *live* balls only; every reconnect passes
  `since=<lastSeq>`.
- Over totals for scoring include extras (`totalRuns` of each delivery).

See **[WALKTHROUGH.md](./WALKTHROUGH.md)** for deep dives into the realtime
pipeline, reconnect/gap recovery, and prediction scoring.
