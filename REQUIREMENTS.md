# Requirements — Distributed Rate Limiting Engine

## 1. Objective and scope

Extend an existing distributed Node.js rate limiter into a straightforward standalone HTTP rate-limit service. Retain the existing middleware/demo endpoint and programmatic check endpoint. Make exactly three substantial changes, test them, and compare the resulting implementation with the original baseline. The target is a working, interview-manageable project in 1–2 days, not a production-ready infrastructure platform.

The original README describes Express, Redis/ioredis, three Lua-based algorithms, Redis TIME, separate dry-run and commit calls, YAML rules, per-rule fallback, Prometheus, Jest/Testcontainers, Docker Compose and Autocannon. The source audit at commit `8586588` confirms these components but identifies correctness defects; runtime verification is pending. Existing code is reused only as permitted by its license or the author's permission.

## 2. Frozen technology stack

JavaScript, Node.js, Express, Redis 7, ioredis, Lua, PostgreSQL, pg, Docker Compose, Prometheus/prom-client, existing Pino and Zod, Jest, Testcontainers, Autocannon.

No TypeScript migration, Prisma, GCRA, Redis Pub/Sub, Grafana, new logging frameworks, GitHub Actions, Swagger, React UI, complex authentication, separate microservices or Redis Cluster. NGINX is optional only if helpful for an actual deployment demonstration.

## 3. FR-01 — Five rate-limiting algorithms

Keep the three existing algorithms and add two. Follow current strategy naming and interface patterns.

| Strategy | Meaning | State per quota key |
|---|---|---|
| fixedWindowCounter | Exact quota within aligned fixed windows; boundary bursts are expected | O(1) |
| slidingWindowLog | Exact rolling-window quota, counting accepted requests | O(N), where N is retained accepted requests |
| tokenBucket | Refill at limitRequests/windowSeconds with bounded burst capacity | O(1) |
| slidingWindowCounter | Weighted estimate of current and previous aligned windows | O(1) |
| leakyBucket | Meter incoming requests against a continuously draining bucket; return allow/deny, do not queue or delay requests | O(1) |

Sliding Window Counter: estimated usage = current count + previous count * (1 - elapsed/window). Admit a unit-cost request only if adding one stays within the configured limit. It is approximate, not an exact rolling quota.

Leaky Bucket: reduce occupancy by elapsed time * leak rate (floor at zero), then admit only if occupancy + 1 fits within the capacity. Default capacity to limitRequests as with Token Bucket; document the configuration. It is a meter, not a traffic-shaping queue; behaviour can overlap with Token Bucket.

Acceptance:
- All five strategies support the existing configuration/resolution mechanism and are exercised via the public API.
- Each observes Redis TIME, produces sensible remaining-quota/retry-after metadata and expires inactive state without accidentally granting extra quota.
- Tests cover fresh state, exhaustion, replenishment/window rollover, rejection, and timing/rounding boundaries. Sliding Window Counter tests verify its estimate, not exact sliding-log semantics.
- Sliding Window Log must not overwrite requests that arrive in the same millisecond; ensure unique members.

## 4. FR-02 — Atomic multi-policy enforcement

A single request may match global, user, API-key and endpoint policies. Resolve matches in JavaScript as before; do not add scopes.

Replace the two-phase multi-invocation orchestration with ONE combined Lua invocation per normal check (after warm script loading). Steps:
1. Read Redis TIME once.
2. Read and evaluate each applicable policy without changing quota state.
3. If ANY policy rejects, return rejection; no applicable quota is consumed.
4. Otherwise, commit all calculated updates and return the combined decision and metadata.

For sliding logs, count only entries inside the active window during evaluation; defer cleanup and insertion until successful commitment (or let expiry handle idle keys). Validate policy arguments and expected Redis key types before any writes. Reuse algorithm logic wherever practical. Keep the script bounded by a reasonable number of configured rules and avoid unbounded scans.

This removes the gap between dry-run and commit on one Redis primary. It is not a distributed transaction across Redis servers, nor a guarantee of rollback if a script fails after writing. Document this limitation; do not claim exactly-once behaviour.

Acceptance:
- Existing one-policy behaviour remains correct.
- Multiple mixed algorithms can be evaluated in one check.
- When one rule denies, no other rule loses quota.
- Concurrent checks through two instances sharing Redis respect a fixed-window or exact sliding-log limit and do not partially consume quotas on ordinary quota rejection.
- Verify one successful Redis script invocation on the warmed normal path; script-loading fallback may require extra calls.
- Preserve response metadata and existing Redis failure modes. When a Redis error prevents a reliable decision, fail-closed takes precedence if any applicable rule requires it; distinguish dependency failure (503) from normal quota rejection (429). Fail-open allows with a recorded fallback; it is not guaranteed strict enforcement.
- Do not retry an ambiguous state-mutating check automatically. A Redis timeout might occur after data changed.

## 5. FR-03 — Dynamic policy management

Use PostgreSQL with pg as the persistent configuration source. Retain the existing YAML as an optional one-time seed/reference and keep non-policy runtime configuration intact. Do not silently overwrite policies on restart.

One table is sufficient: policies.

| Field | Requirement |
|---|---|
| id | Unique stable string identifier |
| scope | global / user / api_key / endpoint |
| strategy | One of the five supported strategies |
| limit_requests | Positive integer |
| window_seconds | Positive integer |
| burst_capacity | Positive integer if applicable; optional otherwise |
| endpoint | Exact path, required for endpoint scope |
| fallback_policy | Optional FAIL_OPEN / FAIL_CLOSED; otherwise existing global default |
| enabled | Boolean, default true |
| revision | Integer incremented on update to prevent incompatible old state reuse |

Use a small SQL schema/init migration with constraints and parameterized queries. Adapt column mappings to existing JavaScript rule fields (limitRequests, windowSeconds, burstCapacity, fallbackPolicy). Keep IDs stable. A normal policy update starts a fresh quota by incrementing its revision; include revision in new Redis state keys, with old keys expiring normally. This intentionally resets quota on configuration changes and prevents different algorithm state types from colliding. Do not claim instantaneous quota consistency during a policy transition.

Admin API (new, simple; protect with an environment-configured admin key):

| Method | Path | Result |
|---|---|---|
| POST | /policies | Create (201) |
| GET | /policies | List (200) |
| GET | /policies/:id | Read (200) |
| PATCH | /policies/:id | Update (200) |
| DELETE | /policies/:id | Delete (204) |

Return 400 on invalid policy, 401 on missing/invalid admin credential, 404 for unknown ID, 409 for duplicate ID, and an explicit server/dependency error if persistence fails. An update must validate the merged policy, not just the changed fields. Disable/delete removes a rule from future cache snapshots; avoid reusing a deleted ID with incompatible lingering state (use fresh unique IDs or another unique generation). Retain the existing POST /check-limit and GET /api/ping contracts. Treat the check endpoint as an internal trusted-service/demo API, not a public user-authentication boundary.

Policy cache:
- Load a validated rule snapshot during startup; do not accept checks before a valid initial snapshot exists.
- Refresh the local snapshot every 10 seconds (configurable); refresh the updating instance promptly after successful CRUD.
- Replace the snapshot atomically only after a complete successful read. Serialize or coalesce refreshes to avoid out-of-order results; queue a refresh after a concurrent update if necessary.
- If PostgreSQL fails after startup, keep the last valid snapshot and expose the failure; CRUD that cannot persist a change must fail explicitly.
- No Pub/Sub, distributed invalidation protocol or per-request SQL lookups. Updates are eventually consistent; a healthy second instance sees changes after its next completed refresh, usually within a refresh interval plus query latency. A stale policy during an outage is a documented MVP limitation.

Acceptance:
- Create, edit, disable and delete policies without service restart.
- Data survives application restart; existing YAML rules can be loaded as a non-overwriting initial seed.
- Two instances using the same PostgreSQL/Redis converge after refresh; test with a shorter interval if needed.
- No SQL query occurs on the normal evaluation path.
- Invalid configurations, duplicate IDs, unknown IDs and unauthorized admin requests are handled.
- Updating algorithm or window must not reuse incompatible Redis state.

## 6. Existing capabilities to preserve

- Standalone POST /check-limit, middleware demo route, GET /health, GET /metrics.
- Existing scope matching rules, status/remaining/retry-after metadata where compatible, fallback configuration and Prometheus counters/histograms.
- Docker Compose startup; add PostgreSQL and ensure init/readiness are correct.
- Two independent Express instances must be runnable against shared Redis/PostgreSQL; separate ports are sufficient.
- No extra observability system. Minimal existing logging plus explicit config/Redis errors is enough.

## 7. Validation and benchmarking

Correctness is required; throughput targets are exploratory, not promised. Use real Redis for Lua/concurrency checks and the existing Jest/Testcontainers setup. Extend Autocannon rather than changing tools.

Mandatory experiments:
1. Original two-phase vs combined Lua, same existing algorithm(s), rule count, identities, limits and request mix: report allowed-path Redis invocations, RPS and p50/p95/p99.
2. Exact-policy concurrency across two instances and multi-policy rejection: report permitted/rejected/error counts, observed overshoot, and partial quota consumption.
3. Five-strategy comparison: same stated workload and comparable parameters, report throughput, latency and Redis memory for a controlled number of active keys; explain differing algorithm semantics.

Optional only after the three changes pass: compare single vs two application instances or quantify cache query reduction.

Use isolated test namespaces, not shared production databases. Document hardware, baseline/final commit, Node/Redis versions, concurrency, payload, policy configuration, warmup, run length and repetitions. Use identical conditions for before/after; use fresh state and avoid crossing fixed windows during correctness runs. Do not compare error-only or rejection-only throughput against allow-path throughput. Record expected 429 separately from unexpected errors and report actual measurements, even when worse than the baseline.

## 8. Required regression fixes from source audit

These are correctness work within the three contributions, not new product features. Verify findings against the checkout and add focused regression tests.

| Finding | Required acceptance |
|---|---|
| Commit results ignored; partial commits | Combined script is authoritative; with one remaining slot and two concurrent requests exactly one is admitted. A later rejecting rule consumes no other quota. |
| Token Bucket refill uses burst capacity | Refill at limitRequests/windowSeconds, independently of capacity; test 20/s with capacity 30. |
| Sliding log dry-run mutates state | Evaluation uses active-window count without deleting entries; cleanup on successful commit. |
| First-rule-only fallback | Any applicable fail-closed policy wins on Redis failure; retry metadata agrees between body and headers. Preserve documented 503 dependency-error contract. |
| Mounted middleware path mismatch | Resolve full path without query string; test `/api/payments` through middleware and direct check. |
| Key normalization collisions and raw API keys | Encode identity unambiguously; hash API keys; distinguish `a:b` and `a_b`; enforce unique policy IDs and revision-specific state. |
| Raw API key in debug logs | Redact sensitive fields; validate direct-check input using existing Zod. |
| Metrics count rules asymmetrically | Record one final admission/rejection per request, distinguish fallback and infrastructure errors; document any retained per-rule counters separately. |
| Fixed Compose host port prevents replicas | Provide two independently reachable app instances sharing Redis and PostgreSQL; no load balancer required. |
| Startup readiness | Verify initial Redis connection and policy snapshot before accepting checks; report dependency failure clearly. |
| Benchmark false positives and state reuse | Fresh isolated state per phase/run, actual server quota matches threshold, assert exact expected admission count for stable exact-policy workload, separate errors from 429, nonzero exit on correctness failure. |

Keep fixed-window expiry aligned at millisecond precision; test boundary behavior. Do not add idempotency infrastructure, Redis HA, or identity-provider integration. Document trusted caller assumptions and single-primary limitations.

## 9. Definition of done

All three improvements implemented; existing behaviour retained or intentionally documented; tests pass; reproducible Docker run; before/after benchmark results with raw evidence; concise README explaining architecture, contributions, trade-offs and limitations. The owner can explain each change without relying on the agent. No additional features are needed.
