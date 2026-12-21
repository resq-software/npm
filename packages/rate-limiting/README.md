<!--
  Copyright 2026 ResQ Systems, Inc.

  Licensed under the Apache License, Version 2.0 (the "License");
  you may not use this file except in compliance with the License.
  You may obtain a copy of the License at

      http://www.apache.org/licenses/LICENSE-2.0

  Unless required by applicable law or agreed to in writing, software
  distributed under the License is distributed on an "AS IS" BASIS,
  WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
  See the License for the specific language governing permissions and
  limitations under the License.
-->

# @resq-systems/rate-limiting

[![npm](https://img.shields.io/npm/v/%40resq-systems%2Frate-limiting?style=flat-square)](https://www.npmjs.com/package/@resq-systems/rate-limiting)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue?style=flat-square)](../../LICENSE)

> Rate limiting algorithms, throttle/debounce utilities, and distributed rate limit stores.

## Installation

```bash
bun add @resq-systems/rate-limiting effect
```

Optional peer dependencies for Redis-backed limiting:

```bash
bun add @upstash/ratelimit @upstash/redis
```

## Quick Start

```ts
import { throttle, debounce, TokenBucketLimiter } from "@resq-systems/rate-limiting";
import { toPositiveInt, toPositiveMillis } from "@resq-systems/types";

const save = throttle(() => persist(data), 1000);
const search = debounce((q: string) => fetchResults(q), 300);

// Limiter bounds are branded numerics — mint them at the boundary.
const limiter = new TokenBucketLimiter(toPositiveInt(5), toPositiveMillis(60000)); // 5 per minute
await limiter.acquire();
```

## API Reference

### `throttle(func, wait, options?)`

Limits function execution to at most once per `wait` milliseconds.

- **func** (`T extends (...args) => unknown`) -- function to throttle.
- **wait** (`number`) -- interval in ms.
- **options** (`ThrottleOptions`) -- see below.
- Returns the throttled function with a `.cancel()` method.
- The leading call receives its own arguments; the **trailing** call receives the `this` and arguments of the **latest** call suppressed during the window (lodash convention), never a stale earlier one.

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `leading` | `boolean` | `true` | Call on leading edge |
| `trailing` | `boolean` | `true` | Call on trailing edge |

```ts
const fn = throttle(handleScroll, 200, { trailing: false });
fn(); // executes immediately
fn(); // ignored
fn.cancel(); // cancel pending trailing call
```

### `debounce(func, wait, options?)`

Delays function execution until `wait` ms after the last call.

- **func** (`T extends (...args) => unknown`) -- function to debounce.
- **wait** (`number`) -- delay in ms.
- **options** (`DebounceOptions`) -- see below.
- Returns the debounced function with `.cancel()` and `.flush()` methods.

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `leading` | `boolean` | `false` | Call on leading edge. The leading call is not replayed on the trailing edge: the trailing call fires only if the function is called again during the wait (a single call invokes once, and `flush()` right after it does nothing) |
| `maxWait` | `number` | -- | Maximum time before forced execution |

```ts
const search = debounce(fetchResults, 300, { maxWait: 1000 });
search("a"); search("ab"); search("abc");
// Executes after 300ms idle, or forced after 1000ms
search.flush(); // execute immediately
search.cancel(); // cancel pending
```

### `KeyedThrottle<T>`

Per-key throttle manager. Each key gets its own independent throttle.

Memory is bounded by `maxKeys` (default `10000`; must be a positive integer, otherwise the constructor throws a `RangeError`). The least-recently-used key is evicted when the bound is exceeded, and eviction **cancels that key's pending trailing call and forgets its window**: the once-per-interval cap only holds while a key stays among the most recent `maxKeys` keys, and an evicted key's next call runs immediately.

```ts
const perUser = new KeyedThrottle(handleRequest, 1000);
perUser.execute("user:123", requestData);  // throttled per user
perUser.cancel("user:123");                // cancel specific key
perUser.cancelAll();                       // cancel all keys
perUser.getStats();                        // { activeKeys: number, keys: string[] }
```

### `KeyedDebounce<T>`

Per-key debounce manager. Each key gets its own independent debounce.

Memory is bounded by `maxKeys` (default `10000`; positive integer, otherwise `RangeError`). Evicting the least-recently-used key **cancels its pending call without running it** (the call is dropped, not flushed), so with more than `maxKeys` distinct keys pending at once the earliest keys' calls never fire.

```ts
const perField = new KeyedDebounce(validate, 300);
perField.execute("email", value);   // debounced per field
perField.flush("email");            // execute immediately
perField.cancel("email");           // cancel specific key
perField.cancelAll();               // cancel all keys
perField.getStats();                // { activeKeys, keys }
```

### Strategy interfaces

The concrete limiters implement one of two Strategy-pattern interfaces, so call sites can depend on the abstraction and swap algorithms without touching call sites.

#### `RateLimiter`

Keyless -- one bucket per instance, guarding a single stream of work. Implemented by `TokenBucketLimiter` (bursty) and `LeakyBucketLimiter` (smoothed).

| Method | Returns | Description |
|--------|---------|-------------|
| `acquire()` | `Promise<void>` | Take a slot, awaiting capacity (a bounded queue MAY reject rather than wait forever) |
| `tryAcquire()` | `boolean` | Non-blocking probe for a free slot |
| `getStats()` | `RateLimiterStats` | `{ availableTokens, queueSize, capacity }` |
| `reset()` | `void` | Restore full capacity, abandoning any queued waiters |

#### `KeyedRateLimiter`

Per-key and non-blocking -- one independent limit per string key. Implemented by `SlidingWindowCounter`.

| Method | Returns | Description |
|--------|---------|-------------|
| `check(key)` | `RateLimitDecision` | Record a request for `key` and decide whether it is allowed |
| `reset(key)` | `void` | Forget all state for `key` |
| `getStats()` | `KeyedStats` | `{ activeKeys, keys }` |

Limiter constructors take branded numerics from `@resq-systems/types` (`toPositiveInt`, `toPositiveMillis`, `toPositiveNumber`) so zero, negative, and fractional bounds are rejected at the boundary.

### `RateLimitDecision`

The single canonical shape every rate-limit check resolves to -- returned by `SlidingWindowCounter.check`, `IRateLimitStore.check`, and both stores. A discriminated union keyed on `allowed`:

- `{ allowed: true, remaining, limit, resetAt }` -- under the limit; the request was counted.
- `{ allowed: false, remaining: 0, limit, resetAt }` -- over the limit; the request was **not** counted.

`RateLimitDecisionSchema` validates it at runtime. `RateLimitCheckResult` is retained as a `@deprecated` alias and will be removed in the next major.

### `TokenBucketLimiter`

Token bucket algorithm -- tokens refill over time. Implements `RateLimiter`.

```ts
const limiter = new TokenBucketLimiter(toPositiveInt(capacity), toPositiveMillis(windowMs));
```

| Parameter | Type | Description |
|-----------|------|-------------|
| `capacity` | `PositiveInt` | Max tokens (burst size) |
| `windowMs` | `PositiveMillis` | Refill window in ms |

| Method | Returns | Description |
|--------|---------|-------------|
| `acquire()` | `Promise<void>` | Wait for a token (blocks if empty) |
| `tryAcquire()` | `boolean` | Try to get a token without waiting (returns `false` while callers are queued, so it never jumps the FIFO queue) |
| `getStats()` | `RateLimiterStats` | `{ availableTokens, queueSize, capacity }` |
| `reset()` | `void` | Reset to full capacity |

```ts
const limiter = new TokenBucketLimiter(toPositiveInt(10), toPositiveMillis(60000)); // 10 req/min
if (limiter.tryAcquire()) {
  await handleRequest();
} else {
  return new Response("Too Many Requests", { status: 429 });
}
```

### `LeakyBucketLimiter`

Leaky bucket algorithm -- requests drain at a constant rate for smoother limiting. Implements `RateLimiter`.

```ts
const limiter = new LeakyBucketLimiter(toPositiveInt(capacity), toPositiveNumber(requestsPerSecond));
```

| Parameter | Type | Description |
|-----------|------|-------------|
| `capacity` | `PositiveInt` | Max queue size |
| `requestsPerSecond` | `PositiveNumber` | Drain rate (may be fractional) |

| Method | Returns | Description |
|--------|---------|-------------|
| `acquire()` | `Promise<void>` | Queue a request (throws if queue full) |
| `tryAcquire()` | `boolean` | Check if immediate processing is possible |
| `getStats()` | `RateLimiterStats` | `{ availableTokens, queueSize, capacity }` |
| `reset()` | `void` | Clear the queue |

```ts
const limiter = new LeakyBucketLimiter(toPositiveInt(100), toPositiveNumber(10)); // 100 queue, 10 req/sec
try {
  await limiter.acquire();
  await processRequest();
} catch (e) {
  // "Rate limit exceeded: queue full"
}
```

### `SlidingWindowCounter`

Sliding window counter for per-key rate limiting. Implements `KeyedRateLimiter`. It is an **approximation**: the previous window's count is weighted by its overlap with the trailing window, assuming even traffic, so a burst straddling a window boundary can admit up to about `2 * maxRequests` within one true `windowMs`. It is smoother than a fixed window but not a strict sliding log.

```ts
const counter = new SlidingWindowCounter(toPositiveMillis(windowMs), toPositiveInt(maxRequests));
```

| Method | Returns | Description |
|--------|---------|-------------|
| `check(key)` | `RateLimitDecision` | Check and increment counter (`{ allowed, remaining, limit, resetAt }`) |
| `reset(key)` | `void` | Reset counter for a key |
| `getStats()` | `KeyedStats` | `{ activeKeys, keys }` |
| `dispose()` | `void` | Stop the periodic cleanup timer (idempotent; `check` still works). The timer is `unref()`'d, so it never keeps the process alive, but call `dispose()` when discarding an instance to release it |

```ts
const counter = new SlidingWindowCounter(toPositiveMillis(60000), toPositiveInt(100)); // 100 per minute
const { allowed, remaining, resetAt } = counter.check("user:123");
if (!allowed) {
  return new Response("Rate limited", {
    status: 429,
    headers: { "X-RateLimit-Remaining": String(remaining), "X-RateLimit-Reset": String(resetAt) },
  });
}
```

### Rate Limit Stores

#### `MemoryRateLimitStore`

In-memory store implementing `IRateLimitStore`. Suitable for single-process applications. A key is tracked by one counter: if it is checked under a different `windowMs`, its current count is carried into the new window rather than reset, so alternating window lengths cannot bypass the limit.

Two caveats of the bounded, approximate design:

- **Approximate window.** The limit is a sliding-window counter, not a sliding log: a burst at the end of one window plus a burst at the start of the next can admit up to roughly `2 * maxRequests` within a single true `windowMs`. Use a strict sliding log if you need an exact per-span cap.
- **Eviction forgets counters.** At most `maxSize` keys (option, default `10000`) are tracked; the least-recently-used key is evicted beyond that and starts a fresh window on its next check. Under key churn above `maxSize` a limited key can be admitted again early (fail-open), so size `maxSize` above the number of concurrently active keys.

```ts
const store = new MemoryRateLimitStore();
const decision = await store.check("key", windowMs, maxRequests);
// RateLimitDecision: { allowed, remaining, limit, resetAt }
if (!decision.allowed) { /* return 429 */ }
```

#### `RedisRateLimitStore`

Redis-backed store using `@upstash/ratelimit` with sliding window algorithm.

```ts
import { Redis } from "@upstash/redis";
const store = new RedisRateLimitStore(new Redis({ url: "...", token: "..." }));
const result = await store.check("key", 60000, 100);
await store.reset("key"); // clears the key's counters in Redis (all window configs)
```

`reset(key)` deletes exactly the window buckets of `key` (`<prefix>:<key>:<integer>`) for every `(windowMs, maxRequests)` configuration, via `SCAN` + `DEL` on the Redis client, so it works like `MemoryRateLimitStore.reset`. Child identities are never touched: `reset("user:1")` keeps `"user:1:child"`. Glob characters in the key are escaped, so `"login:*"` resets only itself. The returned promise resolves after the delete round-trips finished, and rejects if Redis is unreachable. Locally, the blocked cache is replaced before the delete starts, so a `check` that was already in flight cannot re-block the key after `reset` resolves. The scan is not atomic with writers on other nodes.

**Failure policy of `check`.** A Redis error rejects (it is never turned into a decision), so handle it in a `catch` and decide whether to admit or reject. A Redis call that does not answer within `timeoutMs` (default `5000`) is different: by default (`onTimeout: "allow"`, the behaviour `@upstash/ratelimit` has built in) it **resolves an admitting decision** `{ allowed: true, remaining: 0, limit: 0, resetAt: 0 }`, which a `catch` never sees; detect it by `limit === 0`. To fail closed on timeouts, opt in:

```ts
const store = new RedisRateLimitStore(redis, { timeoutMs: 1000, onTimeout: "reject" });
try {
  const decision = await store.check("key", 60000, 100);
} catch {
  // Redis error or timeout: reject (fail closed) or admit (fail open) per route
}
```

### Presets

```ts
import { RATE_LIMIT_PRESETS } from "@resq-systems/rate-limiting";
```

| Preset | Window | Max Requests |
|--------|--------|-------------|
| `auth` | 15 min | 5 |
| `api` | 1 min | 100 |
| `read` | 1 min | 200 |
| `upload` | 1 hour | 20 |

### Effect Schemas

Exported for runtime validation: `ThrottleOptionsSchema`, `DebounceOptionsSchema`, `RateLimiterStatsSchema`, `KeyedStatsSchema`, `RateLimitConfigSchema`, `RateLimitDecisionSchema`.

## Prerequisites

- **Runtime**: Bun 1.1+ or Node.js 20+
- **Peer Dependencies**: `effect`, `@upstash/ratelimit` (optional, for Redis token bucket)

## Configuration

- **Redis Layer**: Set `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` when leveraging Upstash rate limit bounds.

## Testing

```sh
bun --filter @resq-systems/rate-limiting test
```

## Troubleshooting

- **Rate Limit Exceeded Failures**: Upstash limits are globally synchronized. Check for Redis connection latency/throttling in network logs.


## License

Apache-2.0
