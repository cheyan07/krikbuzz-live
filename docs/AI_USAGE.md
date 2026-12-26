# AI-assisted development

Krikbuzz Live was developed with substantial AI coding assistance using Google Gemini and Antigravity. AI assistance supported scaffolding, implementation, debugging, documentation and test creation across the React frontend, Node API and simulator, worker, Python AI service, shared packages and container infrastructure.

## Engineering work

- Designed a sequenced, transaction-backed delivery pipeline with Redis Pub/Sub hints and ordered reconnection replay.
- Used transactional prediction locking and idempotent settlement, a distributed chat rate limiter, and offline scorecard recovery.
- Hardened AI integrations with controlled commentary phrasing, deterministic match answers, strict moderation, per-item receipts, bounded retries and persistent quotas.
- Migrated from the initial Bedrock design to Google Gemini; historical Gemma 4 tests informed the later Flash-Lite selection.

## Verification and disclosure

The project includes unit, contract, integration, browser, load, recovery and mocked inference tests. The [test report](TEST_REPORT.md) records dated measurements, failures and corrections. [Architectural decisions](DECISIONS.md) document the rationale behind the implementation.

Historical mocked coverage and targeted live-provider checks must not be confused with fully verified production inference or public load capacity. The repository disables external inference by default to conserve the project's free-tier quota. The author reported disabling live inference, but the effective deployment settings have not been independently verified. The application and its operational limitations are documented in [deployment](DEPLOYMENT.md).

The author remains responsible for the published code, design decisions and verification claims.
