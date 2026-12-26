# Verification Report

Windows x64, Node 22.16, Docker Desktop Linux engine, MongoDB 8.0 replica set, Redis 7.4.8, Python 3.13 (`uv`), and headless Edge. These measurements describe historical local revisions and are not new tests of the current Azure deployment or Flash-Lite model. Defaults remain `AI_ENABLED=0`, `AI_MAX_REQUESTS=0`, `AI_MAX_TOKENS=0`.

## Summary of Key Measured Results

- **Mocked regression suite (historical post-fix, 22–23 Dec 2026)**: `ruff` clean, **87/87** Pytest (1 Starlette warning), Prettier/ESLint/`tsc` clean, **41/41** Node unit/contract tests (6 files), `npm run build` clean, **16/16** MongoDB/Redis integration tests (7 files), `tests/e2e/ai-interop.mjs` pass, `api1` and `ai` Docker images rebuilt.
- **Live `gemini-decision-2` (3-min targeted run, 23 Dec 2026)**: **`12/12` passed** (`0` failures, `388–661 ms`, **`507 ms` mean**, **`0` output tokens**). M5 passed (`200` clean, `422` English/Hinglish/prompt-injection, `429` on 6th msg in 10 s); M6 passed `5/5` exact MongoDB matches even while Gemma was cooling down.
- **Post-fix batch & cooldown resilience (live verified)**: **`0` `missing_seq`** rejections across `8/8` HTTP `200` Gemma batches (`1..k` batch IDs) and **`0` cooldown-exhaustion errors** across `17` `InferenceDeferred` deferrals (`0` exhausted; `45/73` deliveries remained at `attempts: 0`).
- **Realtime WebSocket (non-blocking 10-client live run)**: `73/73` contiguous deliveries, `0` missing/dup/unordered/bad clients, **`144 ms` continuous WebSocket max latency** (`p50: 47 ms`, `p95: 109 ms`), server fanout `api1` max **`124 ms`** / `api2` max **`142 ms`**.
- **15-min sustained live run (22 Dec 2026, pre-fix)**: `360/360` contiguous balls, `18,000/18,000` WS frames, `0` errors, `api1`/`api2` fanout `≤ 177 ms` / `169 ms` (`0` > 1 s), M1/M4/G1 pass, `587.2 MB` peak RAM across 8 containers, `15/15` accepted commentary lines 100% grounded, **`SECRET_SCAN_LEAKED=False`**. (Client-side raw max `3,763 ms` was caused by synchronous `spawnSync('docker', ...)` polling on the WS event loop, confirmed removed in the `144 ms` 3-min run.)
- **`gemma-4-26b-a4b-it` free-tier reliability (`NO-GO` for unattended commentary/summaries)**: HTTP `503 UNAVAILABLE` spike rate was **`27.3%–59.1%`** (`3/11` in the 3-min run; `13/22` in the 15-min run). Commentary completion in the 3-min run was `27.4%` (`20/73`, with `3/8` HTTP `200` batches failing `invalid_framing`). Actual Gemma 4-ball batch usage averaged `243.6` in / `95.4` out / `0` thought tokens (~`2.7–3.2 s` HTTP `200` latency).
- **Key engineering catches**:
  - `usageMetadata` vs `usage`: `DecisionAdapter` fixed to parse Decisions API snake_case `usage` instead of `generateContent`'s camelCase `usageMetadata`.
  - `1..k` batch IDs: eliminated `missing_seq` (`5/9` pre-fix → `0/8` post-fix).
  - `InferenceDeferred` cooldown deferral: eliminated cooldown-burned Mongo retries (`346/361` exhausted pre-fix → `0/73` post-fix).
  - `apps/api/social.ts` `!` → `i` normalization catch (historical observation, subsequently fixed in source): `"idiot!"` normalized to `"idioti"`, bypassing `/\bidiot\b/` and falling through to `gemini-decision-2` (still rejected with HTTP `422`).

---

## Automated & Local Infrastructure Verification

| Check | Result | Notes |
|---|---|---|
| `uv lock --offline` (`apps/ai-service`) | Exit 0 | `boto3`/AWS deps removed; `httpx 0.29.0`, `tzdata 2026.6` locked offline. |
| `uv run --offline --no-sync ruff check .` | Exit 0 | Clean. |
| `uv run --offline --no-sync pytest -q` | Exit 0 (**87 passed**, 1 Starlette warning) | Adapters, `retries=0`, redirects/429/auth cooldown, PT reset & DST, rolling RPM/TPM, `usage` schema, 4-field semantic commentary + `1..k` batch positions, `503 UNAVAILABLE` receipt release vs ambiguous fencing, `X-AI-Deferred: 1`/`Retry-After`, smoke cap `20`. |
| `npm run check` (Prettier / ESLint / `tsc` / unit / build) | Exit 0 (**6 files, 41 passed**) | Engine (incl. 25,000-delivery seed 53), schemas, scoring, recovery, grounding slot tables. |
| `npm run integration` | Exit 0 (**7 files, 16 passed**) | Auth, roles, 2-instance replay, rollback, shared 5/10s chat limit, predictions, 66 ranks, archives, push mocks, worker micro-batching & `InferenceDeferred` rollback. |
| `node tests/e2e/ai-interop.mjs` | Exit 0 | Real compiled worker ↔ FastAPI (mock Gemini), `1..k` batch mapping, single replay, receipt recovery, budget cutoff. |
| `node tests/e2e/launcher.mjs` | Exit 0 | Combined launcher (2 APIs, simulator, worker, Vite), mounted contracts, outage handling. |
| `EDGE=1 node tests/e2e/run.mjs` | Exit 0 | 0 overflow at 1440/1024/768/390/375/320 px, `axe []`, UUID chat retry, offline reload & first Stats, 36-row history, lazy chunk recovery. |
| `docker compose -f compose.production.yml build api1 edge ai` | Exit 0 | `api1` and `ai` rebuilt after fixes; offline `--network none` AI import verified. |
| `node tests/load/stack.mjs` | Exit 0 | 8-service loopback TLS stack; `GEMINI_API_KEY` only on `services.ai`, zero `AWS_`/`BEDROCK_`. |
| `node tests/load/bench.mjs` | Exit 0 | 8.1 s Redis outage + API/sim restart (`identical: true`, `ordered: true`). |
| `node tests/load/negative.mjs` | Exit 0 (child exit 1) | Delayed peer (`1,307 ms`) properly fails `< 1,000 ms` threshold. |
| `node tests/load/proxy.mjs` | Exit 0 | Nginx TLS, IP overwrite, WS 101, 404, upstream IP swap. |
| `node infrastructure/scripts/backup.mjs drill` | Exit 0 | Encrypted full oplog archive + isolated disposable restore. |

---

## 50-Client Mocked WebSocket Benchmarks (22 Dec 2026)

All runs had **0** errors, bad clients, missing, duplicate, or out-of-order frames. Times in ms.

| Local path | Frames | Continuous | p50 | p95 | p99 | Continuous max | All max | Max interval | Mean bytes |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| Direct + micro-batch worker (steady) | 1,200 | 1,200 | 79 | 148 | 150 | 152 | 152 | 2,768 | 292 |
| Direct + micro-batch worker (reconnect) | 600 | 540 | 78 | 135 | 5,280 | 136 | 7,813 | 2,531 | 292 |
| Nginx WSS Compose stack (steady) | 1,200 | 1,200 | 64 | 134 | 150 | 172 | 172 | 2,582 | 291 |
| Nginx WSS Compose stack (reconnect) | 600 | 540 | 76 | 127 | 5,184 | 131 | 7,690 | 2,507 | 293 |
| Direct `bench.mjs` (steady) | 1,200 | 1,200 | 80 | 154 | 232 | 237 | 237 | 2,862 | 290 |
| Direct `bench.mjs` (reconnect) | 600 | 540 | 89 | 159 | 5,240 | 161 | 7,784 | 2,542 | 291 |

---

## Isolated Live Real-AI Runs (22–23 Dec 2026)

| Metric | 15-min run (pre-fix, 22 Dec) | 3-min run (post-fix, 23 Dec) |
|---|---:|---:|
| Active simulation + drain | 900 s + 191 s | 180 s + 93 s |
| Provider requests / cap | `22 / 150` (Gemma only) | `23 / 40` (11 Gemma, 12 Decision 2) |
| Accounted token units / cap | `25,542 / 300,000` | `11,986 / 80,000` |
| Gemma `503 UNAVAILABLE` rate | **59.1%** (`13 / 22`) | **27.3%** (`3 / 11`) |
| `missing_seq` rejections | `5 / 9` HTTP `200` batches | **`0 / 8`** HTTP `200` batches |
| Cooldown-exhausted deliveries | `346 / 361` (pre-fix bug) | **`0 / 73`** (`17` `InferenceDeferred`) |
| Commentary completion & grounding | `15 / 361` (`4.16%`), 15/15 grounded | `20 / 73` (`27.4%`), 20/20 grounded |
| `gemini-decision-2` live pass rate | Skipped (harness guard) | **`12 / 12` (100%, `507 ms` mean, `0` out tok)** |
| Evaluator WS frames / errors | `18,000 / 18,000` (`0` errors) | `730 / 730` (`0` errors) |
| Continuous WS max (client / server) | `3,763 ms`* / `177 ms` | **`144 ms`** / `142 ms` |
| Secret scan (`GEMINI_API_KEY`) | `False` (0 leaks) | `False` (0 leaks) |

\* Client-side spike in the 15-min run was caused by synchronous `spawnSync('docker', ...)` polling in the test harness thread.

Raw logs, SQLite ledgers, and screenshots remain Git-ignored under `.local/`. The project owner reports deployment on Azure; the running service topology and AI configuration have not been independently verified by this repository review. Public-network load/replay, native ARM64 runtime, actual VAPID push delivery and live microphone speech recognition were not established by these historical tests.

The GitHub Actions run for release revision `79abe0e3` passed `npm run check` (Node formatting, lint, types, unit/contract tests and build). It did not rerun the Python suite, integration suite or live-provider tests. See [CI run](https://github.com/cheyan07/krikbuzz-live/actions/runs/51930274839). New verification should be recorded with its exact revision, date and scope.

## Repository cleanup verification — 26 December 2026

Base revision: `79abe0e3`. The operator reports applying the initial 15-file cleanup patch in an isolated clean checkout, without committing or pushing. These are the reported static checks of that working copy, not a new run of the historical regression suites.

| Check | Reported result |
|---|---|
| Initial patch application | Passed |
| `git diff --check` | Passed |
| Python `py_compile` on changed Python files | Passed |
| `node --check` on changed `.mjs` files | Passed |
| `npm run check` | Not run |
| MongoDB/Redis integration suite | Not run |
| Ruff and Pytest | Not run |
| Docker stack verification | Not run |
| Effective deployed AI configuration | Not independently verified |

Dependencies were absent and Docker was stopped. The operator reported no live inference, billing changes or deployments. Formatting, lint, TypeScript, integration and mocked provider regression verification of the cleanup remain pending. The supplemental documentation patch clarifies these boundaries; it does not replace or alter any historical measurement.
