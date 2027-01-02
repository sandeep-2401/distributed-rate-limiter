# Distributed Rate Limiting Engine

![Node.js 20](https://img.shields.io/badge/Node.js-20-339933?logo=nodedotjs&logoColor=white) ![Express](https://img.shields.io/badge/Express-4-000000?logo=express&logoColor=white) ![Redis 7](https://img.shields.io/badge/Redis-7-DC382D?logo=redis&logoColor=white) ![PostgreSQL 16](https://img.shields.io/badge/PostgreSQL-16-4169E1?logo=postgresql&logoColor=white) ![Docker Compose](https://img.shields.io/badge/Docker-Compose-2496ED?logo=docker&logoColor=white)

## Project Overview

The Distributed Rate Limiting Engine is a standalone backend service designed to control incoming API traffic, prevent excessive resource consumption, and enforce configurable request quotas across multiple application instances.

Traditional in-memory rate limiters maintain request counters independently on each server, making consistent quota enforcement difficult in horizontally scaled applications. This system addresses that problem by maintaining shared quota state in Redis and using atomic Lua scripts to ensure consistent rate-limit decisions under concurrent requests.

The engine supports five rate-limiting algorithms and configurable limits at global, user, API-key, and endpoint levels. Multiple policies can be evaluated atomically, ensuring that a rejected request does not partially consume other applicable quotas.

Rate-limiting policies are stored in PostgreSQL and can be managed dynamically through REST APIs without restarting the service. In-memory policy caching minimizes database overhead, while configurable failure-handling mechanisms allow the system to gracefully handle Redis and PostgreSQL outages.

The service supports containerized multi-instance deployment using Docker Compose, exposes operational metrics through Prometheus, and includes automated concurrency tests and reproducible performance benchmarks.

## Engineering Highlights

| Verified result | Measurement |
|---|---:|
| Supported rate-limiting algorithms | **5** |
| Redis Lua invocations for three matching policies | **83.3% fewer** (120 → 20 across 20 admitted checks) |
| Matched three-policy median throughput | **24.9% higher** (1,061 → 1,325 requests/s) |
| Matched three-policy p95 latency | **18.9% lower** (41.3 → 33.5 ms) |
| Controlled performance measurements | **78 timed runs across 26 scenarios** |
| Concurrent quota test across two app instances | **100 admitted, 100 rejected, zero over-admission** |
| Automated regression suite | **75 passing tests across 10 suites** |
| Production dependency audit | **Zero reported vulnerabilities** (`npm audit --omit=dev`) |

Throughput and latency are medians from short, single-host runs. See [Performance Benchmarks](#performance-benchmarks) for conditions and variation.

## System Architecture

The distributed rate limiter uses a horizontally scalable architecture in which multiple application instances share a centralized Redis store for consistent rate limit enforcement. PostgreSQL manages persistent rate limiting policies, while each application instance maintains an in-memory policy cache to avoid database queries during request processing.

```mermaid
flowchart TB
    Client["Client Applications"]
    Admin["Admin Client"]

    subgraph App["Application Layer — Node.js / Express"]
        direction LR

        subgraph A["Instance 1"]
            API1["REST API / Middleware"]
            Cache1["Local Policy Cache"]
            Engine1["Rate Limiter Service"]
            API1 --> Engine1
            Cache1 --> Engine1
        end

        subgraph B["Instance 2"]
            API2["REST API / Middleware"]
            Cache2["Local Policy Cache"]
            Engine2["Rate Limiter Service"]
            API2 --> Engine2
            Cache2 --> Engine2
        end
    end

    subgraph Redis["Redis — Shared Quota State"]
        Lua["Atomic Lua Engine"]
        State["Counters, Buckets and Request Logs"]
        Lua <--> State
    end

    DB[("PostgreSQL<br/>Rate Limiting Policies")]

    Client --> API1
    Client --> API2

    Admin -->|Policy CRUD| API1
    Admin -->|Policy CRUD| API2

    Engine1 <-->|Atomic Execution| Lua
    Engine2 <-->|Atomic Execution| Lua

    API1 -->|Policy Management| DB
    API2 -->|Policy Management| DB

    DB -.->|Periodic Refresh| Cache1
    DB -.->|Periodic Refresh| Cache2

    classDef client fill:#334155,stroke:#94a3b8,color:#fff
    classDef app fill:#1e3a5f,stroke:#60a5fa,color:#fff
    classDef redis fill:#7f1d1d,stroke:#f87171,color:#fff
    classDef db fill:#134e4a,stroke:#2dd4bf,color:#fff

    class Client,Admin client
    class API1,API2,Cache1,Cache2,Engine1,Engine2 app
    class Lua,State redis
    class DB db
```

### Architecture Components

| Component | Responsibility |
|-----------|----------------|
| Express API & Middleware | Handles incoming requests, policy management and rate limit responses. |
| Rate Limiter Service | Resolves applicable policies and coordinates atomic rate limit evaluation in Redis. |
| Redis | Maintains shared quota state across application instances and executes atomic Lua scripts. |
| PostgreSQL | Persists configurable rate limiting policies and policy revisions. |
| In-Memory Policy Cache | Stores a local policy snapshot in each instance, eliminating PostgreSQL queries from the request evaluation path. |
| Prometheus | Exposes operational metrics for individual application instances. |
| Docker Compose | Runs multiple application instances alongside shared Redis and PostgreSQL services. |

### Design Highlights

- **Horizontal Scalability:** Multiple application instances enforce rate limits against the same Redis state.
- **Atomic Execution:** A single Lua script evaluates and updates all applicable rate limiting policies without interference from concurrent requests.
- **Dynamic Policy Management:** Policies can be created, updated or deleted through administrative REST APIs without restarting the application.
- **Efficient Request Processing:** Policy evaluation uses an in-memory snapshot, keeping PostgreSQL outside the rate limiting request path.
- **Fault Tolerance:** Configurable fail-open and fail-closed policies control behavior during Redis failures, while PostgreSQL failures preserve the last valid cached policy snapshot.

## Request Lifecycle

Every incoming request is evaluated against its applicable rate limiting policies. When multiple policies match, the request is admitted only if all policies allow it.

```mermaid
flowchart TD
    A["Incoming Request"] --> B["Express API / Middleware"]
    B --> C["Read Local Policy Snapshot"]
    C --> D["Resolve Matching Policies"]
    D --> E{"Any Matching Policies?"}

    E -->|No| F["Allow Request"]

    E -->|Yes| G

    subgraph Redis["Atomic Redis Lua Execution"]
        G["Read Redis TIME and Quota State"]
        G --> H["Evaluate All Applicable Policies"]
        H --> I{"Do All Policies Allow the Request?"}

        I -->|Yes| J["Commit All Quota Updates"]
        I -->|No| K["Reject Without Consuming Quota"]
    end

    J --> F
    K --> L["HTTP 429 — Too Many Requests"]
    F --> M["Admission Successful"]

    classDef success fill:#14532d,stroke:#4ade80,color:#fff
    classDef failure fill:#7f1d1d,stroke:#f87171,color:#fff
    classDef decision fill:#713f12,stroke:#fbbf24,color:#fff
    classDef process fill:#1e3a5f,stroke:#60a5fa,color:#fff

    class A,B,C,D,G,H process
    class E,I decision
    class F,J,M success
    class K,L failure
```

### Request Execution

1. An incoming request reaches the Express API or rate limiting middleware.
2. The service reads its local policy snapshot and resolves matching policies based on the request's identity and scope.
3. All applicable policies are passed to Redis through a single Lua script execution.
4. The script obtains a consistent timestamp using Redis TIME and evaluates each policy without consuming quota.
5. If every policy allows the request, all corresponding quota updates are committed atomically.
6. If any policy rejects the request, no quota is consumed by any of the matched policies, and HTTP 429 is returned.

For the `/check-limit` endpoint, successful admission returns HTTP 200. When operating as middleware, successful admission allows the request to proceed to the protected route.

This evaluation-and-commit approach prevents race conditions and partial quota consumption during concurrent multi-policy requests.

> The diagram represents normal request execution. Redis connection failures follow the configured fail-open or fail-closed policy. Policy updates propagate across application instances through periodic cache refreshes, providing eventual consistency.

## Rate Limiting Algorithms

| Strategy | Decision model | Redis state | Main trade-off |
|---|---|---|---|
| `fixedWindowCounter` | Count within an aligned window | O(1) | Boundary bursts are possible |
| `slidingWindowLog` | Count accepted events in a rolling window | O(N) | Exact rolling quota uses more memory |
| `tokenBucket` | Refill at `limitRequests / windowSeconds` up to capacity | O(1) | Allows bursts; does not queue requests |
| `slidingWindowCounter` | Weight the previous window against the current count | O(1) | Rolling estimate is approximate |
| `leakyBucket` | Drain metered occupancy at `limitRequests / windowSeconds` | O(1) | Immediate decision; no traffic-shaping queue |

All five strategies use Redis TIME within the combined Lua evaluation. Token Bucket and Leaky Bucket accept an optional `burstCapacity`, defaulting to `limitRequests`.

## Atomic Multi-Policy Enforcement

A request may match `global`, `user`, `api_key`, and exact `endpoint` policies. The service validates matched policies and Redis arguments before one Lua call. The script samples Redis TIME once, checks existing state and every quota, and writes updates only when all policies admit the request. A normal rejection by one policy does not consume another matching policy's quota.

Lua execution is atomic on one Redis primary, but Redis does not roll back script writes after a runtime error. The service does not automatically replay an ambiguous mutating check after a connection failure. Policy-specific fail-open and fail-closed settings control the response when Redis is unavailable; any matching fail-closed policy takes precedence.

## Dynamic Policy Management

Authenticated `/policies` routes store changes in PostgreSQL. Each app instance refreshes its in-memory policy snapshot periodically (10 seconds by default). Quota decisions continue using the last valid snapshot during a PostgreSQL outage, so cross-instance propagation is eventually consistent.

Updates increment a policy revision. Redis keys include that revision, giving the changed policy fresh quota state while old keys expire through their TTLs. Explicit seeding inserts missing policies without overwriting edits or reviving deleted IDs.

## Technology Stack

| Layer | Technology |
|---|---|
| API and runtime | JavaScript ES modules, Node.js 20, Express 4 |
| Quota decisions | Redis 7, Lua, ioredis |
| Policy storage | PostgreSQL 16, native `pg` driver |
| Validation, logging, metrics | Zod, Pino, Prometheus client |
| Deployment and verification | Docker Compose, Jest, Testcontainers, Node.js benchmark harness |

## Getting Started

Requires Docker Engine and Docker Compose v2. Create an untracked `.env` with private credentials, then start two app instances:

```sh
umask 077
printf 'POSTGRES_PASSWORD=%s\nADMIN_API_KEY=%s\n' \
  "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" > .env
docker compose --env-file .env up -d --build --scale app=2
docker compose --env-file .env ps
docker compose --env-file .env port --index 1 app 3000
docker compose --env-file .env port --index 2 app 3000
```

The dynamically assigned app ports bind to `127.0.0.1`; Redis and PostgreSQL have no public host ports. Named volumes persist data across container recreation. Compose waits for dependency health checks, and the app waits for its initial policy snapshot before serving checks. Recheck app ports after recreation.

Example YAML policies are not imported automatically. Seed missing policies explicitly if desired:

```sh
docker compose --env-file .env run --rm app node scripts/seedPolicies.js
```

Repeated seeding is idempotent. An empty policy table is valid and permits checks without consuming Redis state. For direct Node execution, run `npm ci`, set the connection and admin variables below, and use `npm start`.

| Environment variable | Purpose |
|---|---|
| `ADMIN_API_KEY` | Required key for `/policies`; send as `X-Admin-Key` |
| `POSTGRES_PASSWORD` | Compose database password, passed to the app as `PGPASSWORD` |
| `PGHOST`, `PGPORT`, `PGUSER`, `PGPASSWORD`, `PGDATABASE` | PostgreSQL connection for direct Node execution |
| `REDIS_HOST`, `REDIS_PORT` | Redis connection overrides |
| `POLICY_REFRESH_MS` | Snapshot refresh interval; default `10000` |
| `PORT` | HTTP listening port; default `3000` |
| `LOG_LEVEL` | Pino level; Compose defaults to `info` |

## API Documentation

Use the port returned by `docker compose port --index 1 app 3000` as `APP_PORT`. Identities supplied to checks are trusted service inputs, not verified end-user authentication.

```sh
curl -i "http://127.0.0.1:${APP_PORT}/health"
curl -i "http://127.0.0.1:${APP_PORT}/metrics"
curl -i "http://127.0.0.1:${APP_PORT}/api/ping" -H 'X-User-Id: example-user'
curl -i "http://127.0.0.1:${APP_PORT}/check-limit" \
  -H 'Content-Type: application/json' \
  --data '{"userId":"example-user","endpoint":"/api/ping","method":"GET"}'
```

`POST /check-limit` returns `allowed`, `remaining`, `limit`, `retryAfterMs`, `retryAfterSec`, and `headers` in JSON. Admission returns HTTP 200; quota rejection returns 429. On Redis failure, fail-closed returns 503 with `fallback: true`, while fail-open returns 200 with `fallback: true`. Responses also include `X-RateLimit-Limit` and `X-RateLimit-Remaining`; rejection includes `Retry-After`. Malformed check input returns 400, and JSON bodies over 100 KB return 413. Endpoint matching uses the full path without its query string.

Admin routes require `X-Admin-Key`:

| Method | Path | Action |
|---|---|---|
| `POST` | `/policies` | Create (201) |
| `GET` | `/policies` | List |
| `GET` | `/policies/:id` | Read |
| `PATCH` | `/policies/:id` | Merge and validate a partial update |
| `DELETE` | `/policies/:id` | Soft delete (204) |

Example policy body:

```json
{
  "id": "user-minute",
  "scope": "user",
  "strategy": "slidingWindowLog",
  "limitRequests": 100,
  "windowSeconds": 60,
  "fallbackPolicy": "FAIL_CLOSED"
}
```

Scopes are `global`, `user`, `api_key`, and `endpoint`; endpoint scope requires an exact `endpoint` path. `enabled` defaults to true. Create and update responses include `revision`. Successful mutations return `X-Policy-Cache-Synced: true|false`; `false` means PostgreSQL saved the change but the immediate local refresh failed. Other instances apply the change after their next completed refresh.

## Performance Benchmarks

The controlled T7 comparison used a **Baseline Implementation** and the **Optimized Implementation**. Both ran sequentially on one Ubuntu host with Node.js 20.20.0 app containers and Redis 7.4.12, equivalent payloads and connections, 32 aggregate asynchronous client workers, 100 rotating identities, a 3-second warmup, and fresh quota state for each measured run. There were three runs per scenario: 78 timed runs across 26 scenarios. Standard runs measured 8 seconds; selected high-variation scenarios were repeated for 16 seconds. Admission limits were high enough that all timed allowed-path requests returned HTTP 200, with no fallback or transport errors.

| Matched workload | Baseline median requests/s | Optimized median requests/s | Throughput change | Baseline / Optimized p95 |
|---|---:|---:|---:|---:|
| Fixed Window, one policy, 16 s | 1,464 | 1,454 | −0.7% | 31.3 / 32.4 ms |
| Sliding Log, one policy, 8 s | 1,453 | 1,430 | −1.6% | 31.6 / 30.8 ms |
| Token Bucket, one policy, 16 s | 1,422 | 1,348 | −5.2% | 31.0 / 34.0 ms |
| Three mixed policies, 16 s | 1,061 | 1,325 | **+24.9%** | **41.3 / 33.5 ms (18.9% lower)** |

After script warmup, 20 admitted checks against three matching policies invoked Redis Lua 120 times for the Baseline Implementation and 20 times for the Optimized Implementation: **83.3% fewer invocations**. A one-versus-two-instance Optimized Implementation comparison measured 1,430 versus 1,477 median requests/s at equal aggregate concurrency. Rejection workloads were measured separately from successful admissions.

The Baseline Implementation's three-policy 16-second throughput varied by 22.3% across runs. These single-host, short-duration results do not isolate Lua atomicity from other implementation differences or predict production capacity. See [benchmark results](docs/benchmark-results.md) for individual runs, memory, rejection-path results, limitations and reproduction commands. Machine-readable results are in [raw JSONL](docs/benchmark-raw-t7.jsonl) and [summary JSON](docs/benchmark-summary-t7.json).

## Testing and Reliability

```sh
npm ci
LOG_LEVEL=fatal npm run test:all -- --silent
npm audit --omit=dev
```

The complete regression suite passed **75 tests across 10 suites**; the production audit reported **zero vulnerabilities**. Containerized integration verified all five algorithms, distributed quota enforcement across two app instances, atomic multi-policy rejection, cache convergence, revision resets, persisted policies and Redis failure modes. In a 200-request concurrency test against a fixed-window quota of 100, the two instances returned exactly 100 admissions and 100 rejections, with zero over-admission. See the [T6 integration report](docs/implementation-t6.md).

## Limitations and Trade-offs

- Atomic decisions apply to one Redis primary. Redis loss or eviction can reset quotas; Lua runtime errors do not roll back earlier writes, and ambiguous requests are not automatically replayed.
- Policy configuration is eventually consistent across app instances. A revision change intentionally resets that policy's quota. PostgreSQL outages leave the last valid snapshot in use until refresh succeeds.
- Fail-open favors availability over strict quota enforcement. Any matching fail-closed policy takes precedence when Redis fails.
- Redis key identities use deterministic hashes, protecting raw API keys and user IDs from direct key-name exposure. Low-entropy identities can still be guessed by someone with key access. Caller-supplied identities must be trusted upstream.
- Sliding Window Log uses one retained event per admitted request in its active window. Fixed Window permits boundary bursts; Sliding Window Counter is approximate. Token Bucket and Leaky Bucket meter requests without queues.
- The supplied Compose setup uses one Redis and one PostgreSQL container. Verification and benchmarks used two app containers on one host. Multi-host behavior, high availability, exactly-once processing and production traffic were not measured.

