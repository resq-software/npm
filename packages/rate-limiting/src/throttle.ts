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
 * @fileoverview Client- and server-side rate-shaping primitives — `throttle` and
 * `debounce`, their per-key managers, and the token-bucket, leaky-bucket, and
 * sliding-window limiter strategies used to bound request frequency (supporting
 * NIST 800-53 SC-5 denial-of-service protection).
 *
 * @module @resq-systems/rate-limiting/throttle
 */

import { Schema as S } from "effect";
import { LRUCache, Queue } from "@resq-systems/dsa";
import type { PositiveInt, PositiveMillis, PositiveNumber } from "@resq-systems/types";
import type { RateLimitDecision } from "./decision.js";

//#region Schemas

/**
 * Effect Schema for {@link throttle} edge-behaviour options, exported so callers
 * can runtime-validate options that arrive as untyped JSON.
 */
const ThrottleOptionsSchema = S.Struct({
	/** Whether to invoke on the leading edge of the throttle window. */
	leading: S.optional(S.Boolean),
	/** Whether to invoke on the trailing edge of the throttle window. */
	trailing: S.optional(S.Boolean),
});

/** Options accepted by {@link throttle}, inferred from {@link ThrottleOptionsSchema}. */
export type ThrottleOptions = typeof ThrottleOptionsSchema.Type;

/**
 * Effect Schema for {@link debounce} options, exported so callers can
 * runtime-validate options that arrive as untyped JSON.
 */
const DebounceOptionsSchema = S.Struct({
	/** Whether to invoke on the leading edge of the debounce window. */
	leading: S.optional(S.Boolean),
	/** Upper bound, in milliseconds, on how long invocation may be deferred. */
	maxWait: S.optional(S.Number),
});

/** Options accepted by {@link debounce}, inferred from {@link DebounceOptionsSchema}. */
export type DebounceOptions = typeof DebounceOptionsSchema.Type;

/**
 * Effect Schema for the capacity snapshot returned by {@link RateLimiter.getStats}.
 */
const RateLimiterStatsSchema = S.Struct({
	availableTokens: S.Number,
	queueSize: S.Number,
	capacity: S.Number,
});

/**
 * Capacity snapshot for a keyless limiter, inferred from
 * {@link RateLimiterStatsSchema}.
 *
 * A read-only, point-in-time copy — not a live view; re-call `getStats()` for
 * a fresh reading. `availableTokens` is interpreted **per implementation**:
 * for {@link TokenBucketLimiter} it is the floored count of withdrawable
 * tokens, while for {@link LeakyBucketLimiter} it is the number of free queue
 * slots (`capacity − queueSize`). `queueSize` is the count of waiters parked
 * in {@link RateLimiter.acquire}.
 */
export type RateLimiterStats = typeof RateLimiterStatsSchema.Type;

/**
 * Effect Schema for the key snapshot returned by the keyed managers'
 * `getStats` methods.
 */
const KeyedStatsSchema = S.Struct({
	activeKeys: S.Number,
	keys: S.Array(S.String),
});

/**
 * Key snapshot for a keyed limiter/manager, inferred from
 * {@link KeyedStatsSchema}.
 *
 * A read-only, point-in-time copy — the `keys` array is materialised once and
 * does **not** stay in sync with later mutations. Invariant: `activeKeys`
 * equals `keys.length` at the moment of capture, i.e. the number of keys with
 * live state (an evicted or {@link KeyedThrottle.cancel}led key drops out).
 */
export type KeyedStats = typeof KeyedStatsSchema.Type;

//#endregion

//#region Types

/** A callable of arbitrary arity used as the upper bound for wrapped functions. */
type AnyFunction = (...args: never[]) => unknown;

//#endregion

//#region Throttle Function

/**
 * Throttle a function so it executes at most once per `wait` interval.
 *
 * The returned wrapper is **stateful**: it closes over the last-fire
 * timestamp, the cached result, and a pending trailing-edge timer. Reads the
 * wall clock (`Date.now`) and schedules a `setTimeout` for the trailing call,
 * so it is neither pure nor deterministic — do not share one wrapper across
 * unrelated call streams that should throttle independently (reach for
 * {@link KeyedThrottle}). `cancel()` clears any pending trailing call and
 * resets the window. A leading-edge invocation receives the `this` and
 * arguments of the call that triggers it; the trailing-edge invocation receives
 * the `this` and arguments of the **latest** call suppressed during the window
 * (lodash convention), so a throttled `onChange`/`resize` handler always
 * delivers the most recent value rather than a stale one.
 *
 * @param func - Function to throttle.
 * @param wait - Minimum interval between invocations, in milliseconds.
 * @param options - Leading/trailing edge behaviour.
 * @returns The throttled wrapper, with a `cancel()` to clear any pending
 *   trailing call. Each call returns the most recent result — the value from
 *   the invocation just made, or the cached prior result, or `undefined`
 *   before `func` has ever run.
 *
 * @example
 * ```ts
 * const fetchData = throttle(() => fetch('/api/data'), 1000);
 * fetchData(); // Executes immediately
 * fetchData(); // Ignored
 * fetchData(); // Ignored
 * // After 1000ms, next call will execute
 * ```
 */
export function throttle<T extends AnyFunction>(
	func: T,
	wait: number,
	options: ThrottleOptions = {},
): ((...args: Parameters<T>) => ReturnType<T> | undefined) & { cancel: () => void } {
	let timeout: ReturnType<typeof setTimeout> | null = null;
	let previous = 0;
	let result: ReturnType<T> | undefined;
	// Latest suppressed call; replaced on every call so the trailing edge sees
	// the freshest arguments rather than those of the call that armed the timer.
	let lastCall: { context: unknown; args: Parameters<T> } | null = null;

	const { leading = true, trailing = true } = options;

	const later = () => {
		previous = leading === false ? 0 : Date.now();
		timeout = null;
		const call = lastCall;
		lastCall = null;
		if (call) {
			result = func.apply(call.context, call.args) as ReturnType<T>;
		}
	};

	const throttled = function (this: unknown, ...args: Parameters<T>): ReturnType<T> | undefined {
		const now = Date.now();

		if (!previous && leading === false) {
			previous = now;
		}

		const remaining = wait - (now - previous);

		if (remaining <= 0 || remaining > wait) {
			if (timeout) {
				clearTimeout(timeout);
				timeout = null;
			}
			previous = now;
			lastCall = null;
			result = func.apply(this, args) as ReturnType<T>;
		} else if (trailing) {
			lastCall = { context: this, args };
			if (!timeout) {
				timeout = setTimeout(later, remaining);
			}
		}

		return result;
	} as ((...args: Parameters<T>) => ReturnType<T> | undefined) & { cancel: () => void };

	throttled.cancel = () => {
		if (timeout) {
			clearTimeout(timeout);
			timeout = null;
		}
		lastCall = null;
		previous = 0;
	};

	return throttled;
}

//#endregion

//#region Debounce Function

/**
 * Debounce a function so it executes only after `wait` ms have elapsed with no
 * further calls.
 *
 * The returned wrapper is **stateful**: it closes over the pending call's
 * arguments and `this`, the last-call and last-invoke timestamps, plus a live
 * `setTimeout`. Reads the wall clock and (re)arms a timer on every call, so it
 * is effectful and non-deterministic. `func`'s return value is discarded — the
 * wrapper returns `void`. Each call replaces the pending arguments, so the
 * eventual invocation always receives the **latest** call's arguments.
 *
 * - `leading: true` invokes `func` on the first call of a burst. Following
 *   lodash, that call is **not** replayed on the trailing edge: the trailing
 *   invocation happens only if the wrapper was called again during the wait
 *   (with that later call's arguments). A single call therefore invokes `func`
 *   exactly once, and `flush()` right after it does not invoke it again.
 * - `maxWait` is a hard ceiling: the pending call is invoked no later than
 *   `maxWait` ms after the first call that has not been invoked yet, even if
 *   calls keep arriving faster than `wait`. Such a forced invocation fires
 *   before `wait` ms of quiet and runs with the latest arguments. A `maxWait`
 *   smaller than `wait` shortens every deferral to that ceiling.
 * - `cancel()` drops the pending call without invoking `func`.
 * - `flush()` invokes the pending call immediately with its latest arguments
 *   and clears its timer; it is a no-op when nothing is pending (including
 *   right after a lone leading-edge invocation).
 *
 * @param func - Function to debounce.
 * @param wait - Quiet interval, in milliseconds, that must pass before firing.
 * @param options - Leading-edge behaviour and optional `maxWait` ceiling.
 * @returns The debounced wrapper, with `cancel()` and `flush()` controls.
 *
 * @example
 * ```ts
 * const search = debounce((query) => fetchSearchResults(query), 300);
 * search('a'); // Waiting...
 * search('ab'); // Waiting...
 * search('abc'); // Executes after 300ms of no calls
 * search.flush(); // ...or run the pending call right now
 * ```
 */
export function debounce<T extends AnyFunction>(
	func: T,
	wait: number,
	options: DebounceOptions = {},
): ((...args: Parameters<T>) => void) & { cancel: () => void; flush: () => void } {
	let timeout: ReturnType<typeof setTimeout> | null = null;
	let lastCallTime = 0;
	let lastInvokeTime = 0;
	// Latest not-yet-invoked call, replaced on every call.
	let pending: { context: unknown; args: Parameters<T> } | null = null;
	// Time of the first call since the last invocation; the `maxWait` ceiling is
	// measured from here. `null` while no call is waiting on the ceiling.
	let pendingSince: number | null = null;

	const { leading = false, maxWait } = options;

	const invokeFunc = (context: unknown, args: Parameters<T>) => {
		lastInvokeTime = Date.now();
		pendingSince = null;
		func.apply(context, args);
	};

	const shouldInvoke = (time: number) => {
		const timeSinceLastCall = time - lastCallTime;
		const timeSinceLastInvoke = time - lastInvokeTime;

		return (
			lastCallTime === 0 ||
			timeSinceLastCall >= wait ||
			timeSinceLastCall < 0 ||
			(maxWait !== undefined && timeSinceLastInvoke >= maxWait)
		);
	};

	/** Run the stored call (if any) and clear the timer state. */
	const runPending = () => {
		timeout = null;
		const call = pending;
		pending = null;
		if (call) {
			invokeFunc(call.context, call.args);
		}
	};

	/** (Re)arm the single timer: the quiet interval, capped by the `maxWait` ceiling. */
	const arm = (time: number) => {
		if (timeout) {
			clearTimeout(timeout);
		}
		let delay = wait;
		if (maxWait !== undefined && pendingSince !== null) {
			delay = Math.min(wait, Math.max(0, pendingSince + maxWait - time));
		}
		timeout = setTimeout(runPending, delay);
	};

	const debounced = function (this: unknown, ...args: Parameters<T>): void {
		const time = Date.now();
		const isInvoking = shouldInvoke(time);

		lastCallTime = time;

		if (isInvoking && timeout === null && leading) {
			// Nothing is pending after the leading call: the timer only marks the end
			// of the wait window, and a trailing invocation happens only if another
			// call arrives before it fires. The window is opened and the pending slot
			// cleared *before* user code runs, so a call the callback makes to this
			// same wrapper is stored as pending (and kept) instead of being wiped.
			pending = null;
			arm(time);
			invokeFunc(this, args);
			return;
		}

		pending = { context: this, args };
		if (pendingSince === null) {
			pendingSince = time;
		}
		arm(time);
	} as ((...args: Parameters<T>) => void) & { cancel: () => void; flush: () => void };

	debounced.cancel = () => {
		if (timeout) {
			clearTimeout(timeout);
			timeout = null;
		}
		pending = null;
		pendingSince = null;
		lastCallTime = 0;
		lastInvokeTime = 0;
	};

	debounced.flush = () => {
		if (!pending) {
			return;
		}
		if (timeout) {
			clearTimeout(timeout);
		}
		runPending();
	};

	return debounced;
}

//#endregion

//#region Keyed Throttle Manager

/**
 * Reject a `maxKeys` bound that cannot hold even one key (`0`, negatives,
 * fractions, `NaN`, `Infinity`): such a bound makes the LRU evict every wrapper
 * immediately, silently disabling throttling/debouncing.
 *
 * @throws {RangeError} If `maxKeys` is not a positive integer.
 */
function assertMaxKeys(maxKeys: number): void {
	if (!Number.isInteger(maxKeys) || maxKeys < 1) {
		throw new RangeError(`maxKeys must be a positive integer, received ${String(maxKeys)}`);
	}
}

/**
 * Per-key throttle manager — wraps {@link throttle} with a `Map` keyed
 * by user-supplied identifiers so different keys throttle independently.
 *
 * Use cases: per-endpoint throttles, per-user click handlers,
 * per-document save buffers. Memory is bounded by `maxKeys` (default 10000,
 * must be a positive integer): the least-recently-used key is evicted when the
 * bound is exceeded, and **eviction cancels that key's pending trailing call and
 * forgets its throttle window**. The "at most once per interval" guarantee
 * therefore only holds while a key stays among the most recent `maxKeys` keys; an
 * evicted key's next call executes immediately. Call {@link cancel} or
 * {@link cancelAll} to free resources explicitly.
 *
 * @template T - Function being throttled.
 *
 * @example
 * ```ts
 * const saveDoc = new KeyedThrottle(saveToServer, 1000);
 * saveDoc.execute("doc:42", payload);
 * saveDoc.execute("doc:43", payload);   // independent timer
 * ```
 */
export class KeyedThrottle<T extends AnyFunction> {
	private throttles: LRUCache<
		string,
		((...args: Parameters<T>) => ReturnType<T> | undefined) & { cancel: () => void }
	>;
	private readonly func: T;
	private readonly wait: number;
	private readonly options: ThrottleOptions;

	/**
	 * @param func - Function to throttle. The same instance is used for
	 *   every key.
	 * @param wait - Throttle window in milliseconds.
	 * @param options - Forwarded to {@link throttle} for each key's
	 *   internal throttled wrapper. `maxKeys` (default 10000) bounds the number
	 *   of tracked keys.
	 * @throws {RangeError} If `maxKeys` is not a positive integer.
	 */
	constructor(func: T, wait: number, options: ThrottleOptions & { maxKeys?: number } = {}) {
		this.func = func;
		this.wait = wait;
		const { maxKeys = 10000, ...throttleOptions } = options;
		assertMaxKeys(maxKeys);
		this.options = throttleOptions;
		this.throttles = new LRUCache({
			maxSize: maxKeys,
			onEvict: (_, throttled) => {
				throttled.cancel();
			},
		});
	}

	/**
	 * Invoke `func` under the throttle bucket associated with `key`,
	 * lazily creating that bucket on first call.
	 *
	 * @returns Whatever the throttled call returns this tick — either
	 *   the freshly-computed result, the cached previous result, or
	 *   `undefined` if neither has fired yet.
	 */
	public execute(key: string, ...args: Parameters<T>): ReturnType<T> | undefined {
		let throttled = this.throttles.get(key);

		if (!throttled) {
			throttled = throttle(this.func, this.wait, this.options);
			this.throttles.set(key, throttled);
		}

		return throttled(...args);
	}

	/**
	 * Cancel any pending trailing-edge call for `key` and drop the
	 * bucket from the map. The next `execute(key, …)` will start fresh.
	 */
	public cancel(key: string): void {
		const throttled = this.throttles.get(key);
		if (throttled) {
			throttled.cancel();
		}
		this.throttles.delete(key);
	}

	/** Cancel and drop every bucket. */
	public cancelAll(): void {
		for (const throttled of this.throttles.values()) {
			throttled.cancel();
		}
		this.throttles.clear();
	}

	/**
	 * Snapshot of currently-tracked keys.
	 *
	 * @returns `{ activeKeys, keys }`. The `keys` array is a one-shot
	 *   copy and not kept in sync with future mutations.
	 */
	public getStats(): KeyedStats {
		return {
			activeKeys: this.throttles.size,
			keys: Array.from(this.throttles.keys()),
		};
	}
}

//#endregion

//#region Keyed Debounce Manager

/**
 * Per-key debounce manager — wraps {@link debounce} with a `Map` keyed
 * by user-supplied identifiers so different keys debounce
 * independently.
 *
 * Typical use: per-input search-as-you-type, per-form auto-save,
 * per-resource validation. Memory is bounded by `maxKeys` (default 10000, must
 * be a positive integer): the least-recently-used key is evicted when the bound
 * is exceeded, and **eviction cancels that key's pending call without invoking
 * it** (it is dropped, not flushed). With more than `maxKeys` distinct keys
 * pending at once, the earliest keys' calls never run. Call {@link cancel},
 * {@link flush}, or {@link cancelAll} to release resources explicitly.
 *
 * @template T - Function being debounced.
 *
 * @example
 * ```ts
 * const search = new KeyedDebounce(runSearch, 300);
 * search.execute("filter:name", "ali");   // debounced per key
 * search.execute("filter:tag",  "team");  // independent timer
 * ```
 */
export class KeyedDebounce<T extends AnyFunction> {
	private debounces: LRUCache<
		string,
		((...args: Parameters<T>) => void) & { cancel: () => void; flush: () => void }
	>;
	private readonly func: T;
	private readonly wait: number;
	private readonly options: DebounceOptions;

	/**
	 * @param func - Function to debounce. The same instance is used for
	 *   every key.
	 * @param wait - Quiet window in milliseconds before firing.
	 * @param options - Forwarded to {@link debounce} for each key's
	 *   internal debounced wrapper. `maxKeys` (default 10000) bounds the number
	 *   of tracked keys.
	 * @throws {RangeError} If `maxKeys` is not a positive integer.
	 */
	constructor(func: T, wait: number, options: DebounceOptions & { maxKeys?: number } = {}) {
		this.func = func;
		this.wait = wait;
		const { maxKeys = 10000, ...debounceOptions } = options;
		assertMaxKeys(maxKeys);
		this.options = debounceOptions;
		this.debounces = new LRUCache({
			maxSize: maxKeys,
			onEvict: (_, debounced) => {
				debounced.cancel();
			},
		});
	}

	/**
	 * Push a new call for `key`, lazily creating the debounce bucket on
	 * first invocation. Resets the quiet timer for that key.
	 */
	public execute(key: string, ...args: Parameters<T>): void {
		let debounced = this.debounces.get(key);

		if (!debounced) {
			debounced = debounce(this.func, this.wait, this.options);
			this.debounces.set(key, debounced);
		}

		debounced(...args);
	}

	/**
	 * Cancel any pending fire for `key` and drop the bucket from the map.
	 * The next `execute(key, …)` will start fresh.
	 */
	public cancel(key: string): void {
		const debounced = this.debounces.get(key);
		if (debounced) {
			debounced.cancel();
		}
		this.debounces.delete(key);
	}

	/**
	 * Invoke `key`'s pending call immediately with its latest arguments
	 * (see {@link debounce}'s `flush`); a no-op when nothing is pending. The
	 * bucket stays alive — future `execute(key, …)` calls are still debounced.
	 */
	public flush(key: string): void {
		const debounced = this.debounces.get(key);
		if (debounced) {
			debounced.flush();
		}
	}

	/** Cancel and drop every bucket. */
	public cancelAll(): void {
		for (const debounced of this.debounces.values()) {
			debounced.cancel();
		}
		this.debounces.clear();
	}

	/**
	 * Snapshot of currently-tracked keys.
	 *
	 * @returns `{ activeKeys, keys }`. The `keys` array is a one-shot
	 *   copy and not kept in sync with future mutations.
	 */
	public getStats(): KeyedStats {
		return {
			activeKeys: this.debounces.size,
			keys: Array.from(this.debounces.keys()),
		};
	}
}

//#endregion

//#region Rate Limiter Strategies

/**
 * A **keyless** rate limiter: one bucket per instance, guarding a single stream
 * of work. The Strategy interface shared by {@link TokenBucketLimiter} (bursty)
 * and {@link LeakyBucketLimiter} (smoothed) — depend on this abstraction and swap
 * the algorithm without touching call sites, provided call sites already honor
 * the interface contract (handle a rejected {@link RateLimiter.acquire}, and do
 * not assume {@link RateLimiter.tryAcquire} reserves a slot). See each method's
 * doc for where the two algorithms legitimately diverge.
 *
 * @example
 * ```ts
 * async function guarded(limiter: RateLimiter, work: () => Promise<void>) {
 *   await limiter.acquire();
 *   await work();
 * }
 * // interchangeable:
 * guarded(new TokenBucketLimiter(toPositiveInt(5), toPositiveMillis(1000)), work);
 * guarded(new LeakyBucketLimiter(toPositiveInt(5), toPositiveNumber(2)), work);
 * ```
 */
export interface RateLimiter {
	/**
	 * Take one slot, awaiting future capacity if none is available.
	 *
	 * Implementations backed by a bounded queue (e.g. {@link LeakyBucketLimiter})
	 * MAY reject once that bound is exceeded rather than waiting indefinitely, so
	 * callers must handle rejection — not only eventual resolution.
	 */
	acquire(): Promise<void>;
	/**
	 * Non-blocking probe for a free slot.
	 *
	 * Implementations that can consume atomically (e.g. {@link TokenBucketLimiter})
	 * reserve a slot when they return `true`. Implementations that cannot guarantee
	 * atomic reservation (e.g. {@link LeakyBucketLimiter}) may probe without
	 * reserving — check the concrete class before relying on `true` to mean a
	 * slot is held for you.
	 */
	tryAcquire(): boolean;
	/** A snapshot of the limiter's current capacity state. */
	getStats(): RateLimiterStats;
	/** Restore full capacity, abandoning any queued waiters. */
	reset(): void;
}

/**
 * A **per-key** rate limiter: one independent limit per string key (e.g. per
 * user or IP). The Strategy interface implemented by {@link SlidingWindowCounter}.
 * Unlike {@link RateLimiter} it is keyed and non-blocking — each {@link check}
 * both records the request and returns a {@link RateLimitDecision}.
 */
export interface KeyedRateLimiter {
	/** Record a request for `key` and decide whether it is allowed. */
	check(key: string): RateLimitDecision;
	/** Forget all state for `key`; the next `check(key)` starts fresh. */
	reset(key: string): void;
	/** A snapshot of the currently-tracked keys. */
	getStats(): KeyedStats;
}

//#endregion

//#region Token Bucket Limiter

/**
 * Token-bucket rate limiter.
 *
 * The bucket holds at most `capacity` tokens. Tokens refill **continuously**
 * over `windowMs` (one full bucket per window — i.e. `capacity / windowMs`
 * tokens per ms). Each accepted call deducts one token; when no tokens are
 * available, callers either wait via {@link acquire} or get rejected via
 * {@link tryAcquire}.
 *
 * Token-bucket limiters allow short bursts up to `capacity` while pinning
 * the long-run average to `capacity / windowMs`. Use this when bursty
 * traffic is acceptable; pick {@link LeakyBucketLimiter} when you need
 * smoother request spacing.
 *
 * @example
 * ```ts
 * const limiter = new TokenBucketLimiter(5, 60_000); // 5 req/min
 * await limiter.acquire();
 * fetch("/api/data");
 * ```
 */
export class TokenBucketLimiter implements RateLimiter {
	private tokens: number;
	private lastRefill: number;
	private readonly capacity: PositiveInt;
	private readonly refillRate: PositiveInt;
	private readonly refillInterval: PositiveMillis;
	private queue = new Queue<() => void>();
	/** The single pending refill timer, or `null` when no waiter is queued. */
	private releaseTimer: ReturnType<typeof setTimeout> | null = null;

	/**
	 * @param capacity - Maximum bucket size (also the burst limit). Construct
	 *   with `toPositiveInt(...)` so zero, negative, and fractional capacities
	 *   are rejected at the boundary.
	 * @param windowMs - Time window over which one full bucket of
	 *   tokens accumulates. The steady-state rate is
	 *   `capacity / windowMs` tokens per millisecond. Construct with
	 *   `toPositiveMillis(...)`.
	 */
	constructor(capacity: PositiveInt, windowMs: PositiveMillis) {
		this.capacity = capacity;
		this.tokens = capacity;
		this.lastRefill = Date.now();
		this.refillRate = capacity;
		this.refillInterval = windowMs;
	}

	/**
	 * Top up the bucket based on elapsed wall-clock time. Called
	 * lazily on every `acquire`/`tryAcquire`/`getStats`.
	 *
	 * @internal
	 */
	private refill(): void {
		const now = Date.now();
		const elapsed = now - this.lastRefill;
		const tokensToAdd = (elapsed / this.refillInterval) * this.refillRate;

		if (tokensToAdd > 0) {
			this.tokens = Math.min(this.capacity, this.tokens + tokensToAdd);
			this.lastRefill = now;
		}
	}

	/**
	 * Take one token, awaiting future refills if the bucket is empty.
	 *
	 * Calls are released in FIFO order: a call made while others are still
	 * queued waits behind them even if a token happens to be available.
	 * Resolved promises consume one token each — the resolver `await`s and
	 * proceeds with the protected work without further bookkeeping.
	 *
	 * Never rejects and is **not cancellable**: there is no `AbortSignal`
	 * hook, so a waiter enqueued while the bucket is empty resolves only
	 * once a token refills — or, if {@link reset} runs in the meantime,
	 * **never** (see {@link reset}). Reads the wall clock and keeps at most
	 * one `setTimeout` armed while any waiter is queued; every queued waiter
	 * is eventually released, none is dropped.
	 */
	public async acquire(): Promise<void> {
		this.refill();

		if (this.queue.isEmpty() && this.tokens >= 1) {
			this.tokens -= 1;
			return Promise.resolve();
		}

		// Wait for token to become available
		return new Promise<void>((resolve) => {
			this.queue.enqueue(resolve);
			this.scheduleNextRelease();
		});
	}

	/**
	 * Non-blocking variant of {@link acquire}.
	 *
	 * Honors the FIFO queue: while any {@link acquire} caller is waiting it
	 * returns `false` even if a token has just accrued, so a probe can never take
	 * a token ahead of a queued waiter.
	 *
	 * @returns `true` if a token was consumed, `false` if the bucket
	 *   was empty or callers are queued (the caller should drop the request,
	 *   return 429, or apply its own back-pressure).
	 */
	public tryAcquire(): boolean {
		this.refill();

		if (this.queue.isEmpty() && this.tokens >= 1) {
			this.tokens -= 1;
			return true;
		}

		return false;
	}

	/**
	 * Arm the single refill timer that releases queued callers (as many as
	 * the accrued whole tokens allow, in FIFO order) once the next token is
	 * available. Idempotent: a no-op when a timer is already
	 * pending or nothing is queued. The timer re-arms itself until the queue
	 * drains, and only dequeues a waiter when a whole token is available, so a
	 * waiter is never removed without being resolved.
	 *
	 * @internal
	 */
	private scheduleNextRelease(): void {
		if (this.releaseTimer !== null || this.queue.isEmpty()) return;

		// Time until the bucket holds one whole token; at least 1 ms so the
		// timer always makes progress despite floating-point residue.
		const missing = Math.max(0, 1 - this.tokens);
		const waitTime = Math.max(1, (missing * this.refillInterval) / this.refillRate);

		this.releaseTimer = setTimeout(() => {
			this.releaseTimer = null;
			this.refill();
			// Release every waiter the accrued whole tokens can satisfy, oldest
			// first; only then re-arm for the remainder.
			while (this.tokens >= 1) {
				const resolve = this.queue.dequeue();
				if (!resolve) break;
				this.tokens -= 1;
				resolve();
			}
			this.scheduleNextRelease();
		}, waitTime);
	}

	/**
	 * Snapshot of bucket state.
	 *
	 * @returns `{ availableTokens, queueSize, capacity }` —
	 *   `availableTokens` is rounded down so it never claims more
	 *   tokens than a caller could actually withdraw.
	 */
	public getStats(): RateLimiterStats {
		this.refill();
		return {
			availableTokens: Math.floor(this.tokens),
			queueSize: this.queue.getSize(),
			capacity: this.capacity,
		};
	}

	/**
	 * Refill the bucket to capacity and abandon any queued waiters.
	 *
	 * Note: queued promises returned by {@link acquire} that were
	 * waiting at the time of `reset()` will **never resolve**. Use
	 * with care in long-running services; prefer plumbing an
	 * `AbortSignal` through call sites instead of resetting.
	 */
	public reset(): void {
		this.tokens = this.capacity;
		this.lastRefill = Date.now();
		if (this.releaseTimer !== null) {
			clearTimeout(this.releaseTimer);
			this.releaseTimer = null;
		}
		this.queue = new Queue<() => void>();
	}
}

//#endregion

//#region Leaky Bucket Limiter

/**
 * Leaky-bucket rate limiter.
 *
 * Requests are appended to a fixed-capacity FIFO queue and "leak" out
 * at a constant rate (`requestsPerSecond`). The result is **smoothed**
 * traffic: even if `acquire` is called in a burst, each protected
 * action fires at fixed `1000 / requestsPerSecond` millisecond
 * intervals.
 *
 * Compared to {@link TokenBucketLimiter}, leaky-bucket does not allow
 * bursts — pick this when downstream systems can't tolerate spiky
 * load.
 *
 * @example
 * ```ts
 * const limiter = new LeakyBucketLimiter(50, 5); // up to 50 queued, drains 5/sec
 * await limiter.acquire();
 * await downstreamCall();
 * ```
 */
export class LeakyBucketLimiter implements RateLimiter {
	private queue = new Queue<{ resolve: () => void; timestamp: number }>();
	private readonly capacity: PositiveInt;
	private readonly leakRate: number; // ms between requests
	/** Time of the most recent release; spacing is measured from here. */
	private lastRelease = Number.NEGATIVE_INFINITY;
	/** The single pending drain timer, or `null` when none is armed. */
	private timer: ReturnType<typeof setTimeout> | null = null;

	/**
	 * @param capacity - Maximum queue depth. Calls to {@link acquire}
	 *   that exceed this throw immediately ("Rate limit exceeded:
	 *   queue full"); use {@link tryAcquire} to test first. Construct with
	 *   `toPositiveInt(...)` so invalid depths are rejected at the boundary.
	 * @param requestsPerSecond - Steady-state drain rate. Internally
	 *   converted to a per-request gap of `1000 / requestsPerSecond`
	 *   milliseconds. May be fractional (e.g. `0.5` = one request every two
	 *   seconds); construct with `toPositiveNumber(...)`.
	 */
	constructor(capacity: PositiveInt, requestsPerSecond: PositiveNumber) {
		this.capacity = capacity;
		this.leakRate = 1000 / requestsPerSecond; // ms between requests
	}

	/**
	 * Enqueue and await release.
	 *
	 * Releases are spaced at least `1000 / requestsPerSecond` ms apart: a call
	 * that arrives while the previous release is still inside that interval
	 * waits in the queue for its slot; only a call arriving after a full
	 * interval is released immediately.
	 *
	 * Because it is `async`, the overflow failure surfaces as a **rejected**
	 * `Promise` (await/`.catch`), not a synchronous throw. Not cancellable:
	 * no `AbortSignal` hook, and a waiter that made it into the queue resolves
	 * on its scheduled leak — or never, if {@link reset} runs first (see
	 * {@link reset}). Reads the wall clock and keeps at most one `setTimeout`
	 * armed between leaks.
	 *
	 * @throws {Error} With message `"Rate limit exceeded: queue full"` when
	 *   the queue is already at `capacity`. Catch and translate to a 429 in
	 *   HTTP middleware.
	 */
	public async acquire(): Promise<void> {
		if (this.queue.getSize() >= this.capacity) {
			throw new Error("Rate limit exceeded: queue full");
		}

		return new Promise<void>((resolve) => {
			this.queue.enqueue({ resolve, timestamp: Date.now() });
			this.processQueue();
		});
	}

	/**
	 * Non-blocking probe.
	 *
	 * @returns `true` only when the queue is empty **and** a full leak
	 *   interval has passed since the last release — i.e. the caller could
	 *   fire immediately. Returns `false` even when there is room in the
	 *   queue but a previous release is still inside its interval; in that
	 *   case {@link acquire} would still succeed but with a wait. The probe
	 *   does not consume a slot.
	 */
	public tryAcquire(): boolean {
		if (this.queue.getSize() >= this.capacity) {
			return false;
		}

		// Immediate only when nothing is queued and the leak interval has elapsed.
		return this.queue.isEmpty() && Date.now() - this.lastRelease >= this.leakRate;
	}

	/**
	 * Drive the leak: release the head waiter once `leakRate` ms have passed
	 * since the previous release, otherwise arm one timer for the remainder.
	 * After each release the next waiter (if any) is scheduled the same way, so
	 * consecutive releases are never closer than `leakRate`. Idempotent while a
	 * timer is pending.
	 *
	 * @internal
	 */
	private processQueue(): void {
		if (this.timer !== null || this.queue.isEmpty()) return;

		const wait = this.lastRelease + this.leakRate - Date.now();
		if (wait > 0) {
			this.timer = setTimeout(() => {
				this.timer = null;
				this.processQueue();
			}, wait);
			return;
		}

		const item = this.queue.dequeue();
		this.lastRelease = Date.now();
		item?.resolve();
		this.processQueue();
	}

	/**
	 * Snapshot of bucket state.
	 *
	 * @returns `{ availableTokens, queueSize, capacity }` where
	 *   `availableTokens = capacity − queueSize` (free queue slots).
	 */
	public getStats(): RateLimiterStats {
		return {
			availableTokens: this.capacity - this.queue.getSize(),
			queueSize: this.queue.getSize(),
			capacity: this.capacity,
		};
	}

	/**
	 * Drop every queued waiter and stop processing. The spacing since the
	 * last release is kept, so a release right after `reset()` still honours
	 * the leak interval.
	 *
	 * Note: pending promises returned by {@link acquire} will **never
	 * resolve** after a `reset()`. Plumb an `AbortSignal` through call
	 * sites if cancellable waits are required.
	 */
	public reset(): void {
		this.queue = new Queue<{ resolve: () => void; timestamp: number }>();
		if (this.timer !== null) {
			clearTimeout(this.timer);
			this.timer = null;
		}
	}
}

//#endregion

//#region Sliding Window Counter

/** Largest delay `setInterval` honours (2^31 - 1 ms); larger values fire immediately. */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

/**
 * Sliding-window counter for per-key rate limiting.
 *
 * Maintains a `current` and `previous` window count per key and
 * estimates the *weighted* request rate over the trailing
 * `windowMs` ms by interpolating between the two windows. This
 * provides smoother enforcement than a fixed-window counter (which
 * lets twice the limit through across a window boundary) without the
 * memory cost of a true sliding-window log. Being an approximation, a burst
 * straddling a window boundary can still admit up to roughly `2 * maxRequests`
 * within one true `windowMs`; use a strict sliding log if that is unacceptable.
 *
 * Calls a periodic `cleanup` every `windowMs` ms to drop stale
 * entries. The timer is `unref()`'d, so it never keeps the process alive on
 * its own, but it (and the counters map) stays reachable until you call
 * {@link SlidingWindowCounter.dispose}. Call `dispose()` when discarding a
 * limiter (tests, short-lived workers, per-request instances) to release the
 * timer; `check()` keeps working afterwards, only the periodic sweep stops.
 *
 * @example
 * ```ts
 * const counter = new SlidingWindowCounter(60_000, 100); // 100 req/min
 * const decision = counter.check(`user:${userId}`);
 * if (!decision.allowed) return new Response("Too many requests", { status: 429 });
 * ```
 */
export class SlidingWindowCounter implements KeyedRateLimiter {
	private counters = new Map<string, { current: number; previous: number; windowStart: number }>();
	private readonly windowMs: PositiveMillis;
	private readonly maxRequests: PositiveInt;
	private cleanupTimer: ReturnType<typeof setInterval> | undefined;

	/**
	 * @param windowMs - Sliding-window length in milliseconds. Construct with
	 *   `toPositiveMillis(...)` so non-positive windows are rejected at the
	 *   boundary.
	 * @param maxRequests - Maximum allowed weighted count per window
	 *   per key. Construct with `toPositiveInt(...)`.
	 */
	constructor(windowMs: PositiveMillis, maxRequests: PositiveInt) {
		this.windowMs = windowMs;
		this.maxRequests = maxRequests;

		// Cleanup old entries periodically. Unref'd so an idle limiter never keeps
		// the event loop alive; delays above the 32-bit timer limit would fire
		// immediately, so clamp.
		const timer = setInterval(() => this.cleanup(), Math.min(windowMs, MAX_TIMER_DELAY_MS));
		(timer as { unref?: () => void }).unref?.();
		this.cleanupTimer = timer;
	}

	/**
	 * Stop the periodic cleanup sweep and release its timer. Idempotent. The
	 * limiter remains usable afterwards; stale keys are simply no longer swept
	 * automatically.
	 */
	public dispose(): void {
		if (this.cleanupTimer !== undefined) {
			clearInterval(this.cleanupTimer);
			this.cleanupTimer = undefined;
		}
	}

	/**
	 * Atomically increment the counter for `key` and decide whether
	 * to allow the request based on the trailing weighted count.
	 *
	 * @returns A {@link RateLimitDecision} — the same discriminated union the
	 *   store layer returns — where:
	 *   - `allowed` — `true` if under the limit; `false` if rejected
	 *     (counter is **not** incremented in this case).
	 *   - `remaining` — best-effort lower bound on how many more
	 *     requests fit in the current window for this key (`0` when rejected).
	 *   - `limit` — the configured `maxRequests` for this counter.
	 *   - `resetAt` — Unix epoch ms when the current fixed window
	 *     boundary rolls over.
	 */
	public check(key: string): RateLimitDecision {
		const now = Date.now();
		const windowStart = Math.floor(now / this.windowMs) * this.windowMs;
		const previousWindowStart = windowStart - this.windowMs;

		let counter = this.counters.get(key);

		if (!counter) {
			counter = { current: 0, previous: 0, windowStart };
			this.counters.set(key, counter);
		}

		// Roll over to new window if needed
		if (counter.windowStart < previousWindowStart) {
			counter.previous = 0;
			counter.current = 0;
			counter.windowStart = windowStart;
		} else if (counter.windowStart < windowStart) {
			counter.previous = counter.current;
			counter.current = 0;
			counter.windowStart = windowStart;
		}

		// Interpolate between the previous and current window so the count decays
		// smoothly across the boundary instead of resetting in one step.
		const windowPosition = (now - windowStart) / this.windowMs;
		const weightedCount = counter.previous * (1 - windowPosition) + counter.current;

		const resetAt = windowStart + this.windowMs;

		if (weightedCount >= this.maxRequests) {
			return { allowed: false, remaining: 0, limit: this.maxRequests, resetAt };
		}

		counter.current++;

		return {
			allowed: true,
			remaining: Math.max(0, Math.floor(this.maxRequests - weightedCount - 1)),
			limit: this.maxRequests,
			resetAt,
		};
	}

	/**
	 * Forget all state for `key`. The next `check(key)` starts fresh.
	 *
	 * Useful for admin/test reset paths and for clearing limits when
	 * a user upgrades to a higher tier.
	 */
	public reset(key: string): void {
		this.counters.delete(key);
	}

	/**
	 * Drop counters older than two full windows. Runs on a timer
	 * armed in the constructor; not part of the public API.
	 *
	 * @internal
	 */
	private cleanup(): void {
		const cutoff = Date.now() - this.windowMs * 2;
		for (const [key, counter] of this.counters.entries()) {
			if (counter.windowStart < cutoff) {
				this.counters.delete(key);
			}
		}
	}

	/**
	 * Snapshot of currently-tracked keys.
	 *
	 * @returns `{ activeKeys, keys }`. The `keys` array is a one-shot
	 *   copy and not kept in sync with future mutations.
	 */
	public getStats(): KeyedStats {
		return {
			activeKeys: this.counters.size,
			keys: Array.from(this.counters.keys()),
		};
	}
}

//#endregion

//#region Exports

export { DebounceOptionsSchema, KeyedStatsSchema, RateLimiterStatsSchema, ThrottleOptionsSchema };

//#endregion
