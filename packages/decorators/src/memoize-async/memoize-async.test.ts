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

describe("memoizeAsyncFn TTL with an async cache that misbehaves", () => {
	beforeEach(() => {
		vi.useFakeTimers({ now: 0 });
		vi.spyOn(Math, "random").mockReturnValue(0.5);
		vi.spyOn(console, "error").mockImplementation(() => undefined);
	});
	afterEach(() => {
		vi.restoreAllMocks();
		vi.useRealTimers();
	});

	/** An async cache over a Map; each operation can be replaced per test. */
	function asyncCache(store: Map<string, string>): AsyncCache<string> {
		return {
			get: async (k) => store.get(k) ?? null,
			set: async (k, v) => {
				store.set(k, v);
			},
			delete: async (k) => {
				store.delete(k);
			},
			has: async (k) => store.has(k),
		};
	}

	test("never serves an entry past its TTL while its delete keeps failing", async () => {
		// Arrange: every delete fails, so the entry stays in the store.
		const store = new Map<string, string>();
		const cache: AsyncCache<string> = {
			...asyncCache(store),
			delete: async () => {
				throw new Error("store unreachable");
			},
		};
		let calls = 0;
		const fn = memoizeAsyncFn(async () => `v${++calls}`, {
			cache,
			expirationTimeMs: 100,
			keyResolver: () => "k",
		});

		// Act
		await expect(fn()).resolves.toBe("v1");
		await vi.advanceTimersByTimeAsync(150);

		// Assert: v1 is still in the store, but it is refused and recomputed.
		expect(store.get("k")).toBe("v1");
		await expect(fn()).resolves.toBe("v2");
		expect(store.get("k")).toBe("v2");
	});

	test("retries a failed delete until the store recovers", async () => {
		// Arrange: the first two deletes fail.
		const store = new Map<string, string>();
		let deletes = 0;
		const cache: AsyncCache<string> = {
			...asyncCache(store),
			delete: async (k) => {
				deletes++;
				if (deletes <= 2) throw new Error("store unreachable");
				store.delete(k);
			},
		};
		const fn = memoizeAsyncFn(async () => "v", {
			cache,
			expirationTimeMs: 100,
			keyResolver: () => "k",
		});

		// Act: the eviction at 100 fails, its retries at 350 and 850.
		await fn();
		await vi.advanceTimersByTimeAsync(849);
		expect(store.has("k")).toBe(true);
		await vi.advanceTimersByTimeAsync(1);

		// Assert
		expect(deletes).toBe(3);
		expect(store.has("k")).toBe(false);
		expect(vi.getTimerCount()).toBe(0);
	});

	test("a rejected set that reaches the store later is refused, then swept", async () => {
		// Arrange: every set times out without applying, and its write lands 150 ms
		// later, after the entry's eviction at 100.
		const store = new Map<string, string>();
		const cache: AsyncCache<string> = {
			...asyncCache(store),
			set: async (k, v) => {
				setTimeout(() => store.set(k, v), 150);
				throw new Error("set timed out");
			},
		};
		let calls = 0;
		const fn = memoizeAsyncFn(async () => `late${++calls}`, {
			cache,
			expirationTimeMs: 100,
			keyResolver: () => "k",
		});

		// Act: the first write lands at 150.
		await expect(fn()).rejects.toThrow("set timed out");
		await vi.advanceTimersByTimeAsync(200);
		expect(store.get("k")).toBe("late1");

		// Assert: the landed write is refused: the call recomputes (and its own set
		// times out again) instead of serving it.
		await expect(fn()).rejects.toThrow("set timed out");
		expect(calls).toBe(2);

		// The second write lands at 350, after its eviction at 300; its second sweep, 30 s
		// after that eviction, removes it.
		await vi.advanceTimersByTimeAsync(31_000);
		expect(store.has("k")).toBe(false);
		expect(vi.getTimerCount()).toBe(0);
	});

	test("a rejected set that lands on top of a newer write is not served past its TTL", async () => {
		// Arrange: the first set times out without applying and lands 110 ms later; the
		// later sets succeed.
		const store = new Map<string, string>();
		let sets = 0;
		const cache: AsyncCache<string> = {
			...asyncCache(store),
			set: async (k, v) => {
				sets += 1;
				if (sets > 1) {
					store.set(k, v);
					return;
				}
				setTimeout(() => store.set(k, v), 110);
				throw new Error("set timed out");
			},
		};
		let calls = 0;
		const fn = memoizeAsyncFn(async () => `v${++calls}`, {
			cache,
			expirationTimeMs: 100,
			keyResolver: () => "k",
		});

		// Act: v1's set is rejected at 0; v2 is written at 50; v1 lands at 110.
		await expect(fn()).rejects.toThrow("set timed out");
		await vi.advanceTimersByTimeAsync(50);
		await expect(fn()).resolves.toBe("v2");
		await vi.advanceTimersByTimeAsync(60);
		expect(store.get("k")).toBe("v1");

		// Assert: v1, written 110 ms ago, is recomputed rather than served.
		await expect(fn()).resolves.toBe("v3");
		expect(calls).toBe(3);
	});

	test("a read that overlaps a successful eviction is judged by the deadline it started under", async () => {
		// Arrange: get reads the store at once but answers 20 ms later.
		const store = new Map<string, string>();
		const cache: AsyncCache<string> = {
			...asyncCache(store),
			get: (k) => {
				const value = store.get(k) ?? null;
				return new Promise((resolve) => setTimeout(() => resolve(value), 20));
			},
		};
		let calls = 0;
		const fn = memoizeAsyncFn(async () => `v${++calls}`, {
			cache,
			expirationTimeMs: 100,
			keyResolver: () => "k",
		});
		// v1's set is issued at 20, so it expires, and is evicted, at 120.
		const first = fn();
		await vi.advanceTimersByTimeAsync(20);
		await expect(first).resolves.toBe("v1");

		// Act: a read at 110 still sees v1, and answers at 130, after the eviction at 120
		// freed v1's record.
		await vi.advanceTimersByTimeAsync(90);
		expect(store.get("k")).toBe("v1");
		const second = fn();
		await vi.advanceTimersByTimeAsync(20);

		// Assert: v1 was not served; it was recomputed.
		await expect(second).resolves.toBe("v2");
		expect(calls).toBe(2);
	});

	test("a write that waited for an earlier delete gets its full TTL from its set", async () => {
		// Arrange: deletes take 50 ms and apply when they finish; the TTL is only 30 ms.
		const store = new Map<string, string>();
		const cache: AsyncCache<string> = {
			...asyncCache(store),
			delete: (k) =>
				new Promise<void>((resolve) => {
					setTimeout(() => {
						store.delete(k);
						resolve();
					}, 50);
				}),
		};
		let calls = 0;
		const fn = memoizeAsyncFn(async () => `v${++calls}`, {
			cache,
			expirationTimeMs: 30,
			keyResolver: () => "k",
		});

		// Act: v1's delete starts at 30 and applies at 80. v2 is computed at 30 and waits
		// for it, so its set is issued at 80.
		await fn();
		await vi.advanceTimersByTimeAsync(30);
		const second = fn();
		await vi.advanceTimersByTimeAsync(50);
		await expect(second).resolves.toBe("v2");

		// Assert: at 105 v2 is younger than 30 ms from its set, so it is served.
		await vi.advanceTimersByTimeAsync(25);
		await expect(fn()).resolves.toBe("v2");
		expect(calls).toBe(2);
	});

	test("a new write waits for an in-flight delete, so the delete cannot remove it", async () => {
		// Arrange: deletes take 50 ms and apply when they finish.
		const store = new Map<string, string>();
		const cache: AsyncCache<string> = {
			...asyncCache(store),
			delete: (k) =>
				new Promise<void>((resolve) => {
					setTimeout(() => {
						store.delete(k);
						resolve();
					}, 50);
				}),
		};
		let calls = 0;
		const fn = memoizeAsyncFn(async () => `v${++calls}`, {
			cache,
			expirationTimeMs: 100,
			keyResolver: () => "k",
		});

		// Act: v1's delete starts at 100 and applies at 150; v2 is computed at 100.
		await fn();
		await vi.advanceTimersByTimeAsync(100);
		const second = fn();
		await vi.advanceTimersByTimeAsync(60);

		// Assert: v2 was written after the delete, and is served from the cache.
		await expect(second).resolves.toBe("v2");
		expect(store.get("k")).toBe("v2");
		await expect(fn()).resolves.toBe("v2");
		expect(calls).toBe(2);
	});

	test("a TTL of 0 caches nothing", async () => {
		let calls = 0;
		const fn = memoizeAsyncFn(async () => ++calls, 0);

		await fn();
		await fn();

		expect(calls).toBe(2);
	});

	test("a TTL of 0 or less never reads or writes the cache, yet shares one computation", async () => {
		// Arrange: a shared store another client prefilled.
		const store = new Map<string, string>([["k", "prefilled"]]);
		const cache = asyncCache(store);
		const get = vi.spyOn(cache, "get");
		const set = vi.spyOn(cache, "set");
		let calls = 0;

		for (const expirationTimeMs of [0, -1]) {
			const fn = memoizeAsyncFn(async () => `v${++calls}`, {
				cache,
				expirationTimeMs,
				keyResolver: () => "k",
			});

			// Act: two concurrent calls.
			const [first, second] = await Promise.all([fn(), fn()]);

			// Assert: one computation, shared.
			expect(first).toBe(`v${calls}`);
			expect(second).toBe(first);
		}

		// Assert: nothing was read, and nothing reached the store for others to see.
		expect(calls).toBe(2);
		expect(get).not.toHaveBeenCalled();
		expect(set).not.toHaveBeenCalled();
		expect(store.get("k")).toBe("prefilled");
	});

	test("a TTL of 0 or less shares the computation with a same-key call the method makes", async () => {
		for (const expirationTimeMs of [0, -1]) {
			// Arrange: the first computation calls the memoized function again, synchronously.
			let calls = 0;
			let reentrant: Promise<number> | undefined;
			const fn: () => Promise<number> = memoizeAsyncFn(async () => {
				const call = ++calls;
				if (call === 1) reentrant = fn();
				return call;
			}, expirationTimeMs);

			// Act
			const first = await fn();

			// Assert: the inner call joined the outer one instead of starting another.
			expect(first).toBe(1);
			await expect(reentrant).resolves.toBe(1);
			expect(calls).toBe(1);
		}
	});
});
