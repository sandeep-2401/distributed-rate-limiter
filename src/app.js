import express from 'express';
import { loadConfig } from './config/loadConfig.js';
import { createRedisClient } from './redis/client.js';
import { RuleResolver } from './core/ruleResolver.js';
import { RateLimiterService } from './core/rateLimiterService.js';
import { createRateLimitMiddleware } from './middleware/rateLimitMiddleware.js';
import { createCheckLimitRouter } from './routes/checkLimit.js';
import { slidingWindowLog } from './algorithms/slidingWindowLog.js';
import { fixedWindowCounter } from './algorithms/fixedWindowCounter.js';
import { tokenBucket } from './algorithms/tokenBucket.js';
import { registry } from './metrics/metrics.js';
import { logger } from './utils/logger.js';
import { createPolicyRouter } from './routes/policies.js';

const STRATEGIES = new Map([
  [slidingWindowLog.name,   slidingWindowLog],
  [fixedWindowCounter.name, fixedWindowCounter],
  [tokenBucket.name,        tokenBucket],
  ['slidingWindowCounter', { name: 'slidingWindowCounter' }],
  ['leakyBucket', { name: 'leakyBucket' }],
]);

export function createApp(opts = {}) {
  const config = opts.config ?? loadConfig();
  const redis  = opts.redis  ?? createRedisClient(config.redis);

  const ruleResolver = opts.policyCache ?? new RuleResolver(config.rateLimiter.rules ?? []);
  const rateLimiterService = new RateLimiterService({
    ruleResolver,
    strategies:     STRATEGIES,
    globalFallback: config.rateLimiter.globalFallbackPolicy,
    redisClient:    redis,
  });

  const app = express();
  app.use(express.json({ limit: '100kb' }));

  app.get('/health', (_req, res) => {
    res.json({ status: 'ok', timestamp: new Date().toISOString(),
      ...(opts.policyCache ? { policyCache: opts.policyCache.lastError ? 'stale' : 'ready' } : {}) });
  });

  app.get('/metrics', async (_req, res) => {
    try {
      res.set('Content-Type', registry.contentType);
      res.end(await registry.metrics());
    } catch (err) {
      logger.error({ err }, 'Failed to collect metrics');
      res.status(500).end();
    }
  });

  if (opts.policyRepository) {
    app.use('/policies', createPolicyRouter(opts.policyRepository, opts.policyCache, opts.adminKey));
  }

  app.use(createCheckLimitRouter(rateLimiterService));

  app.use('/api', createRateLimitMiddleware(rateLimiterService));

  app.get('/api/ping', (_req, res) => {
    res.json({ pong: true, timestamp: new Date().toISOString() });
  });

  app.use((err, _req, res, _next) => {
    if (err.type === 'entity.too.large') return res.status(413).json({ error: 'Request body too large' });
    if (err.status >= 400 && err.status < 500) {
      return res.status(err.status).json({ error: 'Invalid request body' });
    }
    logger.error({ errorType: err.name }, 'Unhandled error');
    res.status(500).json({ error: 'Internal Server Error' });
  });

  return { app, redis };
}
