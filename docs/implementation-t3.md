# T3 implementation report

## Scope and repository state

T3 extends the atomic combined Redis script from three strategies to five. The starting checkout was clean at commit `f8da1d9ebe050a1de751a61f3fd252cb7f610276`. The repository owner authorized the changes. No PostgreSQL, policy CRUD, caching, dependency updates, benchmark changes, commit, or push were made.

## Changed files

| File | Purpose |
| --- | --- |
| `src/lua/combinedRateLimit.lua` | Adds Sliding Window Counter and Leaky Bucket evaluation and commitment while retaining the single Redis script decision. |
| `src/app.js` | Registers both names for the existing application strategy check. They execute only inside the combined script. |
| `src/config/schema.js` | Accepts both strategy names in YAML policy validation. |
| `src/core/rateLimiterService.js` | Accepts both names during pre-execution validation without changing the HTTP response shape. |
| `test/concurrency/fiveAlgorithms.test.js` | Adds 14 real-Redis tests for algorithm behaviour, atomicity, configuration, and the public check API. |
| `TASKS.md` | Marks T3 complete after verification. |
| `docs/implementation-t3.md` | Records design and observed results. |

The three inherited JavaScript adapters remain unchanged. Production requests still resolve rules in JavaScript and call `combinedRateLimit` once. Both new strategy names are registered for validation; their execution is in Lua alone.

## Redis state and formulas

Let `L` be `limitRequests`, `W` be `windowSeconds × 1000` milliseconds, `C` be `burstCapacity` or `L`, and `t` be the single Redis `TIME` sample for the request. Both strategies use one Redis hash per policy identity, so state size is O(1).

### Sliding Window Counter

The hash fields are `current`, `previous`, and `windowStartMs`. The window start is aligned to `floor(t / W) × W`. `current` and `previous` are nonnegative integer counts of accepted requests. With `e = t − windowStartMs`, the estimate is:

```text
estimated = current + previous × (1 − e / W)
allow when estimated + 1 ≤ L
remaining = max(0, floor(L − estimated − 1))
```

The incoming request is included in the admission check. If zero windows have elapsed since stored state, both counters remain. If one has elapsed, the old `current` becomes `previous` and `current` becomes zero. After two or more elapsed windows, both become zero. These transitions are calculated during the read-only phase and written only on a successful combined commitment.

For rejection, the script first solves for the point where the previous window's weight decays enough within the current window. If that cannot admit the request before the boundary, it checks the new window. When the current count becomes the next window's previous count and still blocks admission, the retry includes the extra decay time in that next window. The result is rounded upward to a positive millisecond value. The admission comparison remains strict, without an epsilon that could permit excess requests.

After a successful commit, `PEXPIRE` is set to `2 × W`. A count accepted near the beginning of its current window can influence the estimate until the end of the next window. Two full windows of retention from the commit cover that contribution, with possible harmless over-retention for later commits. This algorithm remains an approximation of a rolling count and can make a different decision from Sliding Window Log.

### Leaky Bucket

The hash fields are `level`, `lastSec`, and `lastMicro`. `level` is fractional occupancy after the last accepted request. For elapsed Redis time `Δ` in milliseconds:

```text
leakRate = L / W
recoveredLevel = max(0, storedLevel − Δ × leakRate)
allow when recoveredLevel + 1 ≤ C
remaining = max(0, floor(C − recoveredLevel − 1))
retryAfterMs = ceil((recoveredLevel + 1 − C) / leakRate) on rejection
```

Capacity defaults to `limitRequests`. Rejected requests are neither queued nor written to the hash. On admission, the script writes `recoveredLevel + 1` and the Redis timestamp. TTL is `ceil(C / leakRate) + 1` milliseconds, calculated before any writes. Since a committed level is at most `C`, the state remains present through its natural drain time. The extra millisecond protects the boundary against rounding. Retry time is rounded up and never returned as zero for a rejection.

## Atomicity and validation

The script still validates all policy arguments, duplicate keys, and Redis key types before evaluation. It now also rejects incomplete or malformed hash state for both new strategies before entering the commit loop. The existing Token Bucket branch was tightened to reject a hash missing all three expected fields rather than treating that existing hash as fresh state. Sliding Window Counter checks integer counts and an aligned, non-future window start. Leaky Bucket checks finite nonnegative occupancy and a valid stored timestamp. Expiry values are checked before any policy writes.

The script evaluates every matching policy without writes. A normal quota rejection returns the first rejecting policy and consumes no quota from the others. If every policy allows, the script commits all calculated states in the same Redis Lua execution. This preserves T2's single-primary atomic admission guarantee. Redis Lua does not roll back earlier writes if an unexpected runtime error occurs after the commit loop begins. The prevalidation reduces ordinary causes of such an error but cannot eliminate resource failures.

## Tests and observed results

The T3 suite uses Redis 7 through the existing Testcontainers setup with two independently connected service clients. Its 14 tests cover weighted admission including the incoming request, zero/one/multiple elapsed windows, retry both to and across a window boundary, state TTL, fresh and saturated Leaky Bucket, elapsed-time recovery, fractional occupancy, concurrent single-slot admission on both strategies, malformed state before another policy writes, all-five-policy rejection without partial consumption, configuration schema acceptance, and `POST /check-limit` acceptance.

| Command | Actual result |
| --- | --- |
| `LOG_LEVEL=fatal npm run test:concurrency -- --runInBand --silent` | 3 suites passed, 30 tests passed, 0 failed. This was before the final schema and tighter retry assertions. |
| `LOG_LEVEL=fatal npm run test:all -- --silent` | Final run: 7 suites passed, 58 tests passed, 0 failed, 0 snapshots, 10.725 seconds. |
| `git diff --check` | Passed with no whitespace errors. |

All 44 pre-existing tests remain passing. No throughput benchmark was run in T3, as requested.

## Decisions and limitations

- Sliding Window Counter uses a weighted estimate. It does not claim the exact accepted-request count of Sliding Window Log.
- Admission uses strict floating-point comparison. Retry times are rounded conservatively upward; near an equality boundary, a caller may wait up to an additional millisecond. Floating-point representation can also cause a conservative rejection near an exact boundary.
- Redis `TIME` is the only clock used by the script. A stored future Sliding Window Counter start is rejected as malformed state. The Leaky Bucket clamps negative elapsed time to zero, preserving occupancy if Redis time moves backward.
- The service's existing 32-policy bound and response fields are unchanged. The combined script remains the only production admission path for all five strategies.
- The previously documented endpoint path matching, key normalization, and logging issues remain outside T3.
- Tests exercise real Redis and two service objects with separate Redis clients. They do not simulate Redis failover or prove exactly-once behaviour after an ambiguous network failure.

## Git diff summary

Before adding this report and updating `TASKS.md`, four tracked implementation files had 92 insertions and 6 deletions. The new 14-test file was untracked and therefore absent from `git diff --stat`. This report and the checklist update add documentation changes only. The working tree remains uncommitted. Suggested commit message is `Add sliding window counter and leaky bucket to atomic Redis engine`.
