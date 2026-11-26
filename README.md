# Distributed API Rate Limiter — Node.js

A distributed API rate limiter built with **Node.js, Express, and Redis**. Multiple application instances share tier-based limits, with atomic Redis Lua scripts enforcing each decision.

```mermaid
flowchart LR
    C[API client] -->|x-api-key| N[Node.js / Express middleware]
    N -->|Atomic Lua decision| R[(Redis)]
    R --> A{Allowed?}
    A -->|Yes| OK[HTTP 200 + API response]
    A -->|No| BLOCK[HTTP 429 + Retry-After]
```

- **Distributed middleware:** two or more Node.js servers share Redis limits. Atomic Lua prevents concurrent requests from spending the same allowance.
- **Two algorithms with live switching:** Token Bucket and Sliding Window Counter, independently selectable for free and premium tiers.
- **Observability:** `GET /metrics` returns shared accepted, blocked, and total request counts immediately after each decision.

Only two dependencies: Express for HTTP middleware and `redis` for Redis access. No UI, database, login system, or background jobs.

## Run

Requirements: Node.js 22+ and Docker Desktop running (or your own Redis server).

From the project root:

```powershell
npm install
docker compose -p node-api-limiter up -d
npm start
```

The API runs at `http://127.0.0.1:3000`. Redis uses host port **6380** to keep it separate from other local Redis instances. If using an existing Redis server, skip Docker and set `$env:REDIS_URL = 'redis://127.0.0.1:6379'` before starting Node.js.

## Try the API and metrics

```powershell
curl.exe -i -H "x-api-key: free_demo_key" http://127.0.0.1:3000/api/data
1..12 | ForEach-Object { curl.exe -s -o NUL -w "%{http_code}\n" -H "x-api-key: free_demo_key" http://127.0.0.1:3000/api/data }
curl.exe http://127.0.0.1:3000/metrics
```

| API key | Tier | Limit / bucket capacity |
| --- | --- | --- |
| `free_demo_key` | free | 10 |
| `premium_demo_key` | premium | 100 |

Both use a 60-second window. The keys and limits are deliberately easy to find in `server.js`; these are demo credentials. Invalid keys receive `401`; requests exceeding the limit receive `429` and `Retry-After`. Redis errors receive `503`.

Metrics look like `{"accepted":10,"blocked":3,"total":13}`. They are cumulative across both algorithms, tiers, and server instances for as long as this Redis state exists. Invalid keys, infrastructure errors, and calls to `/metrics` are excluded.

## Switch algorithms without restarting

Run these commands from the project root in another terminal:

```powershell
# Change only the free tier. Every server uses this on its next limit check.
docker compose -p node-api-limiter exec redis redis-cli HSET node-limiter:algorithms free SLIDING_WINDOW_COUNTER

# Premium can use its own algorithm.
docker compose -p node-api-limiter exec redis redis-cli HSET node-limiter:algorithms premium SLIDING_WINDOW_COUNTER

# Switch free users back to Token Bucket.
docker compose -p node-api-limiter exec redis redis-cli HSET node-limiter:algorithms free TOKEN_BUCKET
```

Missing settings default to `TOKEN_BUCKET`. Settings are read inside the same atomic script as the decision. Each algorithm has separate state: the first switch starts fresh; switching back resumes any unexpired state. Repeated switching is not intended to preserve a single allowance across algorithms.

## How it works

1. Middleware reads `x-api-key` and finds its tier.
2. Node.js calls `limiter.lua` in Redis.
3. Lua reads the tier's active algorithm and Redis's clock.
4. **Token Bucket:** replenish tokens continuously (`limit / 60` per second), up to capacity; spend one token per accepted request.
5. **Sliding Window Counter:** estimate traffic as `currentCount + previousCount × (1 - elapsed / window)`. Accept only if adding one stays within the limit. Two counters give an approximate sliding window with constant memory; no per-request timestamp log is stored.
6. Lua increments either `accepted` or `blocked` before returning its decision.
7. Middleware serves the API response or returns `429`.

Rate limiting helps mitigate application-layer request abuse; this project alone does not stop network-level or large distributed DDoS attacks. It limits known API keys, not all incoming traffic. "Distributed" here means multiple application instances sharing one Redis server, not Redis Cluster.

## Check the distributed behavior

Keep the first server running. Start another terminal in the project root:

```powershell
$env:PORT = '3001'
npm start
```

Calls with the same key to ports 3000 and 3001 spend the **same** allowance. Both `/metrics` endpoints show the same counts.

## Tests

With Redis running:

```powershell
npm test
```

The tests launch two independent Node.js processes and check both algorithms under concurrent traffic, tier limits, shared metrics, live switching, refill, window rollover, and invalid inputs. They use a unique Redis key prefix and delete only their own data.

Read `server.js` first (HTTP and middleware), then `limiter.lua` (algorithms). `test.js` is verification code, not part of the running application.

## Project structure

| File | Purpose |
| --- | --- |
| `server.js` | Express server, API-key tiers, rate-limit middleware, and metrics endpoint |
| `limiter.lua` | Atomic Token Bucket and Sliding Window Counter decisions in Redis |
| `test.js` | Integration tests using two independent Node.js servers |
| `compose.yaml` | Local Redis service |
| `package.json` | Node.js dependencies and start/test commands |
| `INTERVIEW_QUESTIONS.md` | Project explanations and interview preparation |

Stop Node.js with Ctrl+C. Stop this Redis instance with `docker compose -p node-api-limiter down`.

Implementation references: [Express async error handling](https://expressjs.com/en/5x/guide/error-handling/), [Redis atomic Lua execution](https://redis.io/docs/latest/develop/programmability/eval-intro/).
