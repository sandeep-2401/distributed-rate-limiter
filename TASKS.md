# Tasks — Two-day implementation checklist

Read AGENTS.md and REQUIREMENTS.md first. Work sequentially; do not generate the whole project in one go. Updated after the source audit at commit `8586588`; verify the checkout and runtime results. Check items only after verifying them. Keep a stable Git checkpoint after each verified phase (commits by the owner or on explicit request).

## Day 1 — Baseline, atomic engine and algorithms

### T0 — Read-only repository audit (required first)
- [ ] Inspect license/reuse permission, package scripts, directory structure, resolver, strategy interfaces, Lua scripts, tests, metrics, Docker and benchmark workload.
- [x] Report actual file/function locations, current check/commit semantics and confirmed limitations; distinguish assumptions from verified findings.
- [x] Identify minimal changes for the three improvements and any blockers. Do not edit code until the audit has been reviewed.

Gate: reuse permission confirmed or use a separately authorized implementation; scope and plan agreed.

### T1 — Record baseline
- [ ] Confirm reuse permission before implementation; source review found no explicit license.
- [ ] Preserve original benchmark output as-is, but label its known limitations. Use a separate reproducible harness for fair before/after measurements; do not change baseline application logic.

- [ ] Record original commit SHA, clean working-tree state, runtime/dependency versions and relevant hardware.
- [ ] Start the original service using its existing documented commands, install dependencies as appropriate and run original tests.
- [ ] Run an original Autocannon workload against /check-limit; record exact config, p50/p95/p99, throughput, allow/deny/unexpected errors, and Redis script invocations if measurable.
- [ ] Verify a two-instance shared-state test and attempt a mixed-policy partial-consumption/TOCTOU test. Do not assert that a race was reproduced if it was not.
- [ ] Keep baseline output separate from implementation results.

Gate: baseline documented; no fabricated values. If Docker or original tests fail, report the blocker before altering the benchmark. 

### T2 — Combined Lua evaluation
- [x] Inspect actual two-phase implementation and identify which operations can be shared rather than duplicated.
- [x] Implement one Lua invocation with read-only evaluation of all matched rules, followed by commit only when all pass.
- [x] Validate all inputs and expected key types before writes; use one Redis clock value, unique sliding-log members, and correct expiry.
- [x] Preserve old result metadata and fallback semantics with explicit handling of unknown/infrastructure outcomes.
- [x] Wire both the standalone check and middleware paths to the same combined engine.
- [x] Test allowed, rejected, no-matching-rule and mixed-strategy cases for the three existing algorithms; warm script loading.
- [x] Test a request rejected by a later policy leaves other quotas available.
- [x] Send concurrent requests to two instances; verify combined accepted count respects exact quotas and other applicable quotas reflect only accepted requests.
- [x] Confirm one normal successful warmed script invocation, no blind retries, and no regression in full tests.

Gate: real Redis integration/concurrency tests pass; no partial quota consumption on normal rejection. Do not call an approximate counter exact. No Redis Cluster work.

### T3 — Add Sliding Window Counter and Leaky Bucket
- [x] Extend strategy registration, rule validation and algorithm tests according to the existing conventions.
- [x] Implement both algorithms inside the combined Lua engine using Redis TIME and suitable expiry.
- [x] Include exact edge cases for window transitions, fractional occupancy/refill, saturation, rejection and positive retry calculation.
- [x] Confirm the three inherited strategies still pass.

Gate: five strategies detected and functional through the existing check API; tests pass. Leaky Bucket meters only, no queue.

## Day 2 — Dynamic policies, integration and evidence

### T4 — PostgreSQL-backed policy management
- [x] Add pg, small SQL schema/init, environment settings, and a PostgreSQL service in Docker Compose.
- [x] Map records to the existing rule format; seed initial YAML policies without overwriting later changes.
- [x] Implement protected POST/GET/PATCH/DELETE /policies endpoints with parameterized SQL and input validation.
- [x] Define fresh quota semantics on policy update and isolate revised state keys; ensure deleted IDs cannot collide with old state.
- [x] Verify valid CRUD, invalid fields, missing auth, duplicate/unknown IDs, DB outage errors and restart persistence.

Gate: policies can be modified at runtime and persist after application restart.

### T5 — Simple local policy cache
- [x] Load a complete snapshot at startup; use it during evaluation instead of SQL.
- [x] Schedule configurable periodic refresh (10 seconds default); refresh promptly after admin mutations.
- [x] Serialize/coalesce refreshes and keep the previous valid snapshot on a refresh failure.
- [x] Test two instances observe updated policies after refresh; no per-check SQL lookups; service does not accept checks before initial snapshot.
- [x] Document eventual consistency, policy-update quota reset and DB-outage stale configuration.

Gate: cache tests pass; no Pub/Sub or extra synchronization service.

### T6 — Integration and regression
- [x] T5 correctness/security pass: fix mounted endpoint matching, collision-free private Redis keys, raw API-key logging, request validation/body limits, and production dependency advisories; add focused regressions and verify the full suite.
- [ ] Complete the focused regression fixes in REQUIREMENTS.md section 8; implement related fixes earlier when touching the same component.
- [x] Test exact admission counts, not merely upper bounds; detect unexpected HTTP errors separately.
- [ ] Verify endpoint matching, token refill, fallback precedence, identity isolation, metric counts, redaction and two actual app processes.

- [x] Start a fresh Docker Compose deployment including PostgreSQL and Redis.
- [x] Verify health, metrics, check-limit, demo middleware and admin CRUD.
- [x] Run all original and new unit, integration and concurrency suites.
- [x] Confirm Redis outage behaviour for both fallback modes and distinguish 429 quota rejection from infrastructure errors.
- [x] Review diff for scope creep, unsafe SQL, secret leakage, and any unintended API changes.
- [x] Verify two app containers, shared quota, atomic rejection, cache convergence, revision reset, explicit seed idempotence, persistent PostgreSQL volume, outage recovery, and graceful shutdown; record results in `docs/implementation-t6.md`.

Gate: deployable, testable service; unresolved failures listed explicitly rather than hidden.

### T7 — Comparative benchmarks
- [x] Compare original and combined Lua with matched configs/workloads, same environment, warmup and run duration. Use 3 repetitions if practical; preserve raw output and report variability.
- [x] Run correctness workloads separately from throughput workloads. Use an isolated key namespace and stable windows.
- [x] Compare five algorithms with stated parameters and key cardinality; measure latency, request rate, errors and Redis memory. Report semantic differences.
- [x] Record actual results including worse outcomes. Calculate throughput change = (new - old)/old * 100; latency reduction = (old - new)/old * 100. Distinguish measured benchmarks from theoretical script invocation reduction.
- [x] Optionally benchmark 1 vs 2 app instances only after mandatory tests/benchmarks are complete.

Gate: reproducible benchmark commands, raw results, and a concise baseline/final comparison; no invented metrics.

### T8 — Documentation and owner review
- [x] Update README with setup, configuration, API examples, five algorithms, data flow, combined Lua, policy CRUD/cache and limitations.
- [x] Document original attribution and accurately distinguish inherited features from new contributions.
- [x] Add benchmark methodology/results and commands to reproduce.
- [x] Explain which files implement each improvement, the exact concurrency bug addressed, why caching avoids per-check SQL, and algorithm trade-offs.
- [x] Review final diff and all acceptance criteria. Record incomplete tasks explicitly.

Gate: three contributions work and can be explained confidently in an interview.

## Stop rule

If time runs short, prioritize a working atomic engine, dynamic policy CRUD with cache, and the five algorithms. Do not hide an unverified feature. Drop optional deployment/benchmark polish first. Never add GCRA, Pub/Sub, Grafana or other deferred technologies to fill time.

## Suggested next agent prompt

Read AGENTS.md, REQUIREMENTS.md, TASKS.md and technical-analysis.md. The read-only source audit is complete at commit 8586588; reuse permission and runtime baseline are still pending. Start with T1 only after confirming the checkout and permission. Run original tests and benchmarks in isolated local services, record failures and raw results, and reproduce the single-policy admission bug and mixed-policy partial commit if possible. Do not modify implementation files. Report results and wait for approval before T2.

## Suggested implementation prompt (repeat per task)

Read AGENTS.md, REQUIREMENTS.md and TASKS.md. Implement only task [TASK ID] and its acceptance criteria. First give a concise plan referencing actual files. Preserve existing interfaces and tests, run relevant verification, summarize the diff and results, and mark completed items only after they pass. Flag any blockers or scope changes. Stop after this task.
