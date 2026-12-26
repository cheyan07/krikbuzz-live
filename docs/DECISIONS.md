# Krikbuzz Live — Architectural Decisions

1. **Raw WebSockets (`ws`) instead of Socket.IO (`apps/api/realtime.ts`)**
   - Required by competition contract so standard WebSocket clients can connect to `/ws?matchId=demo&since=<seq>` and receive direct JSON `{ "type": "ball", "seq": ... }` frames without custom handshakes.
   - Auxiliary UI updates (`commentary`, `chat`, `leaderboard`, `summary`) are strictly opt-in via `&updates=1` so evaluator clients only receive ball frames.

2. **MongoDB as durable source of truth, Redis as acceleration/hint layer (`packages/database/`, `apps/simulator/tick.ts`)**
   - `Ball` documents double as the durable outbox (`published: false`, `pending: true`, `pushPending: true`).
   - Redis Pub/Sub (`krik:demo:balls`) is only a low-latency wakeup hint; API nodes fall back to a 350ms MongoDB `reconcile()` poll so Redis crashes or dropped Pub/Sub messages never lose balls.
   - Leaderboard Redis ZSETs are strictly caches keyed by `(db, cycleId, lastSettledSeq)` and rebuild deterministically from `Pick.aggregate` on cache miss.

3. **Transactional fencing between Simulator and Predictions (`apps/api/predictions.ts`, `apps/simulator/tick.ts`)**
   - Both `tick()` and `POST /predictions` mutate the same `Match` document inside a MongoDB ACID transaction (`writeConcern: 'majority'`), preventing a prediction for over `N` from sneaking in concurrently with the first delivery of over `N`.

4. **Integer `legalBallCount` cricket arithmetic (`packages/cricket-engine/index.ts`)**
   - Never uses floating-point overs (`2.5`) for math. Stores `legalBallCount` as an integer and derives `overs(count)` and `rate(runs, balls)` cleanly.

5. **Constrained generation and deterministic statistics (`apps/worker/editor.ts`, `apps/api/questions.ts`, `apps/ai-service/main.py`)**
   - The model composes controlled English around typed placeholders. Two validators enforce grammar and only the server substitutes persisted facts. Summaries remain extractive, with exactly three distinct facts about the innings.
   - For Ask the Match, a deterministic regex classifier (`classify`) + cross-checked `/intent` maps only supported in-match questions to server-computed statistics (`answer()`), refusing off-topic/adversarial/ambiguous queries and failing safely if the AI service is temporarily unreachable.

6. **Shared Redis Lua Sliding Window for Chat (`apps/api/limit.ts`)**
   - Uses Redis server `TIME` inside an atomic Lua script (`ZREMRANGEBYSCORE` + `ZCARD` + `ZADD` + `PEXPIRE`) so both API instances enforce an exact 5 messages / 10 seconds limit without clock skew.

7. **In-App Single-Match Immediate Entry (`apps/web/`)**
   - The root route `/` loads the live `demo` match centre directly without marketing splash screens, matching the evaluation priority on immediate match access.

## Audit remediation decisions

- The engine represents four and six as boundary allowances and one to three as runs completed. A winning automatic penalty ends the event first. One credited outcome drives the batter, bowler, extras, over, final result and pick settlement. We did not rewrite historical databases.
- Scope team and over questions to the current innings, leaders to match participants, and player resolution to both full rosters. Refuse a partial match on an unknown surname and ambiguous tokens such as Dev. Support named bowler wickets separately.
- A browser retains 72 live deliveries and a separate page of at most 36. Durable repair runs every 15 seconds while connected. The top-50 view includes the requested user when outside the list. The original unpaged route still streams every rank.
- A per-row Mongo claim survives queue recreation. Three attempts bound both inference retries and transient push retries. External acknowledgement can be lost. Exactly-once external effects are not guaranteed.
- Redis prefixes encode environment, MongoDB database and logical Redis database. Sharing a Redis host without distinct prefixes is unsafe for Pub/Sub. MongoDB remains authoritative.
- The inference budget applies to one persistent ledger and fails closed. A disabled provider is intentional. See [operations](DEPLOYMENT.md).

## Historical AI pre-production review (Bedrock)

The original Bedrock design used an IAM template restricted to Nova Micro. Bedrock is no longer an active provider. The retained design principles are bounded concurrency, interactive capacity, stable editorial operation keys, preserving uncertain outcomes and receipt-only recovery.

## 22 December 2026 · Historical Google Gemini Free Tier migration (Gemma 4)

1. **Direct `httpx` REST adapters over `google-genai` SDK (`apps/ai-service/providers.py`)** — `httpx` was already locked in `uv.lock`, removed `boto3` and configures `HTTPTransport(retries=0)`, `follow_redirects=False`, `trust_env=False`, header-only `x-goog-api-key`, strict URL allowlisting, and no hidden SDK retry wrappers or transport reconnects. Native ARM64 execution remains unverified.
2. **Asynchronous micro-batching of up to 4 persisted balls (`apps/worker/editor.ts`, `apps/worker/main.ts`, `/commentary/batch`)** — Continuous 2.5 s/ball play equals 34,560 balls/day, exceeding Gemma's 14,400 RPD quota by 2.4× if sent one-per-request. Batching 4 balls cuts steady-state calls to ~6 RPM and ~8,640 RPD (+ ~288 summaries), staying well below internal caps (24 RPM / 12,000 RPD) while never delaying live WebSocket delivery. Partial batches flush after `AI_BATCH_TIMEOUT_MS=8500` ms.
3. **Per-item batch receipts & partial commits (`apps/ai-service/budget.py`)** — Dropping `UNIQUE` on `receipts.request` lets one batch provider call persist individual validated receipts per delivery `operation`. Invalid sibling lines reject independently without wasting valid ones, while ambiguous timeouts fence the entire batch as `unresolved`.
4. **Rolling 60 s RPM/Input TPM + `America/Los_Angeles` daily RPD** — Uses DST-aware `ZoneInfo("America/Los_Angeles")` (with `tzdata` locked for Windows and slim Linux images) and refuses incompatible legacy Bedrock SQLite ledgers (`legacy_ledger`) rather than silently wiping history.
5. **Decision 2 zero-output-token confidence gating & verbatim player extraction** — Moderation runs two parallel `noul` checks (`is_unsafe`, `is_injection`) failing closed (`503`) on low confidence or malformed output. Intent runs a 19-way `choice` + `in_scope` `noul` + optional `matches_player` `noul` while extracting candidate player phrases verbatim from the question (never generating tokens), preserving exact `/intent` and `/moderate` contracts.
6. **Minimal 4-field semantic commentary phrasing (`apps/ai-service/commentary.py`)** — Attempt #1 aborted on `Ungrounded` (`GRAMMAR.fullmatch()`), and Attempt #2 aborted cleanly on `invalid_separator`. Moved decorative formatting (separators and punctuation) into deterministic application rendering keyed to the ball outcome & framing. At the time, Gemma 4 selected only 4 closed-enum semantic wording fields (`opener`, `framing`, `bridge`, `score_style`) from `outcome` alone (no names, scores, or punctuation fields). Exact semantic aliases normalize safely (e.g. `"it's"` / `"it’s"` → `"its"`, `"bowls to"` → `"bowler_bowls"`), decorative/unknown extra keys are ignored and never rendered, arbitrary/hallucinated values strictly fail closed, and the `{"line": "..."}` HTTP/receipt contract with Node remains unchanged. `smoke_test.py` supports `--group` and `--steps` so independent Decision 2 testing is never blocked by commentary formatting.
7. **Compact batch tuples & explicit `503 UNAVAILABLE` recovery (`apps/ai-service/commentary.py`, `providers.py`, `main.py`, `smoke_test.py`)** — Compacted batch commentary payloads and responses to `{"b": [[id, outcome], ...]}` and `{"b": [[id, opener, framing, bridge, score_style], ...]}` (961 / 980 / 997 B for 2 / 3 / 4 balls, keeping exact `seq` association, grounding, and the `{"results": [...]}` Node contract). Fixed an outage-recovery gap where explicit HTTP `503` + `google_code == "UNAVAILABLE"` capacity rejections permanently fenced batch operations as `unresolved`; `definitive_rejection` is now `True` strictly for `4xx` (except `408`) and `503 UNAVAILABLE`, releasing receipts for Mongo's bounded 3-attempt retry while still counting the failed attempt and triggering escalating cooldowns (60 / 120 / 300 s). Timeouts, `408`, `500`, `502`, `504`, and non-`UNAVAILABLE` `503` remain strictly fenced as `unresolved`. Added sanitized `request_bytes`, `latency_ms`, and `max_output_tokens` diagnostics plus independent `commentary_batch_2`/`commentary_batch_3`/`commentary_batch_4` checks (`--group batch`, 15-step total plan <= 20).
8. **Transient cooldown deferral (`InferenceDeferred`) & `1..k` sequential batch IDs (`budget.py`, `main.py`, `packages/shared/ai.ts`, `apps/worker/`)** — Local transient denials (`cooldown`, `rpm`, `tpm`, `busy`) return HTTP `503` with `X-AI-Deferred: 1` and clamped `Retry-After` so the worker rolls back Mongo retry attempts and pauses scheduling via `deferredUntil` instead of exhausting deliveries during cooldown (`0` cooldown-exhaustion errors verified live). Batch wire IDs are mapped to sequential `1..k` positions before calling Gemma and translated back to exact `item.seq`/`operation` receipt keys server-side (`0` `missing_seq` errors verified live).
9. **Separate Decisions API `usage` parser (`apps/ai-service/providers.py`)** — `/v1beta/decisions` returns snake_case `usage` (`total_input_tokens`, `total_output_tokens`, `total_tokens`, `input_tokens_by_modality`) rather than `generateContent`'s camelCase `usageMetadata`. Dedicated `_extract_decision_usage()` fixed HTTP `200` parsing and verified `12/12` live Decision 2 calls (`507 ms` mean, `0` output tokens).

## Current release — Flash-Lite

- The generation allowlist now uses `gemini-3.1-flash-lite`; `gemini-decision-2` remains the classification model. Internal generation limits are 10 RPM, 150,000 input TPM and 450 RPD. Earlier Gemma quota calculations above are historical only.
- The transport uses explicit single/batch timeouts, a Node deadline of 18 seconds and a 60-second MongoDB claim lease. Per-model cooldowns now start at 15 seconds and double to 120 seconds. Provider `Retry-After` accepts only trimmed digit-only integer seconds clamped to 60–900 seconds; missing headers, HTTP dates and fractional values return `None`. Valid provider delays may extend the model cooldown to 900 seconds; the local cooldown-deferral header and worker wait are bounded separately to 5–300 seconds. Global authentication cooldown remains 300 seconds.
- Repository defaults disable external inference to conserve free-tier quotas; the owner-reported runtime state has not been independently verified. No automatic paid model fallback is introduced. The separately authorized live smoke runner can temporarily enable inference in its own process, subject to its caps. Blocked editorial rows can be exhausted and are not automatically reopened when configuration changes. See [deployment](DEPLOYMENT.md) for operational constraints.
