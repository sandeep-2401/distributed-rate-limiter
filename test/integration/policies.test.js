import { describe, it, expect, beforeAll, afterAll, jest } from '@jest/globals';
import { randomUUID } from 'crypto';
import { GenericContainer } from 'testcontainers';
import { Pool } from 'pg';
import { createRedisClient } from '../../src/redis/client.js';
import { PolicyRepository } from '../../src/policies/repository.js';
import { PolicyCache } from '../../src/policies/cache.js';
import { createPolicyRouter } from '../../src/routes/policies.js';
import { createApp } from '../../src/app.js';
import { buildKey } from '../../src/redis/keyBuilder.js';

const password = randomUUID();
const adminKey = randomUUID();
const baseConfig = { redis: {}, rateLimiter: { rules: [], globalFallbackPolicy: 'FAIL_CLOSED' } };
let postgres;
let redisContainer;
let repo1;
let repo2;
let redis1;
let redis2;
let cache1;
let cache2;
let server1;
let server2;

function policy(id, overrides = {}) {
  return { id, scope: 'user', strategy: 'fixedWindowCounter',
    limitRequests: 2, windowSeconds: 3600, enabled: true, ...overrides };
}

async function request(server, method, path, body, key = adminKey) {
  const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
    method,
    headers: { ...(key ? { 'X-Admin-Key': key } : {}),
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, headers: response.headers,
    body: response.status === 204 ? null : await response.json() };
}

async function check(server, userId) {
  return request(server, 'POST', '/check-limit', { userId, endpoint: '/' }, null);
}

beforeAll(async () => {
  postgres = await new GenericContainer('postgres:16-alpine')
    .withEnvironment({ POSTGRES_USER: 'ratelimiter', POSTGRES_PASSWORD: password,
      POSTGRES_DB: 'ratelimiter' })
    .withExposedPorts(5432).start();
  redisContainer = await new GenericContainer('redis:7-alpine').withExposedPorts(6379).start();
  const pgConfig = { host: postgres.getHost(), port: postgres.getMappedPort(5432),
    user: 'ratelimiter', password, database: 'ratelimiter', connectionTimeoutMillis: 5000 };
  repo1 = new PolicyRepository(new Pool(pgConfig));
  repo2 = new PolicyRepository(new Pool(pgConfig));
  for (let attempt = 0; attempt < 20; attempt++) {
    try { await repo1.initialize(); break; }
    catch (err) {
      if (attempt === 19) throw err;
      await new Promise(resolve => setTimeout(resolve, 250));
    }
  }
  await repo2.initialize();
  const redisConfig = { host: redisContainer.getHost(), port: redisContainer.getMappedPort(6379) };
  redis1 = createRedisClient(redisConfig);
  redis2 = createRedisClient(redisConfig);
  await Promise.all([redis1.connect(), redis2.connect()]);
  cache1 = new PolicyCache(repo1, 100);
  cache2 = new PolicyCache(repo2, 100);
  await Promise.all([cache1.refresh(), cache2.refresh()]);
  server1 = createApp({ config: baseConfig, redis: redis1,
    policyCache: cache1, policyRepository: repo1, adminKey }).app.listen(0);
  server2 = createApp({ config: baseConfig, redis: redis2,
    policyCache: cache2, policyRepository: repo2, adminKey }).app.listen(0);
  await Promise.all([server1, server2].map(server => new Promise(resolve => server.once('listening', resolve))));
}, 120_000);

afterAll(async () => {
  await Promise.all([server1, server2].filter(Boolean).map(server =>
    new Promise(resolve => server.close(resolve))));
  await Promise.all([cache1, cache2].filter(Boolean).map(cache => cache.close()));
  await Promise.all([redis1, redis2].filter(Boolean).map(redis =>
    redis.status === 'ready' ? redis.quit() : redis.disconnect()));
  await Promise.all([repo1, repo2].filter(Boolean).map(repo => repo.close()));
  await Promise.all([redisContainer, postgres].filter(Boolean).map(container => container.stop()));
}, 30_000);

describe('PostgreSQL policies and snapshots', () => {
  it('accepts a valid empty snapshot and enforces admin auth on every endpoint', async () => {
    expect(cache1.resolve({ userId: 'empty' })).toEqual([]);
    expect((await check(server1, 'empty')).body.allowed).toBe(true);
    const unloaded = new PolicyCache({ listActive: async () => { throw new Error('database unavailable'); } });
    await expect(unloaded.refresh()).rejects.toThrow('database unavailable');
    expect(() => unloaded.resolve({ userId: 'empty' })).toThrow('Policy snapshot is not loaded');
    expect(() => createPolicyRouter(repo1, cache1, undefined)).toThrow('ADMIN_API_KEY');
    const routes = [
      ['POST', '/policies', policy('auth')], ['GET', '/policies'],
      ['GET', '/policies/auth'], ['PATCH', '/policies/auth', { limitRequests: 3 }],
      ['DELETE', '/policies/auth'],
    ];
    for (const [method, path, body] of routes) {
      expect((await request(server1, method, path, body, null)).status).toBe(401);
      expect((await request(server1, method, path, body, 'wrong')).status).toBe(401);
    }
  });

  it('creates, reads, lists, updates, disables, deletes and recreates with increasing revisions', async () => {
    const id = 't4-crud';
    const created = await request(server1, 'POST', '/policies', policy(id));
    expect(created.status).toBe(201);
    expect(created.body.revision).toBe(1);
    expect(created.headers.get('X-Policy-Cache-Synced')).toBe('true');
    expect((await request(server1, 'POST', '/policies', policy(id))).status).toBe(409);
    expect((await request(server1, 'GET', `/policies/${id}`)).body.id).toBe(id);
    expect((await request(server1, 'GET', '/policies')).body.map(row => row.id)).toContain(id);
    const updated = await request(server1, 'PATCH', `/policies/${id}`, { limitRequests: 4 });
    expect(updated.body.revision).toBe(2);
    expect(updated.body.limitRequests).toBe(4);
    const disabled = await request(server1, 'PATCH', `/policies/${id}`, { enabled: false });
    expect(disabled.body.revision).toBe(3);
    expect(cache1.resolve({ userId: 'any' }).some(row => row.id === id)).toBe(false);
    expect((await request(server1, 'DELETE', `/policies/${id}`)).status).toBe(204);
    expect((await request(server1, 'GET', `/policies/${id}`)).status).toBe(404);
    const revived = await request(server1, 'POST', '/policies', policy(id));
    expect(revived.status).toBe(201);
    expect(revived.body.revision).toBe(5);
    expect((await request(server1, 'DELETE', '/policies/missing')).status).toBe(404);
  });

  it('rejects invalid bodies and unknown updates', async () => {
    expect((await request(server1, 'POST', '/policies', policy('bad-endpoint',
      { scope: 'endpoint' }))).status).toBe(400);
    expect((await request(server1, 'POST', '/policies', policy('bad-limit',
      { limitRequests: 0 }))).status).toBe(400);
    expect((await request(server1, 'POST', '/policies', policy('large-limit',
      { limitRequests: 2147483648 }))).status).toBe(400);
    expect((await request(server1, 'POST', '/policies', policy('large-burst',
      { burstCapacity: 2147483648 }))).status).toBe(400);
    expect((await request(server1, 'POST', '/policies', policy('bad-strategy',
      { strategy: 'unknown' }))).status).toBe(400);
    expect((await request(server1, 'PATCH', '/policies/missing', { limitRequests: 3 })).status).toBe(404);
    expect((await request(server1, 'PATCH', '/policies/t4-crud', { id: 'changed' })).status).toBe(400);
    expect((await request(server1, 'PATCH', '/policies/t4-crud', { scope: 'endpoint' })).status).toBe(400);
  });

  it('serializes concurrent PATCH requests without losing revisions', async () => {
    await request(server1, 'POST', '/policies', policy('t4-patch'));
    const [a, b] = await Promise.all([
      request(server1, 'PATCH', '/policies/t4-patch', { limitRequests: 5 }),
      request(server2, 'PATCH', '/policies/t4-patch', { windowSeconds: 60 }),
    ]);
    expect([a.status, b.status]).toEqual([200, 200]);
    const final = (await request(server1, 'GET', '/policies/t4-patch')).body;
    expect(final.revision).toBe(3);
    expect(final.limitRequests).toBe(5);
    expect(final.windowSeconds).toBe(60);
  });

  it('starts fresh Redis state after a policy strategy update and leaves the old key', async () => {
    const first = (await request(server1, 'POST', '/policies', policy('t4-revision',
      { limitRequests: 1 }))).body;
    await cache2.refresh();
    const userId = 't4-revision-user';
    expect((await check(server1, userId)).body.allowed).toBe(true);
    const oldKey = buildKey(first, { userId });
    expect(await redis1.type(oldKey)).toBe('string');
    const updated = (await request(server1, 'PATCH', '/policies/t4-revision',
      { strategy: 'tokenBucket', limitRequests: 3 })).body;
    const newKey = buildKey(updated, { userId });
    expect(newKey).not.toBe(oldKey);
    const result = await check(server1, userId);
    expect(result.body.allowed).toBe(true);
    expect(result.body.fallback).toBeUndefined();
    expect(await redis1.type(oldKey)).toBe('string');
    expect(await redis1.type(newKey)).toBe('hash');
    expect(cache2.resolve({ userId }).find(rule => rule.id === first.id).revision).toBe(first.revision);
    await cache2.refresh();
    expect(cache2.resolve({ userId }).find(rule => rule.id === first.id).revision).toBe(updated.revision);
  });

  it('keeps the last valid snapshot on load failure and reports a persisted mutation separately', async () => {
    const id = 't4-refresh-failure';
    const previous = cache1.resolve({ userId: 'failure' });
    const spy = jest.spyOn(repo1, 'listActive').mockRejectedValueOnce(new Error('simulated read failure'));
    const created = await request(server1, 'POST', '/policies', policy(id));
    expect(created.status).toBe(201);
    expect(created.headers.get('X-Policy-Cache-Synced')).toBe('false');
    expect((await request(server1, 'GET', `/policies/${id}`)).body.id).toBe(id);
    expect(cache1.resolve({ userId: 'failure' })).toEqual(previous);
    expect((await request(server1, 'GET', '/health', undefined, null)).body.policyCache).toBe('stale');
    spy.mockRestore();
    const invalid = jest.spyOn(repo1, 'listActive').mockResolvedValueOnce([
      { ...policy('invalid-snapshot'), revision: 0 },
    ]);
    await expect(cache1.refresh()).rejects.toThrow('Invalid revision');
    expect(cache1.resolve({ userId: 'failure' })).toEqual(previous);
    invalid.mockRestore();
    await cache1.refresh();
    expect(cache1.resolve({ userId: 'failure' }).some(row => row.id === id)).toBe(true);
  });

  it('converges on another instance after its refresh and uses no SQL on admission', async () => {
    const id = 't4-converge';
    cache2.start();
    await request(server1, 'POST', '/policies', policy(id));
    const deadline = Date.now() + 3000;
    while (!cache2.resolve({ userId: 'converge' }).some(row => row.id === id)
      && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    expect(cache2.resolve({ userId: 'converge' }).some(row => row.id === id)).toBe(true);
    await cache2.close();
    const querySpy = jest.spyOn(repo1.pool, 'query');
    const result = await check(server1, 'no-sql-user');
    expect(result.status).toBe(200);
    expect(querySpy).not.toHaveBeenCalled();
    querySpy.mockRestore();
  });

  it('seeds idempotently without overwriting edits or reviving deleted IDs', async () => {
    const a = policy('t4-seed-a');
    const b = policy('t4-seed-b');
    await repo1.seed([a, b]);
    await repo1.seed([a, b]);
    expect((await repo1.get(a.id)).revision).toBe(1);
    const initialIds = (await repo1.list()).map(row => row.id);
    expect(initialIds.indexOf(a.id)).toBeLessThan(initialIds.indexOf(b.id));
    await repo1.update(a.id, { limitRequests: 7 });
    await repo1.delete(b.id);
    await repo1.seed([a, b]);
    expect((await repo1.get(a.id)).limitRequests).toBe(7);
    expect(await repo1.get(b.id)).toBeNull();
    expect((await repo1.list()).filter(row => row.id === a.id)).toHaveLength(1);
    const rows = await repo1.list();
    expect(rows.map(row => row.id)).toContain(a.id);
    await cache1.refresh();
  });

  it('keeps refreshes serialized and performs a newer read after a mutation', async () => {
    let release;
    const held = new Promise(resolve => { release = resolve; });
    const original = repo1.listActive.bind(repo1);
    let calls = 0;
    const spy = jest.spyOn(repo1, 'listActive').mockImplementation(async () => {
      calls++;
      if (calls === 1) await held;
      return original();
    });
    const first = cache1.refresh();
    const second = cache1.refresh();
    const afterMutation = cache1.refreshAfterMutation();
    expect(calls).toBe(1);
    release();
    await Promise.all([first, second, afterMutation]);
    expect(calls).toBe(2);
    spy.mockRestore();
  });

  it('persists policies across repository restarts and reports database failures', async () => {
    const restarted = new PolicyRepository(new Pool({
      host: postgres.getHost(), port: postgres.getMappedPort(5432),
      user: 'ratelimiter', password, database: 'ratelimiter',
      connectionTimeoutMillis: 5000,
    }));
    try {
      await restarted.initialize();
      expect((await restarted.get('t4-crud')).revision).toBe(5);
      expect((await restarted.list()).some(row => row.id === 't4-patch')).toBe(true);
    } finally { await restarted.close(); }

    const spy = jest.spyOn(repo1, 'list').mockRejectedValueOnce(new Error('simulated database outage'));
    const response = await request(server1, 'GET', '/policies');
    expect(response.status).toBe(503);
    spy.mockRestore();
    const createSpy = jest.spyOn(repo1, 'create').mockRejectedValueOnce(new Error('simulated write failure'));
    expect((await request(server1, 'POST', '/policies', policy('t4-failed-write'))).status).toBe(503);
    expect(await repo1.get('t4-failed-write')).toBeNull();
    createSpy.mockRestore();
  });
});
