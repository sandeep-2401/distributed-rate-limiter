# T6 — Containerized integration verification

## Scope and environment

Started from clean commit `94958ac2592940b5a3bee6e7082cbebe2ac7e38e`. The owner approved T6 and installation of Ubuntu's Compose package. Host: Ubuntu 26.04.1 LTS, Docker Engine/CLI 29.1.3, Node 24.13.0. Image: `node:20-alpine` (runtime logged Node 20.20.0), Redis 7 Alpine, PostgreSQL 16 Alpine. No final benchmark was run.

`docker compose` was initially unavailable. `sudo -n apt-get install -y docker-compose-v2` failed because interactive authentication was required; direct `apt-get install` failed on the dpkg lock without root. The approved Ubuntu package `docker-compose-v2_2.40.3+ds1-0ubuntu1_amd64.deb` was instead downloaded with APT and extracted under `/tmp`. A temporary `DOCKER_CONFIG=/tmp/drl-t6-docker-config` supplied its CLI plugin. `docker compose version` then reported `2.40.3+ds1-0ubuntu1`. No system package, Docker Engine or package repository was changed.

The isolated Compose project was `drl_t6`. `/tmp/drl-t6.env` held randomly generated `POSTGRES_PASSWORD` and `ADMIN_API_KEY` with mode 0600 and `POLICY_REFRESH_MS=1000`. Values were not printed or written to the repository. Compose created only `drl_t6_default`, `drl_t6_postgres_data`, and `drl_t6_redis_data`. The app replicas were independently running containers on separate ephemeral `127.0.0.1` ports. Redis and PostgreSQL had no published host ports and shared the internal network with the apps. Both dependency health checks reached `healthy` before initial app startup. The app itself has no Docker health check; `/health` reports cache readiness/staleness but is not a deep dependency probe.

## Commands and configuration

The principal commands were:

```sh
apt-get download docker-compose-v2                 # in /tmp
dpkg-deb -x docker-compose-v2_2.40.3+ds1-0ubuntu1_amd64.deb /tmp/drl-t6-compose
DOCKER_CONFIG=/tmp/drl-t6-docker-config docker compose version
DOCKER_CONFIG=/tmp/drl-t6-docker-config docker compose --project-name drl_t6 --env-file /tmp/drl-t6.env config --quiet
DOCKER_CONFIG=/tmp/drl-t6-docker-config docker compose --project-name drl_t6 --env-file /tmp/drl-t6.env build app
DOCKER_CONFIG=/tmp/drl-t6-docker-config docker compose --project-name drl_t6 --env-file /tmp/drl-t6.env up -d --no-build --scale app=2
DOCKER_CONFIG=/tmp/drl-t6-docker-config docker compose --project-name drl_t6 --env-file /tmp/drl-t6.env run --rm --no-deps app node scripts/seedPolicies.js
DOCKER_CONFIG=/tmp/drl-t6-docker-config docker compose --project-name drl_t6 --env-file /tmp/drl-t6.env port --index 1 app 3000
DOCKER_CONFIG=/tmp/drl-t6-docker-config docker compose --project-name drl_t6 --env-file /tmp/drl-t6.env port --index 2 app 3000
LOG_LEVEL=fatal npm run test:all -- --silent
```

The HTTP scenarios ran through a temporary `/tmp/drl-t6-check.mjs` script, invoked as `node /tmp/drl-t6-check.mjs <app-port-1> <app-port-2> live`. The same script used `redis-down`, `redis-recovered`, `postgres-down`, `postgres-recovered`, `persisted`, `seed-edit`, and `seed-verified` phases. Ports came from the two `docker compose port --index` commands. Outages and recovery used targeted `docker stop --timeout 10 drl_t6-redis-1`, `docker start drl_t6-redis-1`, `docker stop --timeout 10 drl_t6-postgres-1`, and `docker start drl_t6-postgres-1`. PostgreSQL recreation used `docker compose --project-name drl_t6 --env-file /tmp/drl-t6.env up -d --no-deps --force-recreate postgres` with the temporary `DOCKER_CONFIG`. The script and credentials stayed in `/tmp` and are not repository artifacts.

`docker-compose.yml` changed the app binding from fixed `3000:3000` to `127.0.0.1::3000`, enabling two replicas without a port collision, and removed Redis's unnecessary host port. PostgreSQL was already internal. Host app ports changed on recreation, so clients must query `docker compose port` again. The image built successfully; `npm ci --omit=dev` inside the build reported 133 packages installed and zero vulnerabilities. Compose warned that Buildx was missing and used Docker's default builder successfully.

## Observed integration results

All checks below used live HTTP requests to the two container ports. Test policies and identities were isolated under `t6` names. The fixed-window concurrency test used a one-hour window to avoid a boundary crossing; it was a correctness count, not a throughput measurement.

| Scenario | Observed result |
|---|---|
| Health, demo route, metrics | Both `/health` endpoints returned 200 and `policyCache: ready`; `/api/ping` returned 200; `/metrics` returned 200 and contained `ratelimit_requests_allowed_total`. |
| Explicit seed | First and second seed runs left exactly 5 database rows, all revision 1. After changing seeded `endpoint-catalog` from limit 500 to 501 (revision 2), another seed retained 501 and revision 2. |
| Five strategies | Dedicated endpoint policies for `fixedWindowCounter`, `slidingWindowLog`, `tokenBucket`, `slidingWindowCounter`, and `leakyBucket` each returned 200 on app 1 then 429 on app 2 after cache refresh. |
| Shared fixed-window quota | One 100-request policy received 200 concurrent checks split evenly across both app containers: exactly 100 HTTP 200, 100 HTTP 429, and 0 HTTP 503. Redis stored counter value 100. |
| Atomic multi-policy rejection | With a wide limit 2 and tight limit 1, status sequence was 200, 429. After disabling the tight policy, the next statuses were 200, 429. The rejected request had not consumed the wide policy's second slot. |
| CRUD and cache | List/read returned 200, missing admin key 401, delete 204, subsequent read 404. A policy created on app 1 became enforced on app 2 after its periodic refresh. |
| Revision reset | A limit-1 policy returned 200 then 429. Changing its strategy increased revision 1 to 2; its next request returned 200 from fresh state. App 2 later observed the revised policy. |
| Redis outage | With isolated Redis stopped, catalog returned 200 with `fallback: true` and payments returned 503 with `fallback: true`. After Redis restart, a catalog check returned 200 without fallback. |
| PostgreSQL outage | After the fix below, both app containers stayed running. `/health` returned 200 with `policyCache: stale`; cached quota rejection returned 429; admin list returned 503. PostgreSQL restart restored `ready` health and a 200 policy read. |
| Persistence | App 1 was restarted; PostgreSQL was then recreated using the existing `drl_t6_postgres_data` volume. App 2 still read the revision-2 `slidingWindowLog` policy with HTTP 200. |
| Graceful shutdown | `docker stop --timeout 15 drl_t6-app-1` produced exit code 0; logs showed SIGTERM and closed Redis/PostgreSQL connections. App 1 was restarted. |

An immediate app-2 check after creating the first algorithm policy returned 200 instead of the expected 429 because its snapshot had not refreshed yet. Repeating after the configured one-second refresh interval returned 429. This confirms the documented eventual consistency window; it was not treated as strict instantaneous convergence.

## Failure found and minimal fix

The first PostgreSQL stop caused both apps to crash and restart. `pg.Pool` emitted an unhandled error from an idle client outside a query. A restart during the database outage then failed initial snapshot loading, so stale-cache behavior could not work. `src/policies/repository.js` now registers a pool `error` listener that logs only the error type. `test/integration/poolFailure.test.js` asserts the emitted error is handled and its connection detail is not logged. The production image was rebuilt and only app containers were recreated. Repeating the PostgreSQL outage then produced the stale-cache and recovery results above.

A `docker compose stop redis` invocation stalled before stopping Redis and was terminated; targeted `docker stop --timeout 10 drl_t6-redis-1` completed. Redis was subsequently restarted and verified healthy. No unrelated container or volume was stopped or removed.

## Final verification and limitations

The new targeted pool test passed 1/1. The complete final Jest run passed **75/75 tests across 10 suites**, including all 74 pre-existing tests. `git diff --check` passed. Changed files were `docker-compose.yml`, `src/policies/repository.js`, `test/integration/poolFailure.test.js`, `TASKS.md`, and this report. No credentials were committed or printed; no commit or push was made.

The isolated `drl_t6` containers and named volumes were left running and intact after recovery. Compose remains a temporary user-scoped plugin because system APT installation was blocked by sudo authentication. Dynamic app ports must be rediscovered after recreation. PostgreSQL outage logging is verbose at a one-second refresh interval; production default is ten seconds. Redis and PostgreSQL remain single-instance dependencies. T6 did not run a final throughput or latency benchmark, inspect metric counter arithmetic, or verify two separate app *hosts*.
