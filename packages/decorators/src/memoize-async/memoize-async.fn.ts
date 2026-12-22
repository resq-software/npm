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

import {
	assertFiniteTtl,
	containRejection,
	defaultMemoKey,
	isFunction,
	TaskExec,
} from "../_utils.js";
import type { AsyncMethod } from "../types.js";
import type { KeyResolver } from "../memoize/memoize.types.js";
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
 * - `TaskExec` schedules a timer to evict each entry after `expirationTimeMs`
 *   (a clock/timer effect); the TTL runs from the moment the cache write settles.
 *   A write supersedes any earlier pending eviction for the same key — it claims
 *   the key before the cache is written, so an eviction that falls due while an
 *   async `set` is still in flight is already stale — and a stale timer never
 *   removes a newer entry early. The eviction is scheduled even when the `set`
 *   rejects, since a store can apply a write and still report failure; otherwise
 *   that entry would never expire. Both properties are model-checked for a cache
 *   that keeps the `AsyncCache` contract: see `quint/memoize-async.md` in this
 *   package, which also lists the store failures they do not cover (a `delete`
 *   that fails, a rejected write that lands later, a slow `delete` overtaken by a
 *   newer write).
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
	const defaultConfig: AsyncMemoizeConfig<T, D> = {
		cache: new Map<string, D>(),
	};
	const runner = new TaskExec();
	const promCache = new Map<string, Promise<D>>();
	// Latest write token per key: an eviction timer only deletes the entry it was
	// scheduled for, never a newer one written after it (e.g. a real value that
	// replaced an earlier null result whose timer has not fired yet).
	const writeTokens = new Map<string, symbol>();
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

	if (resolvedConfig.expirationTimeMs !== undefined) {
		assertFiniteTtl(resolvedConfig.expirationTimeMs);
	}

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
			// Single authoritative read. Awaiting `has()` and then `get()` separately
			// races with expiry/eviction: a TTL `delete` (scheduled below) or a
			// concurrent delete can run *between* the two awaits, turning a confirmed
			// hit into `get()` → `null`, which the old code returned as `null as D` —
			// a wrong value instead of a recompute. `AsyncCache.get` returns `null`
			// for an absent key by contract, so one read is both race-free and
			// sufficient to distinguish hit from miss.
			const cached = await resolvedConfig.cache?.get(key);
			if (cached != null) {
				return cached as D;
			}

			const data = await originalMethod.apply(this, args);

			// Claim the key *before* writing it. With an async cache the set below can
			// still be in flight when the eviction scheduled for an earlier write falls
			// due (after a `null` result, or after the store dropped the entry on its
			// own); that eviction must already see it is stale, or it deletes the value
			// this call is writing. Taking the token only once the set settled left
			// exactly that window open.
			const ttl = resolvedConfig.expirationTimeMs;
			const token = ttl === undefined ? undefined : Symbol(key);
			if (token !== undefined) writeTokens.set(key, token);

			try {
				await resolvedConfig.cache?.set(key, data);
			} finally {
				// Scheduled whether or not the set settled cleanly: a store can apply a
				// write and still reject (a timeout after the command ran), and without
				// an eviction that entry would never expire.
				if (token !== undefined && ttl !== undefined) {
					runner.exec(() => {
						if (writeTokens.get(key) !== token) return;
						writeTokens.delete(key);
						// An async cache's `delete` may reject; nothing awaits the eviction,
						// so report the failure instead of leaving an unhandled rejection. A
						// synchronous throw still propagates to the scheduler's drain.
						containRejection(resolvedConfig.cache?.delete(key));
					}, ttl);
				}
			}

			return data;
		})().finally(() => {
			promCache.delete(key);
		});

		promCache.set(key, prom);

		return prom;
	};
}
