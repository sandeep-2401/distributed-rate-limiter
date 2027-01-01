# T1 baseline report

## Scope and checkout

T1 was run against commit `8586588160cd771d90430989bf0230c453ec4139` on branch `main`. The working tree had no tracked changes before or after the run. `AGENTS.md`, `REQUIREMENTS.md`, `TASKS.md`, and `docs/` were already untracked before T1. This report is an additional untracked documentation file. No application implementation, test, benchmark, or configuration file was changed. The repository has no explicit license; reuse permission remains unresolved for T2 implementation. T1 executed the existing code locally without publishing or deriving a new implementation.

## Environment

| Item | Observed value |
| --- | --- |
| Date | 2027-01-01, Asia/Kolkata |
| Host | Linux `poseidon`, x86_64, kernel `7.0.0-48-generic` |
| CPU | AMD Ryzen 5 3500U, 4 cores, 8 logical CPUs |
| Memory | 13 GiB total, about 6.1 GiB available at initial check |
| Node.js | `v24.13.0` |
| npm | `11.6.2` |
| Docker | Client and daemon `29.1.3` |
| Redis | `redis:7-alpine`, server `7.4.12`, isolated container `rate-limiter-t1-redis` |
| Docker Compose | `docker compose` unavailable; no `docker-compose` binary found |
| Dependencies | Initially absent. Installed from lockfile using `npm ci` with a temporary cache. |

The Redis container published `127.0.0.1:6380` to container port 6379 and used the repository's `redis-server --appendonly yes` setting. The application used `REDIS_PORT=6380`, `PORT=3100`, and `NODE_ENV=production`, with the five original policies in `config.yml`. It was reachable at `http://127.0.0.1:3100`.

The first sandboxed `npm ci` failed with `Exit handler never called!` and could not write npm logs under the home directory. A retry with a temporary cache stalled. The elevated command `npm ci --cache /tmp/rate-limiter-npm-cache --no-audit --no-fund` succeeded, reporting `added 536 packages in 17s`. The first sandboxed application start failed with `listen EPERM ... 0.0.0.0:3100`. An elevated start succeeded. These are environment access conditions, not application test results.

## Commands and service smoke checks

```sh
git rev-parse HEAD
git status --short
node --version
npm --version
docker info --format '{{.ServerVersion}} {{.OperatingSystem}}'
docker pull redis:7-alpine
docker run -d --name rate-limiter-t1-redis -p 127.0.0.1:6380:6379 redis:7-alpine redis-server --appendonly yes
docker exec rate-limiter-t1-redis redis-cli INFO server
npm ci --cache /tmp/rate-limiter-npm-cache --no-audit --no-fund
REDIS_PORT=6380 PORT=3100 NODE_ENV=production npm start
curl -sS -i http://127.0.0.1:3100/health
curl -sS -i -X POST http://127.0.0.1:3100/check-limit -H 'Content-Type: application/json' --data '{"userId":"t1-probe","endpoint":"/api/ping"}'
```

`GET /health` returned HTTP 200 and `{"status":"ok",...}`. The first `/check-limit` call returned HTTP 200 with `"fallback":true`, no rate-limit headers, and `"remaining":0`. A second identical call returned HTTP 200 without fallback and with `X-RateLimit-Limit: 100` and `X-RateLimit-Remaining: 99`. This observed startup fallback matches the lazy Redis connection concern in the source review.

## Existing tests

Commands were executed without changing test source.

```sh
npm run test:unit -- --runInBand
npm run test:concurrency -- --runInBand
npm run test:integration -- --runInBand
```

| Suite | Result | Raw Jest summary or failure |
| --- | --- | --- |
| Unit | Passed | `Test Suites: 3 passed, 3 total`; `Tests: 22 passed, 22 total`; `Time: 0.802 s` |
| Concurrency | Failed | `Test Suites: 1 failed, 1 total`; `Tests: 5 failed, 5 total`; `Time: 7.027 s` |
| Integration | Failed | `Test Suites: 1 failed, 1 total`; `Tests: 5 failed, 5 total`; `Time: 8.286 s` |

The concurrency test's first `redis.keys()` call failed with `Stream isn't writeable and enableOfflineQueue options is false` at `test/concurrency/concurrency.test.js:48`. All five tests in that suite failed on the same connection readiness problem. The integration suite's `redis1.keys()` setup calls failed at `test/integration/distributedCorrectness.test.js:43`. Its two fallback tests reached their assertions, then failed while calling `deadRedis.quit()` at lines 183 and 210 with the same offline-queue error. Each suite also failed during `afterAll` on `redis.quit()`. Jest remained open due to live Redis retry handles, so both commands were interrupted after their failure summaries were captured. Their process exit code was 130 from interruption. These suite failures do not validate the admission-limit assertions.

Testcontainers did start Redis containers, so the Docker daemon and image were accessible. The failing point was the original client's `lazyConnect: true` combined with `enableOfflineQueue: false` and no explicit awaited connection before test commands. No source or test adjustment was made.

## Original benchmark

The unmodified benchmark was run once after the successful service smoke checks.

```sh
BASE_URL=http://127.0.0.1:3100 npm run bench
```

Effective benchmark defaults from `scripts/bench.js` were `BENCH_LIMIT=100`, `CONCURRENCY=200`, `DURATION_SEC=10`, POST `/check-limit`, body `{"userId":"bench-user","endpoint":"/api/ping"}`. The configured server policies included the 10,000-per-60-second global Fixed Window rule and the 100-per-60-second user Sliding Window rule. Both phases reused `bench-user`.

### Raw correctness output

```text
total requests : 200
allowed        : 148
rejected       : 52
over-allowed   : 48
status         : ✗ FAIL — over-allowed!
```

The script exited with code 0 even though its correctness status was `FAIL`.

### Raw throughput output

```text
requests/sec (avg) : 3001.3
requests/sec (max) : 4388
latency p50        : 65 ms
latency p99        : 139 ms
total requests     : 30007
2xx responses      : 0
non-2xx responses  : 30007
errors             : 0
```

Autocannon's table additionally reported 97.5th percentile latency of 104 ms and average latency of 66.08 ms. It reported 30,007 requests in 10.08 seconds. The original script did not report p95. It did not separate expected HTTP 429 from other non-2xx statuses. All measured throughput responses were non-2xx, so **3,001.3 requests/s measures the rejection-heavy path, not successful admission throughput**. The correctness phase used the same identity and could exhaust quota before throughput measurement. The script also did not independently inspect HTTP status codes or Redis state during its correctness phase. This is one run without warmup or repetitions, so variance is unknown.

Redis script invocations were not instrumented for this run. Source-level control flow implies two Lua evaluations per matching policy on an allowed path, but no measured invocation count is claimed.

## Focused bug reproduction with real Redis

A temporary harness at `/tmp/rate-limiter-t1-repro.mjs` imported the original `RateLimiterService`, `RuleResolver`, `fixedWindowCounter`, Redis client, and key builder. It created two service objects with separate Redis connections to the isolated Redis container. It did not edit application code. A wrapper around the original algorithm adapter held both requests after their real Redis dry-runs completed, then released their original commit calls together. Unique rule IDs prevented collision with benchmark or default policy keys. The command was:

```sh
node /tmp/rate-limiter-t1-repro.mjs
```

### Single-policy commit rejection

One user Fixed Window rule had limit 1 and window 3,600 seconds. Both dry-runs passed. The raw harness output was:

```json
{"scenario":"single","dryRuns":2,"decisions":[{"allowed":true,"remaining":0,"fallback":false},{"allowed":true,"remaining":0,"fallback":false}],"counts":{"t1-single-1798822432748":"1"}}
```

**Reproduced:** Two service decisions admitted the requests while Redis recorded only one commitment. The second commit's rejection was ignored by the application. The harness did not directly log the individual commit tuples; the two allowed decisions and final counter of 1 establish the outcome under the synchronized dry-runs.

### Multi-policy partial quota consumption

Each request matched a user Fixed Window rule with limit 2 and another with limit 1. Four real dry-runs completed before either request could commit. The raw output was:

```json
{"scenario":"multiple","dryRuns":4,"decisions":[{"allowed":true,"remaining":0,"fallback":false},{"allowed":true,"remaining":0,"fallback":false}],"counts":{"t1-wide-1798822432748":"2","t1-tight-1798822432748":"1"}}
```

**Reproduced:** Both requests consumed the wider policy's capacity, while only one consumed the tighter policy's capacity. Both service decisions were allowed. This demonstrates partial policy commitment and admission above the tighter quota. The harness is a controlled race reproduction; it is not a workload frequency estimate.

## Limitations and T1 boundary

- The existing Docker-backed Jest suites failed before completing their intended concurrency assertions. The controlled reproduction used the original code against real Redis and explicitly awaited both client connections.
- The original benchmark's p95, exact HTTP 429 count, allow-path throughput, measured Redis invocation count, repeatability, and hardware load during the run remain unavailable.
- Docker Compose could not be used because the plugin was unavailable. The original application and matching Redis image were started directly.
- Reuse permission remains unconfirmed. No T2 implementation was attempted.
- The isolated Redis container was used only for T1. Its data and the temporary harness are outside the tracked application source.

T1 ends here. No implementation bugs were fixed and no T2 work was started.
