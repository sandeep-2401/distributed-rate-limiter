import { z } from 'zod';
import { RuleSchema } from '../config/schema.js';

const fields = RuleSchema.extend({ enabled: z.boolean().default(true) }).strict();

export const PolicyInputSchema = fields.superRefine((policy, context) => {
  if (policy.scope === 'endpoint' && !policy.endpoint) {
    context.addIssue({ code: 'custom', path: ['endpoint'], message: 'Endpoint is required for endpoint scope' });
  }
  for (const field of ['limitRequests', 'windowSeconds', 'burstCapacity']) {
    if (policy[field] !== undefined && policy[field] > 2147483647) {
      context.addIssue({ code: 'custom', path: [field], message: 'Value exceeds PostgreSQL integer range' });
    }
  }
});

export const PolicyPatchSchema = fields.omit({ id: true }).partial().strict();

export function policyFields(policy) {
  return {
    id: policy.id, scope: policy.scope, strategy: policy.strategy,
    limitRequests: policy.limitRequests, windowSeconds: policy.windowSeconds,
    burstCapacity: policy.burstCapacity, endpoint: policy.endpoint,
    fallbackPolicy: policy.fallbackPolicy, enabled: policy.enabled,
  };
}
