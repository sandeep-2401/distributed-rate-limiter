import { createHash } from 'crypto';

function component(value) {
  return Buffer.from(value, 'utf8').toString('base64url');
}

export function buildKey(rule, ctx) {
  const identities = {
    global: 'global',
    user: ctx.userId ?? 'anonymous',
    api_key: ctx.apiKey ?? 'unknown',
    endpoint: ctx.endpoint ?? '/',
  };
  const identity = identities[rule.scope];
  if (typeof rule.id !== 'string' || !rule.id ||
      typeof identity !== 'string' || !identity ||
      (rule.revision !== undefined &&
       (!Number.isSafeInteger(rule.revision) || rule.revision <= 0))) {
    throw new Error('Invalid rate limit key component');
  }

  // Versioned keys isolate the new encoding from existing quota state.
  const digest = createHash('sha256').update(identity, 'utf8').digest('hex');
  const revision = rule.revision === undefined ? 'legacy' : String(rule.revision);
  return `rl:v2:${component(rule.scope)}:${component(rule.id)}:${component(revision)}:${digest}`;
}
