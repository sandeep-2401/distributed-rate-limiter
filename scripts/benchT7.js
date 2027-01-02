#!/usr/bin/env node
// Controlled single-host benchmark. Requires the isolated drl_t7 Compose project.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, appendFileSync, mkdirSync, existsSync, statSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import http from 'node:http';
import { buildKey } from '../src/redis/keyBuilder.js';

const project = 'drl_t7';
const rawFile = 'docs/benchmark-raw-t7.jsonl';
const phase = process.env.T7_PHASE ?? 'full';
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8' }).trim();
const env = Object.fromEntries(readFileSync('/tmp/drl-t7.env', 'utf8').trim().split('\n').map(line => {
  const at = line.indexOf('='); return [line.slice(0, at), line.slice(at + 1)];
}));
const admin = { 'X-Admin-Key': env.ADMIN_API_KEY };
const appPort = index => docker('port', `drl_t7-app-${index}`, '3000/tcp').split(':').at(-1);
const base = index => `http://127.0.0.1:${appPort(index)}`;
const originalBase = () => `http://127.0.0.1:${docker('port', 'drl_t7-original', '3000/tcp').split(':').at(-1)}`;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const write = result => { appendFileSync(rawFile, `${JSON.stringify(result)}\n`); console.log(JSON.stringify(result)); };

async function request(url, body, headers = {}) {
  const start = performance.now();
  try {
    const response = await fetch(url, { method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
    const payload = await response.json();
    return { status: response.status, fallback: payload.fallback === true,
      latencyMs: performance.now() - start };
  } catch (error) { return { status: 'transport', latencyMs: performance.now() - start, error: error.name }; }
}

function requestFresh(url, body) {
  const started = performance.now();
  const data = JSON.stringify(body);
  return new Promise(resolve => {
    const req = http.request(url, { method: 'POST', agent: false,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        let payload = {};
        try { payload = JSON.parse(Buffer.concat(chunks).toString()); } catch { /* Status still recorded. */ }
        resolve({ status: res.statusCode, fallback: payload.fallback === true,
          latencyMs: performance.now() - started });
      });
    });
    req.on('error', error => resolve({ status: 'transport', error: error.code ?? error.name,
      latencyMs: performance.now() - started }));
    req.end(data);
  });
}

async function adminCall(method, path, body) {
  const response = await fetch(base(1) + path, { method,
    headers: { ...admin, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined });
  const raw = await response.text();
  if (response.status >= 400) throw new Error(`Admin ${method} ${path}: ${response.status} ${raw.slice(0, 100)}`);
  return raw ? JSON.parse(raw) : null;
}

function policy(id, strategy, scope = 'user', limit = 1000000, window = 3600) {
  return { id, strategy, scope, limitRequests: limit, windowSeconds: window,
    ...(strategy === 'tokenBucket' || strategy === 'leakyBucket' ? { burstCapacity: limit } : {}),
    ...(scope === 'endpoint' ? { endpoint: '/bench' } : {}) };
}

async function setImprovedPolicies(rows) {
  const existing = await adminCall('GET', '/policies');
  for (const row of existing) await adminCall('DELETE', `/policies/${encodeURIComponent(row.id)}`);
  for (const row of rows) await adminCall('POST', '/policies', row);
  await pause(1400);
}

function originalConfig(rows) {
  const text = ['redis:', '  host: redis', '  port: 6379', 'rateLimiter:',
    '  globalFallbackPolicy: FAIL_CLOSED', '  rules:'];
  for (const row of rows) {
    text.push(`    - id: ${row.id}`, `      scope: ${row.scope}`, `      strategy: ${row.strategy}`,
      `      limitRequests: ${row.limitRequests}`, `      windowSeconds: ${row.windowSeconds}`);
    if (row.burstCapacity) text.push(`      burstCapacity: ${row.burstCapacity}`);
    if (row.endpoint) text.push(`      endpoint: ${row.endpoint}`);
  }
  writeFileSync('/tmp/drl-t7-original-config.yml', `${text.join('\n')}\n`);
}

async function startOriginal(rows) {
  try { docker('rm', '-f', 'drl_t7-original'); } catch { /* First start. */ }
  originalConfig(rows);
  docker('run', '-d', '--name', 'drl_t7-original', '--network', `${project}_default`,
    '-p', '127.0.0.1::3000', '-e', 'REDIS_HOST=redis', '-e', 'REDIS_PORT=6379',
    '-e', 'LOG_LEVEL=fatal', '-v', '/tmp/drl-t7-original-config.yml:/app/config.yml:ro',
    'drl-t7-original:8586588');
  for (let i = 0; i < 30; i++) {
    try { if ((await fetch(`${originalBase()}/health`)).status === 200) return; } catch { /* Starting. */ }
    await pause(100);
  }
  throw new Error('Original app did not become ready');
}

function flush() { docker('exec', `${project}-redis-1`, 'redis-cli', 'FLUSHDB'); }
function stat() {
  const info = docker('exec', `${project}-redis-1`, 'redis-cli', 'INFO', 'commandstats');
  return Object.fromEntries(['evalsha', 'eval'].map(name =>
    [name, Number(info.match(new RegExp(`cmdstat_${name}:calls=(\\d+)`))?.[1] ?? 0)]));
}
function resetStat() { docker('exec', `${project}-redis-1`, 'redis-cli', 'CONFIG', 'RESETSTAT'); }
function redisMemory() {
  const info = docker('exec', `${project}-redis-1`, 'redis-cli', 'INFO', 'memory');
  return Number(info.match(/used_memory:(\d+)/)?.[1]);
}

function summarize(samples, seconds) {
  const latencies = samples.filter(x => x.status !== 'transport').map(x => x.latencyMs).sort((a, b) => a - b);
  const p = q => latencies[Math.min(latencies.length - 1, Math.ceil(q * latencies.length) - 1)] ?? null;
  const counts = Object.fromEntries([200, 429, 503, 'transport'].map(code =>
    [code, samples.filter(x => x.status === code).length]));
  counts.other = samples.length - Object.values(counts).reduce((a, b) => a + b, 0);
  counts.fallback = samples.filter(x => x.fallback).length;
  return { requests: samples.length, rps: samples.length / seconds,
    p50Ms: p(0.5), p95Ms: p(0.95), p99Ms: p(0.99), counts };
}

async function load(urls, seconds, connections, identityPrefix, fixedIdentity = false) {
  const end = performance.now() + seconds * 1000;
  let n = 0;
  const samples = [];
  const started = performance.now();
  await Promise.all(Array.from({ length: connections }, async (_, worker) => {
    while (performance.now() < end) {
      const id = fixedIdentity ? identityPrefix : `${identityPrefix}-${String(n++ % 100).padStart(3, '0')}`;
      samples.push(await request(`${urls[worker % urls.length]}/check-limit`,
        { userId: id, endpoint: '/bench' }));
    }
  }));
  return summarize(samples, (performance.now() - started) / 1000);
}

async function perf(variant, name, rows, urls, rejection = false, duration = 8) {
  if (variant === 'improved') await setImprovedPolicies(rows);
  else await startOriginal(rows);
  for (let run = 1; run <= 3; run++) {
    flush();
    await load(urls(), 3, 32, `warm-${run}`, rejection);
    flush();
    if (rejection) {
      const prime = await request(`${urls()[0]}/check-limit`, { userId: `reject-${run}`, endpoint: '/bench' });
      if (prime.status !== 200) throw new Error(`Reject prime failed: ${prime.status}`);
    }
    const result = await load(urls(), duration, 32,
      rejection ? `reject-${run}` : `measure-${run}`, rejection);
    write({ kind: 'performance', variant, scenario: name, run, policies: rows,
      connections: 32, warmupSec: 3, durationSec: duration, ...result });
    const expected = rejection ? 429 : 200;
    if (result.counts[expected] !== result.requests || result.counts.fallback !== 0) {
      throw new Error(`${variant}/${name}/run${run}: unexpected HTTP statuses`);
    }
  }
}

async function lua(variant, rows, urls, name) {
  if (variant === 'improved') await setImprovedPolicies(rows);
  else await startOriginal(rows);
  flush();
  await request(`${urls()[0]}/check-limit`, { userId: 'lua-warm', endpoint: '/bench' });
  flush(); resetStat();
  const before = stat();
  const statuses = [];
  for (let i = 0; i < 20; i++) statuses.push((await request(`${urls()[0]}/check-limit`,
    { userId: 'lua-count', endpoint: '/bench' })).status);
  const after = stat();
  write({ kind: 'lua', variant, scenario: name, admissions: statuses.filter(x => x === 200).length,
    statuses: [...new Set(statuses)], evalsha: after.evalsha - before.evalsha,
    eval: after.eval - before.eval });
}

async function correctness(variant, urls) {
  const rows = [policy('correctness', 'fixedWindowCounter', 'user', 100, 3600)];
  if (variant === 'improved') await setImprovedPolicies(rows);
  else await startOriginal(rows);
  // The original client connects lazily. Warm it on a separate identity before the burst.
  await request(`${urls()[0]}/check-limit`, { userId: 'correctness-warm', endpoint: '/bench' });
  flush();
  const samples = await Promise.all(Array.from({ length: 200 }, (_, i) =>
    requestFresh(`${urls()[i % urls().length]}/check-limit`,
      { userId: 'correctness', endpoint: '/bench' })));
  const result = summarize(samples, 1);
  write({ kind: 'correctness', variant, quota: 100, concurrent: 200,
    valid: result.counts.transport === 0 && result.counts.other === 0 &&
      result.counts[503] === 0 && result.counts.fallback === 0,
    counts: result.counts, transportErrors: samples.filter(x => x.status === 'transport').map(x => x.error),
    overAdmission: Math.max(0, result.counts[200] - 100) });
  if (variant === 'improved' && (result.counts[200] !== 100 || result.counts[429] !== 100)) {
    throw new Error('Improved exact quota correctness failed');
  }
}

async function metrics(threePolicies = false) {
  const rows = threePolicies
    ? [policy('mglobal', 'fixedWindowCounter', 'global', 10, 3600),
      policy('muser', 'fixedWindowCounter', 'user', 10, 3600),
      policy('mendpoint', 'fixedWindowCounter', 'endpoint', 10, 3600)]
    : [policy('metriccheck', 'fixedWindowCounter', 'user', 10, 3600)];
  await setImprovedPolicies(rows);
  flush();
  const url = base(1);
  const metric = async () => {
    const text = await (await fetch(`${url}/metrics`)).text();
    const sum = name => [...text.matchAll(new RegExp(`^${name}\\{[^}]*rule_id="(?:${rows.map(r => r.id).join('|')})"[^}]*\\} (\\d+)`, 'gm'))]
      .reduce((a, match) => a + Number(match[1]), 0);
    return { allowed: sum('ratelimit_requests_allowed_total'),
      rejected: sum('ratelimit_requests_rejected_total') };
  };
  const before = await metric();
  const statuses = [];
  for (let i = 0; i < 15; i++) statuses.push((await request(`${url}/check-limit`,
    { userId: 'metriccheck', endpoint: '/bench' })).status);
  const after = await metric();
  const delta = { allowed: after.allowed - before.allowed, rejected: after.rejected - before.rejected };
  write({ kind: 'metrics', variant: 'improved', scenario: threePolicies ? 'three' : 'single',
    status200: statuses.filter(x => x === 200).length,
    status429: statuses.filter(x => x === 429).length, delta });
  if (delta.allowed !== 10 || delta.rejected !== 5) throw new Error('Metric delta mismatch');
}

async function memory() {
  const strategies = ['fixedWindowCounter', 'slidingWindowLog', 'tokenBucket',
    'slidingWindowCounter', 'leakyBucket'];
  for (const strategy of strategies) {
    await setImprovedPolicies([policy('memrule', strategy, 'user', 1000, 3600)]);
    flush();
    const before = redisMemory();
    const urls = [base(1)];
    let cursor = 0;
    let allowed = 0;
    await Promise.all(Array.from({ length: 32 }, async () => {
      while (cursor < 10000) {
        const i = cursor++;
        const result = await request(`${urls[0]}/check-limit`,
          { userId: `mem-${String(Math.floor(i / 10)).padStart(6, '0')}`, endpoint: '/bench' });
        if (result.status === 200) allowed++;
        else throw new Error(`${strategy} memory population returned ${result.status}`);
      }
    }));
    const after = redisMemory();
    const script = 'local k=redis.call("KEYS","rl:*"); local n=0; local b=0; local z=0; for _,v in ipairs(k) do n=n+1; b=b+(redis.call("MEMORY","USAGE",v) or 0); if redis.call("TYPE",v)["ok"]=="zset" then z=z+redis.call("ZCARD",v) end end; return {n,b,z}';
    const output = docker('exec', `${project}-redis-1`, 'redis-cli', '--raw', 'EVAL', script, '0');
    const [keys, keyBytes, logEntries] = output.split(/\s+/).map(Number);
    write({ kind: 'memory', variant: 'improved', strategy, identities: 1000,
      attempted: 10000, allowed, keys, logEntries, keyBytes,
      bytesPerKey: keyBytes / keys, redisUsedBefore: before, redisUsedAfter: after,
      redisUsedDelta: after - before });
  }
}

async function refillCheck(variant, urls) {
  const row = { ...policy('refillcheck', 'tokenBucket', 'user', 20, 1), burstCapacity: 30 };
  let revision;
  if (variant === 'improved') {
    await setImprovedPolicies([row]);
    revision = (await adminCall('GET', '/policies/refillcheck')).revision;
  } else await startOriginal([row]);
  await request(`${urls()[0]}/check-limit`, { userId: 'refill-warm', endpoint: '/bench' });
  flush();
  const key = variant === 'improved'
    ? buildKey({ ...row, revision }, { userId: 'refill-user' })
    : 'rl:user:refillcheck:refill-user';
  const [sec, micro] = docker('exec', `${project}-redis-1`, 'redis-cli', '--raw', 'TIME')
    .split(/\s+/).map(Number);
  const halfSecond = phase.startsWith('refill-half-second');
  const lastSec = halfSecond && micro >= 500000 ? sec : sec - 1;
  const lastMicro = halfSecond ? (micro + 500000) % 1000000 : micro;
  docker('exec', `${project}-redis-1`, 'redis-cli', 'HSET', key,
    'tokens', '0', 'lastSec', String(lastSec), 'lastMicro', String(lastMicro));
  const response = await fetch(`${urls()[0]}/check-limit`, { method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ userId: 'refill-user', endpoint: '/bench' }) });
  const body = await response.json();
  const storedTokens = Number(docker('exec', `${project}-redis-1`, 'redis-cli', '--raw',
    'HGET', key, 'tokens'));
  const [afterSec, afterMicro] = docker('exec', `${project}-redis-1`, 'redis-cli', '--raw', 'TIME')
    .split(/\s+/).map(Number);
  write({ kind: halfSecond ? 'refill-half-second' : 'refill', variant,
    elapsedUpperBoundSec: afterSec - lastSec + (afterMicro - lastMicro) / 1000000,
    limitPerSecond: 20, capacity: 30,
    status: response.status, remaining: body.remaining, storedTokens });
}

async function main() {
  mkdirSync('docs', { recursive: true });
  if (phase === 'full') {
    if (existsSync(rawFile) && statSync(rawFile).size > 0 && process.env.T7_RESET !== '1') {
      throw new Error('Raw results already exist; use a resume phase or explicitly set T7_RESET=1');
    }
    writeFileSync(rawFile, '');
  }
  const improved = () => [base(1)];
  const dual = () => [base(1), base(2)];
  const original = () => [originalBase()];
  const three = [policy('cmpglobal', 'fixedWindowCounter', 'global'),
    policy('cmpuser', 'slidingWindowLog', 'user'), policy('cmpendpoint', 'tokenBucket', 'endpoint')];

  if (phase === 'correctness-original') {
    docker('stop', 'drl_t7-app-1', 'drl_t7-app-2');
    await correctness('original', original);
    docker('rm', '-f', 'drl_t7-original');
    docker('start', 'drl_t7-app-1', 'drl_t7-app-2');
    return;
  }
  if (phase === 'long-variation') {
    await perf('improved', 'five-fixedWindowCounter-long',
      [policy('fivepolicy', 'fixedWindowCounter')], improved, false, 16);
    await perf('improved', 'compare-fixedWindowCounter-long',
      [policy('comparepolicy', 'fixedWindowCounter')], improved, false, 16);
    await perf('improved', 'compare-tokenBucket-long',
      [policy('comparepolicy', 'tokenBucket')], improved, false, 16);
    await perf('improved', 'compare-three-long', three, improved, false, 16);
    docker('stop', 'drl_t7-app-1', 'drl_t7-app-2');
    await perf('original', 'compare-fixedWindowCounter-long',
      [policy('comparepolicy', 'fixedWindowCounter')], original, false, 16);
    await perf('original', 'compare-tokenBucket-long',
      [policy('comparepolicy', 'tokenBucket')], original, false, 16);
    await perf('original', 'compare-three-long', three, original, false, 16);
    docker('rm', '-f', 'drl_t7-original');
    docker('start', 'drl_t7-app-1', 'drl_t7-app-2');
    return;
  }
  if (phase === 'refill-check' || phase === 'refill-half-second') {
    await refillCheck('improved', improved);
    docker('stop', 'drl_t7-app-1', 'drl_t7-app-2');
    await refillCheck('original', original);
    docker('rm', '-f', 'drl_t7-original');
    docker('start', 'drl_t7-app-1', 'drl_t7-app-2');
    return;
  }
  if (phase === 'refill-half-second-improved') {
    await refillCheck('improved', improved);
    return;
  }
  if (phase === 'metrics-three') {
    await metrics(true);
    return;
  }

  if (phase === 'full') {
    for (const strategy of ['fixedWindowCounter', 'slidingWindowLog', 'tokenBucket',
      'slidingWindowCounter', 'leakyBucket']) {
      await perf('improved', `five-${strategy}`, [policy('fivepolicy', strategy)], improved);
    }
    await perf('improved', 'one-policy', [policy('onepolicy', 'fixedWindowCounter')], improved);
    await perf('improved', 'three-policy', three, improved);
    for (const strategy of ['fixedWindowCounter', 'slidingWindowLog', 'tokenBucket']) {
      await perf('improved', `compare-${strategy}`, [policy('comparepolicy', strategy)], improved);
    }
    await perf('improved', 'compare-three', three, improved);
    await perf('improved', 'one-instance', [policy('instancepolicy', 'fixedWindowCounter')], improved);
    await perf('improved', 'two-instances', [policy('instancepolicy', 'fixedWindowCounter')], dual);
    await perf('improved', 'rejection', [policy('rejectpolicy', 'fixedWindowCounter', 'user', 1, 3600)], improved, true);
    await lua('improved', [policy('luasingle', 'fixedWindowCounter')], improved, 'single');
    await lua('improved', three, improved, 'three');
  }
  if (phase === 'full' || phase === 'resume-improved') {
    await correctness('improved', dual);
    await metrics();
    await memory();
  }

  docker('stop', 'drl_t7-app-1', 'drl_t7-app-2');
  for (const strategy of ['fixedWindowCounter', 'slidingWindowLog', 'tokenBucket']) {
    await perf('original', `compare-${strategy}`, [policy('comparepolicy', strategy)], original);
  }
  await perf('original', 'compare-three', three, original);
  await perf('original', 'rejection', [policy('rejectpolicy', 'fixedWindowCounter', 'user', 1, 3600)], original, true);
  await lua('original', [policy('luasingle', 'fixedWindowCounter')], original, 'single');
  await lua('original', three, original, 'three');
  await correctness('original', original);
  docker('rm', '-f', 'drl_t7-original');
  docker('start', 'drl_t7-app-1', 'drl_t7-app-2');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
