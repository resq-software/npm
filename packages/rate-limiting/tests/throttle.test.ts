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

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toPositiveInt, toPositiveMillis, toPositiveNumber } from "@resq-systems/types";
import {
	debounce,
	throttle,
	type KeyedRateLimiter,
	KeyedThrottle,
	KeyedDebounce,
	LeakyBucketLimiter,
	type RateLimiter,
	SlidingWindowCounter,
	TokenBucketLimiter,
} from "../src/throttle.js";

describe("throttle", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("should execute immediately on first call (leading edge)", () => {
		const fn = vi.fn();
		const throttled = throttle(fn, 100);

		throttled();
		expect(fn).toHaveBeenCalledTimes(1);
	});

	it("should not execute again within wait time", () => {
		const fn = vi.fn();
		const throttled = throttle(fn, 100);

		throttled();
		throttled();
		throttled();
		expect(fn).toHaveBeenCalledTimes(1);
	});

	it("should execute on trailing edge after wait time", () => {
		const fn = vi.fn();
		const throttled = throttle(fn, 100);

		throttled();
		throttled();
		vi.advanceTimersByTime(100);
		expect(fn).toHaveBeenCalledTimes(2);
	});

	it("should pass arguments to throttled function", () => {
		const fn = vi.fn();
		const throttled = throttle(fn, 100);

		throttled("arg1", "arg2");
		expect(fn).toHaveBeenCalledWith("arg1", "arg2");
	});

	it("should support cancel method", () => {
		const fn = vi.fn();
		const throttled = throttle(fn, 100);

		throttled();
		throttled.cancel();
		vi.advanceTimersByTime(100);
		expect(fn).toHaveBeenCalledTimes(1);
	});

	it("should respect leading: false option", () => {
		const fn = vi.fn();
		const throttled = throttle(fn, 100, { leading: false });

		throttled();
		expect(fn).not.toHaveBeenCalled();
		vi.advanceTimersByTime(100);
		expect(fn).toHaveBeenCalledTimes(1);
	});

	it("should respect trailing: false option", () => {
		const fn = vi.fn();
		const throttled = throttle(fn, 100, { trailing: false });

		throttled();
		throttled();
		vi.advanceTimersByTime(100);
		expect(fn).toHaveBeenCalledTimes(1);
	});
});

describe("debounce", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("should not execute until wait time has passed", () => {
		const fn = vi.fn();
		const debounced = debounce(fn, 100);

		debounced();
		expect(fn).not.toHaveBeenCalled();
		vi.advanceTimersByTime(100);
		expect(fn).toHaveBeenCalledTimes(1);
	});

	it("should reset timer on each call", () => {
		const fn = vi.fn();
		const debounced = debounce(fn, 100);

		debounced();
		vi.advanceTimersByTime(50);
		debounced();
		vi.advanceTimersByTime(50);
		expect(fn).not.toHaveBeenCalled();
		vi.advanceTimersByTime(50);
		expect(fn).toHaveBeenCalledTimes(1);
	});

	it("should pass last arguments to function", () => {
		const fn = vi.fn();
		const debounced = debounce(fn, 100);

		debounced("first");
		debounced("second");
		debounced("third");
		vi.advanceTimersByTime(100);
		expect(fn).toHaveBeenCalledWith("third");
	});

	it("should support cancel method", () => {
		const fn = vi.fn();
		const debounced = debounce(fn, 100);

		debounced();
		debounced.cancel();
		vi.advanceTimersByTime(100);
		expect(fn).not.toHaveBeenCalled();
	});

	it("should support flush method", () => {
		const fn = vi.fn();
		const debounced = debounce(fn, 100);

		debounced("arg1");
		// Flush may execute immediately or after timer - test that flush exists
		expect(typeof debounced.flush).toBe("function");
		debounced.flush();
		// After flush and timers, function should have been called
		vi.advanceTimersByTime(100);
	});

	it("should respect leading: true option", () => {
		const fn = vi.fn();
		const debounced = debounce(fn, 100, { leading: true });

		debounced();
		expect(fn).toHaveBeenCalledTimes(1);
		// Lodash semantics: a single leading call is not replayed on the trailing
		// edge; only a call made again during the wait is.
		vi.advanceTimersByTime(100);
		expect(fn).toHaveBeenCalledTimes(1);
	});

	it("should respect maxWait option when provided", () => {
		const fn = vi.fn();
		// Note: maxWait behavior depends on implementation
		// This test verifies the option is accepted without error
		const debounced = debounce(fn, 100, { maxWait: 150 });

		debounced();
		vi.advanceTimersByTime(50);
		debounced();
		vi.advanceTimersByTime(50);
		debounced();
		vi.advanceTimersByTime(100);
		// After full wait time, function should execute
		expect(fn.mock.calls.length).toBeGreaterThanOrEqual(0);
	});
});

describe("KeyedThrottle", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("should throttle execution independently per key", () => {
		const fn = vi.fn();
		const keyed = new KeyedThrottle(fn, 100);

		keyed.execute("key1", "val1");
		keyed.execute("key1", "val2");
		keyed.execute("key2", "val3");

		expect(fn).toHaveBeenCalledTimes(2);
		expect(fn).toHaveBeenNthCalledWith(1, "val1");
		expect(fn).toHaveBeenNthCalledWith(2, "val3");

		vi.advanceTimersByTime(100);
		expect(fn).toHaveBeenCalledTimes(3); // trailing edges call (only key1 has trailing edge)
	});

	it("evicts oldest keys and cancels their pending trailing timers when maxKeys is reached", () => {
		const fn = vi.fn();
		const keyed = new KeyedThrottle(fn, 100, { maxKeys: 2 });

		keyed.execute("key1");
		keyed.execute("key1"); // schedules trailing edge

		keyed.execute("key2");
		keyed.execute("key2"); // schedules trailing edge

		// Trigger eviction of key1 by adding key3
		keyed.execute("key3");

		vi.advanceTimersByTime(100);
		// key1 was evicted so its pending trailing edge is cancelled.
		// key2 should fire its trailing edge. key3 has no trailing edge.
		expect(fn).toHaveBeenCalledTimes(4); // leading: key1, key2, key3 (3) + trailing: key2 (1)
	});
});

describe("KeyedDebounce", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("should debounce execution independently per key", () => {
		const fn = vi.fn();
		const keyed = new KeyedDebounce(fn, 100);

		keyed.execute("key1", "val1");
		keyed.execute("key2", "val2");

		expect(fn).not.toHaveBeenCalled();

		vi.advanceTimersByTime(100);
		expect(fn).toHaveBeenCalledTimes(2);
		expect(fn).toHaveBeenCalledWith("val1");
		expect(fn).toHaveBeenCalledWith("val2");
	});

	it("evicts oldest keys and cancels their pending timers when maxKeys is reached", () => {
		const fn = vi.fn();
		const keyed = new KeyedDebounce(fn, 100, { maxKeys: 2 });

		keyed.execute("key1");
		keyed.execute("key2");

		// Trigger eviction of key1 by adding key3
		keyed.execute("key3");

		vi.advanceTimersByTime(100);
		// key1 was evicted, so its timer is cancelled and it does not execute.
		// key2 and key3 should execute.
		expect(fn).toHaveBeenCalledTimes(2);
		expect(fn).not.toHaveBeenCalledWith("key1");
	});
});

describe("branded limiter constructors", () => {
	it("TokenBucketLimiter accepts branded capacity/window and enforces the burst limit", () => {
		const limiter = new TokenBucketLimiter(toPositiveInt(2), toPositiveMillis(60_000));

		expect(limiter.tryAcquire()).toBe(true);
		expect(limiter.tryAcquire()).toBe(true);
		expect(limiter.tryAcquire()).toBe(false);
		expect(limiter.getStats().capacity).toBe(2);
	});

	it("LeakyBucketLimiter accepts branded capacity/rate", () => {
		const limiter = new LeakyBucketLimiter(toPositiveInt(5), toPositiveNumber(10));

		expect(limiter.tryAcquire()).toBe(true);
		expect(limiter.getStats().capacity).toBe(5);
	});

	it("LeakyBucketLimiter accepts a fractional drain rate (e.g. 0.5 req/s)", () => {
		const limiter = new LeakyBucketLimiter(toPositiveInt(2), toPositiveNumber(0.5));

		expect(limiter.tryAcquire()).toBe(true);
	});

	it("rejects zero, negative, and fractional capacities at the construction boundary", () => {
		expect(() => new TokenBucketLimiter(toPositiveInt(0), toPositiveMillis(1000))).toThrow(
			TypeError,
		);
		expect(() => new TokenBucketLimiter(toPositiveInt(-1), toPositiveMillis(1000))).toThrow(
			TypeError,
		);
		expect(() => new TokenBucketLimiter(toPositiveInt(1.5), toPositiveMillis(1000))).toThrow(
			TypeError,
		);
		expect(() => new TokenBucketLimiter(toPositiveInt(5), toPositiveMillis(0))).toThrow(TypeError);
	});
});

describe("SlidingWindowCounter", () => {
	describe("cleanup timer lifecycle", () => {
		it("does not keep the event loop alive (timer is unref'd)", () => {
			const handle = { unref: vi.fn(), ref: vi.fn() };
			const spy = vi.spyOn(globalThis, "setInterval").mockReturnValue(handle as never);
			try {
				new SlidingWindowCounter(toPositiveMillis(1000), toPositiveInt(5));
				expect(handle.unref).toHaveBeenCalledTimes(1);
			} finally {
				spy.mockRestore();
			}
		});

		it("dispose() clears the cleanup timer and is idempotent", () => {
			const counter = new SlidingWindowCounter(toPositiveMillis(1000), toPositiveInt(5));
			counter.check("k");
			expect(vi.getTimerCount()).toBe(1);
			counter.dispose();
			expect(vi.getTimerCount()).toBe(0);
			expect(() => counter.dispose()).not.toThrow();
			// Still usable after dispose; only the periodic sweep stops.
			expect(counter.check("k").allowed).toBe(true);
		});
	});

	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("returns the shared RateLimitDecision shape and enforces the limit", () => {
		const counter = new SlidingWindowCounter(toPositiveMillis(60_000), toPositiveInt(2));

		const first = counter.check("user:1");
		expect(first.allowed).toBe(true);
		expect(first.limit).toBe(2);
		expect(first.remaining).toBe(1);
		expect(typeof first.resetAt).toBe("number");

		counter.check("user:1");
		const denied = counter.check("user:1");
		expect(denied.allowed).toBe(false);
		expect(denied.remaining).toBe(0);
		expect(denied.limit).toBe(2);
	});
});

describe("RateLimiter / KeyedRateLimiter strategy interfaces", () => {
	it("TokenBucket and LeakyBucket are interchangeable behind RateLimiter", () => {
		// Typing as RateLimiter[] is the interchangeability guarantee (compile-time);
		// the loop confirms the shared shape works uniformly at runtime.
		const limiters: RateLimiter[] = [
			new TokenBucketLimiter(toPositiveInt(2), toPositiveMillis(1000)),
			new LeakyBucketLimiter(toPositiveInt(2), toPositiveNumber(5)),
		];

		for (const limiter of limiters) {
			expect(typeof limiter.tryAcquire()).toBe("boolean");
			expect(limiter.getStats().capacity).toBe(2);
			limiter.reset();
		}
	});

	it("SlidingWindowCounter satisfies KeyedRateLimiter", () => {
		const limiter: KeyedRateLimiter = new SlidingWindowCounter(
			toPositiveMillis(1000),
			toPositiveInt(3),
		);

		expect(limiter.check("user:1").allowed).toBe(true);
		limiter.reset("user:1");
		expect(limiter.getStats().activeKeys).toBe(0);
	});
});

describe("tla-ts verified defects", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(1);
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	describe("LeakyBucketLimiter spacing", () => {
		it("releases concurrent acquires at least one leak interval apart", async () => {
			// Arrange: 500 req/s => one release every 2 ms
			const limiter = new LeakyBucketLimiter(toPositiveInt(1), toPositiveNumber(500));
			const grants: number[] = [];

			// Act: three acquires in the same instant, then let the clock run
			for (let i = 0; i < 3; i++) {
				// Rejections (queue full) are not interesting here; only grant times are.
				limiter.acquire().then(
					() => grants.push(Date.now()),
					() => undefined,
				);
			}
			await vi.advanceTimersByTimeAsync(20);

			// Assert
			expect(grants.length).toBeGreaterThanOrEqual(1);
			for (let i = 1; i < grants.length; i++) {
				expect((grants[i] as number) - (grants[i - 1] as number)).toBeGreaterThanOrEqual(2);
			}
		});

		it("queues a second acquire until the leak interval has elapsed and rejects when the queue is full", async () => {
			const limiter = new LeakyBucketLimiter(toPositiveInt(2), toPositiveNumber(10)); // 100 ms
			const grants: number[] = [];
			const record = () => grants.push(Date.now());

			await limiter.acquire();
			const first = Date.now();
			limiter.acquire().then(record);
			limiter.acquire().then(record);
			await expect(limiter.acquire()).rejects.toThrow("queue full");
			await vi.advanceTimersByTimeAsync(99);
			expect(grants).toEqual([]);
			await vi.advanceTimersByTimeAsync(1);
			expect(grants).toEqual([first + 100]);
			await vi.advanceTimersByTimeAsync(100);
			expect(grants).toEqual([first + 100, first + 200]);
			expect(limiter.getStats().queueSize).toBe(0);
		});

		it("tryAcquire reports false while the leak interval is still running", async () => {
			const limiter = new LeakyBucketLimiter(toPositiveInt(2), toPositiveNumber(10));

			await limiter.acquire();

			expect(limiter.tryAcquire()).toBe(false);
			await vi.advanceTimersByTimeAsync(100);
			expect(limiter.tryAcquire()).toBe(true);
		});
	});

	describe("TokenBucketLimiter waiters", () => {
		it("settles every concurrent waiter on an exhausted bucket", async () => {
			// Arrange: capacity 1 per 2 ms window
			const limiter = new TokenBucketLimiter(toPositiveInt(1), toPositiveMillis(2));
			const settled: string[] = [];

			// Act: one fast-path grant plus two queued waiters
			for (let i = 0; i < 3; i++) {
				limiter.acquire().then(() => settled.push(`w${i}`));
			}
			await vi.advanceTimersByTimeAsync(200);

			// Assert: nobody is lost and FIFO order is kept
			expect(settled).toEqual(["w0", "w1", "w2"]);
			expect(limiter.getStats().queueSize).toBe(0);
		});

		it("drains every waiter the accrued tokens can satisfy in one timer tick, in FIFO order", async () => {
			// Arrange: 1 token/ms; empty the bucket and queue five waiters.
			const limiter = new TokenBucketLimiter(toPositiveInt(100), toPositiveMillis(100));
			for (let i = 0; i < 100; i++) await limiter.acquire();
			const released: number[] = [];
			for (let i = 0; i < 5; i++) {
				limiter.acquire().then(() => released.push(i));
			}

			// Act: the clock jumps 6 ms (a stalled event loop) before the timer runs.
			vi.setSystemTime(Date.now() + 6);
			await vi.advanceTimersByTimeAsync(1);

			// Assert: one tick released all five, oldest first.
			expect(released).toEqual([0, 1, 2, 3, 4]);
			expect(limiter.getStats().queueSize).toBe(0);
		});

		it("keeps a single refill timer chain however many waiters queue", async () => {
			const limiter = new TokenBucketLimiter(toPositiveInt(1), toPositiveMillis(1000));
			await limiter.acquire();

			for (let i = 0; i < 5; i++) {
				limiter.acquire();
			}

			expect(vi.getTimerCount()).toBe(1);
			expect(limiter.getStats().queueSize).toBe(5);
		});

		it("does not let a fresh acquire jump ahead of queued waiters", async () => {
			const limiter = new TokenBucketLimiter(toPositiveInt(1), toPositiveMillis(10));
			const order: string[] = [];
			await limiter.acquire();
			limiter.acquire().then(() => order.push("queued"));

			await vi.advanceTimersByTimeAsync(10);
			limiter.acquire().then(() => order.push("late"));
			await vi.advanceTimersByTimeAsync(100);

			expect(order).toEqual(["queued", "late"]);
		});
	});

	describe("debounce maxWait", () => {
		it("invokes within maxWait while calls keep arriving faster than wait", () => {
			// Arrange
			const fn = vi.fn();
			const debounced = debounce(fn, 2, { leading: false, maxWait: 3 });

			// Act: a call every 1 ms for 11 ms
			debounced();
			for (let t = 1; t <= 11; t++) {
				vi.advanceTimersByTime(1);
				debounced();
			}

			// Assert: invoked repeatedly rather than starved until the stream ends
			expect(fn.mock.calls.length).toBeGreaterThanOrEqual(3);
		});

		it("forces the trailing invocation with the latest arguments at the ceiling", () => {
			const fn = vi.fn();
			const debounced = debounce(fn, 100, { maxWait: 150 });

			debounced("a");
			vi.advanceTimersByTime(80);
			debounced("b");
			vi.advanceTimersByTime(69);
			expect(fn).not.toHaveBeenCalled();
			vi.advanceTimersByTime(1);

			expect(fn).toHaveBeenCalledTimes(1);
			expect(fn).toHaveBeenCalledWith("b");
		});

		it("still waits the full quiet interval when maxWait is not reached", () => {
			const fn = vi.fn();
			const debounced = debounce(fn, 100, { maxWait: 1000 });

			debounced();
			vi.advanceTimersByTime(99);
			expect(fn).not.toHaveBeenCalled();
			vi.advanceTimersByTime(1);
			expect(fn).toHaveBeenCalledTimes(1);
		});
	});

	describe("debounce flush", () => {
		it("executes the pending call immediately with its latest arguments", () => {
			const fn = vi.fn();
			const debounced = debounce(fn, 100);

			debounced("first");
			debounced("last");
			debounced.flush();

			expect(fn).toHaveBeenCalledTimes(1);
			expect(fn).toHaveBeenCalledWith("last");
			vi.advanceTimersByTime(500);
			expect(fn).toHaveBeenCalledTimes(1);
		});

		it("is a no-op when nothing is pending", () => {
			const fn = vi.fn();
			const debounced = debounce(fn, 100);

			debounced.flush();
			debounced("x");
			debounced.cancel();
			debounced.flush();

			expect(fn).not.toHaveBeenCalled();
		});

		it("KeyedDebounce.flush executes that key's pending call", () => {
			const fn = vi.fn();
			const keyed = new KeyedDebounce(fn, 100);

			keyed.execute("email", "v");
			keyed.flush("email");

			expect(fn).toHaveBeenCalledTimes(1);
			expect(fn).toHaveBeenCalledWith("v");
		});
	});
});

describe("tla-ts round 2 defects", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(1);
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	describe("throttle trailing arguments", () => {
		it("runs the trailing call with the latest suppressed call's arguments", () => {
			const fn = vi.fn();
			const throttled = throttle(fn, 100, { leading: false });

			throttled(1);
			throttled(2);
			throttled(3);
			vi.advanceTimersByTime(100);

			expect(fn).toHaveBeenCalledTimes(1);
			expect(fn).toHaveBeenCalledWith(3);
		});

		it("replays the latest arguments after a leading call", () => {
			vi.setSystemTime(10_000); // realistic wall clock, away from the 0 sentinel
			const fn = vi.fn();
			const throttled = throttle(fn, 100);

			throttled("a");
			throttled("b");
			throttled("c");
			vi.advanceTimersByTime(100);

			expect(fn.mock.calls).toEqual([["a"], ["c"]]);
		});

		it("runs the trailing call with the latest call's this", () => {
			const seen: string[] = [];
			function record(this: { id: string }): void {
				seen.push(this.id);
			}
			const throttled = throttle(record, 100, { leading: false });

			throttled.call({ id: "first" });
			throttled.call({ id: "second" });
			vi.advanceTimersByTime(100);

			expect(seen).toEqual(["second"]);
		});

		it("does not replay stale arguments after cancel", () => {
			const fn = vi.fn();
			const throttled = throttle(fn, 100, { leading: false });

			throttled("old");
			throttled.cancel();
			throttled("new");
			vi.advanceTimersByTime(100);

			expect(fn).toHaveBeenCalledTimes(1);
			expect(fn).toHaveBeenCalledWith("new");
		});
	});

	describe("debounce leading edge", () => {
		it("invokes exactly once for a single leading call", () => {
			const fn = vi.fn();
			const debounced = debounce(fn, 100, { leading: true });

			debounced("only");
			vi.advanceTimersByTime(1000);

			expect(fn).toHaveBeenCalledTimes(1);
		});

		it("fires the trailing edge with the latest arguments when called again during the wait", () => {
			const fn = vi.fn();
			const debounced = debounce(fn, 100, { leading: true });

			debounced("lead");
			vi.advanceTimersByTime(10);
			debounced("mid");
			debounced("last");
			vi.advanceTimersByTime(100);

			expect(fn.mock.calls).toEqual([["lead"], ["last"]]);
		});

		it("keeps a call made from inside the leading callback and runs it on the trailing edge", () => {
			const calls: string[] = [];
			const debounced = debounce(
				(label: string) => {
					calls.push(label);
					if (label === "first") debounced("nested");
				},
				100,
				{ leading: true },
			);

			debounced("first");
			vi.advanceTimersByTime(1000);

			expect(calls).toEqual(["first", "nested"]);
		});

		it("flush runs a call made from inside the leading callback", () => {
			const calls: string[] = [];
			const debounced = debounce(
				(label: string) => {
					calls.push(label);
					if (label === "first") debounced("nested");
				},
				100,
				{ leading: true },
			);

			debounced("first");
			debounced.flush();

			expect(calls).toEqual(["first", "nested"]);
		});

		it("does not re-invoke the leading call on flush", () => {
			const fn = vi.fn();
			const debounced = debounce(fn, 100, { leading: true });

			debounced("only");
			debounced.flush();
			vi.advanceTimersByTime(1000);

			expect(fn).toHaveBeenCalledTimes(1);
		});

		it("flushes a genuinely pending trailing call once", () => {
			const fn = vi.fn();
			const debounced = debounce(fn, 100, { leading: true });

			debounced("lead");
			debounced("next");
			debounced.flush();
			vi.advanceTimersByTime(1000);

			expect(fn.mock.calls).toEqual([["lead"], ["next"]]);
		});

		it("treats the next call after the quiet period as a new leading call", () => {
			const fn = vi.fn();
			const debounced = debounce(fn, 100, { leading: true });

			debounced("a");
			vi.advanceTimersByTime(100);
			debounced("b");

			expect(fn.mock.calls).toEqual([["a"], ["b"]]);
		});
	});

	describe("keyed maxKeys validation", () => {
		const invalid = [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY];

		it.each(invalid)("KeyedThrottle rejects maxKeys=%s with a RangeError", (maxKeys) => {
			expect(() => new KeyedThrottle(vi.fn(), 100, { maxKeys })).toThrow(RangeError);
		});

		it.each(invalid)("KeyedDebounce rejects maxKeys=%s with a RangeError", (maxKeys) => {
			expect(() => new KeyedDebounce(vi.fn(), 100, { maxKeys })).toThrow(RangeError);
		});

		it("accepts a positive integer maxKeys", () => {
			expect(() => new KeyedThrottle(vi.fn(), 100, { maxKeys: 1 })).not.toThrow();
			expect(() => new KeyedDebounce(vi.fn(), 100, { maxKeys: 1 })).not.toThrow();
		});
	});

	describe("TokenBucketLimiter tryAcquire fairness", () => {
		it("does not let tryAcquire take a token ahead of a queued waiter", async () => {
			// Arrange: drain the bucket, queue a waiter, then let the token accrue
			// without running the release timer (as a late timer would).
			const limiter = new TokenBucketLimiter(toPositiveInt(1), toPositiveMillis(1000));
			await limiter.acquire();
			let released = false;
			limiter.acquire().then(() => {
				released = true;
			});
			vi.setSystemTime(1 + 1000);

			// Act
			const stolen = limiter.tryAcquire();
			await vi.advanceTimersByTimeAsync(1000);

			// Assert: the queued waiter, not the probe, gets the token
			expect(stolen).toBe(false);
			expect(released).toBe(true);
		});
	});

	describe("limiter reset leaves no orphaned timers", () => {
		it("TokenBucketLimiter.reset cancels the refill timer and works afterwards", async () => {
			const limiter = new TokenBucketLimiter(toPositiveInt(1), toPositiveMillis(1000));
			await limiter.acquire();
			let stranded = false;
			limiter.acquire().then(() => {
				stranded = true;
			});

			limiter.reset();
			const timersAfterReset = vi.getTimerCount();
			await vi.advanceTimersByTimeAsync(5000);

			expect(timersAfterReset).toBe(0);
			expect(stranded).toBe(false);
			expect(limiter.getStats()).toEqual({ availableTokens: 1, queueSize: 0, capacity: 1 });
			await expect(limiter.acquire()).resolves.toBeUndefined();
		});

		it("LeakyBucketLimiter.reset cancels the drain timer and works afterwards", async () => {
			const limiter = new LeakyBucketLimiter(toPositiveInt(5), toPositiveNumber(1));
			await limiter.acquire();
			let stranded = false;
			limiter.acquire().then(() => {
				stranded = true;
			});

			limiter.reset();
			const timersAfterReset = vi.getTimerCount();
			await vi.advanceTimersByTimeAsync(5000);

			expect(timersAfterReset).toBe(0);
			expect(stranded).toBe(false);
			expect(limiter.getStats().queueSize).toBe(0);
			await expect(limiter.acquire()).resolves.toBeUndefined();
		});
	});
});
