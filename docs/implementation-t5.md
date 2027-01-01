# T5 — Correctness and security follow-up

Implemented from clean commit `e371d9784dc20a05b55ae721d99bf0253f2bb0bb` after plan approval. No commit or push was made. The owner previously confirmed modification permission in `docs/implementation-t2.md`.

## Changes

- `src/middleware/rateLimitMiddleware.js` uses the full mounted request path from `originalUrl`, excluding the query. `src/routes/checkLimit.js` normalizes a submitted endpoint the same way. Exact endpoint policy matching now agrees across both APIs.
- `src/redis/keyBuilder.js` uses a `rl:v2` key layout. Scope, policy ID, and revision are independently base64url encoded; identities are deterministic SHA-256 digests. This distinguishes `a:b` from `a_b`, separates revisions, and keeps raw user IDs, endpoint paths, and API keys out of Redis key names. API keys are hashed without a salt so independent instances derive the same key. SHA-256 is deterministic pseudonymization, not encryption. The new key format resets existing quota state; old keys are left to expire through their existing TTLs.
- `src/config/schema.js` adds bounded Zod input validation for check requests: user IDs up to 256 characters, API keys up to 512, endpoint paths up to 2048, and methods up to 32. Policy IDs are bounded at 128 and policy endpoint paths at 2048. `src/app.js` explicitly retains Express's existing 100 KB JSON body limit. Malformed check input and middleware identity headers return 400; oversized JSON returns 413. Valid direct-check defaults and response contracts remain unchanged.
- `src/routes/checkLimit.js` no longer logs identity fields. Request error handlers in that route, the middleware, `src/core/rateLimiterService.js`, and the Express fallback avoid logging raw error objects that could contain submitted identities. `src/policies/validation.js` defines PATCH fields without a default: Zod 4 would otherwise insert `enabled: true` into a partial update, potentially re-enabling a disabled policy.
- `package.json` and `package-lock.json` move Express from resolved 4.22.2 to 4.22.3, its `qs` dependency from 6.15.5 to 6.16.3, and Zod from 3.25.76 to 4.6.7. This was an explicit production dependency update, not `npm audit fix --force`.
- `test/integration/requestSecurity.test.js` adds six tests for endpoint parity, key isolation and hashing, direct-check defaults, Zod 4 policy and PATCH behavior, 400/413 handling, and log redaction.

## Dependency audit

| Command | Before | After |
|---|---|---|
| `npm audit --omit=dev --json` | 3 findings: 1 high, 2 moderate (Zod, Express/qs) | 0 findings |
| `npm audit --json` | 12 findings: 3 high, 9 moderate | 9 findings: 2 high, 7 moderate |

The remaining full-audit findings are in development tooling: Testcontainers and its `undici`, `@fastify/busboy`, `dockerode`, `uuid`, `glob`, and `minimatch` paths, plus Autocannon's `hyperid`/`uuid` path. They are absent from the production-only audit. Autocannon's proposed fix is a major upgrade to 9.0.0; changing the test and benchmark stack was not needed to secure the production dependency tree and was left for separate compatibility review. Development tooling still processes local test containers and benchmark traffic, so the findings are not dismissed as harmless.

## Verification and limits

- Targeted command: `npm run test:all -- --runTestsByPath test/integration/requestSecurity.test.js --silent` — 6/6 passed.
- Complete command: `LOG_LEVEL=fatal npm run test:all -- --silent` with Docker and loopback access — 9 suites, 74/74 passed, including all 68 existing tests. The first sandboxed attempt could not reach Docker; rerunning with access succeeded. Simulated Redis and database failure logs in existing tests were expected.
- Final `git diff --check` passed. Changed files: `TASKS.md`, `package.json`, `package-lock.json`, `src/app.js`, `src/config/schema.js`, `src/core/rateLimiterService.js`, `src/middleware/rateLimitMiddleware.js`, `src/policies/validation.js`, `src/redis/keyBuilder.js`, `src/routes/checkLimit.js`, this report, and `test/integration/requestSecurity.test.js`.
- Existing atomic Lua admission, five algorithms, revision-specific state, PostgreSQL CRUD, and serialized cache refresh were exercised by the full suite. No final benchmark or deployment test was run.
- Hashes conceal literal identity strings in key names but do not prevent offline guessing of low-entropy identities by someone who can read Redis keys. The check API still trusts caller-supplied identities, as documented in the requirements.
