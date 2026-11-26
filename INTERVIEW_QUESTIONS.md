# Node.js API Rate Limiter Interview Questions and Answers

These questions cover the implementation in `server.js`, its Redis script in `limiter.lua`, the integration tests in `test.js`, and the Redis configuration in `compose.yaml`. Answers marked **Extension** describe features you could propose; they are not implemented in the current project. The Redis script is included because it contains the decision logic called by the Node.js middleware.

Use the answers as talking points. Explain the reasoning in your own words, and distinguish what you built from what you would add.

## Project explanation and architecture

### 1. Explain your project in about one minute.

**Answer:** “I built a distributed API rate limiter using Node.js, Express, and Redis. Requests to a protected endpoint are identified by an API key and assigned a free or premium tier. Multiple Node.js instances share the same allowance through Redis. A Lua script atomically selects the tier's algorithm, checks the allowance, updates state, and records the decision. The project supports Token Bucket and an approximate Sliding Window Counter, and the algorithm can change per tier without restarting the application. Allowed requests continue to the endpoint, blocked requests receive HTTP 429, and Redis errors receive HTTP 503. Integration tests run two independent Node.js processes to verify that they share limits and metrics.”

### 2. What problem does the project solve?

**Answer:** It controls how quickly a known API client can access a protected endpoint. That helps reduce abuse, protect downstream resources, and enforce different service tiers. The distributed aspect matters when requests can reach several application servers: a client should receive one allowance across those servers rather than a fresh allowance on each server.

For example, if each of three servers independently allowed ten requests, the same client could potentially make thirty requests. Shared Redis state avoids that multiplication.

### 3. Walk through a request from arrival to response.

**Answer:**

1. Express matches `GET /api/data` and calls `rateLimit`.
2. The middleware reads `x-api-key` and looks it up in a local `Map`.
3. A missing or unknown key immediately receives 401.
4. The middleware hashes a valid key with SHA-256 and constructs four Redis key names.
5. `redis.eval()` executes the limiter script with those keys and the tier name, limit, and window length.
6. Lua reads the tier's selected algorithm, gets Redis time, updates the appropriate state, and increments a decision counter.
7. The middleware sets rate-limit headers.
8. It either returns 429 with `Retry-After`, or calls `next()` so the endpoint returns its response.

If the awaited Redis operation rejects, Express routes the error to the error middleware, which returns 503.

### 4. What makes this implementation distributed?

**Answer:** Independent Node.js processes use the same Redis namespace and derive the same state key for the same API key. Redis therefore coordinates their decisions. The tests demonstrate this with two separate processes, not just two requests handled by one process.

Here, “distributed” describes application instances sharing one Redis server. The current application does not configure Redis Cluster, multiple regions, or automatic Redis failover.

### 5. Why use Redis instead of a JavaScript Map for the counters?

**Answer:** A JavaScript `Map` belongs to one process. Its counters would not be shared with another server and would disappear when that process restarts. Redis supplies shared state, expiration, and atomic server-side operations.

The tradeoff is that every valid protected request now depends on a network operation and Redis availability. An in-process limiter can still be useful as an additional local protection layer.

### 6. Are limits applied per API key or per tier?

**Answer:** The allowance is **per API key**. The tier selects the limit and active algorithm, but the state key contains the hash of the API key.

If I added two different keys to the free tier, each would receive its own allowance of ten. They would share the free tier's algorithm setting, not one combined pool of ten requests. The current demo has one key per tier.

### 7. What are the actual configuration defaults?

**Answer:** The application listens on `127.0.0.1:3000` and connects to `redis://127.0.0.1:6380`. `PORT`, `REDIS_URL`, and `REDIS_PREFIX` can override those values. The default prefix is `node-limiter`.

The window is hardcoded to 60,000 milliseconds. The local tier map gives `free_demo_key` a limit of ten and `premium_demo_key` a limit of one hundred. Missing Redis algorithm settings default to `TOKEN_BUCKET`. Only the algorithm selection is currently read dynamically from Redis; the credentials, limits, and window are not.

### 8. Why hash the API key before using it in a Redis key?

**Answer:** It keeps the raw credential out of the Redis key name and produces a fixed-length identifier. It also ensures the same API key maps to the same limiter state on every application instance.

Hashing is not encryption or complete credential protection. Someone can hash a predictable candidate such as a demo key and compare it. Production credentials should be randomly generated, stored and verified securely, and kept out of logs. A keyed HMAC is another possible choice for deriving identifiers when resistance to offline candidate matching matters.

## Node.js and Express questions

### 9. Why implement rate limiting as middleware?

**Answer:** Middleware lets the application decide whether a request can proceed before running the endpoint's business logic. The same function can protect several routes without duplicating the algorithm at each endpoint.

Here it is attached specifically to `/api/data`, so it does not automatically protect `/metrics` or every future route. Router-level or application-level middleware could broaden that coverage.

### 10. What do `next()` and `return res.status(...).json(...)` do?

**Answer:** `next()` transfers control to the next matching handler. In this project, an allowed request reaches the handler that returns `Request accepted`.

Sending a response finishes the HTTP response, but does not itself stop JavaScript execution. The early `return` prevents the middleware from continuing into code that might call Redis, call `next()`, or attempt a second response after a rejection.

### 11. Does `await redis.eval()` block the Node.js event loop?

**Answer:** It pauses that async middleware invocation while Redis responds. Node.js can handle other work while the network operation is pending.

Synchronous JavaScript work still runs on the event loop. For example, hashing the key is synchronous, although hashing a short credential is small work. The Lua script executes in Redis, where a long-running script would delay other Redis commands. Async application code does not make Redis execution free.

### 12. Node.js runs JavaScript on one thread. Why are race conditions still possible?

**Answer:** Async requests can interleave around awaited I/O, and the application also runs in independent processes. A single JavaScript thread does not make a sequence of Redis operations atomic.

Suppose two requests both read a balance of one token before either writes an update. Both could accept the request. The shared balance must be checked and changed in one atomic operation at Redis.

### 13. Why is there no `try/catch` around every async route?

**Answer:** This project uses Express 5. A rejected promise returned by an async route or middleware function is automatically forwarded to Express error handling. The final error middleware therefore handles a rejected `redis.eval()` or `hGetAll()`.

The same assumption should not be copied blindly into an Express 4 application. Detached asynchronous work also needs its own error handling if its promise is not returned or awaited by the handler. See the [Express error handling documentation](https://expressjs.com/en/guide/error-handling/).

### 14. Why does the error middleware have four parameters, including unused ones?

**Answer:** Express recognizes the error-handler signature `(error, req, res, next)`. Keeping four parameters distinguishes it from normal middleware.

The current handler returns 503 for every error that reaches it. That is simple for this demo, but an extension should distinguish infrastructure failures from programming errors and check `res.headersSent` before trying to send a new response after headers have already been sent.

### 15. Why use top-level `await`, ES modules, and `import.meta.url`?

**Answer:** `package.json` sets `"type": "module"`, so the application uses ES module imports and can await the Redis connection at module scope. The HTTP listener is created only after that connection step completes.

`new URL('./limiter.lua', import.meta.url)` resolves the script relative to `server.js`, so loading it does not depend on the terminal's current directory. Reading the small script synchronously happens once at startup rather than on every request.

### 16. Why reuse one Redis client instead of connecting on every request?

**Answer:** A shared client reuses its connection for many commands. Creating a connection per request would add connection setup, resource usage, and failure handling to the request path.

One client does not mean only one HTTP request can be pending. Many async requests can await commands issued through that client. Connection management would need revisiting if the application introduced blocking Redis operations or other workloads with different connection requirements.

### 17. What does `disableOfflineQueue: true` achieve?

**Answer:** It prevents commands issued while the client is offline from accumulating in an offline queue to run after reconnection. That fits a request-time limiter: a delayed decision is often no longer useful to the waiting HTTP client.

It does not configure a complete request deadline, stop all reconnection attempts, or prove that a timed-out command was never executed. I would add explicit connection and command time budgets for production. See [node-redis production guidance](https://redis.io/docs/latest/develop/clients/nodejs/produsage/).

### 18. Why return 401, 429, and 503 in different situations?

**Answer:** They describe different causes:

| Situation | Current response | Meaning |
| --- | --- | --- |
| Missing or unknown API key | 401 | The request lacks a recognized credential |
| Valid key with no current allowance | 429 | The limiter evaluated the request and rejected it |
| Redis operation or algorithm configuration error | 503 | The application could not complete the limiter operation |

A client should not interpret infrastructure failure as proof that it exceeded its quota.

## Algorithms and numerical questions

### 19. Explain the Token Bucket implementation.

**Answer:** Each API key has a token balance and a last-update time in a Redis hash. A new bucket starts full. Tokens refill continuously at `limit / windowMs`, up to the configured capacity. An accepted request spends one token; a request with fewer than one token is blocked.

The update is:

```text
refillRate = limit / windowMs
tokens = min(limit, oldTokens + max(0, now - updated) * refillRate)

if tokens >= 1:
    tokens = tokens - 1
    allow
else:
    reject
```

The script saves fractional tokens as a string, preserving the fractional balance between requests.

### 20. For the free tier, how long does one token take to refill?

**Answer:** Capacity is ten and the refill window is sixty seconds:

```text
refill rate = 10 / 60 = 1/6 token per second
time for one token = 6 seconds
```

If the balance is exactly zero, a request immediately afterward is blocked. After approximately six seconds, one request can be accepted if no other request has consumed that allowance. After sufficient idle time, the balance reaches ten but never grows beyond ten.

### 21. Does Token Bucket guarantee at most ten requests in every sixty-second interval?

**Answer:** No. It allows an initial burst and continued replenishment. With a full free-tier bucket, a client can spend ten tokens immediately and spend additional tokens as they refill during the following minute.

Its traffic envelope is approximately `capacity + refillRate * duration`, subject to request timing. I would describe it as capacity ten with a sustained refill of ten per minute, rather than a strict maximum of ten in every trailing minute.

### 22. How is `Retry-After` calculated for Token Bucket?

**Answer:** Lua calculates the time needed to reach one token:

```text
retryMs = ceil((1 - tokens) / refillRate)
```

For example, with 0.25 tokens and a refill rate of one token per six seconds, the wait is `0.75 * 6 = 4.5 seconds`. The middleware rounds up to whole seconds and returns `Retry-After: 5`. It enforces a minimum value of one second.

That is a recommendation, not a reservation: another request sharing the key can consume the next token first.

### 23. Explain the Sliding Window Counter implementation.

**Answer:** It stores the current fixed bucket number, the current bucket's accepted count, and the previous bucket's accepted count. It estimates the trailing-window count by reducing the previous bucket's contribution as the current bucket progresses:

```text
elapsed = now % windowMs
estimated = current + previous * (1 - elapsed / windowMs)
allow only if estimated + 1 <= limit
```

It uses two counts rather than storing every request timestamp. That keeps per-key state constant in size, but makes the trailing-window count approximate.

### 24. Solve a Sliding Window Counter example.

**Answer:** Suppose the free-tier limit is ten, the previous bucket contains eight accepted requests, the current bucket contains three, and thirty seconds have elapsed in a sixty-second bucket.

```text
previous contribution = 8 * (1 - 30/60) = 4
estimated count = 3 + 4 = 7
after accepting the next request = 8
```

The next request is allowed. The stored current count becomes four and the returned remaining estimate is `floor(10 - 8) = 2`.

### 25. Why is this a counter rather than an exact sliding-window log?

**Answer:** The implementation remembers how many requests occurred in the previous bucket, but not when they occurred within it. Weighting that count assumes an approximate distribution over time.

For example, suppose ten previous-bucket requests happened in its final second. Thirty seconds into the next bucket, all ten are still inside the actual trailing minute, but the estimate includes only five. The implementation may accept requests that an exact timestamp-based limiter would reject. Traffic concentrated at the start of the previous bucket can produce overestimation instead.

An **Extension** for exact enforcement would use a sorted set of accepted request timestamps, remove expired entries, count the remainder, and conditionally add the new request atomically. Members must be unique even when timestamps are equal. The tradeoff is memory and work proportional to retained traffic.

### 26. What happens when the sliding counter crosses a bucket boundary?

**Answer:** If the saved bucket is exactly one behind the current bucket, the old current count becomes the previous count and the new current count starts at zero. The older previous count is discarded.

If the saved bucket is neither the current bucket nor its immediate predecessor, the script resets both counts. That covers a client returning after a long idle gap. No scheduled reset job is needed because the next request performs the rollover.

### 27. How does Sliding Window Counter calculate its retry delay?

**Answer:** When the previous count is positive and the current count is below the limit, the estimate decreases as the previous bucket's weight decays. The script solves for when one more request fits:

```text
retryMs = ceil((estimated + 1 - limit) * windowMs / previous)
```

Example: previous ten, current six, elapsed thirty seconds, limit ten. The estimate is eleven, so the next request needs the estimate to fall to nine. At a decay rate of ten requests per minute, that takes twelve seconds.

When the current bucket itself is full, the script waits for the next bucket plus enough decay of the carried count. These delays describe this approximate counter and assume no intervening accepted traffic.

### 28. Which algorithm would you choose, and why?

**Answer:** I would choose based on the service's traffic contract:

| Algorithm | Useful property | Main tradeoff |
| --- | --- | --- |
| Token Bucket | Explicit burst capacity and continuous replenishment | Does not enforce a strict trailing-window count |
| Sliding Window Counter | Smooths fixed-window boundaries with constant-size state | Estimates historical traffic |
| Exact sliding log, an extension | Checks actual retained request timestamps | Uses more state and more work as traffic grows |

The project implements the first two so I can demonstrate these different behaviors. I would not claim either is universally best.

### 29. Why expire limiter state after twice the window?

**Answer:** `PEXPIRE(..., window * 2)` removes idle per-key state. After two idle windows, a Token Bucket would already have fully refilled, and the two sliding-counter buckets would no longer contain relevant history.

Every evaluated request, including a rejected request, refreshes that state TTL. Therefore this cleans up inactive clients; it does not force actively used keys to disappear periodically. The algorithm-settings and cumulative-metrics hashes do not receive these TTLs.

### 30. Why use Redis time instead of `Date.now()` in Node.js?

**Answer:** Application servers can have different clocks. Reading `TIME` inside the Redis script gives all decisions on that Redis server a common time source. The script converts seconds and microseconds into milliseconds.

That removes differences between application-server clocks; it does not make wall-clock time monotonic. The token calculation clamps a negative elapsed interval to zero, but major clock corrections or failover to a differently timed machine still deserve testing.

## Redis atomicity and live switching

### 31. Why put the algorithm in Lua instead of using separate Redis commands?

**Answer:** The decision needs to read state, calculate an allowance, update state, and record the result without another request interfering. Lua performs that logic within one atomic Redis script execution.

For two requests competing for the final token, one script executes first and spends it. The next script sees the updated balance and rejects its request. The application also avoids separate network round trips for each step. Redis documents that scripts execute atomically and block other commands during execution, so the script should remain short. See [Redis scripting documentation](https://redis.io/docs/latest/develop/programmability/eval-intro/).

### 32. Would pipelining or `MULTI/EXEC` solve the same problem?

**Answer:** Pipelining reduces round trips; it does not by itself provide isolation for a read, an application-side decision, and a later write.

`MULTI/EXEC` executes a queued group without other commands interleaving, but JavaScript cannot inspect a queued read's result and conditionally construct later commands inside that same execution. A `WATCH`-based optimistic transaction could implement a read-modify-write loop, retrying when state changes. Lua keeps this conditional logic next to the data without those conflict retries. See [Redis transactions](https://redis.io/docs/latest/develop/using-commands/transactions/).

### 33. What are `KEYS` and `ARGV` in this script?

**Answer:** `KEYS` contains the Redis key names the script will access. `ARGV` contains ordinary values.

The four keys identify algorithm settings, this client's token state, this client's sliding state, and shared metrics. The three arguments supply the tier name, request limit, and window length. Explicit key arguments are also relevant to routing and validation in Redis Cluster.

### 34. Does atomic execution mean Lua rolls everything back if a command fails?

**Answer:** No. Atomic execution prevents another command from interleaving; it does not provide database-style rollback of earlier writes when a later script command fails.

In this script, limiter state is updated before `HINCRBY` updates metrics. If the metrics key has an incompatible type or a counter has invalid contents, the request can receive 503 even though the limiter state has already changed. I would validate controlled data structures, restrict writes to these keys, and deliberately test this failure case. Stronger designs would also decide whether telemetry should be allowed to make the decision path fail.

### 35. How does algorithm switching work without restarting Node.js?

**Answer:** The Redis hash `node-limiter:algorithms` maps a tier name to an algorithm. An administrator can update it with:

```text
HSET node-limiter:algorithms free SLIDING_WINDOW_COUNTER
```

The script reads that field on every check. Once the update has executed on Redis, a later limiter script reads the new value on either application instance. Already completed decisions retain their original result. Premium can retain a different setting because the lookup uses the tier name.

### 36. Why read the algorithm inside the script?

**Answer:** It couples configuration selection and allowance mutation within one atomic operation. If Node.js read the setting first and called a second operation later, the setting could change between those steps.

This design also avoids an application-local configuration cache that could make different instances use stale settings. A future cache could reduce reads but would need an explicit policy for stale configuration.

### 37. Does switching algorithms preserve the client's remaining allowance?

**Answer:** No. Token and sliding algorithms use separate state keys because their state has different meanings. The first switch to an algorithm with no state starts a fresh allowance. Switching back resumes the previous algorithm's state if it still exists; an expired state starts fresh.

That means repeated administrator-controlled switching can change the effective allowance. An **Extension** could use a stable independent quota, a controlled migration policy, or a cooldown on changes. I would document the intended semantics before implementing migration because token balances and window counts are not interchangeable.

### 38. What happens if the configured algorithm name is invalid?

**Answer:** The script returns an error before either algorithm branch updates state or metrics. The rejected Redis call reaches Express error handling and produces 503. The tests verify that the invalid setting does not bypass enforcement or increment the decision counters.

This differs from a missing setting, which intentionally defaults to Token Bucket. An **Extension** would validate algorithm names before an administrator can save them.

### 39. Why use `EVAL` rather than `EVALSHA`?

**Answer:** The current implementation favors a simple call that sends the script source with each request. It does not require separate script-cache initialization.

An **Extension** would load the script and execute its SHA using `EVALSHA` to reduce repeated source transfer. The implementation would need to recover from `NOSCRIPT` after cache loss or failover. This can reduce overhead, but it does not remove the script's execution cost or solve an overloaded Redis server.

## Metrics, failures, and test evidence

### 40. What exactly does `/metrics` count?

**Answer:** It returns cumulative `accepted`, `blocked`, and `total` counts from one shared Redis hash. `total` is calculated as `accepted + blocked`. These counts combine both tiers, both algorithms, and every application instance using the same prefix.

Missing or invalid credentials do not reach the script. Calls to `/metrics` are also excluded. The counters have no application-defined rolling window or expiration and remain cumulative for as long as that Redis state is retained.

### 41. Does `accepted` mean the client received HTTP 200?

**Answer:** No. It means the limiter accepted the request and recorded that decision. It is incremented before the endpoint runs.

If a future endpoint throws, the connection drops, or the Node.js process crashes after the decision, an accepted count may exist without a successful client response. I would separately measure limiter decisions, final HTTP status codes, and completed business operations.

### 42. Why update metrics in the same script?

**Answer:** For successful script executions, the allowance decision and its counter update are observed together without another command interleaving. There is no separate application-side gap where a process could record the allowance but crash before issuing a metrics command.

The guarantee is limited to the Redis operation. It does not cover HTTP delivery, durable storage after Redis failure, or rollback after a Lua runtime error. Those are separate concerns.

### 43. What happens when Redis is unavailable? Would you choose fail-open or fail-closed?

**Answer:** During request handling, failed Redis operations result in 503, so this project is fail-closed. It protects the endpoint from requests whose allowance cannot be verified, at the cost of availability. At startup, the HTTP listener is not created until `redis.connect()` completes; reconnection behavior can affect how long startup waits.

**Extension:** I would make the choice explicit per service. Fail-open can suit a low-risk read endpoint where availability matters more than strict limiting. A costly operation may require fail-closed. A bounded local fallback is another option, but separate instances cannot independently reproduce one exact global allowance during a network partition.

### 44. What if Redis executes the script but the response is lost?

**Answer:** The application may receive an error even though Redis already consumed a token and updated metrics. Retrying the HTTP request can consume another token. A timeout does not establish that the operation never happened.

**Extension:** If the product requires charging a logical operation only once, use a validated idempotency identifier and atomically store and replay its limiter result for a bounded period. Decide first whether the policy should count network attempts or logical operations. Business-operation idempotency must also be handled; deduplicating only the limiter does not prevent the endpoint from executing twice.

### 45. How do the tests demonstrate a shared distributed limit?

**Answer:** The tests launch two independent Node.js processes on operating-system-assigned ports. For each algorithm, they send twenty concurrent free-key requests across both processes and expect ten allowed and ten blocked. They then send 105 premium-key requests and expect one hundred allowed and five blocked.

Both processes use one unique Redis prefix. The tests read metrics from both endpoints and compare their totals, verifying that state and observations are shared rather than process-local.

### 46. How do the tests avoid deleting another application's Redis data?

**Answer:** Every run generates a UUID-based prefix and cleans up only keys under that prefix. It does not call `FLUSHDB`. `beforeEach` clears the run's namespace so tests do not inherit the previous test's allowance or metrics.

The test suite uses `KEYS` for this small controlled namespace. An **Extension** for cleanup in a large shared database would use incremental `SCAN` and bounded deletion; a narrow matching pattern does not prevent `KEYS` from scanning the database.

### 47. How are refill and rollover tested without waiting a full minute?

**Answer:** The Token Bucket test reads Redis time and seeds an empty bucket with an update timestamp about 6.1 seconds in the past. One request should succeed and the next should fail.

The sliding test seeds state using Redis time in a script, verifies that the immediately preceding bucket rolls forward, then seeds very old state and checks that stale counts are discarded. This makes the tests fast while exercising the actual script against Redis. I would add more explicit boundary cases for greater confidence in timing behavior.

### 48. What important tests would you add?

**Answer — Extension:** I would prioritize cases that challenge the guarantees rather than repeat happy paths:

- Redis disconnects or becomes slow during a request.
- A script executes but its response is lost.
- Switching away from an exhausted algorithm and switching back.
- Exact retry delays and fractional balances near acceptance boundaries.
- State expiration and a subsequent fresh allowance.
- A corrupted metrics hash causing a script error after a state update.
- Multiple distinct keys in the same tier, proving allowance isolation.
- A downstream route failure after a successful limiter decision.
- Sliding-counter traffic concentrated at bucket edges, exposing approximation error.

The existing concurrent tests are valuable, but they do not establish production throughput or every failure guarantee.

## Out of the box questions and proposed solutions

### 49. You need to support one million requests per second. What changes?

**Answer — Extension:** I would first measure throughput, end-to-end latency percentiles, event-loop delay, Redis CPU, command latency, and network overhead. I cannot infer a million-request capacity from the current integration tests.

Then I would consider script caching, partitioning independent subjects, and moving globally shared metrics off the synchronous decision path. For some products, regional or per-instance token allocations can reduce central coordination. Those allocations require bounded grants, expiration, and a clear allowance for overshoot. Scaling Node.js replicas alone will not remove a saturated Redis dependency.

### 50. Can the current script run unchanged on Redis Cluster?

**Answer — Extension:** Not reliably. It accesses four keys, and the current naming scheme does not ensure they belong to the same Redis Cluster hash slot. Multi-key script operations require compatible key placement, and the application would also need a cluster-aware client.

Hash tags could place the related keys in one slot, but one global algorithm hash and one global metrics hash make per-client distribution difficult. Putting everything under one shared hash tag avoids the cross-slot issue while concentrating the workload on one shard. A scalable redesign would partition state and configuration together and aggregate metrics separately. See the [Redis Cluster specification](https://redis.io/docs/latest/operate/oss_and_stack/reference/cluster-spec/).

### 51. How would you enforce both a user limit and an organization-wide limit?

**Answer — Extension:** I would identify both the authenticated user and organization, calculate whether each allowance can admit the request, and commit both charges only if all checks pass.

Charging the user first and discovering afterward that the organization is exhausted wastes allowance. A single script can coordinate the checks when all required keys are colocated on one Redis server or compatible cluster slot. If the dimensions span shards, I would redesign ownership, use a coordinating service, or explicitly accept a reservation or approximation model.

### 52. What if a costly endpoint should consume five tokens?

**Answer — Extension:** I would pass a server-defined request cost into the script. For Token Bucket:

```text
if tokens >= cost:
    tokens = tokens - cost
    allow
else:
    retryMs = ceil((cost - tokens) / refillRate)
```

I would validate `cost > 0` and define behavior for `cost > capacity`, because waiting cannot make such a request fit. A Sliding Window Counter could track cost units instead of request counts, but its acceptance, retry, and rollover calculations would all need corresponding updates. The client must not choose an untrusted cost.

### 53. How would you enforce an exact daily quota alongside burst control?

**Answer — Extension:** I would combine a short-term limiter with a separate daily usage counter. The short-term rule controls bursts; the daily rule caps total usage.

I would define whether “daily” means a calendar day in a specific timezone or a rolling twenty-four hours, check both allowances before charging either, and return a retry time for the rule actually blocking the request. Paid quotas may require stronger durability than disposable traffic-shaping state. The present token bucket is not a daily billing counter.

### 54. How would you support global limits across several regions?

**Answer — Extension:** A single coordination region provides a common decision point but adds cross-region latency and makes reachability critical. Independent regional limits reduce latency but are not one exact global limit.

One compromise is to allocate bounded portions of a global budget to regions and replenish those allocations centrally. That improves local performance but needs policies for unused grants, regional failure, and redistribution. I would ask whether strict global enforcement, low latency, or continued regional availability has priority during a partition.

### 55. What happens to enforcement if Redis evicts limiter keys or loses recent writes?

**Answer — Extension:** Missing token state initializes as a full bucket, and missing sliding state initializes with zero counts. Eviction or lost writes can therefore grant fresh allowance.

I would size and monitor Redis, choose a memory policy appropriate for enforcement state, and define persistence and recovery requirements. A dedicated instance or memory budget can reduce interference from unrelated cache workloads. Replication improves availability but does not automatically guarantee that every acknowledged write survives failover; the [Redis Cluster specification](https://redis.io/docs/latest/operate/oss_and_stack/reference/cluster-spec/) describes this risk with asynchronous replication.

The current Compose file does not configure an explicit application-managed persistence or failover policy.

### 56. Does this project protect against DDoS attacks?

**Answer:** It helps limit traffic from recognized API keys that reaches `/api/data`. It does not prevent network saturation, protect every route, or stop large floods from consuming resources before the middleware rejects them.

**Extension:** I would layer edge filtering, gateway limits, connection limits, request-size limits, and infrastructure protection according to the threat. Invalid-key traffic can still consume Node.js resources even though it avoids the Redis limiter. A leaked valid key can also exhaust its owner's allowance.

### 57. How would you replace hardcoded API keys with real accounts?

**Answer — Extension:** I would add credential provisioning, secure verification, account and tier lookup, revocation, and rotation. The authentication layer would produce a stable subject identifier and trusted policy metadata for the limiter.

A stable account or subscription identifier can preserve quota across key rotation, whereas the current key-derived state gives a new credential separate state. If identity and policy are cached, I would define how quickly revocation and plan changes must propagate. The local map currently combines a minimal credential check and tier assignment; it is not a full identity system.

### 58. What if two Node.js instances have different tier limits?

**Answer:** They would apply different limits to the same Redis state because each passes its local `tier.limit` into the script. Sharing Redis does not automatically make application configuration consistent. Only algorithm selection is centrally read today.

**Extension:** I would centralize and version policy values, validate changes, and deploy them consistently. A dynamic limit change also needs transition rules: lowering a token capacity can cap a balance, while changing a window length changes the meaning of existing sliding state.

### 59. How would you make live algorithm switching safe for production?

**Answer — Extension:** I would add an authenticated administrative control path with validation, authorization, an audit trail, and a defined rollout and migration policy. Direct `HSET` commands demonstrate the feature, but do not provide those controls.

I would also decide whether changing the algorithm is allowed to reset effective allowance. If not, I would retain an independent quota or define a conservative transition. Configuration access should be restricted because an actor who can modify Redis settings or state can weaken enforcement.

### 60. A client sends one hundred retries at the exact `Retry-After` time. What happens?

**Answer:** The header does not reserve capacity. All those requests compete for the allowance available at that moment; the atomic script prevents them from spending the same token, and many may receive another 429.

**Extension:** Client guidance should honor the minimum retry delay, add jitter, cap retry attempts, and apply exponential backoff where appropriate. For workloads that must eventually run, an explicit bounded job queue can be more suitable than repeated HTTP retries.

### 61. Is a rate limit enough to protect an endpoint that takes thirty seconds per request?

**Answer — Extension:** No. A rate limit controls admissions over time, but slow requests can overlap and exhaust workers, sockets, memory, or a database connection pool.

I would add a concurrency limit or bounded queue. A distributed concurrency mechanism needs leases or expiration so a crashed worker does not hold capacity forever. Requests still running near lease expiry may require renewal. The current code limits request rate only.

### 62. Would you refund a token when downstream work fails?

**Answer — Extension:** First I would define what the token represents. If it pays for an admission attempt or resources already consumed, a failed response may still deserve a charge. If it represents a completed business action, reservation and settlement may be more appropriate.

A naive “increment tokens after any 500” can be abused to generate unlimited expensive failing work. Correct refunds require an operation identifier, a bounded refund policy, and protection against duplicate refunds and process crashes. The current project charges when the limiter accepts the request.

### 63. Would IP-based limiting be a better choice than API keys?

**Answer — Extension:** It depends on identity and abuse patterns. API keys identify clients more directly, while IP limits can protect unauthenticated entry points. Shared networks may put many legitimate users behind one IP; attackers may distribute traffic over many IPs.

I would often combine limits rather than replace one identity with another. Behind a proxy, I would configure trusted proxy behavior carefully instead of trusting an arbitrary client-supplied `X-Forwarded-For` value. The current implementation does not use client IPs.

### 64. What observability would you add beyond the three counters?

**Answer — Extension:** I would measure decision latency, Redis errors and timeouts, final HTTP response codes, requests by tier and algorithm, and event-loop delay. Those signals separate exhausted quotas from infrastructure trouble or downstream failures.

For “requests blocked in the last hour,” I would use expiring minute buckets or a metrics backend with time-based queries. I would protect the metrics endpoint as appropriate and avoid API-key labels that expose credentials or create excessive metric cardinality. The existing counters are cumulative and have no per-client breakdown.

### 65. What would you change before deploying this application in a container?

**Answer — Extension:** The server currently binds to `127.0.0.1`. In a container, I would normally bind the application to `0.0.0.0` and control external exposure through the deployment network. I would also point `REDIS_URL` to the Redis service's internal hostname and port rather than container-local loopback.

The current Compose file starts Redis only; it is not a complete container deployment for Node.js. I would add readiness and liveness checks, explicit timeouts, secrets handling, and graceful shutdown. Shutdown should stop new admissions, drain active HTTP requests with a deadline, and close the Redis client using the API appropriate to the installed client version.

### 66. What is the biggest limitation of the current design?

**Answer:** “The application instances share allowance correctly through a short atomic Redis script, but the system still depends on one Redis decision point. The sliding counter is approximate, switching algorithms does not preserve one shared budget, and credentials and tier limits are demo configuration. My next step would be to define the required availability and enforcement guarantees, add failure-path tests and timeouts, and then design scaling around those requirements.”

This answer gives concrete limitations and a practical next step without claiming features that are not present.

## Practical interview exercises

### 67. Show why a naive read-then-write limiter is unsafe and explain the fix.

**Answer:** The following is unsafe even though each Redis command works correctly:

```js
// Counterexample only: do not use as the implementation.
const tokens = Number(await redis.get(key));
if (tokens >= 1) {
  await redis.set(key, String(tokens - 1));
  return true;
}
return false;
```

Possible execution:

```text
Initial balance: 1
Request A reads 1
Request B reads 1
Request A writes 0 and allows
Request B writes 0 and allows
Result: two admissions from one token
```

The solution is to move the check and conditional update into one Redis script, as the project does. A process-local lock would not coordinate the second server.

### 68. Demonstrate that two servers share one allowance.

**Answer:** Start Redis and two copies of `server.js`, using different ports but the same `REDIS_URL` and `REDIS_PREFIX`. With a fresh free-key state, send a short concurrent burst of twenty requests split across the two instances. The expected result is ten allowed requests and ten 429 responses, assuming the burst completes before meaningful refill or window-boundary effects alter the available allowance.

Read `/metrics` from both servers; both should report the same cumulative totals. Run `npm test` with Redis available to execute the repository's automated two-process checks. In a demo, use a separate prefix rather than deleting unrelated Redis state.

### 69. A client receives 503. How do you investigate?

**Answer:** I would distinguish connection failure, command timeout, invalid algorithm configuration, malformed Redis state, and an application error reaching the broad error handler. I would check the application error log, Redis connectivity, the selected tier's algorithm field, and the types and contents of the relevant namespaced keys.

A 503 is not evidence that the request exceeded its allowance. I would avoid blindly retrying a mutating limiter command because it may already have executed. An extension should attach request identifiers and structured error categories so this diagnosis does not rely only on a message string.

### 70. What would you say if asked about a feature you have not implemented?

**Answer:** “I haven't implemented that in this version. The current behavior is [specific behavior]. To support your requirement, I would [proposed design], and the main tradeoff is [cost or guarantee]. I would verify it with [a meaningful test or measurement].”

For example: “I haven't implemented multi-region enforcement. Today, both Node.js instances coordinate through one Redis server. For multiple regions, I would compare central coordination against regional budget allocation, depending on the acceptable latency and quota overshoot. I would test partitions and budget recovery before claiming a strict global guarantee.”

## Revision priorities

Start with questions 1, 3, 6, 12, 19–27, 31, 34–37, 40–45, 50, and 58. They cover the request flow, actual quota semantics, concurrency, algorithm calculations, live switching, and the strongest implementation-specific follow-ups.

Be precise about these distinctions during the interview:

- The Sliding Window Counter is approximate; it does not store individual request timestamps.
- Token Bucket capacity and sustained refill do not imply a strict trailing-minute maximum.
- Allowance is per API key; policy selection is per tier.
- Algorithms have separate state, so switching can change the effective available allowance.
- `accepted` counts limiter admissions, not completed business operations or delivered HTTP 200 responses.
- Redis script atomicity prevents interleaving; it does not provide rollback after every runtime error.
- The existing tests demonstrate behavior under their scenarios, not an unmeasured throughput target.
