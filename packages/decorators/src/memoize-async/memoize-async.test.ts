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

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { memoizeAsyncFn } from "./memoize-async.fn.js";
import type { AsyncCache } from "./memoize-async.types.js";

describe("memoizeAsync", () => {
	describe("memoizeAsyncFn", () => {
		test("caches result for same arguments", async () => {
			let callCount = 0;
			const fn = memoizeAsyncFn(async (x: number) => {
				callCount++;
				return x * 2;
			});

			expect(await fn(5)).toBe(10);
			expect(await fn(5)).toBe(10);
			expect(callCount).toBe(1);
		});

		test("computes separately for different arguments", async () => {
			let callCount = 0;
			const fn = memoizeAsyncFn(async (x: number) => {
				callCount++;
				return x * 2;
			});

			expect(await fn(5)).toBe(10);
			expect(await fn(10)).toBe(20);
			expect(callCount).toBe(2);
		});

		test("deduplicates concurrent calls with same args", async () => {
			let callCount = 0;
			const fn = memoizeAsyncFn(async (x: number) => {
				callCount++;
				await new Promise((r) => setTimeout(r, 50));
				return x * 2;
			});

			const [a, b] = await Promise.all([fn(5), fn(5)]);
			expect(a).toBe(10);
			expect(b).toBe(10);
			expect(callCount).toBe(1);
		});

		test("supports custom keyResolver", async () => {
			let callCount = 0;
			const fn = memoizeAsyncFn(
				async (obj: { id: number; name: string }) => {
					callCount++;
					return obj.name.toUpperCase();
				},
				{ keyResolver: (obj: { id: number }) => String(obj.id) },
			);

			expect(await fn({ id: 1, name: "alice" })).toBe("ALICE");
			expect(await fn({ id: 1, name: "bob" })).toBe("ALICE");
			expect(callCount).toBe(1);
		});

		test("recomputes when the entry is evicted between cache lookups (no has()/get() race)", async () => {
			let callCount = 0;
			// Models the exact race the fix targets: a cache that still reports
			// presence via has() but whose get() returns null because a TTL expiry
			// or concurrent delete fired between the two awaits. The old has()+get()
			// path returned that null as the value; the single-read path must treat
			// it as a miss and recompute.
			const evictedBetweenReads: AsyncCache<string> = {
				has: async () => true,
				get: async () => null,
				set: async () => {},
				delete: async () => {},
			};
			const fn = memoizeAsyncFn(
				async () => {
					callCount++;
					return "fresh";
				},
				{ cache: evictedBetweenReads },
			);

			expect(await fn()).toBe("fresh");
			expect(callCount).toBe(1);
		});
	});
});

describe("memoizeAsyncFn TTL with null results", () => {
	let now = 0;
	beforeEach(() => {
		// Fake only the timers; drive the wall clock by hand so time can pass a due
		// timer without firing it (the interleaving the model explores).
		now = 0;
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		vi.spyOn(Date, "now").mockImplementation(() => now);
	});
	afterEach(() => {
		vi.restoreAllMocks();
		vi.useRealTimers();
	});

	test("a stale eviction scheduled for an earlier null result does not evict a later real entry early", async () => {
		// Arrange: first call resolves null, second resolves a real value for the same key.
		const results: Array<string | null> = [null, "REAL"];
		let calls = 0;
		const fn = memoizeAsyncFn(async () => results[calls++] as string, 10);

		// Act: null stored at t=0 (eviction due t=10); recompute stores REAL at t=10.
		await fn();
		now = 10;
		await fn();
		// Fire only the stale timer due at t=10; the REAL entry's own TTL runs to t=20.
		vi.advanceTimersToNextTimer();

		// Assert: the REAL entry survives and is served without recomputing.
		await expect(fn()).resolves.toBe("REAL");
		expect(calls).toBe(2);
	});
});

// Both found by the Quint model in quint/memoize-async.md; the replay test
// (memoize-async.quint.test.ts) checks them across generated runs, these pin the
// shortest counterexamples.
describe("memoizeAsyncFn TTL with an async cache", () => {
	let now = 0;
	beforeEach(() => {
		now = 0;
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		vi.spyOn(Date, "now").mockImplementation(() => now);
	});
	afterEach(() => {
		vi.restoreAllMocks();
		vi.useRealTimers();
	});

	async function flushMicrotasks(): Promise<void> {
		for (let i = 0; i < 20; i++) await Promise.resolve();
	}

	test("a stale eviction falling due while an async set is in flight does not delete the entry being written", async () => {
		// Arrange: the store applies each write at once; once `holdSets` is on, the set's
		// promise stays pending until released, like a slow Redis round trip.
		const store = new Map<string, string | null>();
		let holdSets = false;
		let releaseSet: (() => void) | undefined;
		const cache: AsyncCache<string | null> = {
			get: async (k) => store.get(k) ?? null,
			set: (k, v) => {
				store.set(k, v);
				if (!holdSets) return Promise.resolve();
				return new Promise<void>((resolve) => {
					releaseSet = resolve;
				});
			},
			delete: async (k) => {
				store.delete(k);
			},
			has: async (k) => store.has(k),
		};
		const results: Array<string | null> = [null, "REAL"];
		let calls = 0;
		const fn = memoizeAsyncFn(async () => results[calls++] ?? null, {
			cache,
			expirationTimeMs: 10,
			keyResolver: () => "k",
		});

		// Act: null written at t=0, its eviction due at t=10. At t=9 a recompute writes
		// REAL; the write lands but its set has not settled when t=10 arrives.
		await fn();
		now = 9;
		holdSets = true;
		const second = fn();
		await flushMicrotasks();
		expect(store.get("k")).toBe("REAL");
		now = 10;
		vi.advanceTimersToNextTimer();

		// Assert: the stale eviction left REAL alone, and it is served without recomputing.
		expect(store.get("k")).toBe("REAL");
		releaseSet?.();
		await expect(second).resolves.toBe("REAL");
		await expect(fn()).resolves.toBe("REAL");
		expect(calls).toBe(2);
	});

	test("a set that applies the write and then rejects still schedules the entry's eviction", async () => {
		// Arrange: a store that applies the write, then reports failure (a timeout after
		// the command ran).
		const store = new Map<string, string>();
		const cache: AsyncCache<string> = {
			get: async (k) => store.get(k) ?? null,
			set: async (k, v) => {
				store.set(k, v);
				throw new Error("set timed out after applying");
			},
			delete: async (k) => {
				store.delete(k);
			},
			has: async (k) => store.has(k),
		};
		const fn = memoizeAsyncFn(async () => "REAL", {
			cache,
			expirationTimeMs: 10,
			keyResolver: () => "k",
		});

		// Act: the call rejects with the set's error, but the entry is in the store.
		await expect(fn()).rejects.toThrow("set timed out after applying");
		expect(store.get("k")).toBe("REAL");
		now = 10;
		vi.advanceTimersToNextTimer();

		// Assert: the entry still expires on schedule instead of living forever.
		expect(store.has("k")).toBe(false);
	});
});

describe("memoizeAsyncFn TTL expiry survives a throwing cache.delete", () => {
	let now = 0;
	beforeEach(() => {
		now = 0;
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		vi.spyOn(Date, "now").mockImplementation(() => now);
	});
	afterEach(() => {
		vi.restoreAllMocks();
		vi.useRealTimers();
	});

	test("evicts the other entries due at the same instant in the same firing, then still rethrows", async () => {
		// Arrange: three keys due at t=5; deleting the first key throws synchronously.
		const store = new Map<string, number>();
		const cache = {
			has: (k: string) => store.has(k),
			get: (k: string) => store.get(k) ?? null,
			set: (k: string, v: number) => {
				store.set(k, v);
			},
			delete: (k: string) => {
				if (k === "[0]") throw new Error("delete boom");
				return store.delete(k);
			},
		};
		const fn = memoizeAsyncFn(async (x: number) => x + 1, { cache, expirationTimeMs: 5 });
		await fn(0);
		await fn(1);
		await fn(2);
		now = 5;

		// Act
		expect(() => vi.advanceTimersToNextTimer()).toThrow("delete boom");

		// Assert
		expect(store.has("[1]")).toBe(false);
		expect(store.has("[2]")).toBe(false);
	});
});
