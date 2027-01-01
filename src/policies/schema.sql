CREATE TABLE IF NOT EXISTS policies (
  id TEXT PRIMARY KEY CHECK (length(id) > 0),
  sort_order BIGINT GENERATED ALWAYS AS IDENTITY,
  scope TEXT NOT NULL CHECK (scope IN ('global', 'user', 'api_key', 'endpoint')),
  strategy TEXT NOT NULL CHECK (strategy IN (
    'fixedWindowCounter', 'slidingWindowLog', 'tokenBucket',
    'slidingWindowCounter', 'leakyBucket'
  )),
  limit_requests INTEGER NOT NULL CHECK (limit_requests > 0),
  window_seconds INTEGER NOT NULL CHECK (window_seconds > 0),
  burst_capacity INTEGER CHECK (burst_capacity > 0),
  endpoint TEXT,
  fallback_policy TEXT CHECK (fallback_policy IN ('FAIL_OPEN', 'FAIL_CLOSED')),
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
  deleted_at TIMESTAMPTZ,
  CHECK (scope <> 'endpoint' OR (endpoint IS NOT NULL AND length(endpoint) > 0))
);
