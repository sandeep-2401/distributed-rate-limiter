export function buildKey(rule, ctx) {
  const identityMap = {
    global:   'global',
    user:     ctx.userId   ?? 'anonymous',
    api_key:  ctx.apiKey   ?? 'unknown',
    endpoint: ctx.endpoint ?? '/',
  };

  const identity     = identityMap[rule.scope];
  const safeIdentity = String(identity).replace(/:/g, '_');

  const revision = rule.revision === undefined ? '' : `:v${rule.revision}`;
  return `rl:${rule.scope}:${rule.id}${revision}:${safeIdentity}`;
}
