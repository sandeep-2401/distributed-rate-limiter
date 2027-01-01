local count = #KEYS
if count == 0 or count > 32 or #ARGV ~= 1 + count * 4 or not ARGV[1] or ARGV[1] == '' then
  return redis.error_reply('invalid rate limit arguments')
end

local function positiveInteger(value)
  local number = tonumber(value)
  return number and number > 0 and number <= 9007199254740991 and number == math.floor(number)
end

local seen = {}
local rules = {}
for i = 1, count do
  local key = KEYS[i]
  if key == '' or seen[key] then
    return redis.error_reply('duplicate or empty rate limit key')
  end
  seen[key] = true

  local offset = 2 + (i - 1) * 4
  local strategy = ARGV[offset]
  local limit = ARGV[offset + 1]
  local window = ARGV[offset + 2]
  local capacity = ARGV[offset + 3]
  if strategy ~= 'fixedWindowCounter' and strategy ~= 'slidingWindowLog' and strategy ~= 'tokenBucket' then
    return redis.error_reply('invalid rate limit strategy')
  end
  if not positiveInteger(limit) or not positiveInteger(window) or not positiveInteger(capacity) then
    return redis.error_reply('invalid rate limit parameters')
  end
  if tonumber(window) > 2147483647 then
    return redis.error_reply('rate limit window is too large')
  end

  local expected = strategy == 'fixedWindowCounter' and 'string'
    or (strategy == 'slidingWindowLog' and 'zset' or 'hash')
  local actual = redis.call('TYPE', key).ok
  if actual ~= 'none' and actual ~= expected then
    return redis.error_reply('invalid rate limit state type')
  end
  rules[i] = { key = key, strategy = strategy, limit = tonumber(limit),
    windowMs = tonumber(window) * 1000, capacity = tonumber(capacity) }
end

local time = redis.call('TIME')
local nowMs = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
local nowMicro = tonumber(time[1]) * 1000000 + tonumber(time[2])
local rejection

-- Evaluate every rule without changing Redis state. Validate stored values before committing any rule.
for i, rule in ipairs(rules) do
  if rule.strategy == 'fixedWindowCounter' then
    local raw = redis.call('GET', rule.key)
    local current = raw and tonumber(raw) or 0
    if not current or current < 0 or current > 9007199254740991
      or current ~= math.floor(current) then
      return redis.error_reply('invalid fixed window state')
    end
    rule.current = current
    rule.windowEndMs = (math.floor(nowMs / rule.windowMs) + 1) * rule.windowMs
    rule.remaining = math.max(0, rule.limit - current - 1)
    if current >= rule.limit and not rejection then
      rejection = { 0, i, 0, math.max(1, rule.windowEndMs - nowMs) }
    end
  elseif rule.strategy == 'slidingWindowLog' then
    local cutoff = nowMs - rule.windowMs
    local active = redis.call('ZCOUNT', rule.key, '(' .. cutoff, '+inf')
    rule.remaining = math.max(0, rule.limit - active - 1)
    if active >= rule.limit and not rejection then
      local oldest = redis.call('ZRANGEBYSCORE', rule.key, '(' .. cutoff, '+inf', 'WITHSCORES', 'LIMIT', 0, 1)
      local retryMs = #oldest == 2 and tonumber(oldest[2]) + rule.windowMs - nowMs or rule.windowMs
      rejection = { 0, i, 0, math.max(1, math.ceil(retryMs)) }
    end
  else
    local data = redis.call('HMGET', rule.key, 'tokens', 'lastSec', 'lastMicro')
    local tokens
    if data[1] == false and data[2] == false and data[3] == false then
      tokens = rule.capacity
    else
      local stored = tonumber(data[1])
      local lastSec = tonumber(data[2])
      local lastMicro = tonumber(data[3])
      if not stored or stored < 0 or stored > 9007199254740991
        or not lastSec or lastSec < 0 or lastSec > 9007199254
        or lastSec ~= math.floor(lastSec) or not lastMicro or lastMicro < 0
        or lastMicro >= 1000000 or lastMicro ~= math.floor(lastMicro) then
        return redis.error_reply('invalid token bucket state')
      end
      local elapsed = math.max(0, nowMicro - (lastSec * 1000000 + lastMicro))
      tokens = math.min(rule.capacity, stored + elapsed * rule.limit / rule.windowMs / 1000)
    end
    rule.tokens = tokens
    rule.remaining = math.max(0, math.floor(tokens) - 1)
    rule.ttlMs = math.ceil(rule.capacity * rule.windowMs / rule.limit) + 60000
    if rule.ttlMs > 9007199254740991 then
      return redis.error_reply('token bucket expiry is too large')
    end
    if tokens < 1 and not rejection then
      local refillPerMs = rule.limit / rule.windowMs
      rejection = { 0, i, 0, math.max(1, math.ceil((1 - tokens) / refillPerMs)) }
    end
  end
end

if rejection then
  return rejection
end

-- All arguments and existing state have been checked. Ordinary quota rejection makes no writes.
for _, rule in ipairs(rules) do
  if rule.strategy == 'fixedWindowCounter' then
    redis.call('INCR', rule.key)
    redis.call('PEXPIREAT', rule.key, rule.windowEndMs)
  elseif rule.strategy == 'slidingWindowLog' then
    redis.call('ZREMRANGEBYSCORE', rule.key, '-inf', nowMs - rule.windowMs)
    redis.call('ZADD', rule.key, nowMs, ARGV[1])
    redis.call('PEXPIRE', rule.key, rule.windowMs)
  else
    redis.call('HSET', rule.key, 'tokens', rule.tokens - 1,
      'lastSec', time[1], 'lastMicro', time[2])
    redis.call('PEXPIRE', rule.key, rule.ttlMs)
  end
end

local selected = 1
for i = 2, count do
  if rules[i].remaining < rules[selected].remaining then selected = i end
end
return { 1, selected, rules[selected].remaining, 0 }
