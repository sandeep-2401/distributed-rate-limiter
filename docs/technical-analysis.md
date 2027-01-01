# Distributed rate limiter: technical analysis

Reviewed at commit `8586588`. This is a source review of the application, Redis scripts, configuration, deployment, tests, benchmark, and documentation. Tests and benchmarks were not run. Findings marked **confirmed** follow directly from the implementation. Findings marked **conditional** depend on runtime conditions or deployment choices.

## 1. Architecture and repository layout

The HTTP process starts in [`src/server.js`](../src/server.js#L4-L10). [`createApp`](../src/app.js#L20-L62) loads configuration, creates the Redis client, and wires a [`RuleResolver`](../src/core/ruleResolver.js#L1-L27) and [`RateLimiterService`](../src/core/rateLimiterService.js#L6-L12) into Express. The service selects an algorithm adapter from the registry in [`src/app.js`](../src/app.js#L14-L18). Each adapter calls a custom ioredis command backed by a Lua script loaded in [`src/redis/client.js`](../src/redis/client.js#L10-L45).

| Path | Responsibility |
| --- | --- |
| `src/app.js`, `src/server.js` | Express setup and process lifecycle |
| `src/middleware/`, `src/routes/` | Protected API middleware and explicit decision endpoint |
| `src/core/` | Rule matching, evaluation, fallback, response headers |
| `src/algorithms/` | JavaScript adapters for the three algorithms |
| `src/lua/` | Redis-side state transitions |
| `src/redis/` | Client registration and key construction |
| `src/config/`, `config.yml` | Policy loading and validation |
| `src/metrics/`, `src/utils/` | Prometheus metrics and Pino logging |
| `test/`, `scripts/bench.js` | Automated checks and HTTP load benchmark |
| `Dockerfile`, `docker-compose.yml` | Container build and local deployment |

The HTTP surface contains `GET /health`, `GET /metrics`, `POST /check-limit`, and a protected `GET /api/ping`; see [`src/app.js`](../src/app.js#L35-L55) and [`src/routes/checkLimit.js`](../src/routes/checkLimit.js#L7-L30). Payment and catalog policies exist in configuration, but corresponding business routes are absent.

## 2. Stack and dependencies

[`package.json`](../package.json#L1-L34) declares Node.js 18 or later with ECMAScript modules. The container uses Node.js 20 Alpine in [`Dockerfile`](../Dockerfile#L1). Runtime dependencies are Express 4, ioredis 5, js-yaml 4, Zod 3, Pino 8, pino-pretty 10, and prom-client 15. Development dependencies are Jest 29, Testcontainers 10, and Autocannon 7. The committed [`package-lock.json`](../package-lock.json) pins the resolved versions. Redis 7 Alpine is configured in [`docker-compose.yml`](../docker-compose.yml#L16-L28).

The service uses `crypto.randomUUID()` for sorted-set members in [`RateLimiterService.evaluate`](../src/core/rateLimiterService.js#L21). Lua obtains time from Redis, so application host clock differences do not determine window membership.

## 3. Request lifecycle: Express to Redis

1. [`createApp`](../src/app.js#L32-L55) installs JSON parsing, then health, metrics, and `/check-limit`, followed by rate-limit middleware under `/api`.
2. [`rateLimitMiddleware`](../src/middleware/rateLimitMiddleware.js#L3-L18) reads `X-User-Id`, `X-API-Key`, `req.path`, and `req.method` into a context. These headers are accepted as supplied; no authentication middleware is present.
3. [`RateLimiterService.evaluate`](../src/core/rateLimiterService.js#L14-L21) obtains all matching rules and generates a request UUID. With zero matching rules, it allows immediately.
4. A concurrent dry-run calls [`_evalRule`](../src/core/rateLimiterService.js#L23-L30) for each rule. That function chooses a strategy, builds a key with [`buildKey`](../src/redis/keyBuilder.js#L1-L13), times the operation, and invokes the adapter at [`src/core/rateLimiterService.js`](../src/core/rateLimiterService.js#L80-L97).
5. Each adapter invokes its registered ioredis Lua command. For example, [`slidingWindowLog.isAllowed`](../src/algorithms/slidingWindowLog.js#L4-L17) passes the key, window, limit, UUID, and dry-run flag. The command is registered in [`src/redis/client.js`](../src/redis/client.js#L32-L45).
6. The first dry-run rejection in configuration order returns a rejection decision and headers at [`src/core/rateLimiterService.js`](../src/core/rateLimiterService.js#L32-L49). Otherwise, the service concurrently invokes every rule again with `dryRun = false` at [`src/core/rateLimiterService.js`](../src/core/rateLimiterService.js#L51-L58).
7. The service chooses the commit result with the fewest remaining requests, constructs `X-RateLimit-Limit` and `X-RateLimit-Remaining`, and returns to Express at [`src/core/rateLimiterService.js`](../src/core/rateLimiterService.js#L60-L77). The middleware attaches headers, sends HTTP 429 on rejection, or calls `next()` on acceptance at [`src/middleware/rateLimitMiddleware.js`](../src/middleware/rateLimitMiddleware.js#L20-L33).

`POST /check-limit` follows the same service path but takes identity and endpoint values from the JSON body at [`src/routes/checkLimit.js`](../src/routes/checkLimit.js#L7-L14). A successful check consumes quota. Its response body and status are built at [`src/routes/checkLimit.js`](../src/routes/checkLimit.js#L20-L30).

## 4. Algorithms

| Algorithm | Redis type | Mechanism | Source |
| --- | --- | --- | --- |
| Fixed Window Counter | String | Reads count, rejects at limit, increments on commit, expires at the next epoch-aligned boundary | [`fixedWindowCounter.lua`](../src/lua/fixedWindowCounter.lua#L1-L28) |
| Sliding Window Log | Sorted set | Removes expired timestamps, counts active entries, inserts UUID on commit, derives retry time from oldest entry | [`slidingWindowLog.lua`](../src/lua/slidingWindowLog.lua#L1-L28) |
| Token Bucket | Hash | Restores fractional tokens from elapsed Redis time, caps at burst capacity, deducts one token on commit | [`tokenBucket.lua`](../src/lua/tokenBucket.lua#L1-L49) |

Each script returns `{allowed, remaining, retryAfterMs}` as a positional tuple, normalized by the adapters in [`src/algorithms/fixedWindowCounter.js`](../src/algorithms/fixedWindowCounter.js#L4-L17), [`src/algorithms/slidingWindowLog.js`](../src/algorithms/slidingWindowLog.js#L4-L18), and [`src/algorithms/tokenBucket.js`](../src/algorithms/tokenBucket.js#L4-L20).

**Confirmed — Token Bucket rate differs from configuration.** [`tokenBucket.lua`](../src/lua/tokenBucket.lua#L5-L10) reads `limitRequests` but calculates `refillRate = burstCap / windowSec`. The payment rule specifies 20 requests per second and a burst capacity of 30 in [`config.yml`](../config.yml#L45-L52). The actual refill is 30 tokens per second, 50% above the configured steady rate. The initial bucket still holds 30 tokens. The adapter passes the intended parameters correctly at [`src/algorithms/tokenBucket.js`](../src/algorithms/tokenBucket.js#L5-L13).

**Confirmed — Sliding Window dry-run writes.** [`slidingWindowLog.lua`](../src/lua/slidingWindowLog.lua#L10) removes expired entries before inspecting `dryRun`. It does not consume a new request, but it does mutate Redis state. This qualifies the claim in [`README.md`](../README.md#L68) that dry-runs do not touch state.

The Fixed Window approach permits bursts across window boundaries by design. Its timestamp is truncated to seconds at [`fixedWindowCounter.lua`](../src/lua/fixedWindowCounter.lua#L1-L10), while expiry is relative to command execution at [`fixedWindowCounter.lua`](../src/lua/fixedWindowCounter.lua#L22-L26). Expiry can lag the calculated boundary by a fraction of a second.

## 5. Keys, Lua, TTL, and state

[`buildKey`](../src/redis/keyBuilder.js#L1-L13) generates `rl:{scope}:{ruleId}:{identity}`. Example keys under the default configuration include `rl:global:global-ceiling:global`, `rl:user:user-per-minute:alice`, and `rl:api_key:api-key-hourly:key123`. All registered Lua commands declare one Redis key in [`src/redis/client.js`](../src/redis/client.js#L32-L45).

| Script | Stored fields and expiration |
| --- | --- |
| Fixed Window | Integer string. `EXPIRE` is set on first increment for the seconds left to the next window boundary; [`fixedWindowCounter.lua`](../src/lua/fixedWindowCounter.lua#L8-L26). |
| Sliding Window | Sorted-set score is Redis time in milliseconds and member is request UUID. `PEXPIRE` is refreshed to one full window on successful insertion; [`slidingWindowLog.lua`](../src/lua/slidingWindowLog.lua#L1-L18). |
| Token Bucket | Hash fields `tokens`, `lastSec`, and `lastMicro`. `EXPIRE` is refreshed after a successful deduction to calculated refill time plus 60 seconds; [`tokenBucket.lua`](../src/lua/tokenBucket.lua#L12-L47). |

**Confirmed — identity collisions.** [`buildKey`](../src/redis/keyBuilder.js#L9-L12) replaces colons with underscores. Distinct identities `a:b` and `a_b` produce the same Redis key. API keys also appear verbatim in Redis key names. The schema does not enforce unique rule IDs at [`src/config/schema.js`](../src/config/schema.js#L3-L24), so duplicate IDs within a scope can share state. Changing a rule's algorithm while keeping its key can leave an incompatible Redis data type until expiry, a configuration-dependent concern.

The Redis client uses lazy connection, disables offline queueing, allows one retry per request, and has a five-second connection timeout at [`src/redis/client.js`](../src/redis/client.js#L16-L25). It registers connection, close, error, and reconnect logs at [`src/redis/client.js`](../src/redis/client.js#L27-L30).

## 6. Policy configuration and resolution

[`loadConfig`](../src/config/loadConfig.js#L11-L42) reads `config.yml`, parses YAML, applies `REDIS_HOST` and `REDIS_PORT`, validates with Zod, and exits on read, parse, or validation failure. [`RuleSchema`](../src/config/schema.js#L3-L12) restricts scope and strategy names, requires positive integer limits and windows, and optionally accepts burst capacity, endpoint, and fallback policy. [`ConfigSchema`](../src/config/schema.js#L14-L25) requires at least one rule and defaults global fallback to `FAIL_OPEN`.

| Rule | Scope | Strategy | Quota | Source |
| --- | --- | --- | --- | --- |
| `global-ceiling` | Global | Fixed Window | 10,000 per 60 seconds | [`config.yml`](../config.yml#L16-L20) |
| `user-per-minute` | User | Sliding Window | 100 per 60 seconds | [`config.yml`](../config.yml#L25-L29) |
| `api-key-hourly` | API key | Fixed Window | 5,000 per hour | [`config.yml`](../config.yml#L34-L38) |
| `endpoint-payments` | Endpoint | Token Bucket | 20 per second, burst 30, fail closed | [`config.yml`](../config.yml#L45-L52) |
| `endpoint-catalog` | Endpoint | Sliding Window | 500 per minute, fail open | [`config.yml`](../config.yml#L57-L63) |

[`RuleResolver.resolve`](../src/core/ruleResolver.js#L6-L25) filters rules in configuration order. Global rules always match. User and API-key rules require truthy identities. Endpoint rules use exact equality when an endpoint is specified, or match every endpoint when it is omitted. The supplied HTTP method is unused.

**Confirmed — endpoint rules do not match normal `/api` middleware requests.** The middleware is mounted at `/api` in [`src/app.js`](../src/app.js#L51). It supplies `req.path` at [`src/middleware/rateLimitMiddleware.js`](../src/middleware/rateLimitMiddleware.js#L5-L10), which is the path within the mounted middleware. The resolver compares that value against `/api/payments` or `/api/catalog` at [`src/core/ruleResolver.js`](../src/core/ruleResolver.js#L18-L22). Thus a request to `/api/payments` supplies `/payments` and misses the configured payment rule. The explicit `/check-limit` route can match when its caller supplies `/api/payments` directly.

## 7. Multi-policy evaluation and commitment

The service performs a dry-run of every matched policy with `Promise.all`, rejects on the first disallowing result, then performs a second concurrent pass that commits each rule; see [`RateLimiterService.evaluate`](../src/core/rateLimiterService.js#L23-L77). A request matching three policies normally invokes six Lua commands. If the dry-run rejects, it invokes three. Individual scripts are atomic in Redis, while the group of scripts is not a single transaction.

Configuration order selects the first rejecting rule because [`RuleResolver.resolve`](../src/core/ruleResolver.js#L6-L8) preserves order and [`Array.find`](../src/core/rateLimiterService.js#L32-L33) returns the first rejection. On an allowed response, the rule with the smallest absolute `remaining` value supplies the headers at [`src/core/rateLimiterService.js`](../src/core/rateLimiterService.js#L68-L77). This comparison does not account for policy window or remaining percentage.

## 8. Concurrency and correctness

**Confirmed, critical — commit rejections are ignored.** [`RateLimiterService.evaluate`](../src/core/rateLimiterService.js#L51-L77) obtains `commitResults` and then unconditionally returns `allowed: true` if no command threw. Lua can return `{allowed: false}` as a normal response when another request consumed the last slot after the dry-run. That response is counted as allowed at [`src/core/rateLimiterService.js`](../src/core/rateLimiterService.js#L60-L66). With one slot and two concurrent requests, both can pass their dry-runs, one can commit, and the other can receive a Redis rejection. Both application calls then return allowed. This affects single-policy evaluation as well as multiple policies. The exact over-admission rate requires runtime measurement.

**Confirmed — policy commitments can be partial.** With multiple matching rules, one script can commit while another rejects. Separate commands and `Promise.all` provide no cross-key rollback at [`src/core/rateLimiterService.js`](../src/core/rateLimiterService.js#L51-L58). If a command throws, other commands may already have committed or may still complete. The fallback response therefore cannot establish which quotas were consumed.

**Conditional — retries can consume quota more than once.** A new UUID is generated per evaluation at [`src/core/rateLimiterService.js`](../src/core/rateLimiterService.js#L21). If a caller retries after an ambiguous response, the new call has no stable idempotency identity. The effect depends on whether the earlier commit completed.

Redis Lua serializes each individual script and Redis `TIME` gives a shared clock. These correctly address per-key read and write races inside the scripts. They do not guarantee the final Express admission decision. The narrower limitation described in [`README.md`](../README.md#L436) understates the single-rule issue.

## 9. Errors and fallback behaviour

[`_handleRedisError`](../src/core/rateLimiterService.js#L99-L116) is called when a dry-run or commit promise throws. `FAIL_OPEN` returns allowed with empty headers. `FAIL_CLOSED` returns rejected with `Retry-After: 5` and zero remaining. The middleware translates rejection into HTTP 429 at [`src/middleware/rateLimitMiddleware.js`](../src/middleware/rateLimitMiddleware.js#L24-L30). Unexpected middleware errors reach the Express 500 handler at [`src/app.js`](../src/app.js#L57-L60).

**Confirmed, high impact — per-rule fallback is selected only from the first rule.** [`_handleRedisError`](../src/core/rateLimiterService.js#L99-L100) uses `rules[0]?.fallbackPolicy ?? this.globalFallback`. The first default rule is the global ceiling and has no override. The global fallback is `FAIL_OPEN` in [`config.yml`](../config.yml#L6-L20). Therefore, even when a payment check matches its `FAIL_CLOSED` rule, a Redis error results in fail-open. This defeats the payment rule's stated fallback policy.

**Confirmed — fallback responses can disagree.** For fail-closed `/check-limit`, the header says retry after five seconds, while the JSON body defaults `retryAfterMs` and `retryAfterSec` to zero because the fallback result has no `retryAfterMs`; see [`src/core/rateLimiterService.js`](../src/core/rateLimiterService.js#L110-L115) and [`src/routes/checkLimit.js`](../src/routes/checkLimit.js#L22-L29).

**Conditional — startup can encounter Redis readiness failures.** The app starts listening without awaiting a Redis connection at [`src/server.js`](../src/server.js#L6-L10). The client uses `lazyConnect: true` and `enableOfflineQueue: false` at [`src/redis/client.js`](../src/redis/client.js#L17-L25). Initial requests may fall back depending on client connection timing. This review did not execute a startup test.

The catch blocks also classify any strategy error as a Redis error. An unknown strategy throws in [`_evalRule`](../src/core/rateLimiterService.js#L80-L84), then takes the configured fallback path. Normal YAML validation prevents that specific bad value from loading, but injected or inconsistent configuration could still trigger it.

## 10. Docker and horizontal scaling

[`Dockerfile`](../Dockerfile#L1-L19) uses Node.js 20 Alpine, installs locked production dependencies, copies source and configuration, and runs as a non-root user. [`docker-compose.yml`](../docker-compose.yml#L1-L31) starts one application container and one Redis 7 container. Redis uses append-only persistence and a named volume. The app waits for the Redis container health check before Compose starts it, though the application itself performs no Redis readiness check.

Application replicas can conceptually share one Redis state store. The supplied Compose file has a fixed host binding `3000:3000` at [`docker-compose.yml`](../docker-compose.yml#L2-L5), so the README's `--scale app=2` command at [`README.md`](../README.md#L367-L371) cannot bind both replicas to that host port as configured. The repository provides no load balancer, Redis replication, Sentinel, or Redis Cluster configuration. A single Redis instance is consequently a shared availability and throughput dependency. These deployment concerns are separate from the application admission bug.

## 11. Tests and benchmark

[`jest.config.js`](../jest.config.js#L1-L26) defines unit, concurrency, and integration projects with a 120-second timeout. The three adapter suites in [`test/algorithms/`](../test/algorithms/) mock Redis responses and test conversion, parameter order, and dry-run flags. They do not execute the Lua calculations, so they cannot detect the Token Bucket refill error.

[`test/concurrency/concurrency.test.js`](../test/concurrency/concurrency.test.js#L19-L35) starts a Redis Testcontainer. Its 200-request checks assert upper bounds for Fixed Window and Sliding Window at [`test/concurrency/concurrency.test.js`](../test/concurrency/concurrency.test.js#L63-L108), and Token Bucket burst capacity at [`test/concurrency/concurrency.test.js`](../test/concurrency/concurrency.test.js#L113-L141). It also tests sequential multi-rule rejection headers and window expiry at [`test/concurrency/concurrency.test.js`](../test/concurrency/concurrency.test.js#L148-L211).

[`test/integration/distributedCorrectness.test.js`](../test/integration/distributedCorrectness.test.js#L22-L63) creates two service objects with separate Redis clients against one Testcontainer. It tests aggregate admission for each algorithm at [`test/integration/distributedCorrectness.test.js`](../test/integration/distributedCorrectness.test.js#L65-L154) and both global fallback modes at [`test/integration/distributedCorrectness.test.js`](../test/integration/distributedCorrectness.test.js#L159-L210). These are shared-state integration tests within one Node.js process. The upper-bound assertions can also pass if every request fails closed. No test result is claimed here because tests were not run.

[`scripts/bench.js`](../scripts/bench.js#L22-L30) defaults to 200 concurrent requests, a claimed limit of 100, and a ten-second throughput run. Its correctness phase sends `Promise.all` requests to `/check-limit`, counts allowed JSON results, and reports a pass when the count is at most `BENCH_LIMIT` at [`scripts/bench.js`](../scripts/bench.js#L34-L58). Autocannon then reports request rate, p50 and p99 latency, response counts, and errors at [`scripts/bench.js`](../scripts/bench.js#L62-L104).

**Confirmed benchmark limitations.** Both phases reuse `bench-user`, so the correctness phase can exhaust its quota before throughput measurement at [`scripts/bench.js`](../scripts/bench.js#L27-L30) and [`scripts/bench.js`](../scripts/bench.js#L92-L94). `BENCH_LIMIT` changes the benchmark threshold, not server configuration. The correctness count treats any parsed JSON without `allowed: true` as rejected at [`scripts/bench.js`](../scripts/bench.js#L38-L55), and an over-admission result is printed without setting a failing process exit code at [`scripts/bench.js`](../scripts/bench.js#L106-L109). Repeated runs reuse the same identity and may inherit Redis state.

Notable missing coverage includes middleware path matching, rule precedence, per-rule fallback, Token Bucket refill, commit-phase rejection, partial commits, HTTP boundary validation, key collisions, and end-to-end replica deployment.

## 12. Prometheus and observability

[`src/metrics/metrics.js`](../src/metrics/metrics.js#L1-L41) registers default Node.js metrics and four application metrics. `GET /metrics` serves the registry at [`src/app.js`](../src/app.js#L39-L47).

| Metric | Type | Labels | Increment or observation site |
| --- | --- | --- | --- |
| `ratelimit_requests_allowed_total` | Counter | `strategy`, `scope`, `rule_id` | Every commit result; [`rateLimiterService.js`](../src/core/rateLimiterService.js#L60-L66) |
| `ratelimit_requests_rejected_total` | Counter | `strategy`, `scope`, `rule_id` | First dry-run rejection; [`rateLimiterService.js`](../src/core/rateLimiterService.js#L32-L38) |
| `ratelimit_redis_latency_seconds` | Histogram | `strategy` | Every adapter call, including errors; [`rateLimiterService.js`](../src/core/rateLimiterService.js#L86-L94) |
| `ratelimit_fallback_triggered_total` | Counter | `phase`, `policy` | Fallback handling; [`rateLimiterService.js`](../src/core/rateLimiterService.js#L99-L103) |

**Confirmed — request counters have asymmetric meanings.** One admitted HTTP request matching three rules increments the allowed metric three times. A dry-run rejection increments the rejected metric once. Commit rejections are also counted as allowed. Summing these counters does not yield HTTP request volume or a reliable rejection rate. The histogram mixes dry-run and commit latency.

[`GET /health`](../src/app.js#L35-L37) reports process responsiveness without checking Redis. Pino logs development output through pino-pretty and production output as structured logs at [`src/utils/logger.js`](../src/utils/logger.js#L3-L17). The decision endpoint logs raw `apiKey` at debug level in [`src/routes/checkLimit.js`](../src/routes/checkLimit.js#L10), and no redaction rule is configured.

## 13. Code quality and architectural assessment

Strengths include focused modules, constructor-injected service dependencies, explicit configuration validation, Redis-side time and atomic per-key scripts, structured logging, metrics, graceful shutdown in [`src/server.js`](../src/server.js#L12-L32), and Redis-backed concurrency tests.

The primary architectural weakness is the mismatch between per-script correctness and the service's final admission decision. The service also combines rule orchestration, HTTP headers, metrics, logging, and fallback behaviour in [`src/core/rateLimiterService.js`](../src/core/rateLimiterService.js#L14-L133). [`src/algorithms/strategy.js`](../src/algorithms/strategy.js#L1) contains only an empty object and does not enforce the adapter contract. Adding an algorithm requires coordinated changes in the strategy map, Zod enum, Lua registration, adapter, and test maps.

The HTTP boundary does not validate `/check-limit` input types at [`src/routes/checkLimit.js`](../src/routes/checkLimit.js#L7-L14). The middleware trusts identity headers at [`src/middleware/rateLimitMiddleware.js`](../src/middleware/rateLimitMiddleware.js#L5-L10). **Conditional security concern:** if callers can directly set those headers or call `/check-limit`, they can choose identities and influence whose quota is consumed. A trusted upstream identity provider could mitigate this, but none is configured here.

Other operational concerns include a global hot Redis key, potentially large Sliding Window sorted sets, unbounded identity cardinality, raw API keys in key names, and Redis eviction or loss resetting quota state. Their actual impact requires deployment-specific measurement and configuration.

## 14. License and reuse

No `LICENSE`, `COPYING`, or `NOTICE` file is tracked, and the root [`package.json`](../package.json#L1-L35) has no `license` field. The README contains no explicit project reuse grant. Dependency licenses in the lockfile apply to those dependencies and do not license this repository's original code.

Therefore, this repository does not explicitly grant permission to copy, modify, redistribute, or commercially incorporate its source. Actual rights may depend on ownership and separate agreements. This is a repository inventory, not legal advice.

## Findings summary

| Priority | Finding | Status | Main evidence |
| --- | --- | --- | --- |
| Critical | Commit-phase rejection ignored | Confirmed | [`rateLimiterService.js`](../src/core/rateLimiterService.js#L51-L77) |
| High | Multiple policy commits can partially succeed | Confirmed | [`rateLimiterService.js`](../src/core/rateLimiterService.js#L51-L58) |
| High | Payment fail-closed override ignored under default rule ordering | Confirmed | [`rateLimiterService.js`](../src/core/rateLimiterService.js#L99-L100), [`config.yml`](../config.yml#L10-L20) |
| High | Token Bucket replenishes at burst capacity rate | Confirmed | [`tokenBucket.lua`](../src/lua/tokenBucket.lua#L5-L10) |
| High | Endpoint policy paths miss `/api` middleware requests | Confirmed | [`app.js`](../src/app.js#L51), [`rateLimitMiddleware.js`](../src/middleware/rateLimitMiddleware.js#L8) |
| Medium | Redis readiness can cause initial fallback | Conditional | [`client.js`](../src/redis/client.js#L17-L25), [`server.js`](../src/server.js#L6-L10) |
| Medium | Metrics count policies rather than requests | Confirmed | [`rateLimiterService.js`](../src/core/rateLimiterService.js#L60-L66) |
| Medium | Compose replica host-port conflict | Confirmed | [`docker-compose.yml`](../docker-compose.yml#L2-L5) |
| Medium | Benchmark phases reuse quota state | Confirmed | [`bench.js`](../scripts/bench.js#L27-L30) |
| Medium | Identity normalization can collide | Confirmed | [`keyBuilder.js`](../src/redis/keyBuilder.js#L9-L12) |
| Reuse | No explicit repository license | Confirmed | [`package.json`](../package.json#L1-L35) |

The repository has a useful Redis-backed design and meaningful test infrastructure. Its application-level admission path currently lacks strict quota correctness, including for a single policy. Runtime failure rates, throughput, and test outcomes remain unverified because this analysis was read-only.
