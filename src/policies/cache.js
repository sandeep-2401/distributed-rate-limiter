import { RuleResolver } from '../core/ruleResolver.js';
import { logger } from '../utils/logger.js';
import { PolicyInputSchema, policyFields } from './validation.js';

export class PolicyCache {
  constructor(repository, refreshMs = 10_000) {
    if (!Number.isSafeInteger(refreshMs) || refreshMs <= 0) {
      throw new Error('Invalid policy refresh interval');
    }
    this.repository = repository;
    this.refreshMs = refreshMs;
    this.resolver = null;
    this.lastError = null;
    this.inFlight = null;
    this.timer = null;
  }

  resolve(ctx) {
    if (!this.resolver) throw new Error('Policy snapshot is not loaded');
    return this.resolver.resolve(ctx);
  }

  async refresh({ afterCurrent = false } = {}) {
    if (this.inFlight) {
      if (!afterCurrent) return this.inFlight;
      try { await this.inFlight; } catch { /* A newer read is still required. */ }
      return this.refresh();
    }

    const task = this._load();
    this.inFlight = task;
    try {
      return await task;
    } finally {
      if (this.inFlight === task) this.inFlight = null;
    }
  }

  async _load() {
    try {
      const rows = await this.repository.listActive();
      const rules = Object.freeze(rows.map(row => {
        if (!Number.isSafeInteger(row.revision) || row.revision <= 0) {
          throw new Error(`Invalid revision in policy "${row.id}"`);
        }
        return Object.freeze({
          ...PolicyInputSchema.parse(policyFields(row)), revision: row.revision,
        });
      }));
      this.resolver = new RuleResolver(rules);
      this.lastError = null;
      return rules;
    } catch (err) {
      this.lastError = err;
      throw err;
    }
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.refresh().catch(err => logger.error({ err }, 'Policy refresh failed; retaining last snapshot'));
    }, this.refreshMs);
    this.timer.unref();
  }

  async refreshAfterMutation() {
    try {
      await this.refresh({ afterCurrent: true });
      return true;
    } catch (err) {
      logger.error({ err }, 'Policy persisted but local cache refresh failed');
      return false;
    }
  }

  async close() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.inFlight) {
      try { await this.inFlight; } catch { /* Failure already recorded. */ }
    }
  }
}
