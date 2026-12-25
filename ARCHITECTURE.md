# Krikbuzz Live — System Architecture

Krikbuzz Live is a real-time, mobile-first T20 cricket match centre built around a durable MongoDB source of truth, Redis acceleration and Pub/Sub fan-out, two horizontally scaled Node.js API/WebSocket processes, an authoritative single-writer match simulator, a BullMQ background worker with asynchronous micro-batching, a React PWA frontend, and an isolated Python FastAPI AI service backed by Google Gemini API Free Tier (`gemma-4-26b-a4b-it` and `gemini-decision-2`).

---

## 1. High-Level Architecture

```mermaid
flowchart TB
  Client["Browser / PWA / Evaluator WS Client"]
  Edge["Nginx Reverse Proxy (:80 / :443)<br/>/ -> Static React Build<br/>/api/* -> least_conn API<br/>/ws -> WebSocket Upgrade"]
  API1["Node.js API + WS Instance 1 (:4100)"]
  API2["Node.js API + WS Instance 2 (:4100)"]
  Sim["Authoritative Simulator<br/>(2.5s T20 loop + outbox flush)"]
  Worker["BullMQ Background Worker<br/>(micro-batched commentary, summaries, settlements, push)"]
  AI["Python FastAPI AI Service (:8100)<br/>(Direct zero-retry REST adapters + SQLite quota ledger)"]
  Mongo[("MongoDB 8.0 Single-Node Replica Set rs0<br/>Source of Truth + Outbox")]
  Redis[("Redis 7.4.8<br/>Pub/Sub, Rate Limit Lua, Leaderboard ZSET, BullMQ")]
  Gemini["Google Gemini API (Free Tier)<br/>gemma-4-26b-a4b-it + gemini-decision-2"]

  Client --> Edge
  Edge --> API1
  Edge --> API2
  API1 <--> Mongo
  API2 <--> Mongo
  API1 <--> Redis
  API2 <--> Redis
  API1 --> AI
  API2 --> AI
  Sim --> Mongo
  Sim --> Redis
  Worker <--> Mongo
  Worker <--> Redis
  Worker --> AI
  AI --> Gemini
```

---

## 2. Component Responsibilities

| Component | Entry / Path | Responsibility |
|---|---|---|
| **Web Frontend (PWA)** | `apps/web/` | React 19 + Vite + Tailwind CSS + Zustand + TanStack Query UI, IndexedDB offline scorecard (`idb-keyval`), Service Worker (`sw.js`) for asset caching & Web Push, Web Speech API dictation. |
| **API & Realtime Nodes** | `apps/api/` | Express 5 REST API, JWT auth, Redis Lua rate limiting, raw `ws` WebSocket server at `/ws` with replay buffering & heartbeats, admin `/api/metrics`. Two instances behind Nginx `least_conn`. |
| **Cricket Engine** | `packages/cricket-engine/` | Pure, deterministic T20 state machine (`apply`, `generate`, `situation`, `windowFor`, `overs`, `rate`) using integer `legalBallCount` instead of floats. |
| **Authoritative Simulator** | `apps/simulator/` | Single-writer loop generating one delivery every 2.5s (`ensureDemo`, `tick`, `flush`), committing state + delivery + settlement + archive atomically in MongoDB, and publishing sequence hints to Redis. |
| **Background Worker** | `apps/worker/` | BullMQ queue consumer (`editor.ts`) for micro-batched (up to 4 balls) AI commentary & innings summaries, transactional prediction settlement (`settle.ts`), and Web Push wicket alerts (`notify.ts`). |
| **Python AI Service** | `apps/ai-service/` | FastAPI (`main.py`), strict Google Gemini REST adapters (`providers.py`, `httpx` with `retries=0`, `follow_redirects=False`, `trust_env=False`), and persistent SQLite quota/receipt ledger (`budget.py`, PT daily reset). `GEMINI_API_KEY` is exposed only here. |
| **Contracts & DB** | `packages/contracts/`, `packages/database/`, `packages/shared/` | Shared Zod contracts, Mongoose schemas/indexes, Mongo/Redis connection helpers, env validation, and Pino secret-redacting logger. |

---

## 3. Database Model and Entity Relationships

MongoDB (`rs0` single-node replica set) is the durable source of truth. Multi-document state transitions use ACID transactions (`writeConcern: 'majority'`).

```mermaid
erDiagram
  MATCH ||--o{ BALL : "has seq 1..N"
  MATCH ||--o{ SETTLEMENT : "emits over/innings end"
  MATCH ||--o{ ARCHIVE : "archives completed innings"
  USER ||--o{ PICK : "submits prediction"
  USER ||--o{ CHAT : "posts message"
  USER ||--o{ SUBSCRIPTION : "subscribes to wickets"
  SETTLEMENT ||--o{ PICK : "settles open picks"
```

### Collections and Indexes (`packages/database/`)

- **`users`**: `email` (unique normalized lowercase), `name`, `hash` (`select: false`, bcrypt cost 12), `role` (`'fan' | 'admin'`, always `'fan'` on public signup).
- **`matches`**: `matchId` (unique `'demo'`), `seq` (monotonic global integer, never resets), `state` (current `Game` snapshot including `cycleId`), `at` (commit epoch ms), `lock` (fencing counter bumped by prediction transactions).
- **`balls`**: `(matchId, seq)` unique; secondary indexes `(published, seq)`, `(pending, seq)`, `(pushPending, seq)`. Doubles as the durable outbox (`published: false`) and commentary/push job source (`pending: true`, `pushPending: true`).
- **`picks`**: `(matchId, cycleId, innings, over, userId)` unique; `(userId, createdAt: -1)`; `(cycleId, status)`.
- **`settlements`**: `seq` unique; `(done, seq)`; `(cycleId, done, seq: -1)`. Ensures idempotent over settlement.
- **`archives`**: `(cycleId, innings)` unique; `(pending)`. Stores completed innings snapshot and 3 grounded AI highlights.
- **`chats`**: `(userId, clientId)` unique (idempotent retry protection); `(matchId, _id: -1)` for cursor-paginated history.
- **`subscriptions`** — Unique endpoint, cursor, retry sequence, next retry time, attempt count and expiring lease. A stable push topic and browser tag reduce duplicate display after ambiguous acknowledgement.

---

## 4. Delivery Generation & WebSocket Fan-Out Sequence

```mermaid
sequenceDiagram
  autonumber
  participant Sim as Simulator (tick.ts)
  participant DB as MongoDB (rs0)
  participant R as Redis Pub/Sub
  participant API as API / WS Nodes (A & B)
  participant Fan as Connected WS Clients

  Sim->>DB: Tx: Read Match(seq), apply(outcome), Match++seq, insert Ball(published=false)
  DB-->>Sim: Committed (seq=121)
  Sim->>R: PUBLISH namespace:demo:balls "121"
  Sim->>DB: Ball.updateMany(published=false, seq<=121 -> true)
  R-->>API: Message on namespace:demo:balls
  API->>DB: Ball.findOne(matchId='demo').sort({seq:-1})
  DB-->>API: Ball seq=121
  API->>Fan: WS JSON {"type":"ball","seq":121,...}
```

### Key Real-Time Invariants

1. **Zero LLM blocking**: Commentary (`pending: true`) and push (`pushPending: true`) are processed asynchronously by `apps/worker` after the delivery transaction commits.
2. **Evaluator compatibility**: Plain WebSocket `/ws?matchId=demo&since=<seq>` emits **only** `{ type: 'ball', seq, ... }` JSON messages. Auxiliary events (`commentary`, `chat`, `leaderboard`, `summary`) are published on `namespace:demo:updates` and forwarded **only** to clients opting in with `&updates=1` (used by the React frontend).
3. **Redis is a hint, MongoDB is truth**: Every 350ms `reconcile()` also checks MongoDB so missed Redis publications still reach clients within <1s.

---

## 5. Reliable Reconnection & Replay Algorithm (`apps/api/realtime.ts`)

When a client connects to `/ws?matchId=demo&since=<clientSeq>`:

1. **Validate**: Parse `since` with non-negative integer regex (`sequence` Zod schema) and verify `matchId === 'demo'`.
2. **Register in buffering state**: Add peer with `busy: true, last: since`.
3. **Read authoritative high-water mark**: `highWater()` reads `Match.seq` from MongoDB. If `since > Match.seq`, close with `1008 Invalid cursor`.
4. **Update shared `head` & unlock**: Set `head = Math.max(row.seq, head)` and `p.busy = false`.
5. **Drain replay**: `drain(p)` acquires `p.busy = true` and loops `while (p.last < head)` querying `Ball.find({ matchId, seq: { $gt: p.last, $lte: through } }).sort({ seq: 1 }).limit(128)`.
6. **Ordered single-writer send**: `send(p, row.seq, data)` enforces `seq === p.last + 1` (terminating on gap) and applies backpressure if `socket.bufferedAmount > 256 KB` (5s timeout drops slow consumers).
7. **Live overlap handling**: Any live deliveries arriving during `drain` advance `head`; because `reconcile()` skips `p.busy === true` peers and `drain` re-checks `while (p.last < head)` before clearing `p.busy`, missed balls during replay are seamlessly drained in ascending order before normal fast-path live delivery resumes.

On the frontend (`apps/web/state.ts`), the client persists the latest `Snapshot` in IndexedDB (`demo-snapshot-v2`), fetches `/snapshot` on mount if stale or missing, validates `seq === data.seq + 1` on every WS ball, ignores `<= data.seq` duplicates, and reconnects on gaps. Only a current-generation 1008 cursor mismatch allows resetting the saved sequence.

---

## 6. Prediction Locking, Settlement, and Leaderboard

### Fencing Race Prevention (`apps/api/predictions.ts` vs `apps/simulator/tick.ts`)

A unique index on `Pick` alone cannot stop a late prediction from racing with the first ball of an over. Both operations execute inside a **MongoDB ACID transaction** that writes to the **same `Match` document**:
- `POST /predictions` executes `Match.findOneAndUpdate({ matchId }, { $inc: { lock: 1 } }, { session, returnDocument: 'after' })`, computes `windowFor(match.state)`, verifies `input` matches `(cycleId, innings, over)`, and inserts into `Pick`.
- `tick()` reads `Match` inside its transaction and updates `{ matchId, seq: previous.seq }`.
- MongoDB's document-level write lock serializes the two transactions: whichever commits second either sees the new state (causing prediction to fail with `409 Prediction window closed`) or aborts on write conflict and retries cleanly.

### Idempotent Settlement & Leaderboard (`apps/worker/settle.ts`, `apps/api/predictions.ts`)

- `tick()` writes a `Settlement` record inside the same transaction as `overEnd` or `inningsEnd`.
- `settle()` atomically claims one `Settlement` (`done: false -> true`, sorted by `seq: 1`) inside a transaction, scores `open` picks (`exact = 10`, `adjacent = 3`, `other = 0`), and on `end: true` voids remaining `open` picks for unplayed overs in that innings.
- The original endpoint streams the complete sorted Mongo aggregate with backpressure. The UI requests the top 50 plus a personal rank. A versioned Redis sorted set stores user IDs, with a matching hash for details. The worker's last settled seq changes the key. A cache miss builds batches of 250 from MongoDB, publishes both keys atomically and expires them after 120 seconds. The database fallback preserves ranking.

---

## 7. AI Grounding, Commentary, and Moderation Pipelines

### Principle: Never Let the LLM Invent Facts

1. **AI Commentary & Asynchronous Micro-Batching (`apps/worker/editor.ts`, `apps/worker/main.ts`, `/commentary`, `/commentary/batch`)**:
   - The simulator never calls the worker or AI service, so live ball delivery latency is unaffected.
   - `reconcile()` polls due persisted deliveries every 1,000 ms and groups up to `AI_BATCH_SIZE=4` deliveries per Gemma 4 call (`gemma-4-26b-a4b-it`). Full batches of 4 flush immediately; partial batches (1–3 balls) flush once the oldest due delivery has waited `>= AI_BATCH_TIMEOUT_MS` (default `8500` ms).
   - **Expected commentary latency**: During steady 2.5 s/ball play, ball 1 of a batch waits ~7.5 s (until ball 4 arrives) + ~1–2 s poll/inference (~8.5–10 s total), while ball 4 waits ~1–2 s. During quiet periods, a partial batch flushes in ~8.5–9.5 s + inference. Live scoreboard/ball frames remain sub-second.
   - **Quota impact**: 24 balls/min = 6 batches/min (**25% of conservative 24 RPM**); 34,560 balls/day = 8,640 batches/day + ~288 summaries ≈ **8,928 RPD** (below the **12,000 RPD** internal cap and **14,400 RPD** provider quota). Without batching, 34,560 RPD would exceed the daily free-tier limit by 2.4×.
   - Each delivery carries its own immutable SHA-256 `operation` receipt key. Valid items commit per `seq`; invalid/ungrounded items reject independently without discarding valid siblings; timeouts/5xx/crashes leave all in-flight operations fenced as `unresolved`. Both FastAPI and the worker enforce `GRAMMAR` before Node substitutes committed facts.
2. **Innings Summaries (`apps/worker/editor.ts` + `/summary`)**:
   - `highlights(innings)` computes up to 5 verified factual statements from the archived innings snapshot; `/summary` uses `gemma-4-26b-a4b-it` to curate **exactly 3 distinct lines** verbatim from `facts`.
3. **Ask the Match (`apps/api/questions.ts` + `/intent`)**:
   - Deterministic regex classifier (`classify`) rejects off-topic, future-prediction, external-match, or prompt-injection queries immediately with `"I can't answer that from the available match data."`.
   - Supported queries cross-check intent with `/intent` powered by **`gemini-decision-2`** (`choice` across the 19 exact intents + `noul` scope check + optional `noul` player-name verification, zero output tokens, fail-closed confidence gating). Player candidate names are extracted verbatim from the question only (never generated). Answers are computed **100% server-side** from `Game` state (`answer()`), handling ties, zero balls, and ambiguous player names.
4. **Chat Moderation (`apps/api/social.ts` + `apps/api/limit.ts` + `/moderate`)**:
   - Redis Lua sliding-window limiter (`namespace:limit:chat:<userId>`, 5 messages / 10,000ms using `redis.call('TIME')`) returns HTTP `429` on the 6th request across both API instances.
   - Normalization (`NFKC` + leetspeak/obfuscation collapse) + deterministic abuse regex (English, Hindi, Hinglish) rejects obvious abuse with HTTP `422` without spending provider quota.
   - Passing messages are evaluated by **`gemini-decision-2`** via two parallel `noul` questions (`is_unsafe`, `is_injection`) in a single prefill pass (zero output tokens). Probabilities `>= 0.35` return `safe: false` (HTTP `422`); confidence `< 0.70`, malformed outputs, quota blocks, or provider outages fail **closed** with HTTP `503`.
5. **Persistent Quotas & Limitations (`apps/ai-service/budget.py`)**:
   - All provider attempts (including failed, rejected, and timed-out requests) are persisted in SQLite (`usage.sqlite3`) and counted against rolling 60 s RPM, rolling 60 s Input TPM, and `America/Los_Angeles` calendar-day RPD:
     - `gemma-4-26b-a4b-it`: provider 30 RPM / 16,000 Input TPM / 14,400 RPD; conservative internal limits **24 RPM / 12,000 Input TPM / 12,000 RPD**.
     - `gemini-decision-2`: provider 200 RPM / 50,000 Input TPM / 10,000 RPD; conservative internal limits **160 RPM / 40,000 Input TPM / 8,000 RPD**.
   - Single-host SQLite ledger assumes **one AI service replica and one Uvicorn worker**. Multi-replica deployments would require a distributed quota store. Escalating per-model cooldowns (60/120/300 s, honoring `Retry-After` clamped 60–900 s) and a 300 s global cooldown on 401/403 prevent retry storms.
   - **Limitations & live observations**: Free-tier quotas are project-wide; commentary lags live deliveries by ~3–9 s during normal play (longer during outages); UTF-8 byte-based input reservations are conservative (~5× actual English Gemma tokens). In isolated local live testing, `gemini-decision-2` passed `12/12` (`507 ms` mean, `0` output tokens), while `gemma-4-26b-a4b-it` experienced `27.3%–59.1%` HTTP `503 UNAVAILABLE` spikes; transient cooldowns return `X-AI-Deferred: 1` / `Retry-After` (`InferenceDeferred`) so the worker preserves retry attempts, and batch wire IDs map to `1..k` positions (`0` `missing_seq` errors).

---

### Recovery and isolation

The Redis namespace encodes environment, database name and logical Redis DB. It scopes Pub/Sub, queue names, leaderboard and limiter keys. Auxiliary events are hints. The browser reconciles 72 recent balls and summaries from the current and previous cycles every 15 seconds while connected. The archive route retrieves an older cycle. A late response cannot reduce seq. Only a current socket's invalid cursor reset may do so. The watchdog follows new balls only. IndexedDB caches the score and each release precaches its lazy chunks. At 100,000 clients, 15-second snapshots alone could produce around 6,667 reads per second. Shared immutable snapshots, jitter and incremental repairs would be needed before extrapolating.

## 8. Security Decisions

- Passwords hashed with `bcryptjs` (cost 12); `hash` excluded from default queries (`select: false`); constant-time dummy compare on unknown emails.
- Public signup hardcodes `role: 'fan'`, ignoring any `role`/`isAdmin` fields. Admin creation uses `apps/api/seed.ts` (requires >=16-char password).
- Bearer JWT (`HS256`, `issuer: 'krikbuzz'`, `6h` expiry) signed with >=48-char `JWT_SECRET`.
- Helmet security headers, strict `ORIGIN` checks on mutating HTTP requests and browser WS upgrades (allowing non-browser standard evaluator WS clients without `Origin`), `12kb` JSON limit (`413`), Zod `.strict()` schemas (`400`), `Cache-Control: no-store`, Pino redaction on `password`, `token`, `authorization`.

---

## 9. Capacity Estimates & Scaling Analysis (Implemented vs Theoretical)

### Measured Competition Baseline (2 API instances on single host)

- **Measured payload size**: **292–294 bytes** per ball JSON frame (`tests/load/run.mjs`).
- **Delivery cadence**: 1 ball every **2.5 seconds** (`0.4 balls/sec`, `24 balls/min`, `1,440 balls/hr`, `34,560 balls/day`).
- **50 concurrent clients, local** — See [test report](docs/TEST_REPORT.md) for delivery and replay measurements.
- The current release targets 50 concurrent clients. Higher historical stress observations do not certify this revision.
- **MongoDB storage growth through 31 Jan 2027 (41 days)**: `~34,560 balls/day * 41 days ≈ 1.42M balls`. At ~450 B/doc + indexes (~250 B), total `balls` collection is **~1.0 GB** — comfortably fits within free/OCI volume allowances.

### What Breaks First at 100,000 Concurrent Fans (Theoretical Scaling)

1. **Single-VM ephemeral ports, file descriptors & event-loop JSON serialization (First to break)**:
   - One Nginx reverse proxy + 2 Node.js processes cannot hold 100,000 TLS+WS connections (default `ulimit -n` / 64k ephemeral port limit per upstream IP + GC pauses serializing/writing 100k frames every 2.5s = 40,000 `ws.send` calls/sec).
2. **Reconnect Replay Storms**:
   - If a gateway restarts and 100,000 fans reconnect simultaneously with `since=X`, 100,000 concurrent MongoDB `Ball.find` queries would saturate primary IOPS and CPU.
3. **API Bandwidth**:
   - At 100k fans: `100,000 * 293 B * 0.4/s ≈ 11.7 MB/s` (~94 Mbps), and at 1M fans: `~117 MB/s` (~940 Mbps) sustained just for ball frames (plus chat/leaderboard/snapshots).

### Evolution Path (1,000 -> 10,000 -> 100,000 -> 1,000,000 Fans)

| Tier | Architecture Evolution |
|---|---|
| **1,000 fans** | Current competition setup (2 API processes, single VM, Redis Pub/Sub, MongoDB rs0) with raised `ulimit -n` and Nginx `worker_connections`. |
| **10,000 fans** | Dedicated stateless WS edge tier (4–8 instances behind L4/L7 LB with multiple backend IPs), pre-serialized ball payload buffer (serialize JSON once per ball, not per socket), short-TTL CDN/edge caching for `/snapshot` and `/leaderboard`. |
| **100,000 fans** | Multi-node WS fan-out fleet partitioned by match/shard, Redis Cluster or NATS/Kafka fan-out bus, MongoDB read replicas serving replay queries, edge-cached `/balls` range chunks (immutable sequence blocks e.g. `1..1000` cached at CDN to eliminate replay storms), jittered client reconnect backoff, sharded chat rooms (`roomId` partitions). |
| **1,000,000 fans** | Geo-distributed Anycast/CDN + regional WS edge clusters consuming an authoritative global event stream, tiered regional fan-out relays (root -> regional -> edge -> fan), precomputed static JSON snapshots pushed to object storage/CDN every ball, partitioned/sampled chat rooms, and strict write-rate throttling + single AI generation shared globally (already implemented). |
