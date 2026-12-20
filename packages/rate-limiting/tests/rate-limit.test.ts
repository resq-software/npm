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

import { beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import type { Redis } from "@upstash/redis";
import {
	type IRateLimitStore,
	MemoryRateLimitStore,
	RATE_LIMIT_PRESETS,
	RedisRateLimitStore,
} from "../src/rate-limit.js";

// A fake `@upstash/ratelimit` so RedisRateLimitStore can be exercised without Redis.
const fakeLimiters = vi.hoisted(() => ({
	instances: [] as Array<{
		config: { prefix?: string; limiter: string; ephemeralCache?: Map<string, number> | false };
		limit: Mock;
		resetUsedTokens: Mock;
	}>,
}));

vi.mock("@upstash/ratelimit", () => {
	class FakeRatelimit {
		static slidingWindow(tokens: number, window: string): string {
			return `sliding:${tokens}:${window}`;
		}
		readonly limit = vi.fn(async () => ({ success: true, limit: 0, remaining: 0, reset: 0 }));
		readonly resetUsedTokens = vi.fn(async () => undefined);
		constructor(
			readonly config: {
				prefix?: string;
				limiter: string;
				ephemeralCache?: Map<string, number> | false;
			},
		) {
			fakeLimiters.instances.push(this);
		}
	}
	return { Ratelimit: FakeRatelimit };
});

// ------------------------------------------------------------------
// MemoryRateLimitStore
// ------------------------------------------------------------------

describe("MemoryRateLimitStore", () => {
	let store: MemoryRateLimitStore;

	beforeEach(() => {
		store = new MemoryRateLimitStore();
	});

	it("allows the first request within the window", async () => {
		const result = await store.check("user:1", 60_000, 5);
		expect(result.allowed).toBe(true);
		expect(result.remaining).toBe(4);
		expect(result.limit).toBe(5);
	});

	it("decrements remaining count on each request", async () => {
		await store.check("user:1", 60_000, 5);
		const result = await store.check("user:1", 60_000, 5);
		expect(result.remaining).toBe(3);
		expect(result.allowed).toBe(true);
	});

	it("marks as not allowed when requests exceed maxRequests", async () => {
		const key = "user:flood";
		const max = 3;
		await store.check(key, 60_000, max);
		await store.check(key, 60_000, max);
		await store.check(key, 60_000, max);

		const result = await store.check(key, 60_000, max);
		expect(result.allowed).toBe(false);
		expect(result.remaining).toBe(0);
	});

	it("returns remaining 0 when exactly at limit", async () => {
		const key = "user:exact";
		const max = 2;
		await store.check(key, 60_000, max);
		await store.check(key, 60_000, max);

		// 2 requests with max 2 — count equals max, not over yet
		// Third request pushes count to 3 which is > max
		const result = await store.check(key, 60_000, max);
		expect(result.allowed).toBe(false);
		expect(result.remaining).toBe(0);
	});

	it("resets the counter for a key", async () => {
		const key = "user:reset";
		await store.check(key, 60_000, 2);
		await store.check(key, 60_000, 2);

		await store.reset(key);

		const result = await store.check(key, 60_000, 2);
		expect(result.allowed).toBe(true);
		expect(result.remaining).toBe(1);
	});

	it("tracks different keys independently", async () => {
		await store.check("user:a", 60_000, 1);
		await store.check("user:a", 60_000, 1);

		const resultA = await store.check("user:a", 60_000, 1);
		const resultB = await store.check("user:b", 60_000, 1);

		expect(resultA.allowed).toBe(false);
		expect(resultB.allowed).toBe(true);
	});

	it("resets window after expiration", async () => {
		vi.useFakeTimers();
		try {
			const key = "user:expire";
			const windowMs = 1000;

			await store.check(key, windowMs, 1);
			await store.check(key, windowMs, 1); // over limit

			// Advance past window
			vi.advanceTimersByTime(1001);

			const result = await store.check(key, windowMs, 1);
			expect(result.allowed).toBe(true);
			expect(result.remaining).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});

	it("returns a valid resetAt in the future", async () => {
		const before = Date.now();
		const result = await store.check("user:time", 60_000, 10);
		expect(result.resetAt).toBeGreaterThan(before);
	});

	it("implements IRateLimitStore interface", () => {
		const iface: IRateLimitStore = store;
		expect(typeof iface.check).toBe("function");
		expect(typeof iface.reset).toBe("function");
	});

	it("returns correct limit value", async () => {
		const result = await store.check("user:total", 60_000, 42);
		expect(result.limit).toBe(42);
	});

	it("evicts oldest keys when maxSize is exceeded to prevent unbounded memory growth", async () => {
		const boundedStore = new MemoryRateLimitStore({ maxSize: 2 });
		await boundedStore.check("user:1", 60_000, 5);
		await boundedStore.check("user:2", 60_000, 5);

		// Trigger eviction of user:1 by adding user:3
		await boundedStore.check("user:3", 60_000, 5);

		// user:1 should have been evicted and start fresh
		const result1 = await boundedStore.check("user:1", 60_000, 5);
		expect(result1.remaining).toBe(4); // would be 3 if it wasn't evicted
	});

	it("smooths limits across windows via sliding window estimation", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(1000);
		try {
			const key = "user:sliding";
			const windowMs = 1000;
			const maxRequests = 10;

			// Populate 10 requests at t=1000
			for (let i = 0; i < maxRequests; i++) {
				await store.check(key, windowMs, maxRequests);
			}

			// Under sliding window, at t=1500ms (halfway into next window), the estimated count of the first window is
			// 10 * (1 - 0.5) = 5. So we should be able to make 5 more requests.
			vi.advanceTimersByTime(1500);

			const result = await store.check(key, windowMs, maxRequests);
			expect(result.allowed).toBe(true);
			expect(result.remaining).toBe(4); // 10 - (5 + 1) = 4
		} finally {
			vi.useRealTimers();
		}
	});
});

// ------------------------------------------------------------------
// RATE_LIMIT_PRESETS
// ------------------------------------------------------------------

describe("RATE_LIMIT_PRESETS", () => {
	it("has an auth preset with windowMs and maxRequests", () => {
		expect(RATE_LIMIT_PRESETS.auth).toBeDefined();
		expect(RATE_LIMIT_PRESETS.auth.windowMs).toBe(15 * 60 * 1000);
		expect(RATE_LIMIT_PRESETS.auth.maxRequests).toBe(5);
	});

	it("has an api preset with windowMs and maxRequests", () => {
		expect(RATE_LIMIT_PRESETS.api).toBeDefined();
		expect(RATE_LIMIT_PRESETS.api.windowMs).toBe(60 * 1000);
		expect(RATE_LIMIT_PRESETS.api.maxRequests).toBe(100);
	});

	it("has a read preset with windowMs and maxRequests", () => {
		expect(RATE_LIMIT_PRESETS.read).toBeDefined();
		expect(RATE_LIMIT_PRESETS.read.windowMs).toBe(60 * 1000);
		expect(RATE_LIMIT_PRESETS.read.maxRequests).toBe(200);
	});

	it("has an upload preset with windowMs and maxRequests", () => {
		expect(RATE_LIMIT_PRESETS.upload).toBeDefined();
		expect(RATE_LIMIT_PRESETS.upload.windowMs).toBe(60 * 60 * 1000);
		expect(RATE_LIMIT_PRESETS.upload.maxRequests).toBe(20);
	});

	it("auth preset is more restrictive than api preset", () => {
		expect(RATE_LIMIT_PRESETS.auth.maxRequests).toBeLessThan(RATE_LIMIT_PRESETS.api.maxRequests);
	});
});

describe("MemoryRateLimitStore mixed window configurations", () => {
	it("does not reset a key's counter when another windowMs is used for the same key", async () => {
		// Arrange
		vi.useFakeTimers();
		vi.setSystemTime(10_000);
		try {
			const store = new MemoryRateLimitStore();

			// Act: alternate windows for one key at a single instant, max 1
			const results = [
				await store.check("a", 2000, 1),
				await store.check("a", 3000, 1),
				await store.check("a", 3000, 1),
				await store.check("a", 2000, 1),
			];

			// Assert: only the first request is admitted
			expect(results.map((r) => r.allowed)).toEqual([true, false, false, false]);
		} finally {
			vi.useRealTimers();
		}
	});

	it("lets the carried-over count decay once the old window has passed", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(10_000);
		try {
			const store = new MemoryRateLimitStore();
			await store.check("a", 1000, 1);
			expect((await store.check("a", 3000, 1)).allowed).toBe(false);

			vi.setSystemTime(10_000 + 7000);

			expect((await store.check("a", 3000, 1)).allowed).toBe(true);
		} finally {
			vi.useRealTimers();
		}
	});

	it("keeps different keys independent across window changes", async () => {
		const store = new MemoryRateLimitStore();
		await store.check("a", 60_000, 1);

		expect((await store.check("b", 120_000, 1)).allowed).toBe(true);
	});
});

// ------------------------------------------------------------------
// RedisRateLimitStore (fake limiter)
// ------------------------------------------------------------------

describe("RedisRateLimitStore", () => {
	const redis = {} as Redis;

	beforeEach(() => {
		fakeLimiters.instances.length = 0;
	});

	it("maps a successful limit() result into an allowed decision", async () => {
		const store = new RedisRateLimitStore(redis);
		await store.check("k", 1000, 3); // creates the limiter
		fakeLimiters.instances[0]?.limit.mockResolvedValueOnce({
			success: true,
			limit: 3,
			remaining: 2,
			reset: 5000,
		});

		const decision = await store.check("k", 1000, 3);

		expect(decision).toEqual({ allowed: true, remaining: 2, limit: 3, resetAt: 5000 });
	});

	it("maps a denied limit() result to remaining 0 with the reset timestamp in ms", async () => {
		const store = new RedisRateLimitStore(redis);
		await store.check("k", 1000, 3);
		fakeLimiters.instances[0]?.limit.mockResolvedValueOnce({
			success: false,
			limit: 3,
			remaining: 7,
			reset: 9000,
		});

		const decision = await store.check("k", 1000, 3);

		expect(decision).toEqual({ allowed: false, remaining: 0, limit: 3, resetAt: 9000 });
	});

	it("propagates a limiter failure as a rejection instead of failing open", async () => {
		const store = new RedisRateLimitStore(redis);
		await store.check("k", 1000, 3);
		fakeLimiters.instances[0]?.limit.mockRejectedValueOnce(new Error("redis down"));

		await expect(store.check("k", 1000, 3)).rejects.toThrow("redis down");
	});

	it("reset clears the key's counters on every cached limiter", async () => {
		const store = new RedisRateLimitStore(redis);
		await store.check("user:1", 1000, 3);
		await store.check("user:1", 60_000, 100);

		await store.reset("user:1");

		expect(fakeLimiters.instances).toHaveLength(2);
		for (const limiter of fakeLimiters.instances) {
			expect(limiter.resetUsedTokens).toHaveBeenCalledWith("user:1");
		}
	});

	it("reset clears the key even before any check created a limiter", async () => {
		const store = new RedisRateLimitStore(redis);

		await store.reset("user:2");

		const [limiter] = fakeLimiters.instances;
		expect(limiter?.config.prefix).toBe("@resq/ratelimit");
		expect(limiter?.resetUsedTokens).toHaveBeenCalledWith("user:2");
	});

	it("reset rejects when the backend fails", async () => {
		const store = new RedisRateLimitStore(redis);
		await store.check("k", 1000, 3);
		fakeLimiters.instances[0]?.resetUsedTokens.mockRejectedValueOnce(new Error("redis down"));

		await expect(store.reset("k")).rejects.toThrow("redis down");
	});

	// `resetUsedTokens` deletes keys via `SCAN MATCH <prefix>:<identifier>:*`, so an
	// unescaped `*`, `?`, `[`, `]` or `\` in the key would act as a wildcard and wipe
	// other identifiers' counters (e.g. a user named "*" resetting every login limit).
	it.each([
		["login:*", "login:\\*"],
		["login:a?c", "login:a\\?c"],
		["login:[ab]", "login:\\[ab\\]"],
		["login:back\\slash", "login:back\\\\slash"],
	])("reset passes %j to Redis as the literal pattern %j", async (key, expected) => {
		// Arrange
		const store = new RedisRateLimitStore(redis);
		await store.check(key, 1000, 3);

		// Act
		await store.reset(key);

		// Assert
		expect(fakeLimiters.instances[0]?.resetUsedTokens).toHaveBeenCalledWith(expected);
	});

	it("reset drops the local blocked-cache entry for the raw key, including glob characters", async () => {
		// Arrange: simulate the limiter having blocked "login:*" in this process.
		const store = new RedisRateLimitStore(redis);
		await store.check("login:*", 1000, 3);
		const blocked = fakeLimiters.instances[0]?.config.ephemeralCache;
		expect(blocked).toBeInstanceOf(Map);
		if (!(blocked instanceof Map)) return;
		blocked.set("@resq/ratelimit:login:*", Number.MAX_SAFE_INTEGER);
		blocked.set("@resq/ratelimit:login:other", Number.MAX_SAFE_INTEGER);

		// Act
		await store.reset("login:*");

		// Assert: only the reset key is unblocked locally.
		expect(blocked.has("@resq/ratelimit:login:*")).toBe(false);
		expect(blocked.has("@resq/ratelimit:login:other")).toBe(true);
	});

	it("reset with no cached limiter does not add its fallback limiter to the check cache", async () => {
		// Arrange
		const store = new RedisRateLimitStore(redis);
		await store.reset("user:3");
		await store.check("user:3", 60_000, 100);
		const checkLimiter = fakeLimiters.instances.at(-1);

		// Act
		await store.reset("user:3");

		// Assert: the second reset only touches the limiter that check() created.
		expect(fakeLimiters.instances).toHaveLength(2);
		expect(fakeLimiters.instances[0]?.resetUsedTokens).toHaveBeenCalledTimes(1);
		expect(checkLimiter?.resetUsedTokens).toHaveBeenCalledTimes(1);
	});
});
