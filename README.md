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
│   ├── tests/                     # 231 vitest tests (unit + contract)
│   └── scripts/                   # smoke*.cjs, loadtest.ts
├── client/Dockerfile, client/nginx.conf   # static build + SPA/WS proxy
├── server/Dockerfile
├── docker-compose.yml
├── .env.example
├── README.md
└── WALKTHROUGH.md
```

### Architecture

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

Two properties fall out of this shape and are the reason for it:

- **The ball path never waits on anything slow.** Scoring, commentary, LLM
  calls and push are subscribers of the in-process bus, not steps in the
  send path. The hub serializes each envelope **once** and hands the same
  string to every socket.
- **One writer, many readers.** A Redis lock elects a single simulator
  instance (`G1`); persistence and prediction scoring happen where the ball
  was bowled; fan-out crosses instances only through pub/sub.

**Full breakdown:** [ARCHITECTURE.md](ARCHITECTURE.md) — data model, ball
pipeline, WS protocol, security, deployment topologies and testing strategy.
(The tricky parts in depth live in [WALKTHROUGH.md](WALKTHROUGH.md).)

---

## Quick start

```bash
npm install          # once, at the repo root (npm workspaces)
npm run dev          # server :4000  +  client :5173
```

Open <http://localhost:5173>, sign up (any email + password ≥ 8 chars) and you
are watching the live demo match.

**Or run it with Docker** (real MongoDB + Redis, no Node required on the host):

```bash
export JWT_SECRET=$(openssl rand -hex 32)   # required in production
docker compose up --build
```

Open <http://localhost:8080> — nginx serves the built SPA and proxies `/api`
and `/ws` to the server; the API is also on <http://localhost:4000> for direct
testing and `npm run loadtest`. Without `GROQ_API_KEY` / VAPID keys the app
degrades exactly as it does in dev (template commentary, no push).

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
| `CORS_ORIGIN` | `http://localhost:5173,http://localhost:4173` | comma-separated allowlist |
| `GROQ_API_KEY` | *(blank)* → template commentary + keyword Ask | Groq key |
| `GROQ_MODEL` | `llama-3.3-70b-versatile` | your choice |
| `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` | *(blank)* → Web Push reports `push_unconfigured` | `npx web-push generate-vapid-keys` |
| `VAPID_SUBJECT` | `mailto:admin@krikbuzz.local` | a contactable address |

> **No secrets are hard-coded.** `.env` is git-ignored; only `.env.example` is
> committed, and it contains placeholders only.

> **Admin login needs `ADMIN_EMAIL` / `ADMIN_PASSWORD`.** The admin account is
> seeded from those values at boot — without them no admin exists and the login
> form rejects the credentials with `401 invalid_credentials`. Copy
> `.env.example` to `server/.env` (values above are the defaults) and restart
> the server. Seeding is idempotent: it also re-syncs an existing account's
> role *and* password to match the env, so changing `ADMIN_PASSWORD` takes
> effect on the next boot.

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
| `GET` | `/api/matches/:id/summary` | `{ summary, fallback, cached, generatedAt }` | `fallback: true` = local template, not the LLM |
| `GET` | `/api/matches/:id/push/public-key` | `{ publicKey }` | `503 push_unconfigured` without VAPID keys |
| `POST` | `/api/matches/:id/push/subscribe` | `201 { ok: true }` | **account required** · idempotent per endpoint |
| `POST` | `/api/matches/:id/push/unsubscribe` | `{ ok: true }` | **account required** · idempotent, owner only |
| `POST` | `/api/matches/:id/simulate` | `{ ok, action, ballSeq? }` | **admin only** |

**Status codes:** `400` zod validation · `401` missing/invalid token ·
`403` insufficient role / origin not in the CORS allowlist · `404` unknown match
or unknown route · `409` `locked` / `duplicate` / `email_taken` · `422` `flagged`
(chat moderation) · `429` `rate_limited` (always with `Retry-After`) ·
`503` `push_unconfigured` (Web Push enabled without VAPID keys).

An unknown **API** path always returns the JSON envelope above. A browser that
requests a non-`/api` path on the API origin gets a small self-contained HTML
404 page instead (no assets, no JS, `Content-Security-Policy: default-src
'none'`), and a wrong URL in the client renders
`client/src/components/NotFoundPage.tsx`.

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

## Bonus features

All four are opt-in or degrade gracefully — none is required for the core
match centre to work.

| Feature | What it does | Where |
| --- | --- | --- |
| **PWA** | Installable app with an offline shell. Manifest + `192`/`512`/`maskable` icons, generated by `npm run icons --workspace @krikbuzz/client` (no image library — a ~130-line PNG encoder). | `client/public/manifest.webmanifest`, `client/public/sw.js` |
| **Read aloud** | Opt-in toggle in the ball feed speaks each new delivery, preferring the AI commentary when it lands within 800 ms. One ball at a time — a slow utterance is replaced, never queued — and it stays silent in a background tab. Preference persists. | `client/src/speech.ts`, `BallFeed.tsx` |
| **Voice dictation** | Mic button on the Ask panel fills the question from a single utterance. It deliberately does **not** auto-submit: a misheard question must not spend one of the fan's ten asks per minute. Disabled with an explanation where unsupported. | `client/src/speech.ts`, `AskPanel.tsx` |
| **Web Push** | Account holders get a wicket or completed-over alert. Server-side fan-out is bounded (5 at a time), prunes subscriptions the push service retired (404/410), keeps them on transient failures, and runs detached from the ball bus so a broken push service can never delay a delivery. | `server/src/services/push.ts`, `routes/push.ts` |

**The service worker only caches the shell.** `/api/*`, `/ws` and cross-origin
requests are never cached — a stale score is worse than no score, and
`useLiveMatch` owns freshness. When the network disappears the app still opens
and shows its own *reconnecting* state.

**Web Push needs VAPID keys.** Generate them with
`npx web-push generate-vapid-keys` and put them in `server/.env`; without them
the endpoints return `503 push_unconfigured` and the toggle explains itself
rather than failing silently.

---

## Testing

```bash
npm test                  # 231 tests across 20 files
npm test -- --run tests/contract.sweep.test.ts
```

- **Unit** — scoring (wides/no-balls are not legal deliveries), over counting,
  bucket/points, rate-limit window, replay planning, prediction locking,
  commentary validation, Ask intent mapping.
- **Contract** — `contract.sweep.test.ts` walks every endpoint asserting the
  *exact* key set of each response, plus roles, duplicate predictions, `429`,
  `422`, and the WS envelope shapes. Deeper behaviour lives in the per-feature
  contract files (`auth`, `balls`, `predictions`, `chat`, `ask`, `ws`, `roles`,
  `push`), with `summary`, `simulator`, and `g1.lock` covering the AI summary
  and the bowler lease.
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

---

## Design decisions

| Decision | Why | Where |
| --- | --- | --- |
| **Serialize once, fan out the same string** | JSON-encoding per socket would multiply CPU by the fan count. The producer encodes a ball once; every instance reuses that exact string. | `server/src/envelope.ts`, `realtime/hub.ts` |
| **In-process bus + Redis pub/sub** | On one instance the bus is a plain event emitter (no network hop). Across instances the same event is published once and each instance broadcasts to its *local* sockets only — no instance ever learns about another's sockets. | `server/src/bus.ts`, `realtime/hub.ts` |
| **Persistence and scoring run where the ball was bowled** | A single writer per ball avoids distributed transactions and double-scoring; the `G1` lease guarantees one simulator, so there is exactly one writer. | `services/simulator.ts`, `models/matchState.ts` |
| **Reconnect replays from the database, not from memory** | Sockets are ephemeral; the DB is the source of truth. `since=<lastSeq>` turns a reconnect into one indexed range query, and duplicates are dropped by seq. | `realtime/attach.ts`, `client/src/useLiveMatch.ts` |
| **Drop slow consumers instead of queueing** | A fan on a bad connection must not grow server memory or stall the other 99 999. 8 MB buffered ⇒ disconnect; the client's own backoff gets them back. | `realtime/hub.ts` |
| **Backpressure on commentary, never on the ball** | The LLM is slower than the feed. Work is skipped when 25 calls are already in flight — the fan sees a template line, never a delayed score. | `services/commentary.ts` |
| **Validate AI output, don't trust the prompt** | Instructions are advisory; an allow-list is not. Every number/name must trace to match data, else the deterministic template is published. | `services/commentary.ts`, `services/summary.ts` |
| **Rate limits keyed per fan, not per IP** | Shared NATs (stadium Wi-Fi, mobile carriers) would punish innocent fans. Anonymous requests fall back to IP. | `middleware/rateLimit.ts` |
| **No client router** | One screen, one URL. A wrong path is answered by an explicit 404 page rather than by silently rendering the match centre at a URL that doesn't exist. | `client/src/components/NotFoundPage.tsx` |
| **Dev works with zero external services** | `MONGODB_URI`/`REDIS_URL` blank ⇒ embedded MongoDB + in-process pub/sub, so `npm test` and `npm run dev` work on a fresh clone. Production changes *only* those two variables. | `server/src/db.ts`, `server/src/redis.ts` |

## Limitations

Honest list of what this build does **not** do:

- **One demo match.** The simulator loops a single T20 under the id `demo`.
  There is no admin UI to create fixtures; new matches would be added at the
  data layer.
- **One innings per game.** Predictions and scoring assume a single innings
  (`innings: 0`), as scoped in the brief.
- **No password reset / email verification.** Signup is email + password only;
  there is no mail transport.
- **In-process rate limiting.** Windows are per process, so limits multiply by
  the instance count. A shared store (Redis) would make them global.
- **Chat history is capped at the last 100 messages** per match; older
  messages are not paginated.
- **LLM features degrade, they don't disappear** — no `GROQ_API_KEY` means
  template commentary, template summaries and keyword Ask. That is a
  deliberate degradation, not parity with a configured install.
- **AI wording is checked, not guaranteed.** Validation proves a number
  *exists* in the match data, not that the sentence attached it to the right
  context. The template is the only wording we can vouch for.
- **No horizontal scale test above 100 clients.** The load test defaults to 50
  (env-configurable to 100+); the 100 000-fan projections in
  [WALKTHROUGH.md §5](./WALKTHROUGH.md#5-what-breaks-first-at-100000-fans) are
  estimates from measured per-message costs, not a benchmark run.
- **Push is best-effort and single-browser.** One subscription per endpoint;
  no per-team or per-player topic selection.
- **No Docker image is verified here.** `docker-compose.yml` plus
  `server/Dockerfile` / `client/Dockerfile` / `client/nginx.conf` are provided
  and their YAML and TypeScript build steps were checked, but Docker itself was
  not available in this environment, so `docker compose up --build` has not been
  run end to end.

## Test admin instructions

For manual and automated testing, the seeded admin:

```bash
cp .env.example server/.env     # ADMIN_EMAIL / ADMIN_PASSWORD are the defaults
npm run dev                     # seeding runs at boot, idempotently
```

| | |
| --- | --- |
| Email | `admin@krikbuzz.test` |
| Password | `ChangeMe123!` |
| Role | `admin` (can `POST /api/matches/:id/simulate`) |

- Login through the UI at <http://localhost:5173> or with
  `POST /api/auth/login`; both return a bearer token.
- Admin-only endpoints return `403 forbidden` for fans and `401` with no
  token — that asymmetry is asserted in `tests/roles.contract.test.ts`.
- To change the credentials, edit `ADMIN_EMAIL` / `ADMIN_PASSWORD` in
  `server/.env` and restart: seeding re-syncs role **and** password on an
  existing account.
- In the test suite the admin password is `AdminPass123!` (set by
  `server/tests/globalSetup.ts`), deliberately different from the dev value.

## Live link

There is **no public live URL** for this build. It has not been deployed to a
host in this environment, and no deployment credentials were provided — rather
than ship a dead link, run it locally:

```bash
npm install && npm run dev       # http://localhost:5173
```

To publish one, follow [Deployment](#deployment): build, set the production
variables, `npm start` behind a reverse proxy that forwards `/api` and upgrades
`/ws`, and serve `client/dist` as static files (the proxy must forward
`Connection: Upgrade` for WebSockets).

## Deployment

**With Docker (recommended):** `docker compose up --build` produces four
services — `mongo`, `redis`, `server` (`server/Dockerfile`) and `client`
(`client/Dockerfile`, nginx serving `client/dist` with the `/api` + `/ws`
proxy). See [Quick start](#quick-start).

**On Render (free, no Docker):** the repo ships a `render.yaml` blueprint —
in Render choose **New + → Blueprint → connect the repo** and it provisions
one free web service that builds server + client, pre-downloads the embedded
MongoDB binary, and serves API + WS + the built SPA from a single origin
(`SERVE_CLIENT=1`). The site is `https://<name>.onrender.com`; `JWT_SECRET`
and `ADMIN_PASSWORD` are generated by Render (read them under
*Environment*). Free instances spin down after ~15 min idle, and the embedded
demo database resets on every restart — set `MONGODB_URI` (e.g. MongoDB
Atlas) for persistent data. If you rename the service, update `CORS_ORIGIN`
in `render.yaml`.

**Without Docker:**

1. `npm ci && npm run build`
2. Set `MONGODB_URI`, `REDIS_URL`, `JWT_SECRET`, `ADMIN_*`, `CORS_ORIGIN`.
3. `npm start` (serves the API + WS from `server/dist`).
4. Serve `client/dist` as static files (or `npm run preview`), with a reverse
   proxy that forwards `/api` and upgrades `/ws` (see `client/nginx.conf` for
   a working config).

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
