/**
 * Copyright 2026 ResQ Systems, Inc.
 * SPDX-License-Identifier: Apache-2.0
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

/**
 * @fileoverview HTTP-oriented rate-limit stores — an Effect Schema for validating
 * limiter config plus pluggable sliding-window backends (in-memory LRU and Upstash
 * Redis) that share one {@link RateLimitDecision} contract, alongside conservative
 * per-route presets.
 *
 * @module @resq-systems/rate-limiting/rate-limit
 */

import { Ratelimit } from "@upstash/ratelimit";
import type { Redis } from "@upstash/redis";
import { Schema as S } from "effect";
import { LRUCache } from "@resq-systems/dsa";
import type { RateLimitDecision } from "./decision.js";

//#region Schemas

/**
 * Effect Schema for runtime-validating a rate-limit configuration —
 * useful at framework boundaries where the config arrives as untyped
 * JSON (env-var parsing, admin endpoints, feature-flag payloads).
 *
 * Invariant the type can't state: `windowMs` and `maxRequests` are both
 * strictly-positive **integers** (`0` and negatives are rejected), and
 * `headers` absent is treated the same as `false` by middleware. Decoding
 * a value that violates these throws — see the example.
 *
 * @example
 * ```ts
 * import { Schema } from "effect";
 * // Throws a ParseError if `input` is missing a field or has a non-positive value.
 * const config = Schema.decodeUnknownSync(RateLimitConfigSchema)(input);
 * ```
 */
export const RateLimitConfigSchema = S.Struct({
	/** Sliding-window length in milliseconds — a positive integer. */
	windowMs: S.Int.check(S.isGreaterThan(0)),
	/** Max requests permitted per `windowMs` per key — a positive integer. */
	maxRequests: S.Int.check(S.isGreaterThan(0)),
	/** Optional flag controlling whether `RateLimit-*` headers are emitted by middleware. */
	headers: S.optional(S.Boolean),
});

/**
 * TypeScript type inferred from {@link RateLimitConfigSchema}.
 *
 * The static type only guarantees `number`; the positive-integer bounds on
 * `windowMs`/`maxRequests` are enforced solely by decoding through the schema,
 * so trust these fields only after validation, not when hand-constructing the
 * object.
 */
export type RateLimitConfig = typeof RateLimitConfigSchema.Type;

//#endregion

//#region Public API

/**
 * Pluggable backend for rate-limit state.
 *
 * Implementations decide how counters are stored and how concurrency is
 * resolved (in-memory, Redis, distributed log, …). Stores are designed
 * to be reused across multiple `(windowMs, maxRequests)` configurations
 * keyed by the caller's `key` (typically `userId`, `ip`, or
 * `route + clientId`).
 */
export interface IRateLimitStore {
	/**
	 * Atomically increment the counter for `key` within a sliding window
	 * of `windowMs` and decide whether to allow the request.
	 *
	 * The window is a sliding-window *counter* (an approximation), not a strict
	 * sliding log: a burst straddling a window boundary can admit up to roughly
	 * `2 * maxRequests` within one true `windowMs`.
	 *
	 * This is **not** a pure query: an allowed request is recorded (the
	 * counter is advanced) as a side effect, so calling `check` twice
	 * consumes two slots. Reads the wall clock to place the window.
	 * Distributed implementations reach out to their backend and may
	 * therefore reject; a rejected `Promise` signals an infrastructure
	 * failure, distinct from a resolved `{ allowed: false }` decision.
	 *
	 * @param key - Caller-chosen identity key (e.g. `"user:42"`).
	 * @param windowMs - Window length in milliseconds.
	 * @param maxRequests - Maximum requests permitted in the window.
	 * @returns A {@link RateLimitDecision} describing the decision; a
	 *   rejected `Promise` (implementation-dependent) signals that the
	 *   decision could not be reached, not that the request was denied.
	 */
	check(key: string, windowMs: number, maxRequests: number): Promise<RateLimitDecision>;
	/**
	 * Drop any state held for `key`. Useful for admin / unit-test reset
	 * paths; not invoked by middleware itself.
	 */
	reset(key: string): Promise<void>;
}

/**
 * {@link IRateLimitStore} backed by Upstash Redis using the
 * `@upstash/ratelimit` sliding-window algorithm.
 *
 * Internally caches one `Ratelimit` instance per `(windowMs,
 * maxRequests)` pair so re-using the same store across multiple routes
 * does not allocate a new limiter every call.
 *
 * Use this for any deployment that runs more than one process — counters
 * are shared across all nodes via Redis.
 *
 * @example
 * ```ts
 * import { Redis } from "@upstash/redis";
 * import { RedisRateLimitStore } from "@resq-systems/rate-limiting";
 *
 * const store = new RedisRateLimitStore(Redis.fromEnv());
 * const decision = await store.check("user:42", 60_000, 100);
 * if (!decision.allowed) return new Response("Too many requests", { status: 429 });
 * ```
 */
export class RedisRateLimitStore implements IRateLimitStore {
	/** `check()` limiters, one per `(windowMs, maxRequests)` pair. */
	private readonly limiters = new Map<string, CachedLimiter>();
	private readonly redis: Redis;
	private readonly timeoutMs: number;
	private readonly onTimeout: RedisTimeoutPolicy;

	/**
	 * @param redisClient - Connected Upstash Redis client. Reuse the same
	 *   client across stores; do not allocate per request.
	 * @param options - Optional {@link RedisRateLimitStoreOptions} controlling
	 *   what `check()` does when Redis does not answer in time.
	 */
	constructor(redisClient: Redis, options: RedisRateLimitStoreOptions = {}) {
		this.redis = redisClient;
		this.timeoutMs = options.timeoutMs ?? DEFAULT_REDIS_TIMEOUT_MS;
		this.onTimeout = options.onTimeout ?? "allow";
	}

	/**
	 * Builds a limiter whose local "blocked" cache is a `Map` this store owns, so
	 * `reset()` can drop the exact entry for a key and retire the whole cache.
	 * `@upstash/ratelimit`'s own timeout is disabled (`timeout: 0`); the store
	 * enforces {@link RedisRateLimitStoreOptions.timeoutMs} itself so the policy
	 * is explicit rather than a silent admission.
	 *
	 * @param seed - Blocked entries carried over from a retired limiter.
	 */
	private createLimiter(
		windowMs: number,
		maxRequests: number,
		seed?: ReadonlyMap<string, number>,
	): CachedLimiter {
		const blocked = new Map<string, number>(seed);
		const limiter = new Ratelimit({
			redis: this.redis,
			limiter: Ratelimit.slidingWindow(maxRequests, `${windowMs} ms`),
			prefix: REDIS_KEY_PREFIX,
			ephemeralCache: blocked,
			timeout: 0,
		});
		return { limiter, blocked, windowMs, maxRequests };
	}

	private getLimiter(windowMs: number, maxRequests: number): Ratelimit {
		const key = `${windowMs}:${maxRequests}`;
		let cached = this.limiters.get(key);
		if (!cached) {
			cached = this.createLimiter(windowMs, maxRequests);
			this.limiters.set(key, cached);
		}
		return cached.limiter;
	}

	/**
	 * Runs `limiter.limit(key)` under the store's timeout policy. The late
	 * outcome of a timed-out call is discarded (its rejection is swallowed so it
	 * cannot surface as an unhandled rejection).
	 */
	private async limitWithTimeout(limiter: Ratelimit, key: string): Promise<LimitResult> {
		const call = limiter.limit(key);
		if (this.timeoutMs <= 0) return call;

		let timer: ReturnType<typeof setTimeout> | undefined;
		const timedOut = new Promise<typeof TIMED_OUT>((resolve) => {
			timer = setTimeout(() => resolve(TIMED_OUT), this.timeoutMs);
		});
		try {
			const outcome = await Promise.race([call, timedOut]);
			if (outcome !== TIMED_OUT) return outcome;
		} finally {
			clearTimeout(timer);
			call.catch(() => undefined);
		}
		if (this.onTimeout === "reject") {
			throw new Error(`Redis rate-limit check timed out after ${this.timeoutMs} ms`);
		}
		// Same shape `@upstash/ratelimit` uses for its own timeout admission.
		return { success: true, limit: 0, remaining: 0, reset: 0, pending: Promise.resolve() };
	}

	/**
	 * @inheritdoc
	 *
	 * Performs a network round-trip to Redis and records the request there;
	 * the counter update is atomic across all processes sharing the client.
	 *
	 * **Failure policy.** A Redis *error* (connection refused, auth failure)
	 * is surfaced as a **rejected** `Promise`, never as a decision. A Redis call
	 * that merely does not answer within {@link RedisRateLimitStoreOptions.timeoutMs}
	 * (default 5000 ms) is governed by {@link RedisRateLimitStoreOptions.onTimeout}:
	 * the default `"allow"` resolves an **admitting** decision with
	 * `{ allowed: true, remaining: 0, limit: 0, resetAt: 0 }` (the same behaviour
	 * `@upstash/ratelimit` has built in), so a surrounding `catch` never sees it;
	 * `"reject"` rejects instead. Detect an admitted timeout by `limit === 0`.
	 *
	 * @throws {Error} If the Redis call fails, or times out with
	 *   `onTimeout: "reject"`.
	 */
	async check(key: string, windowMs: number, maxRequests: number): Promise<RateLimitDecision> {
		const limiter = this.getLimiter(windowMs, maxRequests);
		const result = await this.limitWithTimeout(limiter, key);

		if (!result.success) {
			return { allowed: false, remaining: 0, limit: result.limit, resetAt: result.reset };
		}

		return {
			allowed: true,
			remaining: result.remaining,
			limit: result.limit,
			resetAt: result.reset,
		};
	}

	/**
	 * @inheritdoc
	 *
	 * Deletes exactly the window buckets of `key` (`<prefix>:<key>:<bucket>`,
	 * `<bucket>` an integer) for **every** `(windowMs, maxRequests)`
	 * configuration, using `SCAN` + `DEL` on the store's Redis client. Only
	 * integer bucket suffixes are deleted, so resetting `"user:1"` leaves the
	 * counters of `"user:1:child"` (or `"user:1:5"`) untouched. Glob
	 * metacharacters in `key` (`*`, `?`, `[`, `]`, `\`) are escaped, so
	 * `"login:*"` resets only itself. It does not depend on any limiter having
	 * been created, so a fresh process can reset keys that other nodes counted.
	 *
	 * Local state: the blocked cache of each limiter is retired and replaced by
	 * a copy without `key`, **before** the Redis delete starts. A `check()` that
	 * began before `reset()` therefore completes into the retired cache and
	 * cannot re-block `key` afterwards (its Redis increment, if it lands after
	 * the delete, is a genuine post-reset request and is counted). Blocked
	 * entries for other keys are preserved.
	 *
	 * Resolves once the `SCAN`/`DEL` round-trips have completed. Unlike
	 * {@link MemoryRateLimitStore.reset} this does network I/O and **rejects**
	 * if Redis is unreachable (the local caches are still cleared). The scan is
	 * not atomic with concurrent writers: a request counted by another node
	 * while the scan is running may land in a bucket created after the scan.
	 *
	 * @throws {Error} If the underlying Redis call fails.
	 */
	async reset(key: string): Promise<void> {
		const blockedKey = `${REDIS_KEY_PREFIX}:${key}`;
		for (const [id, old] of [...this.limiters]) {
			const seed = new Map(old.blocked);
			seed.delete(blockedKey);
			this.limiters.set(id, this.createLimiter(old.windowMs, old.maxRequests, seed));
		}
		await this.deleteBuckets(key);
	}

	/** SCANs for `<prefix>:<key>:<integer>` buckets and DELs exactly those. */
	private async deleteBuckets(key: string): Promise<void> {
		const bucketPrefix = `${REDIS_KEY_PREFIX}:${key}:`;
		const match = `${escapeRedisGlob(bucketPrefix)}[0-9]*`;
		const doomed: string[] = [];
		let cursor = "0";
		do {
			const [next, keys] = await this.redis.scan(cursor, { match, count: SCAN_COUNT });
			cursor = String(next);
			for (const found of keys) {
				if (
					found.startsWith(bucketPrefix) &&
					BUCKET_SUFFIX.test(found.slice(bucketPrefix.length))
				) {
					doomed.push(found);
				}
			}
		} while (cursor !== "0");
		for (let i = 0; i < doomed.length; i += DEL_BATCH) {
			await this.redis.del(...doomed.slice(i, i + DEL_BATCH));
		}
	}
}

/** Default time `check()` waits for Redis before applying the timeout policy. */
const DEFAULT_REDIS_TIMEOUT_MS = 5000;

/** Sentinel distinguishing the timeout branch of the race from a real result. */
const TIMED_OUT = Symbol("redis-timeout");

/** `SCAN` page-size hint and `DEL` batch size used by `reset()`. */
const SCAN_COUNT = 200;
const DEL_BATCH = 500;

/** A window-bucket suffix: the integer window index `@upstash/ratelimit` appends. */
const BUCKET_SUFFIX = /^\d+$/;

/** What `check()` does when Redis does not answer within `timeoutMs`. */
export type RedisTimeoutPolicy = "allow" | "reject";

/** Options for {@link RedisRateLimitStore}. */
export interface RedisRateLimitStoreOptions {
	/**
	 * Milliseconds `check()` waits for Redis. `0` (or negative) waits for the
	 * Redis client's own timeouts only. Default `5000`.
	 */
	readonly timeoutMs?: number;
	/**
	 * Outcome of a `check()` that times out: `"allow"` (default, the historical
	 * `@upstash/ratelimit` behaviour) resolves an admitting decision with
	 * `limit: 0`; `"reject"` rejects so the caller's `catch` can fail closed.
	 */
	readonly onTimeout?: RedisTimeoutPolicy;
}

/** Result shape of `Ratelimit.limit()` that this store consumes. */
type LimitResult = Awaited<ReturnType<Ratelimit["limit"]>>;

/** A cached `Ratelimit`, the local "blocked" cache it was built with, and its config. */
interface CachedLimiter {
	readonly limiter: Ratelimit;
	readonly blocked: Map<string, number>;
	readonly windowMs: number;
	readonly maxRequests: number;
}

/** Key prefix every {@link RedisRateLimitStore} limiter writes under. */
const REDIS_KEY_PREFIX = "@resq/ratelimit";

/**
 * Escapes Redis glob metacharacters so `value` matches only itself inside a
 * `SCAN MATCH` pattern.
 *
 * @param value - Raw text to embed in a glob pattern.
 * @returns `value` with `\`, `*`, `?`, `[` and `]` backslash-escaped.
 */
function escapeRedisGlob(value: string): string {
	return value.replace(/[\\*?[\]]/g, "\\$&");
}

/**
 * Weighted request count of `counter` at time `now`, rolled forward to the
 * window containing `now` and decayed by the same interpolation `check` uses.
 * Pure: does not mutate `counter`.
 */
function decayedCount(
	counter: { current: number; previous: number; windowStart: number; windowMs: number },
	now: number,
): number {
	const { windowMs } = counter;
	if (counter.windowStart + windowMs * 2 <= now) return 0;

	const windowStart = Math.floor(now / windowMs) * windowMs;
	let { current, previous } = counter;
	if (counter.windowStart < windowStart) {
		previous = counter.windowStart === windowStart - windowMs ? current : 0;
		current = 0;
	}
	return previous * (1 - (now - windowStart) / windowMs) + current;
}

/**
 * {@link IRateLimitStore} that keeps counters in a process-local `Map`.
 *
 * Suitable for **single-process** deployments only — a multi-instance
 * deployment will under-count because each instance sees only its own
 * traffic. Use {@link RedisRateLimitStore} (or another distributed
 * backend) in production when more than one node serves traffic.
 *
 * **Approximate window.** The limit is a sliding-window *counter*: it weights the
 * previous window's count by how much of it still overlaps the trailing
 * `windowMs`, assuming that traffic was spread evenly. A burst at the end of one
 * window followed by a burst at the start of the next can therefore admit up to
 * roughly `2 * maxRequests` inside a single true `windowMs` span. Use a true
 * sliding log (not provided here) when a strict per-span cap is required.
 *
 * **Eviction forgets counters.** At most `maxSize` keys (default 10000) are
 * tracked; the least-recently-used key is evicted when the bound is exceeded and
 * an evicted key starts a fresh window on its next check. Under key churn
 * beyond `maxSize` (for example an attacker rotating many distinct keys) a
 * limited key can therefore be admitted again early — the store fails open
 * rather than growing without bound. Size `maxSize` above the number of
 * concurrently active keys.
 *
 * Counters are reset *implicitly* once the window expires — the next
 * `check()` past `resetAt` starts a fresh window. There is no
 * background sweeper, so memory grows with the number of distinct keys
 * over the lifetime of the process; pair with periodic `reset()` for
 * long-lived processes that see unbounded key cardinality.
 */
export class MemoryRateLimitStore implements IRateLimitStore {
	private readonly store: LRUCache<
		string,
		{ current: number; previous: number; windowStart: number; windowMs: number }
	>;

	/**
	 * @param options - `maxSize` (default 10000) bounds the tracked keys; the
	 *   least-recently-used key is evicted beyond it and restarts with a fresh
	 *   window (fail-open under key churn above `maxSize`).
	 */
	constructor(options?: { maxSize?: number }) {
		this.store = new LRUCache({ maxSize: options?.maxSize ?? 10000 });
	}

	/**
	 * @inheritdoc
	 *
	 * Purely process-local: reads the wall clock, mutates the backing LRU
	 * entry for `key` in place, and always **resolves** — there is no I/O to
	 * fail on, so it never rejects. The `async` signature exists only to
	 * satisfy {@link IRateLimitStore}. Concurrent calls are safe within a
	 * single JS event loop, but two processes each keep independent counters
	 * (hence the single-process caveat on the class). A key is tracked by one
	 * counter: when it is checked under a different `windowMs` than before, its
	 * current weighted request count is carried over into the new window (it is
	 * never reset), so one key cannot exceed its limit by alternating window
	 * lengths. Use distinct keys to keep configurations fully independent.
	 */
	async check(key: string, windowMs: number, maxRequests: number): Promise<RateLimitDecision> {
		const now = Date.now();
		const windowStart = Math.floor(now / windowMs) * windowMs;
		const previousWindowStart = windowStart - windowMs;

		let counter = this.store.get(key);

		if (counter && counter.windowMs !== windowMs) {
			// The key is now checked under a different window length. Carry the
			// requests it has already accumulated into the new window instead of
			// discarding them, otherwise alternating `windowMs` values would
			// reset the counter on every call and bypass the limit.
			const carried = decayedCount(counter, now);
			counter = carried > 0 ? { current: carried, previous: 0, windowStart, windowMs } : undefined;
		}

		if (!counter || counter.windowStart + windowMs * 2 <= now) {
			counter = { current: 0, previous: 0, windowStart, windowMs };
		} else if (counter.windowStart < windowStart) {
			if (counter.windowStart === previousWindowStart) {
				counter.previous = counter.current;
			} else {
				counter.previous = 0;
			}
			counter.current = 0;
			counter.windowStart = windowStart;
		}

		// Interpolate between the previous and current window so the count decays
		// smoothly across the boundary instead of resetting in one step.
		const windowPosition = (now - windowStart) / windowMs;
		const weightedCount = counter.previous * (1 - windowPosition) + counter.current;

		const limited = weightedCount >= maxRequests;

		if (!limited) {
			counter.current++;
		}

		this.store.set(key, counter);

		const resetAt = windowStart + windowMs;

		if (limited) {
			return { allowed: false, remaining: 0, limit: maxRequests, resetAt };
		}

		// Recompute after the increment so `remaining` reflects the slot just taken.
		const finalWeightedCount = counter.previous * (1 - windowPosition) + counter.current;
		const remaining = Math.max(0, maxRequests - Math.floor(finalWeightedCount));

		return { allowed: true, remaining, limit: maxRequests, resetAt };
	}

	/** @inheritdoc */
	async reset(key: string): Promise<void> {
		this.store.delete(key);
	}
}

//#endregion

//#region Constants

/**
 * Pre-tuned `(windowMs, maxRequests)` pairs for common traffic shapes.
 *
 * The presets are deliberately conservative — tighten them per-route
 * once you have real traffic data:
 *
 * - `auth` — 5 requests / 15 min. Login, password reset, MFA enrol.
 *   Tight enough to thwart credential stuffing; loose enough to avoid
 *   locking out a legitimate user on a flaky network.
 * - `api`  — 100 requests / minute. General-purpose authenticated API.
 * - `read` — 200 requests / minute. Idempotent read endpoints (search,
 *   listing) where caching upstream is feasible.
 * - `upload` — 20 requests / hour. File ingestion endpoints. Per-hour
 *   window discourages bulk-uploading abuse without blocking iterative
 *   user workflows.
 *
 * @example
 * ```ts
 * const decision = await store.check(
 *   `user:${userId}`,
 *   RATE_LIMIT_PRESETS.api.windowMs,
 *   RATE_LIMIT_PRESETS.api.maxRequests,
 * );
 * ```
 */
export const RATE_LIMIT_PRESETS = {
	auth: {
		windowMs: 15 * 60 * 1000,
		maxRequests: 5,
	},
	api: {
		windowMs: 60 * 1000,
		maxRequests: 100,
	},
	read: {
		windowMs: 60 * 1000,
		maxRequests: 200,
	},
	upload: {
		windowMs: 60 * 60 * 1000,
		maxRequests: 20,
	},
} as const;

//#endregion
