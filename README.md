# 🏏 Krikbuzz Live

A distributed, real-time cricket match centre featuring live ball-by-ball updates, interactive predictions, fan chat, AI-powered commentary, and intelligent match analysis.

Built for the India AI Open — Full Stack Developer track.

🌐 **[Live Application](https://krikbuzz-live-chetan.centralindia.cloudapp.azure.com/)**

## Features

| Feature | Implementation |
|---|---|
| Authentication | JWT authentication, bcrypt password hashing and server-enforced Fan/Admin roles |
| Live Scoreboard | Ball-by-ball scores, wickets, legal overs, run rates and detailed scorecards |
| Real-time Updates | WebSocket broadcasting, sequence-based delivery and automatic reconnect replay |
| Predictions | Next-over run predictions, automatic locking and transactional settlement |
| Leaderboard | Live rankings, prediction accuracy, personal statistics and history |
| Fan Chat | Real-time messaging, AI moderation and distributed rate limiting |
| AI Commentary | Asynchronous, fact-grounded ball-by-ball commentary |
| Ask the Match | Natural-language questions answered using stored match statistics |
| Innings Highlights | AI-assisted selection of three factual highlights |
| Match Simulator | Continuous cricket simulation with rule-aware scoring |
| Progressive Web App | Installable application with offline scorecard access |
| Push Notifications | Web Push wicket notification integration; actual delivery requires device verification |
| Voice Input | Browser speech recognition for Ask the Match; microphone verification remains open |
| Responsive UI | Mobile-first design, keyboard navigation and loading/error states |

## Technology Stack

| Layer | Technologies |
|---|---|
| Frontend | React 19, TypeScript, Vite, Tailwind CSS |
| State Management | Zustand, TanStack Query |
| Backend | Node.js, Express, TypeScript |
| Real-time Communication | WebSocket (`ws`) |
| Database | MongoDB 8 Replica Set |
| Cache & Messaging | Redis, Pub/Sub, BullMQ |
| AI Service | Python, FastAPI, Google Gemini API |
| Infrastructure | Docker Compose, Nginx, Azure Virtual Machine |
| Testing | Vitest, Pytest, Playwright, axe-core |
| CI | GitHub Actions |

## High-Level Design (HLD)

```mermaid
flowchart TD
    U[Web / Mobile PWA] <-->|HTTPS / WSS| N[Nginx Load Balancer]
    N <--> A1[API & WebSocket Instance 1]
    N <--> A2[API & WebSocket Instance 2]

    A1 <--> R[(Redis)]
    A2 <--> R
    A1 <--> M[(MongoDB)]
    A2 <--> M

    S[Match Simulator] --> M
    S --> R

    R <--> W[Background Worker]
    W <--> M

    A1 --> AI[Python AI Service]
    A2 --> AI
    W --> AI

    AI --> G[Google Gemini API]
    AI <--> L[(SQLite Usage Ledger)]
```

### Architectural Decisions

- **MongoDB as the source of truth:** Match state, deliveries, predictions and chat messages are persisted.
- **Horizontal API scaling:** Two independent API and WebSocket instances communicate through Redis Pub/Sub.
- **Transactional outbox:** Match updates are committed before broadcasting, allowing recovery from publishing failures.
- **Asynchronous processing:** Commentary and notifications execute independently of live score delivery.
- **Fault tolerance:** Sequence-based reconciliation recovers missed deliveries during disconnections or Redis interruptions.
- **Private services:** Database, Redis and AI containers are not directly exposed to the public internet.

## Low-Level Design (LLD)

### Core Data Models

| Entity | Responsibility |
|---|---|
| User | Identity, credentials and role |
| Match | Current match state and sequence cursor |
| Ball | Immutable sequenced delivery and publication metadata |
| Prediction | User's next-over prediction and settlement result |
| Settlement | Idempotent over settlement |
| Archive | Completed innings and historical scorecards |
| Chat | Persisted, moderated messages |
| Subscription | User-owned push notification subscriptions |

### Live Delivery Flow

```mermaid
sequenceDiagram
    participant S as Simulator
    participant M as MongoDB
    participant R as Redis
    participant A as WebSocket API
    participant C as Client

    S->>M: Commit delivery and match state
    S->>R: Publish sequence notification
    R->>A: Notify API instances
    A->>M: Retrieve missing deliveries
    A->>C: Broadcast ordered ball events
    Note over C,A: On reconnect, client sends last received sequence
    C->>A: Reconnect with lastSeq
    A->>M: Fetch missed deliveries
    A->>C: Replay before continuing live updates
```

Cricket scoring distinguishes legal deliveries from wides and no-balls, handles free hits, innings completion and successful run chases.

### Prediction and Leaderboard System

- Prediction buckets: **0–5, 6–10 and 11+ runs**.
- One prediction per fan, match cycle, innings and over.
- Predictions lock automatically when the target over begins.
- MongoDB transactions prevent race conditions and duplicate settlements.
- Correct predictions earn 10 points; adjacent buckets earn 3 points.
- Redis-backed leaderboard projections support efficient ranking queries.

### Authentication and Fan Chat

- Passwords are hashed using bcrypt.
- Public registration creates Fan accounts only.
- Administrative permissions are verified on the server.
- Chat enforces a shared limit of five messages per ten seconds.
- Message identifiers prevent duplicate submissions.
- Abusive messages are rejected with HTTP 422; unavailable moderation fails closed.

## AI Architecture

| Function | Model |
|---|---|
| Commentary generation | Gemini 3.1 Flash-Lite |
| Innings highlights | Gemini 3.1 Flash-Lite |
| Chat moderation | Gemini Decision 2 |
| Question intent classification | Gemini Decision 2 |

The AI service is deliberately separated from the scoring engine.

Commentary uses controlled phrasing and authoritative match facts. Ask the Match classifies user intent and retrieves answers from stored match statistics, rather than allowing the model to invent scores.

### AI Reliability and Cost Controls

- Asynchronous commentary micro-batching.
- Strict response validation and grounding.
- Persistent request and token accounting.
- Bounded concurrency and rate limits.
- Durable inference receipts and deduplication.
- No automatic paid-model fallback.
- Fail-closed moderation and bounded recovery attempts.

**Deployment note:** External AI inference is disabled by default to
conserve Gemini Free Tier quotas. The effective configuration and
provider availability of the deployed instance have not been
independently verified. Scoring and real-time delivery do not wait for
external inference. If inference is unavailable, new commentary and
summaries may be unavailable, saved AI output can still be displayed,
new chat submissions fail closed when moderation is unavailable, and
narrow supported match queries can use the deterministic fallback.

## API Overview

| Endpoint | Purpose |
|---|---|
| `/api/auth/*` | Registration and authentication |
| `/api/matches` | Available matches |
| `/api/matches/demo/snapshot` | Current match state |
| `/api/matches/demo/balls` | Sequenced delivery history |
| `/api/matches/demo/predictions` | Predictions |
| `/api/matches/demo/leaderboard` | Rankings |
| `/api/matches/demo/chat` | Fan chat |
| `/api/matches/demo/ask` | Match questions |
| `/api/matches/demo/push` | Push subscriptions |
| `/api/metrics` | Administrative monitoring |
| `/ws?matchId=demo&since=SEQ` | Live updates and reconnection replay |

## Repository Structure

```text
krikbuzz-live/
├── apps/
│   ├── web/            # React frontend and PWA
│   ├── api/            # REST API and WebSocket hub
│   ├── simulator/      # Cricket match simulator
│   ├── worker/         # Commentary, settlements and notifications
│   └── ai-service/     # FastAPI inference and safeguards
├── packages/
│   ├── contracts/      # Shared API schemas
│   ├── cricket-engine/ # Cricket scoring engine
│   ├── database/       # Database models
│   └── shared/         # Shared utilities
├── infrastructure/     # Nginx, Docker and operational scripts
├── tests/              # Unit, integration, E2E and load tests
├── docs/               # Engineering and verification reports
├── .github/workflows/  # Continuous integration
├── .env.example
└── compose.production.yml
```

## Performance & Engineering Verification

Historical local verification demonstrated:

| Check | Result |
|---|---|
| Concurrent WebSocket clients | 50 |
| Maximum steady Nginx WSS latency | 172 ms |
| Maximum continuously connected reconnect latency | 131 ms |
| Missing or duplicate deliveries | 0 |
| Scoring simulation | 25,000 deliveries |
| Redis interruption recovery | Passed |
| Encrypted backup and isolated restore | Passed |
| Responsive layouts | 320–1440 px |
| Automated accessibility scan | 0 violations on tested view |
| Node.js CI checks | Passed on release revision `79abe0e3` |

These measurements were obtained in controlled local environments on earlier revisions,
not from an unrestricted production load test. The GitHub CI workflow runs Node.js
checks. The repository cleanup received static checks only; full regression
verification remains pending. See the dated [test report](docs/TEST_REPORT.md) for
the scope of Python, integration and live-provider verification.

## Local Development

### Prerequisites

- Node.js 22+
- Docker and Docker Compose
- Python and uv
- Git

```bash
git clone https://github.com/cheyan07/krikbuzz-live.git
cd krikbuzz-live

npm ci
node infrastructure/scripts/setup.mjs

docker compose up -d --wait

cd apps/ai-service
uv sync --frozen
cd ../..

npm run build
node infrastructure/scripts/local.mjs --worker --web
```

Open **http://localhost:5173**.

To start the AI service separately:

```bash
cd apps/ai-service
uv run uvicorn main:app --host 127.0.0.1 --port 8100
```

Refer to `.env.example` for configuration. External inference is
disabled by default. API keys and other secrets must remain private.

### Testing

```bash
npm run check
npm run integration
```

Python tests:

```bash
cd apps/ai-service
uv run ruff check .
uv run pytest -q
```

## Deployment & Limitations

The project owner reports deployment on Microsoft Azure (see the live
application link above). The repository's production Compose topology
uses a single host with Nginx for HTTPS termination and load balancing;
the actual running container configuration has not been independently
verified.

- Current infrastructure uses a single VM with multiple API instances.
- External AI availability depends on provider quotas.
- Public-network latency depends on deployment conditions.
- Actual push delivery and voice support depend on browser and device capabilities.

## Documentation

- [Architecture](ARCHITECTURE.md)
- [Deployment Guide](docs/DEPLOYMENT.md)
- [Test Report](docs/TEST_REPORT.md)
- [Engineering Decisions](docs/DECISIONS.md)
- [AI Usage](docs/AI_USAGE.md)
- [Known Limitations](docs/KNOWN_ISSUES.md)

## Author

**Chetan Patil** — Computer Engineering Student

[GitHub](https://github.com/cheyan07)

Developed using an AI-assisted engineering workflow with Google Gemini
and Antigravity.
