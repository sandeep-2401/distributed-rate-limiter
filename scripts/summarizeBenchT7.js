#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';

const rows = readFileSync('docs/benchmark-raw-t7.jsonl', 'utf8').trim().split('\n').map(JSON.parse);
const performance = rows.filter(row => row.kind === 'performance');
const groups = {};
const median = values => [...values].sort((a, b) => a - b)[1];

for (const row of performance) {
  const key = `${row.variant}:${row.scenario}`;
  (groups[key] ??= []).push(row);
}

const summary = {};
for (const [key, runs] of Object.entries(groups)) {
  if (runs.length !== 3 || new Set(runs.map(run => run.run)).size !== 3) {
    throw new Error(`Expected three unique runs for ${key}`);
  }
  const rps = runs.map(run => run.rps);
  summary[key] = {
    durationSec: runs[0].durationSec,
    runRps: rps,
    medianRps: median(rps),
    rpsSpreadPct: (Math.max(...rps) - Math.min(...rps)) / median(rps) * 100,
    medianP50Ms: median(runs.map(run => run.p50Ms)),
    medianP95Ms: median(runs.map(run => run.p95Ms)),
    medianP99Ms: median(runs.map(run => run.p99Ms)),
    total200: runs.reduce((sum, run) => sum + run.counts[200], 0),
    total429: runs.reduce((sum, run) => sum + run.counts[429], 0),
    total503: runs.reduce((sum, run) => sum + run.counts[503], 0),
    totalOther: runs.reduce((sum, run) => sum + run.counts.other, 0),
    totalTransport: runs.reduce((sum, run) => sum + run.counts.transport, 0),
    totalFallback: runs.reduce((sum, run) => sum + run.counts.fallback, 0),
  };
}

writeFileSync('docs/benchmark-summary-t7.json', `${JSON.stringify({
  source: 'docs/benchmark-raw-t7.jsonl',
  performanceScenarios: summary,
  otherMeasurements: rows.filter(row => row.kind !== 'performance'),
}, null, 2)}\n`);
console.log(`Summarized ${performance.length} performance runs in ${Object.keys(summary).length} scenarios`);
