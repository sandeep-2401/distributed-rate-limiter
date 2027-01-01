# T4 — PostgreSQL policies and local snapshots

## Scope and starting point

Implemented against `defef32bc94c681759d6f0bf939b0d528baf1bb5`. T2's combined Redis Lua admission path and T3's five strategies remain in place. PostgreSQL now supplies runtime policy configuration. The YAML `rules` list is retained as an optional, explicit initial seed; starting the server does not import it.

## Schema and persistence

`src/policies/schema.sql` creates one `policies` table. `id` is the primary key. `sort_order` is a database identity used with `id` for deterministic resolution order. The schema constrains scopes, the five strategies, positive limits and windows, optional positive burst capacity, optional fallback mode, and endpoint scope's required endpoint. `enabled` defaults to true. A row's `revision` starts at 1, and `deleted_at` is a tombstone. Schema initialization is idempotent (`CREATE TABLE IF NOT EXISTS`); it is not a general migration framework.

`src/policies/repository.js` maps rows to the existing camelCase rule shape and uses parameterized `pg` queries. `PATCH` locks the row with `SELECT ... FOR UPDATE`, merges and validates the complete policy, then increments its revision in the same transaction. Delete increments revision and sets `deleted_at`. Create on a tombstoned ID increments the prior revision atomically; an active duplicate returns 409. This keeps revisions increasing across concurrent patches and deletion/recreation. Reads order by `sort_order, id`, preserving insertion order for the existing first-match result and fallback behavior.

Run `npm run seed:policies` explicitly with PostgreSQL connection environment (`PGHOST`, `PGPORT`, `PGUSER`, `PGPASSWORD`, `PGDATABASE`) to insert missing policies from `config.yml`. `ON CONFLICT DO NOTHING` makes repeated seeding safe and does not overwrite edits or revive tombstones. `scripts/seedPolicies.js` initializes the schema before seeding.

## Admin API

Every `/policies` route requires `X-Admin-Key` equal to the nonempty `ADMIN_API_KEY` environment value. Startup fails if the value is missing. The key is not logged. Express's JSON body parser retains its default 100 KB limit. Policy input uses Zod and the existing rule schema, plus endpoint scope and 32-bit database integer range checks.

| Method | Path | Success | Body |
| --- | --- | --- | --- |
| POST | `/policies` | 201 | Complete policy, excluding revision |
| GET | `/policies` | 200 | Ordered array of nondeleted policies |
| GET | `/policies/:id` | 200 | Policy object |
| PATCH | `/policies/:id` | 200 | Partial fields, excluding id; merged result is validated |
| DELETE | `/policies/:id` | 204 | No body |

Policy objects include `id`, `scope`, `strategy`, `limitRequests`, `windowSeconds`, optional `burstCapacity`, `endpoint`, `fallbackPolicy`, `enabled`, and response-only `revision`. Missing/invalid key returns 401; invalid input 400; unknown ID 404; active duplicate ID 409; database failure 503. Successful mutations set `X-Policy-Cache-Synced: true|false`. A `false` value means PostgreSQL committed the mutation but the immediate local refresh failed. The response still reports mutation success and its persisted result; the previous valid snapshot remains active until a later refresh. Delete has the same header on its 204 response.

## Runtime and cache lifecycle

`src/server.js` waits for Redis readiness, PostgreSQL schema initialization and a validated initial policy snapshot before listening. An empty successful database result is a valid snapshot. A failed initial load prevents startup. The process then starts a `POLICY_REFRESH_MS` timer, default 10000 ms. `src/policies/cache.js` builds a complete `RuleResolver` from each successful ordered read and replaces the resolver reference once; invalid or failed loads leave the previous resolver intact and set `lastError`. The health JSON adds `policyCache: ready|stale`. Only one refresh reads at a time; ordinary overlapping refreshes coalesce, while a mutation requests another read after any active read completes. Shutdown clears the timer, waits for an active refresh, and closes Redis and PostgreSQL.

In production, `/check-limit` and the `/api` middleware resolve policies from memory, then pass all matches to the unchanged combined Redis Lua engine. No PostgreSQL query is made during normal admission. The existing global fallback setting and scope matching are unchanged. The runtime ignores YAML `rules`; it remains available to the explicit seed command and legacy direct `createApp` tests.

The interval provides eventual consistency **under healthy conditions**, not a guaranteed maximum staleness. Another instance observes a committed change after its next completed refresh, typically one interval plus query time. If PostgreSQL is unavailable after startup, checks continue against the last valid snapshot. Administrative database operations fail with 503 if they cannot persist. The `/health` route reports a stale snapshot but retains the existing HTTP 200 response.

## Redis policy state and transition behavior

`src/redis/keyBuilder.js` includes `:v<revision>` in keys for database policies. Every update starts a fresh quota. Old revision keys remain and expire through their algorithm TTL; no `KEYS` scan or broad deletion occurs. Soft delete and revision-preserving recreation prevent an old key from colliding with a recreated policy, including a strategy change from a string state to a hash state. During the refresh interval, different instances can legitimately enforce different revisions; no instantaneous cross-instance cutover is claimed.

## Files changed

| File | Purpose |
| --- | --- |
| `src/policies/schema.sql`, `repository.js`, `validation.js`, `cache.js` | Schema, parameterized persistence, Zod admin validation, atomic snapshots |
| `src/routes/policies.js` | Protected CRUD API and cache synchronization status |
| `src/server.js`, `src/app.js` | Dependency lifecycle, policy routing, cached resolver, health status |
| `src/redis/keyBuilder.js` | Revision-specific Redis state keys |
| `src/config/schema.js`, `src/config/loadConfig.js` | Optional YAML seed rules while retaining non-policy configuration |
| `scripts/seedPolicies.js`, `package.json`, `package-lock.json` | Explicit seed command and native `pg` dependency |
| `docker-compose.yml`, `Dockerfile` | PostgreSQL service, required environment, packaged seed command |
| `test/integration/policies.test.js` | Real PostgreSQL and Redis integration coverage |
| `TASKS.md` | Verified T4 and T5 checklist status |

## Verification

Environment: Node `v24.13.0`, Docker Server `29.1.3`, Testcontainers with `postgres:16-alpine` and `redis:7-alpine`. The integration suite launches two Express apps with separate PostgreSQL pools and Redis clients, sharing the same containers.

| Command | Observed result |
| --- | --- |
| `env LOG_LEVEL=silent npm run test:all -- --silent` | 8 suites passed, 68 tests passed, 0 failed; 15.729 seconds in the final full run |
| `git diff --check` | No whitespace errors |
| `docker compose version` | Unavailable: Docker CLI reported `unknown command: docker compose` |

The 68 tests comprise the prior 58 plus 10 T4 integration tests. New cases cover valid empty and failed initial snapshots, admin authentication on every endpoint, CRUD and validation, duplicate and unknown IDs, concurrent PATCH without lost updates, revision reset and old/new Redis state types, stale snapshot retention and synchronization header, two-instance refresh convergence, no SQL on normal admission, deterministic seed order and idempotence, serialized refresh, repository restart persistence, and database read/write errors. A test intentionally injects refresh and database failures; their logged errors are expected. The first full run after adding a stale-instance assertion had 67 pass and 1 fail because that request also matched an earlier policy quota. The assertion was corrected to inspect the stale and refreshed revisions directly; the final full suite passed.

## Remaining limitations

- Docker Compose startup and a packaged image were not exercised because the local Docker CLI has no Compose plugin. Testcontainers verified the real PostgreSQL and Redis paths.
- Schema creation is idempotent, but future schema changes need explicit migrations.
- Policy snapshots may remain stale for an unbounded period during PostgreSQL failures. A successful mutation with failed immediate refresh is visible in PostgreSQL before it is active in that instance's cache.
- Old and new revisions can coexist across service instances until refresh. Quota reset on each update is intentional.
- Admin authentication uses one environment-provided shared key. The check API treats submitted identities as trusted service input.
- No final throughput benchmark was run in T4.

## Git diff summary

`git diff --stat` reports 10 tracked files changed, 220 insertions and 22 deletions. Eight new files are untracked: four policy modules, the admin router, seed command, integration test and this document. The tracked changes cover application startup, Redis key construction, configuration, package manifests, Docker files and `TASKS.md`. `git diff --check` reports no whitespace errors. No commit or push was made.
