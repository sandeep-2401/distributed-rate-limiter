import { describe, it, expect, jest } from '@jest/globals';
import { createHash } from 'crypto';
import { createApp } from '../../src/app.js';
import { buildKey } from '../../src/redis/keyBuilder.js';
import { logger } from '../../src/utils/logger.js';
import { CheckLimitSchema } from '../../src/config/schema.js';
import { PolicyInputSchema, PolicyPatchSchema } from '../../src/policies/validation.js';

const config = { redis: {}, rateLimiter: { rules: [], globalFallbackPolicy: 'FAIL_CLOSED' } };

async function withApp(run) {
  const { app } = createApp({ config, redis: {} });
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  try { await run(base); }
  finally { await new Promise(resolve => server.close(resolve)); }
}

function policy(id = 'policy') {
  return { id, scope: 'user', strategy: 'fixedWindowCounter',
    limitRequests: 2, windowSeconds: 60 };
}

describe('request boundary and key security', () => {
  it('isolates identities, policy IDs, revisions and hashes API keys', () => {
    const user = policy('a:b');
    expect(buildKey(user, { userId: 'a:b' })).not.toBe(buildKey(user, { userId: 'a_b' }));
    expect(buildKey(user, { userId: 'x' })).not.toBe(buildKey(policy('a_b'), { userId: 'x' }));
    expect(buildKey({ ...user, revision: 1 }, { userId: 'x' }))
      .not.toBe(buildKey({ ...user, revision: 2 }, { userId: 'x' }));
    const secret = 'private-api-key-123';
    const key = buildKey({ ...user, scope: 'api_key' }, { apiKey: secret });
    expect(key).not.toContain(secret);
    expect(key).toContain(createHash('sha256').update(secret).digest('hex'));
    expect(buildKey({ ...user, scope: 'api_key' }, { apiKey: secret })).toBe(key);
  });

  it('keeps valid direct-check defaults and strips endpoint queries', () => {
    expect(CheckLimitSchema.parse({ userId: 'u' })).toEqual({ userId: 'u', endpoint: '/', method: 'GET' });
    expect(CheckLimitSchema.parse({ endpoint: '/api/payments?x=1' }).endpoint).toBe('/api/payments');
  });

  it('matches the same full endpoint through mounted middleware and direct check', async () => {
    const calls = [];
    const redis = { combinedRateLimit: async (...args) => {
      calls.push(args);
      return [1, 1, 1, 0];
    } };
    const { app } = createApp({ redis, config: { redis: {}, rateLimiter: {
      rules: [{ ...policy('endpoint-rule'), scope: 'endpoint', endpoint: '/api/ping' }],
      globalFallbackPolicy: 'FAIL_CLOSED',
    } } });
    const server = app.listen(0);
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      expect((await fetch(`${base}/api/ping?x=1`)).status).toBe(200);
      expect((await fetch(`${base}/check-limit`, { method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ endpoint: '/api/ping?x=1' }),
      })).status).toBe(200);
      expect(calls).toHaveLength(2);
      expect(calls[0][1]).toBe(calls[1][1]);
    } finally { await new Promise(resolve => server.close(resolve)); }
  });

  it('retains policy optional fields, default enabled and PATCH partial fields on Zod 4', () => {
    expect(PolicyInputSchema.parse(policy()).enabled).toBe(true);
    expect(PolicyInputSchema.parse(policy()).burstCapacity).toBeUndefined();
    expect(PolicyPatchSchema.parse({ limitRequests: 3 })).toEqual({ limitRequests: 3 });
    expect(PolicyPatchSchema.safeParse({ unexpected: true }).success).toBe(false);
    const error = PolicyInputSchema.safeParse({ ...policy(), limitRequests: 0 });
    expect(error.success).toBe(false);
    expect(error.error.flatten().fieldErrors.limitRequests).toBeDefined();
  });

  it('returns 400 for invalid input and 413 for oversized bodies without evaluating', async () => {
    await withApp(async base => {
      for (const body of [{ userId: 123 }, { apiKey: '' }, { endpoint: 'relative' },
        { userId: 'x'.repeat(257) }]) {
        const res = await fetch(`${base}/check-limit`, { method: 'POST',
          headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        expect(res.status).toBe(400);
      }
      const malformed = await fetch(`${base}/check-limit`, { method: 'POST',
        headers: { 'Content-Type': 'application/json' }, body: '{bad' });
      expect(malformed.status).toBe(400);
      const huge = await fetch(`${base}/check-limit`, { method: 'POST',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ extra: 'x'.repeat(105000) }) });
      expect(huge.status).toBe(413);
      const header = await fetch(`${base}/api/ping`, { headers: { 'X-API-Key': 'x'.repeat(513) } });
      expect(header.status).toBe(400);
    });
  });

  it('does not pass raw API keys to debug logging', async () => {
    const spy = jest.spyOn(logger, 'debug').mockImplementation(() => {});
    try {
      await withApp(async base => {
        const res = await fetch(`${base}/check-limit`, { method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ apiKey: 'secret-key', endpoint: '/' }) });
        expect(res.status).toBe(200);
      });
      expect(JSON.stringify(spy.mock.calls)).not.toContain('secret-key');
    } finally { spy.mockRestore(); }
  });
});
