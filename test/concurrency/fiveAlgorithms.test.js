import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { GenericContainer } from 'testcontainers';
import { createRedisClient } from '../../src/redis/client.js';
import { RateLimiterService } from '../../src/core/rateLimiterService.js';
import { RuleResolver } from '../../src/core/ruleResolver.js';
import { buildKey } from '../../src/redis/keyBuilder.js';
import { createApp } from '../../src/app.js';
import { ConfigSchema } from '../../src/config/schema.js';

const names = [
  'fixedWindowCounter', 'slidingWindowLog', 'tokenBucket',
  'slidingWindowCounter', 'leakyBucket',
];
const strategies = new Map(names.map(name => [name, { name }]));
let container;
let redis1;
let redis2;

function policy(id, strategy, limitRequests, extra = {}) {
  return { id, scope: 'user', strategy, limitRequests, windowSeconds: 3600, ...extra };
}

function service(rules, redis = redis1) {
  return new RateLimiterService({
    ruleResolver: new RuleResolver(rules), strategies,
    globalFallback: 'FAIL_CLOSED', redisClient: redis,
  });
}

async function windowStart(windowMs) {
  const [sec, micro] = await redis1.time();
  return Math.floor((Number(sec) * 1000 + Math.floor(Number(micro) / 1000)) / windowMs) * windowMs;
}

beforeAll(async () => {
  container = await new GenericContainer('redis:7-alpine').withExposedPorts(6379).start();
  const config = { host: container.getHost(), port: container.getMappedPort(6379) };
  redis1 = createRedisClient(config);
  redis2 = createRedisClient(config);
  await Promise.all([redis1.connect(), redis2.connect()]);
}, 60_000);

afterAll(async () => {
  try {
    await Promise.all([redis1, redis2].map(async redis => {
      if (redis?.status === 'ready') await redis.quit();
      else redis?.disconnect();
    }));
  } finally {
    await container?.stop();
  }
}, 30_000);

describe('sliding window counter', () => {
  it('includes the incoming request in the weighted estimate', async () => {
    const rule = policy('t3-swc-weighted', 'slidingWindowCounter', 1);
    const ctx = { userId: 'weighted' };
    const start = await windowStart(3600000);
    await redis1.hset(buildKey(rule, ctx), 'current', '0', 'previous', '1', 'windowStartMs', start);
    const [sec, micro] = await redis1.time();
    const expected = start + 3600000 - (Number(sec) * 1000 + Math.floor(Number(micro) / 1000));
    const result = await service([rule]).evaluate(ctx);
    expect(result.allowed).toBe(false);
    expect(result.retryAfterMs).toBeGreaterThanOrEqual(expected - 1000);
    expect(result.retryAfterMs).toBeLessThanOrEqual(expected + 1000);
    expect(await redis1.hget(buildKey(rule, ctx), 'current')).toBe('0');
  });

  it('retains current-window state and rolls the last window into previous', async () => {
    const rule = policy('t3-swc-one-roll', 'slidingWindowCounter', 10);
    const ctx = { userId: 'one-roll' };
    const start = await windowStart(3600000);
    await redis1.hset(buildKey(rule, ctx), 'current', '2', 'previous', '9',
      'windowStartMs', start - 3600000);
    const result = await service([rule]).evaluate(ctx);
    expect(result.allowed).toBe(true);
    expect(await redis1.hmget(buildKey(rule, ctx), 'current', 'previous', 'windowStartMs'))
      .toEqual(['1', '2', String(start)]);
    expect(await redis1.pttl(buildKey(rule, ctx))).toBeGreaterThan(3600000);
  });

  it('discards both counters after multiple elapsed windows', async () => {
    const rule = policy('t3-swc-two-rolls', 'slidingWindowCounter', 3);
    const ctx = { userId: 'two-rolls' };
    const start = await windowStart(3600000);
    await redis1.hset(buildKey(rule, ctx), 'current', '3', 'previous', '3',
      'windowStartMs', start - 7200000);
    const result = await service([rule]).evaluate(ctx);
    expect(result.allowed).toBe(true);
    expect(await redis1.hmget(buildKey(rule, ctx), 'current', 'previous'))
      .toEqual(['1', '0']);
  });

  it('calculates retry time through the next window when current count is full', async () => {
    const rule = policy('t3-swc-next-window', 'slidingWindowCounter', 2);
    const ctx = { userId: 'next-window' };
    const start = await windowStart(3600000);
    await redis1.hset(buildKey(rule, ctx), 'current', '2', 'previous', '0', 'windowStartMs', start);
    const [sec, micro] = await redis1.time();
    const nowMs = Number(sec) * 1000 + Math.floor(Number(micro) / 1000);
    const result = await service([rule]).evaluate(ctx);
    const expected = start + 3600000 - nowMs + 1800000;
    expect(result.allowed).toBe(false);
    expect(result.retryAfterMs).toBeGreaterThanOrEqual(expected - 1000);
    expect(result.retryAfterMs).toBeLessThanOrEqual(expected + 1000);
    expect(await redis1.hget(buildKey(rule, ctx), 'current')).toBe('2');
  });

  it('admits exactly one of two concurrent requests across clients', async () => {
    const rule = policy('t3-swc-concurrent', 'slidingWindowCounter', 1);
    const ctx = { userId: 'swc-concurrent' };
    const results = await Promise.all([
      service([rule], redis1).evaluate(ctx), service([rule], redis2).evaluate(ctx),
    ]);
    expect(results.filter(result => result.allowed)).toHaveLength(1);
    expect(results.every(result => !result.fallback)).toBe(true);
    expect(await redis1.hget(buildKey(rule, ctx), 'current')).toBe('1');
  });

  it('rejects incomplete stored state before another policy writes', async () => {
    const first = policy('t3-swc-guard-first', 'fixedWindowCounter', 5);
    const bad = policy('t3-swc-guard-bad', 'slidingWindowCounter', 5);
    const ctx = { userId: 'swc-bad' };
    await redis1.hset(buildKey(bad, ctx), 'current', '1');
    const result = await service([first, bad]).evaluate(ctx);
    expect(result.dependencyFailure).toBe(true);
    expect(await redis1.exists(buildKey(first, ctx))).toBe(0);
  });
});

describe('leaky bucket', () => {
  it('starts empty, saturates, and returns positive retry and sufficient TTL', async () => {
    const rule = policy('t3-leaky-fresh', 'leakyBucket', 1, { burstCapacity: 2 });
    const ctx = { userId: 'leaky-fresh' };
    const limiter = service([rule]);
    expect((await limiter.evaluate(ctx)).allowed).toBe(true);
    expect((await limiter.evaluate(ctx)).allowed).toBe(true);
    const result = await limiter.evaluate(ctx);
    expect(result.allowed).toBe(false);
    expect(result.retryAfterMs).toBeGreaterThan(0);
    expect(await redis1.pttl(buildKey(rule, ctx))).toBeGreaterThan(7190000);
  });

  it('recovers by elapsed Redis time at limitRequests/windowSeconds', async () => {
    const rule = policy('t3-leaky-recovery', 'leakyBucket', 1,
      { windowSeconds: 1, burstCapacity: 2 });
    const ctx = { userId: 'leaky-recovery' };
    const [sec, micro] = await redis1.time();
    await redis1.hset(buildKey(rule, ctx), 'level', '2',
      'lastSec', Number(sec) - 1, 'lastMicro', micro);
    const result = await service([rule]).evaluate(ctx);
    expect(result.allowed).toBe(true);
    expect(result.remaining).toBe(0);
    expect(await redis1.pttl(buildKey(rule, ctx))).toBeGreaterThan(1490);
  });

  it('rejects fractional occupancy without rounding an extra request into capacity', async () => {
    const rule = policy('t3-leaky-fractional', 'leakyBucket', 1,
      { windowSeconds: 100, burstCapacity: 2 });
    const ctx = { userId: 'leaky-fractional' };
    const [sec, micro] = await redis1.time();
    await redis1.hset(buildKey(rule, ctx), 'level', '1.5', 'lastSec', sec, 'lastMicro', micro);
    const result = await service([rule]).evaluate(ctx);
    expect(result.allowed).toBe(false);
    expect(result.retryAfterMs).toBeGreaterThan(48000);
    expect(result.retryAfterMs).toBeLessThanOrEqual(50001);
    expect(await redis1.hget(buildKey(rule, ctx), 'level')).toBe('1.5');
  });

  it('admits exactly one of two concurrent requests across clients', async () => {
    const rule = policy('t3-leaky-concurrent', 'leakyBucket', 1);
    const ctx = { userId: 'leaky-concurrent' };
    const results = await Promise.all([
      service([rule], redis1).evaluate(ctx), service([rule], redis2).evaluate(ctx),
    ]);
    expect(results.filter(result => result.allowed)).toHaveLength(1);
    expect(results.every(result => !result.fallback)).toBe(true);
  });

  it('rejects malformed stored state before another policy writes', async () => {
    const first = policy('t3-leaky-guard-first', 'fixedWindowCounter', 5);
    const bad = policy('t3-leaky-guard-bad', 'leakyBucket', 5);
    const ctx = { userId: 'leaky-bad' };
    await redis1.hset(buildKey(bad, ctx), 'level', 'invalid');
    const result = await service([first, bad]).evaluate(ctx);
    expect(result.dependencyFailure).toBe(true);
    expect(await redis1.exists(buildKey(first, ctx))).toBe(0);
  });
});

describe('five-policy admission', () => {
  it('validates both new strategy names in the existing configuration schema', () => {
    const parsed = ConfigSchema.safeParse({
      redis: {}, rateLimiter: { rules: [
        policy('t3-schema-counter', 'slidingWindowCounter', 3),
        policy('t3-schema-leaky', 'leakyBucket', 3),
      ] },
    });
    expect(parsed.success).toBe(true);
  });

  it('commits all five once and consumes none on a later rejection', async () => {
    const rules = names.map((name, i) => policy(`t3-mixed-${i}`, name, name === 'leakyBucket' ? 1 : 5));
    const ctx = { userId: 'all-five' };
    const limiter = service(rules);
    expect((await limiter.evaluate(ctx)).allowed).toBe(true);
    const before = await Promise.all(rules.map(rule => redis1.dump(buildKey(rule, ctx))));
    const result = await limiter.evaluate(ctx);
    const after = await Promise.all(rules.map(rule => redis1.dump(buildKey(rule, ctx))));
    expect(result.allowed).toBe(false);
    expect(result.rejectingRule.id).toBe(rules[4].id);
    expect(after).toEqual(before);
  });

  it('accepts both new names through configuration and the public check API', async () => {
    const rules = [
      policy('t3-http-counter', 'slidingWindowCounter', 3),
      policy('t3-http-leaky', 'leakyBucket', 3),
    ];
    const { app } = createApp({ redis: redis1, config: {
      redis: {}, rateLimiter: { rules, globalFallbackPolicy: 'FAIL_CLOSED' },
    } });
    const server = app.listen(0);
    try {
      const response = await fetch(`http://127.0.0.1:${server.address().port}/check-limit`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId: 't3-http', endpoint: '/' }),
      });
      const body = await response.json();
      expect(response.status).toBe(200);
      expect(body.allowed).toBe(true);
      expect(body.remaining).toBe(2);
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  });
});
