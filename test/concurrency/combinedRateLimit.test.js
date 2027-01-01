import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { GenericContainer } from 'testcontainers';
import { createRedisClient } from '../../src/redis/client.js';
import { RateLimiterService } from '../../src/core/rateLimiterService.js';
import { RuleResolver } from '../../src/core/ruleResolver.js';
import { buildKey } from '../../src/redis/keyBuilder.js';
import { createApp } from '../../src/app.js';

let container;
let redis1;
let redis2;
const strategies = new Map([
  ['fixedWindowCounter', {}], ['slidingWindowLog', {}], ['tokenBucket', {}],
]);

function service(rules, redis = redis1, globalFallback = 'FAIL_CLOSED') {
  return new RateLimiterService({
    ruleResolver: new RuleResolver(rules), strategies,
    globalFallback, redisClient: redis,
  });
}

function rule(id, strategy, limitRequests, extra = {}) {
  return { id, scope: 'user', strategy, limitRequests, windowSeconds: 3600, ...extra };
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

describe('atomic combined admission', () => {
  it('allows a request with no matching rules', async () => {
    const result = await service([]).evaluate({ userId: 'no-rules' });
    expect(result).toEqual({ allowed: true, headers: {} });
  });

  it('admits exactly one of two concurrent requests across two instances', async () => {
    const policy = rule('combined-one', 'fixedWindowCounter', 1);
    const ctx = { userId: 'one' };
    const results = await Promise.all([
      service([policy], redis1).evaluate(ctx),
      service([policy], redis2).evaluate(ctx),
    ]);
    expect(results.filter(result => result.allowed)).toHaveLength(1);
    expect(results.every(result => !result.fallback)).toBe(true);
    expect(await redis1.get(buildKey(policy, ctx))).toBe('1');
  });

  it('admits exactly 100 of 200 requests across two instances in a stable window', async () => {
    const policy = rule('combined-hundred', 'slidingWindowLog', 100);
    const ctx = { userId: 'hundred' };
    const services = [service([policy], redis1), service([policy], redis2)];
    const results = await Promise.all(Array.from({ length: 200 }, (_, i) =>
      services[i % 2].evaluate(ctx)));
    expect(results.filter(result => result.allowed)).toHaveLength(100);
    expect(results.filter(result => !result.allowed)).toHaveLength(100);
    expect(results.every(result => !result.fallback)).toBe(true);
    expect(await redis1.zcard(buildKey(policy, ctx))).toBe(100);
  });

  it('does not consume a wider policy when a later policy rejects', async () => {
    const wide = rule('combined-wide', 'fixedWindowCounter', 2);
    const tight = rule('combined-tight', 'slidingWindowLog', 1);
    const ctx = { userId: 'mixed' };
    const services = [service([wide, tight], redis1), service([wide, tight], redis2)];
    const results = await Promise.all(services.map(item => item.evaluate(ctx)));
    expect(results.filter(result => result.allowed)).toHaveLength(1);
    expect(results.find(result => !result.allowed)?.rejectingRule.id).toBe(tight.id);
    expect(await redis1.get(buildKey(wide, ctx))).toBe('1');
    expect(await redis1.zcard(buildKey(tight, ctx))).toBe(1);
  });

  it('commits three different algorithms together', async () => {
    const policies = [
      rule('combined-fixed', 'fixedWindowCounter', 4),
      rule('combined-log', 'slidingWindowLog', 4),
      rule('combined-bucket', 'tokenBucket', 4, { burstCapacity: 4 }),
    ];
    const ctx = { userId: 'three' };
    const result = await service(policies).evaluate(ctx);
    expect(result.allowed).toBe(true);
    expect(result.remaining).toBe(3);
    expect(await redis1.get(buildKey(policies[0], ctx))).toBe('1');
    expect(await redis1.zcard(buildKey(policies[1], ctx))).toBe(1);
    expect(Number(await redis1.hget(buildKey(policies[2], ctx), 'tokens'))).toBe(3);
  });

  it('refills token bucket at the configured rate, independent of burst capacity', async () => {
    const policy = rule('combined-refill', 'tokenBucket', 20,
      { windowSeconds: 1, burstCapacity: 30 });
    const ctx = { userId: 'refill' };
    const [sec, micro] = await redis1.time();
    await redis1.hset(buildKey(policy, ctx),
      'tokens', '0', 'lastSec', String(Number(sec) - 1), 'lastMicro', micro);
    const result = await service([policy]).evaluate(ctx);
    expect(result.allowed).toBe(true);
    expect(result.remaining).toBeGreaterThanOrEqual(19);
    expect(result.remaining).toBeLessThan(29);
  });

  it('rejects malformed state before any policy writes', async () => {
    const wide = rule('combined-prevalidate-wide', 'fixedWindowCounter', 2);
    const bad = rule('combined-prevalidate-bad', 'tokenBucket', 2);
    const ctx = { userId: 'bad-state' };
    await redis1.hset(buildKey(bad, ctx), 'tokens', 'bad', 'lastSec', '1', 'lastMicro', '0');
    const result = await service([wide, bad]).evaluate(ctx);
    expect(result.allowed).toBe(false);
    expect(result.dependencyFailure).toBe(true);
    expect(await redis1.exists(buildKey(wide, ctx))).toBe(0);
  });

  it('rejects an incompatible key type before any policy writes', async () => {
    const wide = rule('combined-type-wide', 'fixedWindowCounter', 2);
    const bad = rule('combined-type-bad', 'slidingWindowLog', 2);
    const ctx = { userId: 'bad-type' };
    await redis1.set(buildKey(bad, ctx), 'wrong-type');
    const result = await service([wide, bad]).evaluate(ctx);
    expect(result.dependencyFailure).toBe(true);
    expect(await redis1.exists(buildKey(wide, ctx))).toBe(0);
  });

  it('lets a later fail-closed policy control a Redis error', async () => {
    const open = rule('combined-fallback-open', 'fixedWindowCounter', 2,
      { fallbackPolicy: 'FAIL_OPEN' });
    const closed = rule('combined-fallback-closed', 'tokenBucket', 2,
      { fallbackPolicy: 'FAIL_CLOSED' });
    const ctx = { userId: 'fallback-priority' };
    await redis1.hset(buildKey(closed, ctx), 'tokens', 'bad');
    const result = await service([open, closed], redis1, 'FAIL_OPEN').evaluate(ctx);
    expect(result.allowed).toBe(false);
    expect(result.dependencyFailure).toBe(true);
    expect(result.retryAfterMs).toBe(5000);
    expect(result.headers['Retry-After']).toBe('5');
    expect(await redis1.exists(buildKey(open, ctx))).toBe(0);
  });

  it('returns HTTP 503 with consistent retry metadata on dependency failure', async () => {
    const policy = rule('combined-http-failure', 'tokenBucket', 2,
      { fallbackPolicy: 'FAIL_CLOSED' });
    const ctx = { userId: 'http-failure' };
    await redis1.hset(buildKey(policy, ctx), 'tokens', 'bad');
    const { app } = createApp({
      redis: redis1,
      config: { redis: {}, rateLimiter: {
        rules: [policy], globalFallbackPolicy: 'FAIL_OPEN',
      } },
    });
    const server = app.listen(0);
    try {
      const response = await fetch(`http://127.0.0.1:${server.address().port}/check-limit`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(ctx),
      });
      const body = await response.json();
      expect(response.status).toBe(503);
      expect(response.headers.get('Retry-After')).toBe('5');
      expect(body.retryAfterMs).toBe(5000);
      expect(body.retryAfterSec).toBe(5);
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  });

  it('detects duplicate state keys before Redis writes', async () => {
    const duplicate = rule('combined-duplicate', 'fixedWindowCounter', 2);
    const ctx = { userId: 'duplicate' };
    await expect(service([duplicate, duplicate]).evaluate(ctx)).rejects.toThrow('Duplicate rate limit state keys');
    expect(await redis1.exists(buildKey(duplicate, ctx))).toBe(0);
  });

  it('uses one warmed Redis script invocation per check', async () => {
    const policy = rule('combined-one-call', 'fixedWindowCounter', 10);
    const limiter = service([policy]);
    await limiter.evaluate({ userId: 'warm' });
    const before = await redis1.info('commandstats');
    await limiter.evaluate({ userId: 'warm' });
    const after = await redis1.info('commandstats');
    const calls = info => Number(info.match(/cmdstat_evalsha:calls=(\d+)/)?.[1] ?? 0);
    expect(calls(after) - calls(before)).toBe(1);
  });
});
