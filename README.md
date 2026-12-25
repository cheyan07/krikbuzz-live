# Krikbuzz Live

A mobile-first, real-time T20 cricket match centre built for the **India AI Open by AccioJob (Round 2 — Full Stack Developer Track)**.

> **Local verification only.** Public hosting and unattended production deployment are not yet enabled. See [docs/TEST_REPORT.md](docs/TEST_REPORT.md) and [docs/KNOWN_ISSUES.md](docs/KNOWN_ISSUES.md) for measured results, limits, and open release checks.

---

## Features

- **Always-Live T20 Match Centre (`demo`)**: Runs continuously every 2.5 seconds (`apps/simulator/`), persists every delivery atomically in MongoDB, and auto-loops across innings and match cycles without resetting sequence numbers (`seq`).
- **Real-Time WebSocket Delivery & Replay**: Standard JSON `/ws?matchId=demo&since=<seq>` endpoint (`ws`) across two horizontally scaled API instances (`Redis Pub/Sub` + 350ms MongoDB `reconcile()` recovery), ordered replay buffering, deduplication, and slow-consumer backpressure protection.
- **Over Predictions & Live Leaderboard**: Atomic prediction locking (`Match` write-fencing + unique `(matchId, cycleId, innings, over, userId)` index), exact (+10) / adjacent (+3) / other (0) scoring, early-innings voiding, and Redis ZSET leaderboard rebuilt deterministically from MongoDB.
- **Real-Time Fan Chat & AI Moderation**: Persistent match chat with a shared Redis Lua sliding-window limit (5 messages / 10 seconds -> HTTP `429`), layered English/Hindi/Hinglish normalization + deterministic abuse blocking + Google `gemini-decision-2` moderation (HTTP `422`), failing closed (`503`) on uncertainty or provider failure.
- **Grounded AI Features (FastAPI + Google Gemini API Free Tier)**:
  - **AI Ball Commentary (`gemma-4-26b-a4b-it`)**: Asynchronously micro-batches up to 4 persisted balls (`AI_BATCH_TIMEOUT_MS=8500` ms partial flush), validates controlled English placeholders on both FastAPI and worker, and inserts official facts without delaying live ball delivery.
  - **Ask the Match (`gemini-decision-2`)**: Allowlisted intent classification (zero output tokens, confidence gated) + deterministic server-side statistics; refuses off-topic, future-prediction, ambiguous, or adversarial prompt-injection queries.
  - **AI Innings Summaries (`gemma-4-26b-a4b-it`)**: Selects exactly three distinct verified highlights from each completed innings when inference succeeds.
- **Bonus Features**:
  - **Offline PWA**: Web manifest, Service Worker static asset shell (`apps/web/public/sw.js`), IndexedDB scorecard persistence (`idb-keyval`), explicit offline banner, and live mutation guards.
  - **Voice Ask the Match**: Capability-detected `SpeechRecognition` / `webkitSpeechRecognition` microphone input populating an editable transcript with text fallback.
  - **Web Push Wicket Notifications**: VAPID-signed browser push subscriptions (`POST/DELETE /api/matches/demo/push`), retry leases and per-wicket notification tags (`apps/worker/notify.ts`), and Service Worker notification handling.

---

## Technology Stack

- **Frontend**: React 19, TypeScript, Vite 7, Tailwind CSS 4, React Router 7, TanStack Query 5, Zustand 5, Recharts 3, Lucide React, `idb-keyval`, WebSocket / Service Worker / Push / Speech APIs.
- **Backend & Worker**: Node.js 22 LTS, TypeScript (strict), Express 5, `ws`, Mongoose 9, Zod 4, `jsonwebtoken`, `bcryptjs`, `ioredis`, BullMQ 5, Pino, `web-push`, Helmet.
- **AI Service**: Python 3.13, FastAPI, Pydantic v2, `httpx` (direct zero-retry Google Gemini REST adapters for `gemma-4-26b-a4b-it` and `gemini-decision-2`), `tzdata` (`America/Los_Angeles` quota resets).
- **Storage & Edge**: MongoDB 8.0 (single-node replica set `rs0`), Redis 7.4.8, Nginx reverse proxy, Docker Compose.
- **Testing**: Vitest, Supertest, Playwright + `@axe-core/playwright`, Pytest, Ruff, custom WS load harness (`tests/load/run.mjs`).

---

## Prerequisites & Local Setup

- **Node.js** `>= 22.12` (verified on `22.16.0`) and `npm` (`10.9.2`)
- **Python** `3.12–3.14` (verified on `3.13.4`) and `uv`
- **Docker Desktop** (for local MongoDB 8.0 `rs0` on `127.0.0.1:27028` and Redis 7.4.8 on `127.0.0.1:6389`)

### 1. Install Dependencies & Environment

```bash
npm ci
node infrastructure/scripts/setup.mjs   # Generates .env with random JWT_SECRET from .env.example
docker compose up -d --wait           # Starts MongoDB rs0 (27028) & Redis (6389)
```

For the Python AI service:

```bash
cd apps/ai-service
uv sync --frozen
cd ../..
```

See [.env.example](.env.example) for all environment variables (no secrets are stored in Git).

### 2. Development & Production Commands

```bash
npm run build                         # Compile TypeScript + build Vite PWA to dist/
npm run check                         # prettier --check, eslint, tsc --noEmit, unit tests, build
node infrastructure/scripts/local.mjs --worker --web
# Or run individual processes:
npm run api                           # API + WebSocket server (:4100)
npm run sim                           # Authoritative 2.5s T20 simulator
npm run worker                        # BullMQ commentary, summaries, settlement, push worker
npm run web                           # Vite dev server (:5173)
```

AI is disabled by default. The simulator can run independently. When inference is disabled chat fails closed, Ask uses narrow deterministic rules, and commentary and summaries can become unavailable. All automated tests use test doubles. See [AI safeguards](docs/DEPLOYMENT.md) before any provider use.

Run the local Python service in a second terminal from the repository root.

```bash
cd apps/ai-service
uv run uvicorn main:app --host 127.0.0.1 --port 8100
```

Production container stack: see [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) and [compose.production.yml](compose.production.yml).

---

## Safe Test Login Instructions

- **Fan Account (UI or API)**: Click **Sign in -> New fan? Create account** in the header (or `POST /api/auth/signup` with `email`, `password` >= 8 chars, `name`). Public signup always assigns `role: "fan"`.
- **Private local admin** — Inject ADMIN_EMAIL and ADMIN_PASSWORD through a private process environment. Use a fresh address and at least 16 password characters. Run `npm run seed` and clear the variables. No shared password or public admin registration.

---

## Mandatory API & WebSocket Reference

| Endpoint | Method | Auth | Contract Notes |
|---|---|---|---|
| `/api/health` | `GET` | Public | Returns `200 {"status":"ok"}` independently of DB/Redis |
| `/api/ready` | `GET` | Public | Dependency readiness check (`200 {"ready":true}` / `503`) |
| `/api/auth/signup` | `POST` | Public | Body `{email, password, name}` -> `{token, user}` (`role: "fan"`) |
| `/api/auth/login` | `POST` | Public | Body `{email, password}` -> `{token, user}` |
| `/api/matches` | `GET` | Public | Exposes `demo` match summary |
| `/api/matches/:id/snapshot` | `GET` | Public | Current `state`, `seq`, `at`, recent `balls`, `summaries`, `window` |
| `/api/matches/:id/balls?since=<seq>` | `GET` | Public | Streams all deliveries strictly `> since` ascending (`{balls: []}`) |
| `/ws?matchId=<id>&since=<seq>` | `WS` | Public | Raw WebSocket emitting `{ "type": "ball", "seq": <int>, ... }` |
| `/api/matches/:id/predictions` | `POST` | Fan JWT | Body `{innings, over, bucket}` (`"0-5" \| "6-10" \| "11+"`) |
| `/api/matches/:id/leaderboard` | `GET` | Public | Ranked leaderboard `{cycleId, leaderboard}` |
| `/api/matches/:id/chat` | `GET`/`POST` | Public / Fan JWT | Body `{text}` -> `422` abuse, `429` >5/10s |
| `/api/matches/:id/ask` | `POST` | Public | Body `{question}` -> `{answer}` grounded in stored match data |
| `/api/matches/:id/simulate` | `POST` | Admin JWT | `401` unauthenticated, `403` fan, `200` admin |
| `/api/metrics` | `GET` | Admin JWT | Runtime WS, sequence, queue, memory & dependency metrics |

Example standard WebSocket test (no Socket.IO or login required):

```bash
node -e "const ws=new (require('ws'))('ws://127.0.0.1:4100/ws?matchId=demo&since=0'); ws.on('message', m=>console.log(m.toString()));"
```

---

## Verification

Start the local storage containers, then run from the repository root. Stop any development processes using the test ports before starting these isolated runners. Run load tests alone.

```sh
npm run check
npm run integration
node tests/e2e/launcher.mjs
node tests/e2e/ai-interop.mjs
node tests/e2e/run.mjs
node tests/load/negative.mjs
node tests/load/bench.mjs
node tests/load/proxy.mjs
# Optional local WSS probe after building the local images as described in the test report
node tests/load/stack.mjs
node infrastructure/scripts/backup.mjs drill
cd apps/ai-service
uv run ruff check .
uv run pytest -q
```

The browser runner uses Playwright Chromium or installed Edge with EDGE=1. The proxy probe requires OpenSSL and nginx:stable-alpine. The drill requires the mongo:8.0 image. [Test report](docs/TEST_REPORT.md) tracks observed results. [Operations](docs/DEPLOYMENT.md) covers prerequisites and release restrictions.

Optional queries include `/api/matches/demo/leaderboard?view=top&user=<id>` for the top 50 plus a fan's rank and `/api/matches/demo/archives?cycleId=1` for persisted summaries. The original leaderboard route streams every rank.

## Feature Completion Matrix

| Area | Status | Notes |
|---|---|---|
| M1 — Auth & Roles | `LOCAL_VERIFIED` | Signup (`role: fan`), login, JWT, admin middleware & seed |
| M2 — Live Feed & Data Model | `LOCAL_VERIFIED` | Integer `legalBallCount`, monotonic `seq`, streaming `/balls` |
| M3 — Realtime & Replay | `LOCAL_VERIFIED` | Dual API + Redis Pub/Sub + Mongo replay; live deployment pending |
| M4 — Predictions & Leaderboard | `LOCAL_VERIFIED` | Atomic fencing, exact/adjacent/void scoring, ZSET cache rebuild |
| M5 — Fan Chat & Moderation | `LOCAL_VERIFIED` (live Decision 2 verified) | 5/10s Redis Lua limiter, 422/429/503; live `gemini-decision-2` passed M5 in isolated local test |
| M6 — AI Features | `LOCAL_VERIFIED` (mixed live AI) | `gemini-decision-2` passed `12/12` live (`507 ms` mean, `0` out tokens); `gemma-4-26b-a4b-it` free tier saw `27.3%–59.1%` `503` spikes |
| G1 — Dual WS + Redis Pub/Sub | `LOCAL_VERIFIED` | Verified across 2 local instances with Nginx `least_conn` and Redis Pub/Sub |
| G2 — 3-Highlight Innings Summary | `LOCAL_VERIFIED` | Grounding verified with mocks and single smoke test; affected by Gemma free-tier `503` availability |
| Bonus — Offline PWA / Voice / Push | `LOCAL_VERIFIED` (PWA) / `IMPLEMENTED` | PWA offline tested in Playwright; Voice & HTTPS Push require live browser/VAPID |

---

## Documentation Index

- [ARCHITECTURE.md](ARCHITECTURE.md) — System diagrams, database model, replay, fencing, AI grounding, and 100k–1M scaling analysis.
- [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) — Operational safeguards, quota controls, local Docker verification, and isolated backup/recovery.
- [docs/TEST_REPORT.md](docs/TEST_REPORT.md) — Automated and isolated live verification results and latency measurements.
- [docs/AI_USAGE.md](docs/AI_USAGE.md) — Honest record of AI-assisted engineering, verification, and bugs discovered/fixed.
- [docs/DECISIONS.md](docs/DECISIONS.md) — Architectural decisions and trade-offs.
- [docs/KNOWN_ISSUES.md](docs/KNOWN_ISSUES.md) — Known limitations, provider findings, and remaining release blockers.
