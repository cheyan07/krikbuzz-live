# AI-Assisted Development Log

This file summarizes AI coding assistance, architectural changes, engineering catches, and verification performed on Krikbuzz Live. All architecture decisions, generated code, tests, and release choices were reviewed, verified, and are maintained by the project author.

## Core Build & Remediation (21 December 2026)

- **Foundation & realtime platform**: AI assistants helped scaffold the monorepo, deterministic integer-ball cricket engine, transactional MongoDB simulator/outbox, Redis Pub/Sub dual-API WebSocket fan-out, prediction fencing & leaderboard ZSET cache, Redis Lua chat limiter, React 19 PWA frontend, FastAPI AI service, Docker Compose topology, and test suites.
- **Pre-production hardening**: Added winning-run capping before bookkeeping, two-stage grammatical validation, atomic Mongo leases with 3-attempt cap, encrypted backup/restore drill, isolated Compose stack probe, single-object strict JSON parsing, shared commentary fixtures, role-specific admission lanes, and durable editorial operation receipts. Historical Bedrock mocks passed 45 Python, 39 Node unit, and 14 Mongo/Redis integration tests before migration.

## Google Gemini Free Tier Migration & Local Verification (22 December 2026)

- **Migration**: Replaced `boto3`/Amazon Bedrock with direct zero-retry `httpx` REST adapters (`apps/ai-service/providers.py`) for `gemma-4-26b-a4b-it` and `gemini-decision-2`, added persistent rolling RPM / Input TPM / `America/Los_Angeles` RPD SQLite quota ledger (`apps/ai-service/budget.py`), asynchronous 4-ball micro-batching (`apps/worker/editor.ts`, `apps/worker/main.ts`), Decision 2 fail-closed moderation & intent gating, `GEMINI_API_KEY` isolation exclusively to `services.ai`, and capped manual smoke test (`apps/ai-service/smoke_test.py`).
- **Full local mocked suite**: Passed `uv lock --offline`, `ruff`, `pytest`, `eslint`, `tsc`, `vitest`, `npm run build`, `npm run integration`, `ai-interop.mjs`, `launcher.mjs`, `EDGE=1 tests/e2e/run.mjs`, `stack.mjs`, `bench.mjs`, `negative.mjs`, `proxy.mjs`, `backup.mjs drill`, and Docker image builds.
- **Key bugs caught during migration & verification**:
  - `admission()` non-blocking fast-path fix to prevent false `"busy"` denials under scheduling jitter; pre-reservation validation of `thinking_level`/`thresholds`.
  - Rolling 60 s RPM spans `America/Los_Angeles` midnight (only RPD resets daily); falsy `AI_BACKGROUND_CONCURRENCY=0` fix in `apps/worker/main.ts`.
  - Moved decorative separators/punctuation out of Gemma output into deterministic rendering (`commentary.py` simplified to 4 closed-enum semantic wording fields with exact alias normalization and ignored extra keys).
  - **`usageMetadata` vs `usage`**: Fixed `DecisionAdapter` to parse the official Decisions API snake_case `usage` object (`total_input_tokens`, `total_output_tokens`, `total_tokens`, `input_tokens_by_modality`) instead of `generateContent`'s camelCase `usageMetadata`.
  - Explicit HTTP `503 UNAVAILABLE` releases batch receipts for bounded retry (still counting the attempt and cooling down), while ambiguous failures stay fenced `unresolved`.

## Isolated Real-AI E2E Runs & Post-Fix Verification (22–23 December 2026)

- **15-minute run (`22/150` reqs, `25,542/300,000` token units, `0` secret leaks)**: Core platform passed (`360/360` balls, `18,000/18,000` WS frames, `api1`/`api2` fanout `≤ 177 ms` / `169 ms`, M1, M4, G1, `587.2 MB` peak RAM). Gemma free tier returned `13/22` (`59.1%`) `503 UNAVAILABLE`, `15/15` accepted commentary lines were 100% grounded, and two production defects were discovered and fixed:
  1. **`InferenceDeferred` cooldown deferral**: Local cooldown `503` responses previously burned Mongo retry attempts (`346/361` exhausted). Added `budget.cooldown_remaining()`, `X-AI-Deferred: 1` / `Retry-After`, `InferenceDeferred`, attempt rollback, and worker `deferredUntil` pacing.
  2. **`1..k` sequential batch IDs**: Multi-digit DB `seq` echoing caused `5/9` `missing_seq` rejections. Remapped batch wire IDs to `1..k` positions mapped back to exact `item.seq`/`operation` receipt keys server-side.
- **Post-fix mocked regressions (zero live calls)**: `ruff` clean, **87/87** Pytest, **41/41** Node unit, **16/16** integration, `ai-interop.mjs`, rebuilt `api1` and `ai` images.
- **3-minute targeted live run (`23/40` reqs, `11,986/80,000` token units, `0` secret leaks)**:
  - **`gemini-decision-2` passed `12/12` live** (`507 ms` mean, `0` output tokens; M5 clean `200`, English/Hinglish/injection `422`, rate limit `429`; M6 `5/5` exact MongoDB matches while Gemma was cooling down).
  - **`0` `missing_seq`** rejections (`1..k` batch IDs verified live) and **`0` cooldown-exhaustion errors** (`17` `InferenceDeferred` deferrals, `0` exhausted, `45` still at `attempts: 0`).
  - **`144 ms` continuous WebSocket max latency** (non-blocking 10-client harness; `p50: 47 ms`, `p95: 109 ms`; `api1` max `124 ms`, `api2` max `142 ms`).
  - **Moderation regex normalization (`apps/api/social.ts`, fixed)**: `abusive()` previously replaced `!` → `i`, turning `"idiot!"` into `"idioti"`, which bypassed `/\bidiot\b/` and was caught by `gemini-decision-2` (`422`). Fixed with `.replace(/!(?=[a-z])/g, 'i')`.
  - **Free-tier availability limitation (`gemma-4-26b-a4b-it`)**: Google AI Studio free tier returned `503 UNAVAILABLE` on **`27.3%–59.1%`** of Gemma requests across the two runs (`27.4%` completion in the 3-min run due to `503` + `3/8` `invalid_framing`). Transient cooldowns recover via `InferenceDeferred` without burning retries, and unavailable deliveries stay honestly marked `"AI commentary pending"` rather than fabricating commentary. `gemini-decision-2` remained steady (`12/12` live).
