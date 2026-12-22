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
 * @fileoverview Function form of the `@memoizeAsync` decorator — wraps a
 * promise-returning method so concurrent calls with the same key share one
 * in-flight promise and resolved values are cached, subject to an optional TTL.
 *
 * @module @resq-systems/decorators/memoize-async/memoize-async.fn
 */

import { assertFiniteTtl, defaultMemoKey, isFunction } from "../_utils.js";
import type { AsyncMethod } from "../types.js";
import type { KeyResolver } from "../memoize/memoize.types.js";
import { DEFAULT_EVICTION_POLICY, type EvictionPolicy, ExpiryLedger } from "./expiry-ledger.js";
import type { AsyncMemoizeConfig } from "./memoize-async.types.js";

/**
 * Wrap a promise-returning method so results are cached and concurrent calls are
 * deduplicated (function form of {@link memoizeAsync}).
 *
 * While a call is in flight, further calls with the same key share its promise;
 * the resolved value is then cached for later lookups. The second argument omits
 * to cache forever, is a number for a TTL in milliseconds, or an
 * {@link AsyncMemoizeConfig} for a custom cache, key resolver, and/or expiry.
 *
 * Concurrency and failure contract:
 * - Concurrent same-key calls resolve or reject together — they share one
 *   in-flight promise, which is cleared once it settles (success or failure), so
 *   a rejection is not cached and the next call re-runs the method.
 * - A resolved value of `null`/`undefined` is treated as a miss on the next read
 *   (the cache lookup gates on `!= null`), so such results are recomputed rather
 *   than served from cache.
 * - An `expirationTimeMs` of 0 or less caches nothing: the cache is neither read
 *   nor written, and concurrent calls still share one computation.
 * - With `expirationTimeMs`, a cached entry is served only while the write that
 *   stored it is younger than the TTL, counted from just before its `set` was
 *   issued. This holds even when the cache misbehaves: a `delete` that fails or
 *   never lands, a `set` that rejects but reaches the store within 30 s (even on
 *   top of a newer write), a slow `get` that overlaps an eviction, or an eviction
 *   timer that runs late. A refused entry is treated as a miss and recomputed.
 * - Each write is evicted one TTL after its `set` settles (a clock/timer effect),
 *   whether the `set` resolved or rejected. A failed `delete` (rejected, thrown, or
 *   still unsettled after 10 s) is retried with jittered exponential backoff (250 ms
 *   doubling to 30 s, 20 attempts) and reported on the first failure, every tenth,
 *   and when given up; a given-up entry stays refused until its key is written
 *   again. Retries and second sweeps don't keep the process alive. A write whose
 *   `set` rejected gets a second sweep 30 s after its eviction, in case it lands
 *   late. For 30 s after the rejection, a newer write of the key is served no longer
 *   than the rejected one would have been, so a rejection can leave the key uncached
 *   for up to 30 s plus the time its `set` took, minus the TTL (longer while
 *   rejections keep coming); once the second sweep has run, the key is refused while
 *   it has no write on record. Only a rejected
 *   `set` that lands more than 30 s after its rejection, on top of a newer write,
 *   can be served past its TTL, until the newer write's deadline. A new write of a
 *   key waits (up to 10 s) for a `delete` of that key still in flight, so that
 *   delete cannot remove the newer entry, and a stale timer never removes it
 *   either. A `delete` that reported failure (or timed out) but still
 *   reaches the store later can remove a newer entry early: the cache interface
 *   cannot tell, and the cost is one recompute, never a stale value. A `delete`
 *   that throws synchronously is reported and retried too, and the TTL eviction's
 *   first attempt also rethrows it; the scheduler still evicts every other due
 *   entry first.
 * - These rules are model-checked: see `quint/memoize-async.md` in this package,
 *   which also states what they do not cover. Expiry state lives in this process:
 *   another process, or this one after a restart, can still read an entry the
 *   store kept.
 * - Each memoizer must own its keys in the store. An entry another memoizer,
 *   process or client wrote under the same key is served without an expiry record,
 *   and this memoizer's evictions (retries and second sweeps included) can remove
 *   it, costing that writer a recompute.
 * - An eviction failure is reported with `console.error`. The message never
 *   includes the key, but the cache's own error is passed along as it is, so a
 *   cache that puts keys in its errors has them logged.
 * - Cancellation is not supported (no `AbortSignal`); failure is always a
 *   rejected promise, never a resolved error-shaped value.
 *
 * @template T - The class type a `keyof T` key resolver resolves against.
 * @template D - The resolved type of the async method.
 * @template A - The argument tuple of the original method.
 * @param originalMethod - The async method whose results are cached.
 * @param input - A TTL in milliseconds, an {@link AsyncMemoizeConfig}, or omitted
 * to cache indefinitely.
 * @throws {RangeError} When the TTL is `NaN` or infinite.
 * @returns The memoized async method; rejects with whatever `originalMethod`
 * rejects with, and additionally with a `TypeError` when no `keyResolver` is set
 * and the arguments are circular (the default key uses `JSON.stringify`).
 * @example
 * ```ts
 * class ApiClient {
 *   async fetchData(endpoint: string): Promise<Data> {
 *     const response = await fetch(endpoint);
 *     return response.json();
 *   }
 * }
 *
 * const client = new ApiClient();
 *
 * // Basic memoization.
 * const memoized = memoizeAsyncFn(client.fetchData.bind(client));
 *
 * // Concurrent calls share the same promise.
 * const promise1 = memoized("/api/data");
 * const promise2 = memoized("/api/data");
 * const [data1, data2] = await Promise.all([promise1, promise2]);
 *
 * // With a TTL of 60 seconds.
 * const withTTL = memoizeAsyncFn(client.fetchData.bind(client), 60000);
 *
 * // With a custom config.
 * const withConfig = memoizeAsyncFn(client.fetchData.bind(client), {
 *   cache: new Map(),
 *   keyResolver: (endpoint) => endpoint,
 *   expirationTimeMs: 300000,
 * });
 * ```
 */
export function memoizeAsyncFn<D = unknown, A extends unknown[] = unknown[]>(
	originalMethod: AsyncMethod<D, A>,
): AsyncMethod<D, A>;
export function memoizeAsyncFn<T = unknown, D = unknown, A extends unknown[] = unknown[]>(
	originalMethod: AsyncMethod<D, A>,
	config: AsyncMemoizeConfig<T, D>,
): AsyncMethod<D, A>;
export function memoizeAsyncFn<D = unknown, A extends unknown[] = unknown[]>(
	originalMethod: AsyncMethod<D, A>,
	expirationTimeMs: number,
): AsyncMethod<D, A>;

export function memoizeAsyncFn<T = unknown, D = unknown, A extends unknown[] = unknown[]>(
	originalMethod: AsyncMethod<D, A>,
	input?: AsyncMemoizeConfig<T, D> | number,
): AsyncMethod<D, A> {
	return memoizeAsyncWithPolicy(originalMethod, input, DEFAULT_EVICTION_POLICY);
}

/**
 * {@link memoizeAsyncFn} with an explicit eviction policy. Internal: not exported
 * from the package; the model replay test uses it to run model-sized timings.
 *
 * @param originalMethod - The async method whose results are cached.
 * @param input - A TTL in milliseconds, an {@link AsyncMemoizeConfig}, or `undefined`.
 * @param policy - Retry, sweep and ordering timings for evictions.
 * @throws {RangeError} When the TTL is `NaN` or infinite.
 * @returns The memoized async method.
 */
export function memoizeAsyncWithPolicy<T = unknown, D = unknown, A extends unknown[] = unknown[]>(
	originalMethod: AsyncMethod<D, A>,
	input: AsyncMemoizeConfig<T, D> | number | undefined,
	policy: EvictionPolicy,
): AsyncMethod<D, A> {
	const defaultConfig: AsyncMemoizeConfig<T, D> = {
		cache: new Map<string, D>(),
	};
	const promCache = new Map<string, Promise<D>>();
	let resolvedConfig = {
		...defaultConfig,
	} as AsyncMemoizeConfig<T, D>;

	if (typeof input === "number") {
		resolvedConfig.expirationTimeMs = input;
	} else {
		resolvedConfig = {
			...resolvedConfig,
			...input,
		};
	}

	const ttl = resolvedConfig.expirationTimeMs;
	if (ttl !== undefined) {
		assertFiniteTtl(ttl);
	}
	// A TTL of 0 or less caches nothing: the cache is neither read (an entry another
	// client wrote would otherwise be served) nor written (it would be visible to other
	// clients of a shared store until its eviction ran). Concurrent calls still share one
	// computation.
	const cachesNothing = ttl !== undefined && ttl <= 0;
	// Expiry bookkeeping exists only with a positive TTL; without one, entries never expire.
	const ledger =
		ttl === undefined || cachesNothing
			? undefined
			: new ExpiryLedger(resolvedConfig.cache, ttl, policy);

	return async function (this: unknown, ...args: A): Promise<D> {
		const { keyResolver: rawKeyResolver } = resolvedConfig;
		let keyResolver: KeyResolver | undefined;

		if (isFunction(rawKeyResolver)) {
			keyResolver = rawKeyResolver;
		} else if (rawKeyResolver != null) {
			// `keyResolver` is a method name; resolve it against the instance via a
			// narrow `Record` view instead of an `any`-typed `this`.
			const named = (this as Record<PropertyKey, unknown>)[rawKeyResolver];
			keyResolver = isFunction(named) ? (named.bind(this) as KeyResolver) : undefined;
		}

		const key = keyResolver ? keyResolver(...args) : defaultMemoKey(args);

		if (promCache.has(key)) {
			return promCache.get(key) as Promise<D>;
		}

		const prom = (async (): Promise<D> => {
			if (cachesNothing) {
				// Yield first, as the cache read does otherwise: the promise is registered
				// before the method runs, so a same-key call the method makes synchronously
				// shares this computation instead of starting another.
				await Promise.resolve();
				return originalMethod.apply(this, args);
			}

			// Single authoritative read. Awaiting `has()` and then `get()` separately
			// races with expiry/eviction: a TTL `delete` (scheduled below) or a
			// concurrent delete can run *between* the two awaits, turning a confirmed
			// hit into `get()` → `null`, which the old code returned as `null as D` —
			// a wrong value instead of a recompute. `AsyncCache.get` returns `null`
			// for an absent key by contract, so one read is both race-free and
			// sufficient to distinguish hit from miss.
			// The serving deadline is taken before the read and checked after it resolves:
			// an entry whose write is past its TTL is a miss even if its eviction failed or
			// has not run yet, and a read that overlapped a successful eviction is still
			// judged by the deadline of the write it may have read.
			const deadline = ledger?.readDeadline(key);
			const cached = await resolvedConfig.cache?.get(key);
			if (cached != null && (deadline === undefined || Date.now() < deadline)) {
				return cached as D;
			}

			const data = await originalMethod.apply(this, args);

			if (ledger === undefined) {
				await resolvedConfig.cache?.set(key, data);
				return data;
			}

			// Claim the key *before* writing it. With an async cache the set below can
			// still be in flight when the eviction scheduled for an earlier write falls
			// due (after a `null` result, or after the store dropped the entry on its
			// own); that eviction must already see it is stale, or it deletes the value
			// this call is writing. If that earlier eviction's `delete` is in flight, the
			// set waits for it, so the old delete cannot land on top of the new entry.
			const claim = ledger.claim(key);
			if (claim.wait !== undefined) await claim.wait;

			let stored = false;
			// The new entry's TTL starts here, after any wait, just before the set.
			const issuedAt = Date.now();
			try {
				await resolvedConfig.cache?.set(key, data);
				stored = true;
			} finally {
				// Settled whether or not the set resolved: a store can apply a write and
				// still reject (a timeout after the command ran), or apply it later, and
				// without an eviction that entry would never expire.
				ledger.settle(key, claim, stored, issuedAt);
			}

			return data;
		})().finally(() => {
			promCache.delete(key);
		});

		promCache.set(key, prom);

		return prom;
	};
}
