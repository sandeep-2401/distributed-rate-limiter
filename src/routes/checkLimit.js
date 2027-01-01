import { Router } from 'express';
import { logger } from '../utils/logger.js';
import { CheckLimitSchema } from '../config/schema.js';

export function createCheckLimitRouter(rateLimiterService) {
  const router = Router();

  router.post('/check-limit', async (req, res) => {
    const parsed = CheckLimitSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'Invalid check request' });
    const { userId, apiKey, endpoint, method } = parsed.data;

    logger.debug('POST /check-limit');

    let result;
    try {
      result = await rateLimiterService.evaluate({ userId, apiKey, endpoint, method });
    } catch (_err) {
      logger.error('Error in /check-limit');
      return res.status(500).json({ error: 'Internal error evaluating rate limit' });
    }

    Object.entries(result.headers).forEach(([k, v]) => res.setHeader(k, v));

    return res.status(result.allowed ? 200 : result.dependencyFailure ? 503 : 429).json({
      allowed:       result.allowed,
      remaining:     result.remaining ?? 0,
      limit:         result.limit,
      retryAfterMs:  result.retryAfterMs ?? 0,
      retryAfterSec: result.retryAfterMs ? Math.ceil(result.retryAfterMs / 1000) : 0,
      headers:       result.headers,
      ...(result.fallback ? { fallback: true } : {}),
    });
  });

  return router;
}
