# Deployment and recovery

## Google Gemini Free Tier safeguards (active)

- Approved models and exact endpoints are hardcoded and strictly allowlisted: `gemma-4-26b-a4b-it` (`https://generativelanguage.googleapis.com/v1beta/models/gemma-4-26b-a4b-it:generateContent`) and `gemini-decision-2` (`https://generativelanguage.googleapis.com/v1beta/decisions`). No fallback models, dynamic URLs, redirects, or proxy env hijacking (`follow_redirects=False`, `trust_env=False`, `HTTPTransport(retries=0)`).
- Expose `GEMINI_API_KEY` **exclusively** to the private Python `ai` service (`compose.production.yml` and local `apps/ai-service` env). Never pass it to `web`, `api1`, `api2`, `simulator`, `worker`, `edge`, Git, logs, or `/health` responses.
- Keep `AI_ENABLED=0`, `AI_MAX_REQUESTS=0`, and `AI_MAX_TOKENS=0` by default. No billing activation, credit purchases, paid plan upgrades, auto-reload, or paid models.
- Persistent SQLite quota ledger (`/data/usage.sqlite3` on `ai-ledger`) enforces conservative internal limits below provider quotas, counting **all** attempts and resetting daily in `America/Los_Angeles` (DST-aware `ZoneInfo`):
  - `gemma-4-26b-a4b-it`: internal **24 RPM / 12,000 Input TPM / 12,000 RPD** (provider: 30 / 16,000 / 14,400).
  - `gemini-decision-2`: internal **160 RPM / 40,000 Input TPM / 8,000 RPD** (provider: 200 / 50,000 / 10,000).
  - Env overrides may only lower these values, never raise them above internal ceilings.
- Legacy `infrastructure/iam/nova-micro.json` is retained solely as a deprecated historical artifact from the pre-migration Bedrock design. Do not attach or execute AWS commands.

## Manual capped live smoke test (do NOT run without authorization)

`apps/ai-service/smoke_test.py` defaults to `--dry-run` (13 synthetic checks, 0 network calls). Executing it against live Google endpoints requires **both** `--confirm-live-smoke` and `ALLOW_LIVE_GEMINI_SMOKE=1` plus a privately injected `GEMINI_API_KEY`. It enforces a hard 20-attempt cap via a dedicated SQLite smoke ledger, makes zero automatic retries, uses synthetic inputs only, and aborts immediately on the first provider error.

```powershell
# Safe dry-run (no network calls):
cd apps/ai-service
uv run --offline --no-sync python smoke_test.py
```

## AWS Free Account Plan safeguards (historical / preserved)

The account has $100 in credits. Treat the credits as unavailable without explicit authorization. Never upgrade, join AWS Organizations, subscribe to Marketplace, create paid resources, deploy infrastructure or run AWS administrative commands. Never use root or administrator credentials. No real Bedrock requests without explicit user authorization. Keep secrets out of source, test output, logs, Git history and documentation.

## Current boundary

Production is BLOCKED. No cloud rollout or live inference has been authorized. The Compose file is a local review artifact. Local verification does not establish live model acceptance, quota availability, or uptime through 31 January 2027.

## Inference and quota controls

- One AI deployment shares one persistent SQLite file at `/data/usage.sqlite3` on `ai-ledger`. Keep this volume across restarts. Incompatible legacy Bedrock ledgers fail closed (`legacy_ledger`) rather than wiping history.
- Before each call, a `BEGIN IMMEDIATE` transaction reserves the request, estimated input tokens (UTF-8 bytes + 512 headroom for Gemma; + 256 for Decision 2), output cap (`AI_MAX_OUTPUT`, default `512`, max `1024`; `0` for Decision 2), and per-item operation receipt key(s). On success, actual Gemma `usageMetadata` counts (`promptTokenCount`, `candidatesTokenCount`, `thoughtsTokenCount`) or Decision 2 snake_case `usage` counts (`total_input_tokens`, `total_output_tokens`, `total_tokens`) replace the reservation. Timeouts/5xx retain the estimate and keep editorial receipts fenced as `unresolved`.
- Escalating per-model cooldowns (60 / 120 / 300 s; honors integer `Retry-After` clamped 60–900 s) prevent retry storms. HTTP `401`/`403` sets a 300 s **global** cooldown across both models and emits `X-AI-Blocked: 1`.
- Asynchronous micro-batching (`AI_BATCH_SIZE=4`, `AI_BATCH_TIMEOUT_MS=8500`) keeps 24 balls/min at ~6 Gemma RPM and ~8,640 RPD (+ ~288 summaries ≈ 8,928 RPD), well inside the 12,000 internal RPD ceiling.
- The internal AI `/health` response reports per-model RPM/TPM/RPD usage, PT day, `api_key_configured` (boolean only), cooldown state, and totals without probing Google or exposing `GEMINI_API_KEY`.
- The Node HTTP deadline remains 9,000 ms (connect 1 s, read 5 s single / 5.5 s batch, admission 0.25 s, ledger waits 0.7 s). MongoDB limits editorial work to three claims with 60 s and 120 s backoff.

## AI admission and recovery

Keep one AI replica and one Uvicorn worker. AI_CONCURRENCY has a hard maximum of four. AI_INTERACTIVE_CONCURRENCY defaults to the global limit. AI_BACKGROUND_CONCURRENCY defaults to at most two and always leaves an interactive slot. A background cap of zero pauses editorial scheduling. Never scale the process count to bypass these limits. Clients use a nine-second HTTP deadline. Each accepted editorial call has a stable Idempotency-Key. Coordinate the worker and service changes so their protocols match.

The AI ledger stores validated editorial receipts, including the operation key derived from the original row ID and delivery facts. Losing this volume also loses protection against duplicate inference. Monitor the authenticated /api/metrics fields exhaustedCommentary and exhaustedSummaries with pendingCommentary and pendingSummaries. A blocked budget, unresolved operation or disabled provider can flag an item immediately. Keep the unavailable state visible. Never bulk reset attempts.

After verifying a single exhausted delivery, the local operator command `node dist/apps/worker/recover.js <seq>` checks for an existing receipt only. It reads the private /receipt endpoint, validates the line again and conditionally repairs Mongo without reopening the job, changing its attempts or invoking a provider. The next durable browser refresh picks up the repair. Missing, ambiguous or invalid results leave the item unavailable and return a nonzero exit. Older jobs created without receipts cannot be regenerated under this procedure.

## Local checks and topology

Use `docker compose -f compose.production.yml config -q` for validation without printing interpolated settings. Production expects ORIGIN, a random server-side JWT_SECRET of at least 48 characters and read-only TLS files fullchain.pem and privkey.pem in TLS_DIR. The public and private VAPID values must be configured as a pair with the contact or left unset. For local seeding only, inject ADMIN_EMAIL and ADMIN_PASSWORD through a private process environment, run `npm run seed` and clear the variables. Never place values inline in commands, images or shell history.

The only published production ports are 80 and 443 on edge. One trusted Nginx hop overwrites forwarded IPs and proxies upgrades to two API instances. Keep direct API access private. Adding another proxy requires reviewing Express trust and the IP limiter. Nginx uses Docker DNS with a five-second validity interval. Test with `node tests/load/proxy.mjs` on a host with Docker, OpenSSL and the cached Nginx image. It checks a local self-signed TLS endpoint and synthetic upstream replacement. A separate local stack probe uses the actual server and edge images. With the public base images already cached, build locally using `docker compose -f compose.production.yml build api1 edge ai`, then run `node tests/load/stack.mjs`. The probe requires Compose supporting !override, Docker, OpenSSL and local mongo:8.0 and redis:7.4.8-alpine images. It uses a unique temporary project, loopback TLS and isolated volumes and tears those down on completion. Neither test certifies public WSS.

MongoDB and Redis attach only to the internal storage network, with no host ports. The simulator receives neither JWT nor VAPID secrets. Only the APIs receive JWT signing material. Only the worker receives VAPID_PRIVATE. The AI service cannot address the storage network. The AI service and worker have separate egress networks. The storage services rely on network isolation, with no application authentication. Treat Docker daemon access and every storage-network process as privileged. Use host access controls and review database authentication, encrypted volumes, egress and monitoring before any real deployment.

## Backup and isolated verification

- Run `node infrastructure/scripts/backup.mjs drill` with the local mongo:8.0 image. The drill creates a temporary disconnected replica set with synthetic rows, encrypts an archive, verifies it, restores into a second disconnected container and removes the test resources. No existing database is restored or dropped.
- For a future authorized operator only, the backup interface is `node infrastructure/scripts/backup.mjs backup <external-timestamped-path.archive.enc>`. Provide BACKUP_KEY_HEX through a private secret manager as 32 random bytes encoded in hex. Keep its recovery copy separately. Use a new restricted path outside the repository. The script refuses other application databases on the dedicated production replica set. Full mongodump with --oplog and --gzip is streamed into authenticated AES-256-GCM encryption. Avoid collection renames, DDL, schema migrations and oplog rollover during backup. See [MongoDB dump consistency](https://www.mongodb.com/docs/database-tools/mongodump/).
- Both backup and `verify <external-path.archive.enc>` authenticate before piping through mongorestore --oplogReplay --stopOnError to a newly created, network-disabled, unexposed target. Check contiguous seq, Match head and total, completed over settlement keys and runs, and completed innings archives. A failed check invalidates the backup. This drill covers MongoDB only. Preserve the AI ledger separately via SQLite online backup with restricted encrypted retention. Rebuild disposable Redis state from MongoDB under a new namespace.
- Proposed operational policy, currently NOT_STARTED. Schedule nightly encrypted snapshots, retain seven daily and four weekly successful copies off-host, test a restore weekly, alert on failed or missing copies, and never remove the last verified recovery point. No scheduler, external copy or deletion policy was activated. For actual recovery isolate writers, restore to a fresh private replica set, verify totals, picks and archives, preserve old volumes, then switch clients only after explicit approval. Rotate the Redis namespace and reconcile the AI ledger before starting workers.

## Remaining release checks

Confirm authorized no-cost hosting terms, build and run on actual ARM64, verify public origin, certificate renewal, incognito access, failover, backlog, disk headroom, monitoring, real browser push and speech, privileged seed handling, sustained two-instance delivery and a public 50-client replay test. Keep live inference gated separately. No publication or submission is implied.
