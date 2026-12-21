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
 * @fileoverview Function form of the `@memoize` decorator — wraps a synchronous
 * method so its results are cached by argument key, with an optional TTL and a
 * custom cache or key resolver.
 *
 * @module @resq-systems/decorators/memoize/memoize.fn
 */

import { assertFiniteTtl, defaultMemoKey, isFunction, TaskExec } from "../_utils.js";
import type { Method } from "../types.js";
import type { KeyResolver, MemoizeConfig } from "./memoize.types.js";

/**
 * Wrap a method so its results are cached by argument key (function form of
 * {@link memoize}).
 *
 * The second argument selects the caching policy: omit it to cache forever, pass
 * a number for a TTL in milliseconds, or pass a {@link MemoizeConfig} for a
 * custom cache, key resolver, and/or expiry.
 *
 * Each call to `memoizeFn` owns its own cache (closed over by the returned
 * function), so binding the method per instance yields independent caches. A
 * stored `null`/`undefined` is a genuine hit — presence is checked with the
 * cache's `has`, not by inspecting the value — so falsy results are cached
 * correctly. When `expirationTimeMs` is set, each written entry schedules a timer
 * that deletes it after the delay (a clock/timer effect); the entry is not
 * refreshed on read, so the TTL runs from insertion. A timer only evicts the write
 * it was scheduled for, so a stale timer never removes a newer entry for the same
 * key. A throwing `cache.delete` does not stop other due entries from expiring.
 *
 * @template T - The class type a `keyof T` key resolver resolves against.
 * @template D - The return type of the original method.
 * @template A - The argument tuple of the original method.
 * @param originalMethod - The method whose results are cached.
 * @param input - A TTL in milliseconds, a {@link MemoizeConfig}, or omitted to
 * cache indefinitely.
 * @returns The memoized method, sharing one cache across all its invocations.
 * @throws {RangeError} When the TTL is `NaN` or infinite.
 * @throws {TypeError} When no `keyResolver` is configured and the arguments
 * contain a circular reference — the default key is a type-aware
 * `JSON.stringify` of the arguments, which throws on circular input.
 * @example
 * ```ts
 * class ExpensiveOperations {
 *   calculatePrimes(max: number): number[] {
 *     const primes = [];
 *     for (let i = 2; i <= max; i++) {
 *       if (this.isPrime(i)) primes.push(i);
 *     }
 *     return primes;
 *   }
 * }
 *
 * const ops = new ExpensiveOperations();
 *
 * // Basic memoization.
 * const memoized = memoizeFn(ops.calculatePrimes.bind(ops));
 * const primes1 = memoized(1000); // Computes.
 * const primes2 = memoized(1000); // Returns the cached result.
 *
 * // With a TTL of 60 seconds.
 * const withTTL = memoizeFn(ops.calculatePrimes.bind(ops), 60000);
 *
 * // With a custom config.
 * const withConfig = memoizeFn(ops.calculatePrimes.bind(ops), {
 *   cache: new Map(),
 *   keyResolver: (max) => `primes-${max}`,
 *   expirationTimeMs: 300000,
 * });
 * ```
 */
export function memoizeFn<D = unknown, A extends unknown[] = unknown[]>(
	originalMethod: Method<D, A>,
): Method<D, A>;
export function memoizeFn<T = unknown, D = unknown, A extends unknown[] = unknown[]>(
	originalMethod: Method<D, A>,
	config: MemoizeConfig<T, D>,
): Method<D, A>;
export function memoizeFn<D = unknown, A extends unknown[] = unknown[]>(
	originalMethod: Method<D, A>,
	expirationTimeMs: number,
): Method<D, A>;
export function memoizeFn<T = unknown, D = unknown, A extends unknown[] = unknown[]>(
	originalMethod: Method<D, A>,
	input?: MemoizeConfig<T, D> | number,
): Method<D, A> {
	const defaultConfig: MemoizeConfig<T, D> = {
		cache: new Map<string, D>(),
	};

	const runner = new TaskExec();
	// Latest write token per key: an expiry timer only deletes the entry it was
	// scheduled for, never a newer one written after it (e.g. when the key was
	// removed from a shared cache and recomputed before the old timer fired).
	const writeTokens = new Map<string, symbol>();
	let resolvedConfig = {
		...defaultConfig,
	} as MemoizeConfig<T, D>;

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

	return function (this: unknown, ...args: A): D {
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

		const cache = resolvedConfig.cache;
		if (cache?.has(key)) {
			// has() confirms the key is present, so a stored null/undefined is a
			// genuine cached value — return it directly instead of treating it as a
			// miss and re-running the method.
			return cache.get(key) as D;
		}

		const response = originalMethod.apply(this, args);

		if (cache) {
			if (resolvedConfig.expirationTimeMs !== undefined) {
				const token = Symbol(key);
				writeTokens.set(key, token);
				runner.exec(() => {
					if (writeTokens.get(key) !== token) return;
					writeTokens.delete(key);
					cache.delete(key);
				}, resolvedConfig.expirationTimeMs);
			}

			cache.set(key, response);
		}

		return response;
	};
}
