import { logger } from '../utils/logger.js';
import { CheckLimitSchema } from '../config/schema.js';

export function createRateLimitMiddleware(rateLimiterService) {
  return async function rateLimitMiddleware(req, res, next) {
    const parsed = CheckLimitSchema.safeParse({
      userId:   req.headers['x-user-id'],
      apiKey:   req.headers['x-api-key'],
      endpoint: req.originalUrl.split('?', 1)[0],
      method:   req.method,
    });
    if (!parsed.success) return res.status(400).json({ error: 'Invalid rate limit request' });
    const requestContext = parsed.data;

    let result;
    try {
      result = await rateLimiterService.evaluate(requestContext);
    } catch (_err) {
      logger.error('Unexpected error in rate limit middleware');
      return next(new Error('Rate limit middleware failure'));
    }

    Object.entries(result.headers).forEach(([name, value]) => {
      res.setHeader(name, value);
    });

    if (!result.allowed) {
      const retryAfter = result.headers['Retry-After'] ?? '1';
      return res.status(result.dependencyFailure ? 503 : 429).json({
        error:      result.dependencyFailure ? 'Rate limit dependency unavailable' : 'Too Many Requests',
        message:    result.dependencyFailure
          ? 'Rate limit dependency unavailable. Please retry later.'
          : `Rate limit exceeded. Please retry after ${retryAfter} second(s).`,
        retryAfter: Number(retryAfter),
      });
    }

    next();
  };
}
