import { z } from 'zod';

export const RuleSchema = z.object({
  id:             z.string().min(1).max(128),
  scope:          z.enum(['global', 'user', 'api_key', 'endpoint']),
  strategy:       z.enum(['slidingWindowLog', 'fixedWindowCounter', 'tokenBucket', 'slidingWindowCounter', 'leakyBucket']),
  limitRequests:  z.number().int().positive(),
  windowSeconds:  z.number().int().positive(),
  burstCapacity:  z.number().int().positive().optional(),
  endpoint:       z.string().max(2048).optional(),
  fallbackPolicy: z.enum(['FAIL_OPEN', 'FAIL_CLOSED']).optional(),
});

export const CheckLimitSchema = z.object({
  userId: z.string().min(1).max(256).optional(),
  apiKey: z.string().min(1).max(512).optional(),
  endpoint: z.string().min(1).max(2048).startsWith('/').default('/'),
  method: z.string().min(1).max(32).default('GET'),
}).strip().transform(value => ({
  ...value, endpoint: value.endpoint.split('?', 1)[0],
}));

export const ConfigSchema = z.object({
  redis: z.object({
    host:     z.string().default('localhost'),
    port:     z.number().int().positive().default(6379),
    password: z.string().optional(),
  }),

  rateLimiter: z.object({
    globalFallbackPolicy: z.enum(['FAIL_OPEN', 'FAIL_CLOSED']).default('FAIL_OPEN'),
    rules:                z.array(RuleSchema).optional(),
  }),
});
