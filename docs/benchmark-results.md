# T7 controlled benchmark results

Terminology: **Baseline Implementation** refers to the original source at `8586588160cd771d90430989bf0230c453ec4139`; **Optimized Implementation** refers to the measured improved checkout. Historical tables and raw records retain their original `original` and `improved` labels for reproducibility.

## Scope and reproducibility

These measurements compare the original source at `8586588160cd771d90430989bf0230c453ec4139` with the improved checkout starting at `c47fe1c0a01bc344cde074a8c31b9acedad8dc32`. The original source was exported with `git archive` to `/tmp/drl-t7-original`; its branch was not modified. Both Dockerfiles use `node:20-alpine`, which reported Node 20.20.0. The host ran Ubuntu 26.04.1, Docker 29.1.3, Node 24.13.0 for the load generator, and an AMD Ryzen 5 3500U (4 physical cores, 8 threads) with 13 GiB RAM. The isolated `drl_t7` project used Redis 7.4.12 and PostgreSQL 16.16 on one host. Both app images had default Docker resource allocations, no explicit CPU or memory limits, `LOG_LEVEL=fatal`, the same internal Docker network, and the same HTTP client and payload. PostgreSQL was present but idle during the original app's runs; the original code does not use it.

The performance client used 32 aggregate asynchronous HTTP workers from the same host, rotating through 100 identities of equal length per scenario. It sent `POST /check-limit` with JSON `{"userId":"measure-N-XXX","endpoint":"/bench"}`; warmup used a separate `warm-N-XXX` prefix. Client connections were reused for the timed runs. Two-instance runs split the same 32 workers evenly between two direct app ports. Each scenario had three independent measured runs: 3 seconds of warmup, a `FLUSHDB` on the **isolated T7 Redis only**, then 8 seconds measured. Scenarios with more than about 20% RPS spread were repeated with matched 16-second runs. No T6 volume or unrelated container was touched.

Each measured run had a fresh Redis database, fixed policy configuration, and a one-hour window. Admission policies had `limitRequests=1,000,000`, `windowSeconds=3,600`, and, for Token Bucket and Leaky Bucket, `burstCapacity=1,000,000`. This kept every timed admission request under quota. The original Token Bucket's refill defect is neutralized in this matched workload because capacity equals limit; a separate probe below shows the semantic difference when they differ. One-policy scenarios matched only a user rule. The three-policy scenario matched one global Fixed Window, one user Sliding Log, and one exact `/bench` endpoint Token Bucket rule; no other policy was active. Improved policies were managed through the admin API; original rules came from an isolated YAML mount. The versions ran sequentially, not concurrently. Rejection runs used one fixed-window rule with limit 1, primed one admission, and measured only HTTP 429 responses in a one-hour window.

Raw machine-readable measurements, including individual p50/p95/p99, status counts, policy configuration and invalid attempts, are in [`benchmark-raw-t7.jsonl`](benchmark-raw-t7.jsonl). Computed medians and status totals are in [`benchmark-summary-t7.json`](benchmark-summary-t7.json). The commands used to regenerate results are listed below. Reported RPS is completed requests divided by actual measured wall time. Percentiles are computed over successful HTTP responses from the client-observed request duration. RPS spread is `(max run RPS − min run RPS) / median run RPS`; it describes variability, not a confidence interval.

## Individual run results and medians

Every admission-path run below returned only HTTP 200. Every rejection-path run returned only HTTP 429. Across these 78 performance runs there were zero HTTP 503, other HTTP statuses, transport errors, or fallback responses. Numbers in the “runs” column are RPS for runs 1/2/3. Latencies are medians of each run's p50/p95/p99, in milliseconds.

| Variant and scenario | Run RPS 1 / 2 / 3 | Median RPS | Spread | p50 / p95 / p99 ms |
|---|---:|---:|---:|---:|
| Improved Fixed Window | 1256 / 1545 / 1343 | 1343 | 21.5% | 22.9 / 32.8 / 42.7 |
| Improved Sliding Log | 1386 / 1541 / 1412 | 1412 | 11.0% | 21.7 / 31.4 / 40.7 |
| Improved Token Bucket | 1435 / 1491 / 1212 | 1435 | 19.4% | 21.3 / 30.9 / 40.3 |
| Improved Sliding Counter | 1215 / 1042 / 1217 | 1215 | 14.4% | 24.5 / 42.8 / 54.5 |
| Improved Leaky Bucket | 1341 / 1456 / 1554 | 1456 | 14.6% | 21.5 / 31.0 / 40.6 |
| Improved one policy | 1456 / 1334 / 1263 | 1334 | 14.5% | 22.8 / 33.8 / 43.4 |
| Improved three policies | 1240 / 1290 / 1257 | 1257 | 4.0% | 24.3 / 36.7 / 46.5 |
| Improved compare Fixed Window | 1266 / 1572 / 1445 | 1445 | 21.1% | 21.4 / 29.9 / 37.9 |
| Improved compare Sliding Log | 1430 / 1448 / 1424 | 1430 | 1.7% | 21.5 / 30.8 / 39.1 |
| Improved compare Token Bucket | 1431 / 1545 / 1382 | 1431 | 11.4% | 21.5 / 31.2 / 40.4 |
| Improved compare three policies | 1364 / 1355 / 1370 | 1364 | 1.2% | 22.6 / 31.5 / 40.7 |
| Improved one instance | 1371 / 1484 / 1430 | 1430 | 7.9% | 21.6 / 30.2 / 39.0 |
| Improved two instances | 1462 / 1477 / 1496 | 1477 | 2.3% | 20.3 / 30.6 / 38.7 |
| Improved rejection-only | 1496 / 1435 / 1526 | 1496 | 6.1% | 21.1 / 28.8 / 39.5 |
| Original compare Fixed Window | 1479 / 1332 / 1538 | 1479 | 13.9% | 21.8 / 32.6 / 42.8 |
| Original compare Sliding Log | 1453 / 1521 / 1339 | 1453 | 12.5% | 22.4 / 31.6 / 41.1 |
| Original compare Token Bucket | 1677 / 1409 / 1289 | 1409 | 27.5% | 21.8 / 33.7 / 43.4 |
| Original compare three policies | 988 / 1208 / 1063 | 1063 | 20.7% | 29.3 / 38.0 / 47.7 |
| Original rejection-only | 1345 / 1480 / 1604 | 1480 | 17.5% | 20.4 / 34.0 / 43.2 |
| Improved Fixed Window, 16 s | 1474 / 1434 / 1485 | 1474 | 3.5% | 21.8 / 31.7 / 42.9 |
| Improved compare Fixed Window, 16 s | 1454 / 1342 / 1480 | 1454 | 9.5% | 22.0 / 32.4 / 43.8 |
| Improved compare Token Bucket, 16 s | 1544 / 1309 / 1348 | 1348 | 17.4% | 22.8 / 34.0 / 44.1 |
| Improved compare three policies, 16 s | 1300 / 1385 / 1325 | 1325 | 6.4% | 23.4 / 33.5 / 44.7 |
| Original compare Fixed Window, 16 s | 1476 / 1464 / 1399 | 1464 | 5.3% | 21.8 / 31.3 / 43.0 |
| Original compare Token Bucket, 16 s | 1422 / 1511 / 1348 | 1422 | 11.4% | 22.2 / 31.0 / 41.9 |
| Original compare three policies, 16 s | 1061 / 1285 / 1049 | 1061 | 22.3% | 29.5 / 41.3 / 51.6 |

The five-algorithm timing comparison uses the same policy ID, identity format, quota and 100-key cardinality. The algorithms have different quota semantics and state growth; similar RPS is not equivalent behavior. Sliding Window Counter is approximate; Sliding Window Log is exact and grows with accepted events. The fixed-window 16-second repeat reduced its spread from 21.5% to 3.5%.

### Matched original versus improved

The table uses 16-second runs for Fixed Window, Token Bucket and three policies, and 8-second runs for Sliding Log. Change is `(improved median − original median) / original median`. p95 reduction is `(original p95 − improved p95) / original p95`.

| Workload | Original / improved median RPS | RPS change | Original / improved p95 ms | p95 reduction |
|---|---:|---:|---:|---:|
| Fixed Window, one policy | 1464 / 1454 | −0.7% | 31.3 / 32.4 | −3.6% |
| Sliding Log, one policy | 1453 / 1430 | −1.6% | 31.6 / 30.8 | +2.6% |
| Token Bucket, one policy | 1422 / 1348 | −5.2% | 31.0 / 34.0 | −9.7% |
| Three mixed policies | 1061 / 1325 | +24.9% | 41.3 / 33.5 | +18.9% |

The matched three-policy result showed an observed throughput increase and lower p95 in this environment, while one-policy results did not show a consistent gain. The original three-policy 16-second RPS spread was still 22.3%; the measured difference is therefore not a stable production prediction. Reduced Redis calls are directly measured below, but other code changes, key encoding, validation, PostgreSQL cache setup and client-side bottlenecks also differ. The throughput change cannot be attributed solely to Lua atomicity.

Within the improved version, one-policy versus three-policy medians were 1334 and 1257 RPS (−5.8%), with p95 33.8 and 36.7 ms. These scenarios also differ in algorithm mix and a global hot key, so this is a workload comparison, not isolated per-policy overhead. One versus two improved app instances at the same **aggregate** 32 workers measured 1430 versus 1477 median RPS (+3.3%), with p95 30.2 versus 30.6 ms. The two-instance result does not imply linear scaling. Rejection-only median RPS was 1496 improved and 1480 original; those figures are separate from admission throughput.

## Correctness, Lua calls, memory and metrics

| Check | Original | Improved |
|---|---|---|
| 200 concurrent fixed-window checks, limit 100, separate trial | 100 HTTP 200, 100 HTTP 429, no fallback or transport errors, over-admission 0 | 100 HTTP 200, 100 HTTP 429, no fallback or transport errors, over-admission 0 |
| 20 admitted checks after script warmup, one policy | 39 `EVALSHA` + 1 `EVAL` = 40 script calls | 20 `EVALSHA` + 0 `EVAL` = 20 script calls |
| 20 admitted checks after script warmup, three policies | 117 `EVALSHA` + 3 `EVAL` = 120 script calls | 20 `EVALSHA` + 0 `EVAL` = 20 script calls |

Redis command statistics were reset immediately before each 20-check probe, after a separate warmup check; no load test or other app request was running against Redis. The original still used one `EVAL` per configured script in this probe. The total measured calls per admission were 2 and 6 for original one/three policies versus 1 and 1 for improved. A single successful original quota burst here does **not** negate the original T1 over-admission observation; the original two-phase race is scheduling dependent. T1 recorded 148 allowed of 200 against a user quota of 100 in its different, uncontrolled setup. Its 3,001.3 RPS was entirely non-2xx and is **historical rejection-path evidence**, not part of these matched admission comparisons.

Memory was measured only for the improved key format. Each algorithm used the same `memrule` policy ID, 1,000 identities of equal length, 10 accepted requests per identity, and a one-hour window. Redis `MEMORY USAGE` was summed across exactly 1,000 quota keys. Redis `used_memory` was sampled before and after population; it includes allocator, script, client and fragmentation effects and is not a pure algorithm-state measure.

| Strategy | Accepted / keys | Sliding-log entries | Sum of `MEMORY USAGE` | Bytes/key | Redis process `used_memory` delta |
|---|---:|---:|---:|---:|---:|
| Fixed Window Counter | 10,000 / 1,000 | 0 | 136,000 B | 136 | +162,224 B |
| Sliding Window Log | 10,000 / 1,000 | 10,000 | 648,000 B | 648 | +479,664 B |
| Token Bucket | 10,000 / 1,000 | 0 | 213,608 B | 213.6 | +57,992 B |
| Sliding Window Counter | 10,000 / 1,000 | 0 | 192,000 B | 192 | −12,672 B |
| Leaky Bucket | 10,000 / 1,000 | 0 | 199,536 B | 199.5 | +2,000 B |

The negative Redis process-memory delta after Sliding Window Counter illustrates why process-level before/after memory cannot be read as algorithm memory. Key names are identical in length across these five improved scenarios; comparisons with the original version's shorter, un-hashed key format are not made.

In the improved app, 15 known requests against a limit-10 policy yielded 10 HTTP 200 and 5 HTTP 429, and the Prometheus allowed/rejected counters increased by 10/5. The same 10/5 counter deltas were observed when each request matched three policies. This verifies that the final decision is counted once per request in these cases.

A controlled Token Bucket probe used `limitRequests=20`, `windowSeconds=1`, `burstCapacity=30` and a stored empty bucket. After about one second, the improved response showed 21 remaining and the original 29, capped at capacity. A second, approximately half-second probe avoided the cap: improved stored 10.77 tokens after one admission versus original 16.78. This is consistent with the improved 20/s versus original 30/s refill formulas. Timing includes Docker command and HTTP overhead, so these are functional probes rather than precision rate estimates. Capacity remained 30 in both versions.

## Invalid attempts and limits

The JSONL retains four invalid diagnostic rows. Two initial improved correctness attempts each had 100 HTTP 200, 98 HTTP 429 and 2 client transport errors using the high-concurrency `fetch` path. Repeating the whole isolated trial with fresh HTTP connections gave 100/100 and zero errors; no individual ambiguous mutating check was replayed. The initial original correctness attempt included 53 fallback responses during its lazy Redis connection startup; the probe did not record which status codes carried those flags, so its 100/100 status count cannot establish 100 quota admissions. Warming on a separate identity and flushing the isolated state gave the valid 100/100 result. The first improved half-second refill probe wrote to an old policy revision key after policy recreation; the corrected active-revision probe produced the reported 10.77-token result. These rows are marked `valid:false` and excluded from claims.

The test used a single host, one Redis primary, short measured periods, and no production traffic. The client load generator shared host CPU with Docker; run variation remained material even after longer measurements. Redis `FLUSHDB`, `CONFIG RESETSTAT`, and `KEYS` were used **only** on the dedicated T7 Redis container. No T6 data was reset. There is no multi-host, high-availability, exactly-once, or production-capacity claim. The original and improved images use different dependencies as required by their respective checked-out sources; runtime Node and Redis versions, payloads, network and load settings were matched.

The inherited `scripts/bench.js` remains as historical code but retains its original state-reuse and status-count limitations. Use `scripts/benchT7.js` and its JSONL output for controlled comparisons. The archived original image's unchanged production dependency install reported six advisories; it was used only in the isolated local benchmark and was removed afterward.

## Reproduction commands

```sh
# Export the original commit without changing its branch.
mkdir -p /tmp/drl-t7-original
git -C ~/Rate_Limiter archive 8586588160cd771d90430989bf0230c453ec4139 | tar -x -C /tmp/drl-t7-original
docker build -t drl-t7-original:8586588 /tmp/drl-t7-original

# In this repository, create /tmp/drl-t7.env with private POSTGRES_PASSWORD and ADMIN_API_KEY.
# The file must be mode 0600; do not commit or print its values.
docker compose --project-name drl_t7 --env-file /tmp/drl-t7.env \
  -f docker-compose.yml -f scripts/bench-t7.override.yml up -d --build --scale app=2
node scripts/benchT7.js                         # full run; refuses to overwrite existing raw results
T7_PHASE=long-variation node scripts/benchT7.js # repeat selected high-variation scenarios
T7_PHASE=refill-check node scripts/benchT7.js
T7_PHASE=refill-half-second node scripts/benchT7.js
T7_PHASE=metrics-three node scripts/benchT7.js
node scripts/summarizeBenchT7.js
```

If a run stops midway, use an appropriate resume phase such as `T7_PHASE=resume-improved`, `T7_PHASE=correctness-original`, or the targeted phases above; inspect the JSONL first to avoid duplicating valid rows. In the measured environment, Ubuntu's temporary user-scoped Compose plugin was supplied with `DOCKER_CONFIG=/tmp/drl-t6-docker-config`; see [`implementation-t6.md`](implementation-t6.md). The performance harness creates original containers on the isolated T7 network and stops improved app containers during original timing runs. It never edits the original source tree or T6 resources. The temporary env file and original YAML mount are outside this repository.
