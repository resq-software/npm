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
import { memoizeFn } from "./memoize.fn.js";

describe("memoize", () => {
	describe("memoizeFn", () => {
		test("caches result for same arguments", () => {
			let callCount = 0;
			const fn = memoizeFn((x: number) => {
				callCount++;
				return x * 2;
			});

			expect(fn(5)).toBe(10);
			expect(fn(5)).toBe(10);
			expect(callCount).toBe(1);
		});

		test("caches a null return value instead of re-running", () => {
			let callCount = 0;
			const fn = memoizeFn((): null => {
				callCount++;
				return null;
			});

			expect(fn()).toBeNull();
			expect(fn()).toBeNull();
			expect(callCount).toBe(1);
		});

		test("computes separately for different arguments", () => {
			let callCount = 0;
			const fn = memoizeFn((x: number) => {
				callCount++;
				return x * 2;
			});

			expect(fn(5)).toBe(10);
			expect(fn(10)).toBe(20);
			expect(callCount).toBe(2);
		});

		test("uses JSON.stringify as default key", () => {
			let callCount = 0;
			const fn = memoizeFn((a: number, b: number) => {
				callCount++;
				return a + b;
			});

			expect(fn(1, 2)).toBe(3);
			expect(fn(1, 2)).toBe(3);
			expect(callCount).toBe(1);

			expect(fn(2, 1)).toBe(3);
			expect(callCount).toBe(2);
		});

		test("supports custom keyResolver", () => {
			let callCount = 0;
			const fn = memoizeFn(
				(obj: { id: number; name: string }) => {
					callCount++;
					return obj.name.toUpperCase();
				},
				{ keyResolver: (obj: { id: number }) => String(obj.id) },
			);

			expect(fn({ id: 1, name: "alice" })).toBe("ALICE");
			expect(fn({ id: 1, name: "bob" })).toBe("ALICE"); // Same id → cached
			expect(callCount).toBe(1);
		});

		test("supports custom cache map", () => {
			const customCache = new Map<string, unknown>();
			const fn = memoizeFn((x: number) => x * 3, { cache: customCache });

			fn(7);
			expect(customCache.size).toBe(1);
		});
	});
});

describe("memoizeFn default key", () => {
	test("does not collide null, undefined, NaN and Infinity arguments", () => {
		// Arrange
		const fn = memoizeFn((x: unknown) =>
			String(x === undefined ? "undef" : Object.is(x, null) ? "null" : x),
		);

		// Act
		const results = [
			fn(null),
			fn(undefined),
			fn(Number.NaN),
			fn(Number.POSITIVE_INFINITY),
			fn(Number.NEGATIVE_INFINITY),
		];

		// Assert
		expect(results).toEqual(["null", "undef", "NaN", "Infinity", "-Infinity"]);
	});

	test("does not collide a string that mimics a tagged special with the special itself", () => {
		const fn = memoizeFn((x: unknown) => (x === undefined ? "undef" : `str:${String(x)}`));

		expect(fn(undefined)).toBe("undef");
		expect(fn("undefined")).toBe("str:undefined");
		expect(fn("\u0000undefined")).toBe("str:\u0000undefined");
	});

	test("keys bigint arguments without throwing and distinguishes them from numbers", () => {
		const fn = memoizeFn((x: unknown) => typeof x);

		expect(fn(1n)).toBe("bigint");
		expect(fn(1)).toBe("number");
	});

	test("still shares the cache for structurally equal arguments", () => {
		let calls = 0;
		const fn = memoizeFn((o: { a: number[] }) => {
			calls++;
			return o.a.length;
		});

		fn({ a: [1, 2] });
		fn({ a: [1, 2] });

		expect(calls).toBe(1);
	});
});

describe("memoizeFn TTL expiry of same-instant entries", () => {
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

	test("expires every entry due at the same instant in a single timer firing", () => {
		// Arrange: two keys cached at t=0 with the same TTL.
		let calls = 0;
		const fn = memoizeFn((x: number) => {
			calls++;
			return x;
		}, 2);
		fn(0);
		fn(1);
		expect(calls).toBe(2);

		// Act: advance time to the due instant and fire exactly one timer.
		now = 2;
		vi.advanceTimersToNextTimer();

		// Assert: neither entry is served stale.
		fn(0);
		fn(1);
		expect(calls).toBe(4);
	});
});

describe("memoizeFn TTL write tokens", () => {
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

	test("a stale TTL timer does not evict an entry re-written after its predecessor was removed externally", () => {
		// Arrange: a shared cache so the entry can be removed out from under memoize.
		const cache = new Map<string, number>();
		let calls = 0;
		const fn = memoizeFn(
			() => {
				calls++;
				return calls;
			},
			{ cache, expirationTimeMs: 10 },
		);
		fn(); // t=0: written, eviction due t=10
		cache.clear(); // externally removed; the t=10 timer is now stale
		now = 10;
		fn(); // re-written at t=10, its own eviction is due t=20

		// Act: fire only the stale timer due at t=10.
		vi.advanceTimersToNextTimer();

		// Assert: the newer entry survives and is served without recomputing.
		expect(fn()).toBe(2);
		expect(calls).toBe(2);
	});
});

describe("memoizeFn TTL expiry survives a throwing cache.delete", () => {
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

	test("evicts every other entry due at the same instant in the same firing, then still rethrows", () => {
		// Arrange: three keys due at t=5; deleting the first key throws.
		const store = new Map<string, number>();
		const cache = {
			has: (k: string) => store.has(k),
			get: (k: string) => store.get(k),
			set: (k: string, v: number) => {
				store.set(k, v);
			},
			delete: (k: string) => {
				if (k === "[0]") throw new Error("delete boom");
				return store.delete(k);
			},
		};
		const fn = memoizeFn((x: number) => x, { cache, expirationTimeMs: 5 });
		fn(0);
		fn(1);
		fn(2);
		now = 5;

		// Act: one timer firing.
		expect(() => vi.advanceTimersToNextTimer()).toThrow("delete boom");

		// Assert: the entries behind the failing one were still evicted.
		expect(store.has("[1]")).toBe(false);
		expect(store.has("[2]")).toBe(false);
	});

	test("keeps expiring later writes after a delete threw", () => {
		// Arrange
		const store = new Map<string, number>();
		let failNext = true;
		const cache = {
			has: (k: string) => store.has(k),
			get: (k: string) => store.get(k),
			set: (k: string, v: number) => {
				store.set(k, v);
			},
			delete: (k: string) => {
				if (failNext) {
					failNext = false;
					throw new Error("delete boom");
				}
				return store.delete(k);
			},
		};
		const fn = memoizeFn((x: number) => x, { cache, expirationTimeMs: 5 });
		fn(0);
		now = 5;
		expect(() => vi.advanceTimersToNextTimer()).toThrow("delete boom");
		fn(1); // written at t=5, due t=10
		now = 10;

		// Act
		vi.advanceTimersToNextTimer();

		// Assert
		expect(store.has("[1]")).toBe(false);
	});
});
