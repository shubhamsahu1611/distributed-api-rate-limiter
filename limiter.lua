-- KEYS: algorithm settings, token state, sliding state, traffic metrics.
-- ARGV: tier name, request limit, window length in milliseconds.
local algorithm = redis.call('HGET', KEYS[1], ARGV[1]) or 'TOKEN_BUCKET'
local limit = tonumber(ARGV[2])
local window = tonumber(ARGV[3])
local clock = redis.call('TIME')
local now = tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000)
local allowed, remaining, retry = 0, 0, 0

if algorithm == 'TOKEN_BUCKET' then
  local state = redis.call('HMGET', KEYS[2], 'tokens', 'updated')
  local tokens = tonumber(state[1]) or limit
  local updated = tonumber(state[2]) or now
  local refill = limit / window
  tokens = math.min(limit, tokens + math.max(0, now - updated) * refill)

  if tokens >= 1 then
    tokens = tokens - 1
    allowed = 1
  else
    retry = math.ceil((1 - tokens) / refill)
  end
  remaining = math.floor(tokens)
  redis.call('HSET', KEYS[2], 'tokens', tostring(tokens), 'updated', now)
  redis.call('PEXPIRE', KEYS[2], window * 2)

elseif algorithm == 'SLIDING_WINDOW_COUNTER' then
  -- Approximate a sliding window with two counters, not a timestamp log.
  local bucket = math.floor(now / window)
  local elapsed = now % window
  local state = redis.call('HMGET', KEYS[3], 'bucket', 'current', 'previous')
  local savedBucket = tonumber(state[1]) or bucket
  local current = tonumber(state[2]) or 0
  local previous = tonumber(state[3]) or 0

  if savedBucket == bucket - 1 then
    previous, current = current, 0
  elseif savedBucket ~= bucket then
    previous, current = 0, 0
  end

  local estimated = current + previous * (1 - elapsed / window)
  if estimated + 1 <= limit then
    current = current + 1
    estimated = estimated + 1
    allowed = 1
  else
    -- Time until the weighted count has room for one more request.
    if previous > 0 and current < limit then
      retry = math.ceil((estimated + 1 - limit) * window / previous)
    else
      retry = math.ceil(window - elapsed + window / limit)
    end
  end
  remaining = math.max(0, math.floor(limit - estimated))
  redis.call('HSET', KEYS[3], 'bucket', bucket, 'current', current, 'previous', previous)
  redis.call('PEXPIRE', KEYS[3], window * 2)

else
  return redis.error_reply('Unknown algorithm: ' .. algorithm)
end

local metric = 'blocked'
if allowed == 1 then metric = 'accepted' end
redis.call('HINCRBY', KEYS[4], metric, 1)
return {allowed, remaining, retry, algorithm}
