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

import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";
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
		config: {
			prefix?: string;
			limiter: string;
			timeout?: number;
			ephemeralCache?: Map<string, number> | false;
		};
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
				timeout?: number;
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

/** Converts a Redis glob (with `\\` escapes) into an anchored RegExp, like SCAN MATCH. */
function globToRegExp(glob: string): RegExp {
	let out = "^";
	for (let i = 0; i < glob.length; i++) {
		const c = glob.charAt(i);
		if (c === "\\") out += (glob.charAt(++i) ?? "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		else if (c === "*") out += ".*";
		else if (c === "?") out += ".";
		else if (c === "[") {
			const close = glob.indexOf("]", i);
			out += glob.slice(i, close + 1);
			i = close;
		} else out += c.replace(/[.+^${}()|\\]/g, "\\$&");
	}
	return new RegExp(`${out}$`);
}

/** In-memory stand-in for the two Redis commands `reset()` uses (SCAN and DEL). */
function makeFakeRedis(initial: string[], opts: { pageSize?: number } = {}) {
	const keys = new Set(initial);
	const patterns: string[] = [];
	const state = { scanCalls: 0 };
	const redis = {
		scan: vi.fn(async (cursor: string | number, o?: { match?: string }) => {
			state.scanCalls++;
			if (o?.match !== undefined) patterns.push(o.match);
			const re = o?.match === undefined ? /.*/ : globToRegExp(o.match);
			const all = [...keys].filter((k) => re.test(k));
			const page = opts.pageSize ?? all.length;
			const from = Number(cursor);
			const next = from + page;
			return [next >= all.length ? "0" : String(next), all.slice(from, next)] as [string, string[]];
		}),
		del: vi.fn(async (...ks: string[]) => {
			let n = 0;
			for (const k of ks) if (keys.delete(k)) n++;
			return n;
		}),
	};
	return {
		redis: redis as unknown as Redis,
		keys,
		patterns,
		get scanCalls() {
			return state.scanCalls;
		},
	};
}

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

	it("reset deletes exactly the identity's window buckets on the Redis client", async () => {
		// Arrange
		const fake = makeFakeRedis([
			"@resq/ratelimit:user:1:100",
			"@resq/ratelimit:user:1:101",
			"@resq/ratelimit:user:1:child:100",
			"@resq/ratelimit:user:1:5:100",
			"@resq/ratelimit:user:2:100",
		]);
		const store = new RedisRateLimitStore(fake.redis);
		await store.check("user:1", 1000, 3);
		await store.check("user:1", 60_000, 100);

		// Act
		await store.reset("user:1");

		// Assert: child identities (even ones starting with a digit) survive.
		expect([...fake.keys].sort()).toEqual([
			"@resq/ratelimit:user:1:5:100",
			"@resq/ratelimit:user:1:child:100",
			"@resq/ratelimit:user:2:100",
		]);
	});

	it("reset clears the key even before any check created a limiter", async () => {
		const fake = makeFakeRedis(["@resq/ratelimit:user:2:7"]);
		const store = new RedisRateLimitStore(fake.redis);

		await store.reset("user:2");

		expect(fake.keys.size).toBe(0);
	});

	it("reset follows the SCAN cursor until it returns 0", async () => {
		const fake = makeFakeRedis(
			Array.from({ length: 25 }, (_, i) => `@resq/ratelimit:k:${i}`),
			{ pageSize: 4 },
		);
		const store = new RedisRateLimitStore(fake.redis);

		await store.reset("k");

		expect(fake.keys.size).toBe(0);
		expect(fake.scanCalls).toBeGreaterThan(1);
	});

	it("reset rejects when the backend fails", async () => {
		const fake = makeFakeRedis([]);
		fake.redis.scan = vi.fn(async () => {
			throw new Error("redis down");
		}) as unknown as Redis["scan"];
		const store = new RedisRateLimitStore(fake.redis);

		await expect(store.reset("k")).rejects.toThrow("redis down");
	});

	// The SCAN MATCH pattern must treat glob metacharacters in the key literally, or a
	// user named "*" could wipe every other identity's counters.
	it.each([
		["login:*", "@resq/ratelimit:login:\\*:[0-9]*"],
		["login:a?c", "@resq/ratelimit:login:a\\?c:[0-9]*"],
		["login:[ab]", "@resq/ratelimit:login:\\[ab\\]:[0-9]*"],
		["login:back\\slash", "@resq/ratelimit:login:back\\\\slash:[0-9]*"],
	])("reset passes %j to SCAN as the literal pattern %j", async (key, expected) => {
		const fake = makeFakeRedis([]);
		const store = new RedisRateLimitStore(fake.redis);

		await store.reset(key);

		expect(fake.patterns).toEqual([expected]);
	});

	it("reset never deletes a wildcard-looking key's neighbours", async () => {
		const fake = makeFakeRedis(["@resq/ratelimit:login:*:5", "@resq/ratelimit:login:other:5"]);
		const store = new RedisRateLimitStore(fake.redis);

		await store.reset("login:*");

		expect([...fake.keys]).toEqual(["@resq/ratelimit:login:other:5"]);
	});

	it("reset drops the local blocked-cache entry for the raw key and keeps other keys", async () => {
		// Arrange: simulate the limiter having blocked "login:*" in this process.
		const store = new RedisRateLimitStore(makeFakeRedis([]).redis);
		await store.check("login:*", 1000, 3);
		const blocked = fakeLimiters.instances[0]?.config.ephemeralCache;
		expect(blocked).toBeInstanceOf(Map);
		if (!(blocked instanceof Map)) return;
		blocked.set("@resq/ratelimit:login:*", Number.MAX_SAFE_INTEGER);
		blocked.set("@resq/ratelimit:login:other", Number.MAX_SAFE_INTEGER);

		// Act
		await store.reset("login:*");
		await store.check("login:other", 1000, 3);

		// Assert: the post-reset limiter's cache lacks the reset key, keeps the other.
		const fresh = fakeLimiters.instances.at(-1)?.config.ephemeralCache;
		expect(fresh).toBeInstanceOf(Map);
		if (!(fresh instanceof Map)) return;
		expect(fresh.has("@resq/ratelimit:login:*")).toBe(false);
		expect(fresh.has("@resq/ratelimit:login:other")).toBe(true);
	});

	it("an in-flight check started before reset cannot restore a block after reset", async () => {
		// Arrange: a check that is still pending when reset runs.
		const store = new RedisRateLimitStore(makeFakeRedis([]).redis);
		await store.check("user:9", 1000, 1);
		const oldLimiter = fakeLimiters.instances[0];
		if (!oldLimiter) throw new Error("limiter missing");
		const oldBlocked = oldLimiter.config.ephemeralCache as Map<string, number>;
		let finish: (v: unknown) => void = () => undefined;
		oldLimiter.limit.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					finish = resolve;
				}),
		);
		const inFlight = store.check("user:9", 1000, 1);

		// Act: reset, then the stale denial completes and (like upstash) blocks the key.
		await store.reset("user:9");
		oldBlocked.set("@resq/ratelimit:user:9", Number.MAX_SAFE_INTEGER);
		finish({ success: false, limit: 1, remaining: 0, reset: 5000 });
		await inFlight;
		await store.check("user:9", 1000, 1);

		// Assert: the limiter serving post-reset checks never saw the stale block.
		const active = fakeLimiters.instances.at(-1);
		expect(active).not.toBe(oldLimiter);
		const activeBlocked = active?.config.ephemeralCache as Map<string, number>;
		expect(activeBlocked.has("@resq/ratelimit:user:9")).toBe(false);
	});

	describe("timeout policy", () => {
		afterEach(() => {
			vi.useRealTimers();
		});

		function hang(): void {
			fakeLimiters.instances[0]?.limit.mockImplementationOnce(() => new Promise(() => undefined));
		}

		it("disables the library's silent timeout and admits on timeout by default", async () => {
			vi.useFakeTimers();
			const store = new RedisRateLimitStore(makeFakeRedis([]).redis);
			await store.check("k", 1000, 3);
			expect(fakeLimiters.instances[0]?.config.timeout).toBe(0);
			hang();

			const pending = store.check("k", 1000, 3);
			await vi.advanceTimersByTimeAsync(5000);

			await expect(pending).resolves.toEqual({
				allowed: true,
				remaining: 0,
				limit: 0,
				resetAt: 0,
			});
		});

		it("rejects on timeout when onTimeout is 'reject'", async () => {
			vi.useFakeTimers();
			const store = new RedisRateLimitStore(makeFakeRedis([]).redis, {
				timeoutMs: 200,
				onTimeout: "reject",
			});
			await store.check("k", 1000, 3);
			hang();

			const pending = store.check("k", 1000, 3);
			const assertion = expect(pending).rejects.toThrow(/timed out after 200 ms/);
			await vi.advanceTimersByTimeAsync(200);

			await assertion;
		});

		it("does not reject when the limiter answers before the timeout", async () => {
			vi.useFakeTimers();
			const store = new RedisRateLimitStore(makeFakeRedis([]).redis, {
				timeoutMs: 200,
				onTimeout: "reject",
			});

			await expect(store.check("k", 1000, 3)).resolves.toMatchObject({ allowed: true });
			expect(vi.getTimerCount()).toBe(0);
		});
	});
});
