# Agent instructions — Distributed Rate Limiting Engine

## Mission

Extend the existing rate limiter with exactly three improvements:
1. Sliding Window Counter and metering-based Leaky Bucket.
2. Atomic multi-policy evaluation in one Redis Lua script.
3. PostgreSQL-backed runtime policy CRUD with a simple local cache.

The deadline is 1–2 days. Prefer the smallest correct change over a redesign. Read REQUIREMENTS.md and TASKS.md before working. The requirements document defines expected behaviour; the task document defines implementation order and acceptance tests. Treat the repository's actual code and tests as the source of truth for existing behaviour.

## Fixed stack

- JavaScript (existing ECMAScript modules), Node.js, Express.
- Redis 7, ioredis, Lua, Redis TIME, EVALSHA via the existing script-loading approach.
- PostgreSQL using the native pg driver; no ORM.
- Existing Docker Compose, Prometheus, Jest, Testcontainers, Autocannon, Zod and Pino.

Do not introduce TypeScript, Prisma, a new framework, Redis Pub/Sub, GCRA, queue workers, Kubernetes, Redis Cluster, Grafana, a frontend, or extra services. Keep NGINX optional and out of the critical path. Ask before introducing any nonessential dependency or widening scope.

## Audited repository context

Source review at commit `8586588` (technical-analysis.md); no tests or benchmarks were executed. Verify the checkout matches before proceeding. Existing entry points: `src/server.js`, `src/app.js`; orchestration: `src/core/rateLimiterService.js`, `src/core/ruleResolver.js`; adapters: `src/algorithms/`; scripts: `src/lua/`; Redis registration and keys: `src/redis/client.js`, `src/redis/keyBuilder.js`; validation: `src/config/schema.js`; tests: `test/`; benchmark: `scripts/bench.js`. Preserve existing Zod and Pino rather than adding replacements. The report found no explicit reuse license; obtain author permission before derivative implementation or publication.

## Before editing

- Inspect package.json, source tree, rule resolver, strategies, Lua scripts, tests, Docker files and benchmark entry points. Do not invent paths, commands or implementation details.
- Check the actual license and reuse permission before extending or redistributing the existing work. Preserve notices, authorship and attribution. Do not remove history or claim inherited code as new work.
- Report existing architecture, confirmed issues, and the proposed minimal changes. Obtain approval for any substantial deviation from the specification.
- Save the original commit identifier and obtain a reproducible baseline. Do not mutate the original for a benchmark advantage.

## Coding rules

- Reuse the existing architecture, public API, scope names, strategy names and response contract where possible. Preserve working middleware, health/metrics endpoints and failure handling. Avoid unrelated renaming or formatting.
- Keep one Express application. Use existing resolver/strategy abstractions where useful; do not add a generic framework for five algorithms.
- Use small, readable modules and concise comments for non-obvious algorithm math or Lua invariants.
- Use Redis for consumption state, PostgreSQL for policy configuration, and local memory only for policy configuration snapshots. Never use local quota counters for distributed decisions.
- Validate inputs, policy configurations and Redis key/argument layout before mutating quota state. Redis scripts prevent interleaving but do not roll back on runtime errors.
- Use one Redis TIME value per combined evaluation. Do not introduce application-clock-based quota calculations.
- Do not automatically replay a potentially executed mutating check after an ambiguous connection failure. A timeout is not proof that Redis did not execute it.
- Keep administrative endpoints authenticated with an environment-provided key. Never hardcode or commit secrets. Treat submitted identities as trusted service inputs, not verified end-user authentication.
- Keep parameterized SQL, bounded request bodies, appropriate Redis TTLs and existing bounded-cardinality metrics. Do not log raw API keys.
- Change or add tests with every feature. Never weaken or delete a test merely to obtain a green result; explain any intentional contract change.

## Work cycle

For each task:
1. Read the relevant existing code and acceptance criteria.
2. Briefly state the plan, files to touch and relevant risks.
3. Implement only the approved task.
4. Run relevant tests and, when practical, the existing full suite.
5. Review git diff for accidental changes.
6. Report changes, commands, observed results, unresolved issues and how to explain the design in an interview.
7. Mark a task complete in TASKS.md only after verification. Do not commit or push without explicit instructions; suggest a commit message.

If a test cannot run, report why and mark it unverified. Do not fabricate benchmarks, test results, performance claims or production usage. Stop when the three agreed improvements are complete.
