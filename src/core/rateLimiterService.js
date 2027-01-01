import crypto from 'crypto';
import { buildKey } from '../redis/keyBuilder.js';
import { metrics } from '../metrics/metrics.js';
import { logger } from '../utils/logger.js';

const MAX_RULES = 32;
const SUPPORTED = new Set([
  'fixedWindowCounter', 'slidingWindowLog', 'tokenBucket',
  'slidingWindowCounter', 'leakyBucket',
]);

export class RateLimiterService {
  constructor({ ruleResolver, strategies, globalFallback, redisClient }) {
    this.ruleResolver = ruleResolver;
    this.strategies = strategies;
    this.globalFallback = globalFallback;
    this.redis = redisClient;
  }

  async evaluate(requestContext) {
    const rules = this.ruleResolver.resolve(requestContext);
    if (rules.length === 0) return { allowed: true, headers: {} };

    let keys;
    try {
      if (rules.length > MAX_RULES) throw new Error('Too many matching rate limit rules');
      keys = rules.map(rule => {
        if (!SUPPORTED.has(rule.strategy) || !this.strategies.has(rule.strategy)) {
          throw new Error(`Unknown strategy "${rule.strategy}" in rule "${rule.id}"`);
        }
        if (!Number.isSafeInteger(rule.limitRequests) || rule.limitRequests <= 0 ||
            !Number.isSafeInteger(rule.windowSeconds) || rule.windowSeconds <= 0 ||
            rule.windowSeconds > 2147483647 ||
            (rule.burstCapacity !== undefined &&
             (!Number.isSafeInteger(rule.burstCapacity) || rule.burstCapacity <= 0))) {
          throw new Error(`Invalid parameters in rule "${rule.id}"`);
        }
        return buildKey(rule, requestContext);
      });
      if (new Set(keys).size !== keys.length) throw new Error('Duplicate rate limit state keys');
    } catch (err) {
      logger.error({ errorType: err.name }, 'Invalid rate limit policy');
      throw err;
    }

    const args = [crypto.randomUUID()];
    for (const rule of rules) {
      args.push(rule.strategy, rule.limitRequests, rule.windowSeconds,
        rule.burstCapacity ?? rule.limitRequests);
    }

    const endTimer = metrics.redisLatency.startTimer({ strategy: 'combined' });
    let response;
    try {
      response = await this.redis.combinedRateLimit(keys.length, ...keys, ...args);
    } catch (err) {
      return this._handleRedisError(err, rules);
    } finally {
      endTimer();
    }

    const [allowed, index, remaining, retryAfterMs] = response.map(Number);
    if (!Number.isInteger(index) || index < 1 || index > rules.length ||
        !Number.isFinite(remaining) || !Number.isFinite(retryAfterMs) ||
        (allowed !== 0 && allowed !== 1)) {
      return this._handleRedisError(new Error('Invalid Redis script response'), rules);
    }
    const rule = rules[index - 1];
    const result = { rule, remaining, retryAfterMs };

    if (allowed === 0) {
      metrics.requestsRejected.inc({ strategy: rule.strategy, scope: rule.scope, rule_id: rule.id });
      logger.debug({ ruleId: rule.id }, 'Request rejected');
      return {
        allowed: false, rejectingRule: rule, remaining: 0,
        limit: rule.limitRequests, retryAfterMs, headers: buildRejectHeaders(result),
      };
    }

    metrics.requestsAllowed.inc({ strategy: rule.strategy, scope: rule.scope, rule_id: rule.id });
    return {
      allowed: true, remaining, limit: rule.limitRequests,
      headers: buildAllowHeaders(result),
    };
  }

  _handleRedisError(err, rules) {
    const effectivePolicy = rules.some(rule =>
      (rule.fallbackPolicy ?? this.globalFallback) === 'FAIL_CLOSED'
    ) ? 'FAIL_CLOSED' : 'FAIL_OPEN';
    metrics.fallbackTriggered.inc({ phase: 'evaluation', policy: effectivePolicy });
    logger.error({ errorType: err.name, policy: effectivePolicy }, 'Redis error — applying fallback');
    if (effectivePolicy === 'FAIL_OPEN') {
      return { allowed: true, headers: {}, fallback: true };
    }
    return {
      allowed: false, headers: { 'Retry-After': '5', 'X-RateLimit-Remaining': '0' },
      retryAfterMs: 5000, dependencyFailure: true, fallback: true,
    };
  }
}

function buildAllowHeaders(result) {
  return {
    'X-RateLimit-Limit': String(result.rule.limitRequests),
    'X-RateLimit-Remaining': String(Math.max(0, result.remaining)),
  };
}

function buildRejectHeaders(result) {
  return {
    'X-RateLimit-Limit': String(result.rule.limitRequests),
    'X-RateLimit-Remaining': '0',
    'Retry-After': String(Math.max(1, Math.ceil(result.retryAfterMs / 1000))),
  };
}
