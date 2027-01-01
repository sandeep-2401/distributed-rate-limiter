# T2 implementation report: atomic multi-policy admission

## Scope and checkout

The implementation started from `8586588160cd771d90430989bf0230c453ec4139` on `main`. The repository owner confirmed permission to modify the code. This phase changes only the three inherited algorithms' admission path, Redis connection readiness, failure handling needed by that path, and associated tests. T3 algorithms and PostgreSQL were not started. No commit was created.

At the end of T2, the full suite passed with 44 tests. The original benchmark's correctness phase admitted exactly 100 of 200 concurrent requests against the configured user quota of 100. Its throughput phase remained rejection-only and is not an allowed-path performance comparison.

## Files changed

| File | Purpose |
| --- | --- |
| `src/lua/combinedRateLimit.lua` | New atomic evaluation and commitment for Fixed Window Counter, Sliding Window Log, and Token Bucket. |
| `src/core/rateLimiterService.js` | Resolves keys and arguments, calls one combined command, treats its decision as authoritative, and selects strict fallback when any applicable policy requires it. |
| `src/redis/client.js` | Registers the dynamic-key script and disables automatic resend of unfulfilled commands. |
| `src/server.js` | Awaits a ready Redis connection before opening the HTTP listener. |
| `src/middleware/rateLimitMiddleware.js` | Returns HTTP 503 for fail-closed dependency errors while preserving HTTP 429 for quota rejection. |
| `src/routes/checkLimit.js` | Applies the same 503 distinction to the direct check endpoint. |
| `test/concurrency/concurrency.test.js` | Connects the Testcontainers client before use and closes it according to connection state. |
| `test/integration/distributedCorrectness.test.js` | Connects both clients before use and disconnects unconnected failure-test clients without hanging. |
| `test/concurrency/combinedRateLimit.test.js` | Adds real-Redis regression tests for exact admissions, multi-policy atomicity, refill, validation, fallback, and one warmed invocation. |
| `TASKS.md` | Marks verified T2 checklist items complete. |
| `docs/implementation-t2.md` | Records design, evidence, and limitations. |

The existing three JavaScript algorithm adapters and their individual Lua scripts remain in the repository for compatibility with the existing adapter unit tests. They are no longer called by `RateLimiterService.evaluate` in the production request path. `src/app.js` still supplies the strategy registry for name validation; both HTTP entry points call the same service method.

## Final request lifecycle

1. Express passes a context from `/check-limit` or `/api` middleware to `RateLimiterService.evaluate`.
2. The existing `RuleResolver` returns applicable policies in configuration order.
3. JavaScript validates the number of rules, strategy names, numeric parameters, and uniqueness of generated Redis state keys. A policy error is thrown before a Redis write.
4. The service generates one UUID and invokes `combinedRateLimit` once with a dynamic key count, state keys, and policy arguments. ioredis uses its registered script's `EVALSHA` path after warmup.
5. Lua validates argument layout, duplicate keys, strategy values, numeric parameters, and key types. It reads Redis `TIME` once, then checks stored values and evaluates every rule without writing.
6. If any rule rejects, Lua returns the first rejecting rule's index and retry duration. No policy state is consumed. Otherwise, Lua commits every calculated update and returns the policy with the smallest remaining count.
7. The service turns that result into the existing `allowed`, `remaining`, `limit`, `retryAfterMs`, `rejectingRule`, and header fields where applicable. It records one final admission or rejection metric per request.
8. Normal quota rejection returns HTTP 429. A Redis or script error takes the fallback path. When any applicable policy is fail-closed, it returns HTTP 503, `Retry-After: 5`, and consistent 5-second JSON retry metadata. Fail-open still allows and marks `fallback: true`.

The HTTP listener now starts only after `redis.connect()` succeeds. The first T2 smoke-check request returned HTTP 200 with `X-RateLimit-Limit: 100` and `X-RateLimit-Remaining: 99`, with no fallback field. The startup logs showed `Redis connected` before `Rate limiter service started`.

## Combined Lua design

The script accepts up to 32 policies, one key per policy, and an ordered group of four arguments per policy: strategy, limit, window, and capacity. A request UUID is shared across that request's sliding-log keys. Duplicate state keys are rejected in JavaScript and Lua before writes.

The evaluation phase checks Redis key types and stored numeric values before entering the commit loop. Fixed Window reads its integer counter and calculates the next aligned boundary. Sliding Window uses `ZCOUNT` over active scores, so a rejected check performs no cleanup. Token Bucket reads its hash, replenishes based on `limitRequests / windowSeconds`, and caps tokens at `burstCapacity`. The script calculates expiry before writes. All three algorithms use the same Redis time sample.

The commit phase increments Fixed Window and uses millisecond `PEXPIREAT` for its boundary. Sliding Window removes expired entries, inserts the unique UUID, and refreshes its TTL. Token Bucket writes the remaining fractional tokens and timestamp, then refreshes its TTL. The script returns `[allowed, one-based rule index, remaining, retryAfterMs]`.

Redis runs each script atomically on one primary, so concurrent checks cannot interleave inside this evaluation and commit. Lua execution does **not** roll back earlier writes if a later command fails at runtime. Prevalidation removes ordinary argument, type, and malformed-state errors before writes, while resource failures such as Redis out-of-memory remain possible. The service does not automatically replay an ambiguous mutating request.

## Retry and reconnect decision

The installed ioredis 5 package defaults `autoResendUnfulfilledCommands` to true. Its documentation states that pending commands can be resent after reconnection. The client now sets that option to false, keeps the offline queue disabled, and explicitly uses no `reconnectOnError` handler. The configured `maxRetriesPerRequest: 1` remains. A disconnected client can reconnect for later requests, while an unfulfilled combined command is not resent automatically. An `EVALSHA` miss can still take ioredis's normal script-loading fallback, which follows a server `NOSCRIPT` response and is distinct from replay after a lost reply. No exactly-once guarantee is claimed for an ambiguous network outcome. [ioredis scripting and connection documentation](https://github.com/redis/ioredis/blob/main/README.md)

## Actual tests and results

The environment remained Node.js 24.13.0, npm 11.6.2, Docker 29.1.3, and Redis 7.4.12. Redis tests used `redis:7-alpine` through Testcontainers. Tests ran serially with `--runInBand`.

| Command | Result |
| --- | --- |
| `npm run test:unit -- --runInBand` | 3 suites, 22 tests passed. |
| `LOG_LEVEL=error npm run test:concurrency -- --runInBand --silent` | 2 suites, 13 tests passed before the final two cases were added. |
| `LOG_LEVEL=error npm run test:integration -- --runInBand --silent` | 1 suite, 5 tests passed. |
| `LOG_LEVEL=fatal npm run test:all -- --silent` | Final run: 6 suites, 44 tests passed, 0 failed, 0 snapshots; 9.937 seconds. No hanging test process. |

The new real-Redis suite verifies exactly one admission from two requests at limit one, exactly 100 admissions and 100 rejections from 200 requests across two service instances, no wider-policy consumption when a later sliding-log rule rejects, all three algorithms committing together, 20-per-second Token Bucket replenishment with capacity 30, malformed values and types rejected before other writes, duplicate key detection, fail-closed precedence, HTTP 503 retry metadata, no-rule acceptance, and one `EVALSHA` command after warmup. The legacy Redis suites now execute their assertions rather than failing during lazy connection setup.

## Before and after correctness

| Check | T1 original | T2 observed |
| --- | --- | --- |
| Existing benchmark, 200 concurrent checks with 100-request user quota | 148 allowed, 52 rejected, 48 over quota | 100 allowed, 100 rejected, 0 over quota |
| Two requests competing for one slot across separate services | Both allowed, Redis counter 1 | Exactly one allowed; regression test checks Redis counter 1 |
| Two policies, wider limit 2 and tighter limit 1 | Both allowed; wider count 2, tighter count 1 | Exactly one allowed; wider count 1, tighter count 1 |
| Original Docker-backed suites | Concurrency 5 failed; integration 5 failed during setup or cleanup | Both pass, 5 tests each |

The unchanged benchmark was run once after T2 with `BASE_URL=http://127.0.0.1:3100 npm run bench`, `CONCURRENCY=200`, `BENCH_LIMIT=100`, and `DURATION_SEC=10`. Its raw correctness output was:

```text
total requests : 200
allowed        : 100
rejected       : 100
over-allowed   : 0
status         : ✓ PASS
```

Its throughput output was 3,171.6 average requests/s, 3,737 maximum requests/s, 58 ms p50, 91 ms p99, 31,711 total responses, 0 2xx, 31,711 non-2xx, and 0 reported transport errors. Autocannon's table reported 81 ms p97.5. The original T1 run reported 3,001.3 average requests/s and 65 ms p50, but both throughput phases reused an exhausted identity and served only non-2xx responses. They are single, uncontrolled rejection-path runs and do not establish a meaningful performance improvement. The original script does not report p95 or separate HTTP 429 from other non-2xx responses.

## Architectural decisions and remaining limitations

- Rule resolution and ordering remain in JavaScript. Redis receives only the matched rules, keeping one script execution per normal check after warmup.
- The combined script is the sole production admission authority. Existing per-algorithm adapters remain unused by the service and can be removed only in a later, separately approved cleanup.
- The bounded 32-policy limit controls script work. A configuration exceeding this limit fails before Redis execution.
- A request with no matching policy still returns allowed without a Redis call, preserving the original contract.
- Fail-closed dependency errors now return HTTP 503 as required by the revised specification. The rest of the check response shape remains stable.
- The existing `req.path` endpoint matching issue, key normalization collision, raw API-key logging, dynamic policy management, and benchmark methodology are outside T2 and remain unresolved.
- The service requires Redis at startup. Later failures still follow fail-open or fail-closed policy, and fail-open does not guarantee strict enforcement.
- Atomicity applies to one Redis primary. Redis failover, persistence, eviction, and ambiguous network outcomes are outside this guarantee.

## Git diff review

`git diff --check` passed. The tracked implementation diff before documentation contained seven modified files with 103 insertions and 96 deletions. The new Lua file and new regression test file were untracked and therefore absent from that `git diff --stat` count. The pre-existing untracked specification and documentation files remain untracked. No package dependency, configuration, Docker, README, or existing algorithm adapter was changed. No commit or push was made.

Suggested commit message: `Implement atomic multi-policy Redis admission for existing algorithms`.
