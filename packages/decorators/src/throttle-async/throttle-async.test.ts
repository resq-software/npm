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

import { describe, expect, test } from "vitest";
import { ThrottleAsyncExecutor } from "./throttle-async-executor.js";
import { throttleAsyncFn } from "./throttle-async.fn.js";
import { throttleAsync } from "./throttle-async.js";

describe("throttleAsync", () => {
	describe("throttleAsyncFn", () => {
		test("limits concurrent executions to parallelCalls", async () => {
			let running = 0;
			let maxRunning = 0;

			const fn = throttleAsyncFn(async (x: number) => {
				running++;
				maxRunning = Math.max(maxRunning, running);
				await new Promise((r) => setTimeout(r, 50));
				running--;
				return x * 2;
			}, 2);

			const results = await Promise.all([fn(1), fn(2), fn(3), fn(4)]);
			expect(results).toEqual([2, 4, 6, 8]);
			expect(maxRunning).toBeLessThanOrEqual(2);
		});

		test("defaults to 1 parallel call (sequential)", async () => {
			let running = 0;
			let maxRunning = 0;

			const fn = throttleAsyncFn(async () => {
				running++;
				maxRunning = Math.max(maxRunning, running);
				await new Promise((r) => setTimeout(r, 20));
				running--;
				return "ok";
			});

			await Promise.all([fn(), fn(), fn()]);
			expect(maxRunning).toBe(1);
		});

		test("queued calls execute in FIFO order", async () => {
			const order: number[] = [];

			const fn = throttleAsyncFn(async (x: number) => {
				await new Promise((r) => setTimeout(r, 10));
				order.push(x);
				return x;
			}, 1);

			await Promise.all([fn(1), fn(2), fn(3)]);
			expect(order).toEqual([1, 2, 3]);
		});

		test("handles rejections without blocking the queue", async () => {
			let callCount = 0;

			const fn = throttleAsyncFn(async (shouldFail: boolean) => {
				callCount++;
				if (shouldFail) throw new Error("intentional");
				return "ok";
			}, 1);

			const results = await Promise.allSettled([fn(true), fn(false), fn(false)]);
			expect(results[0].status).toBe("rejected");
			expect(results[1].status).toBe("fulfilled");
			expect(results[2].status).toBe("fulfilled");
			expect(callCount).toBe(3);
		});
	});
});

describe("throttleAsyncFn synchronous throws", () => {
	test("rejects the returned promise and frees the slot when the method throws synchronously", async () => {
		// Arrange: a plain function typed as async that throws before returning a promise.
		let shouldThrow = true;
		let invocations = 0;
		const fn = throttleAsyncFn(
			((x: number) => {
				invocations++;
				if (shouldThrow) throw new Error("sync boom");
				return Promise.resolve(x * 2);
			}) as (x: number) => Promise<number>,
			1,
		);

		// Act + Assert: the first call rejects instead of throwing from exec.
		let firstResult: Promise<number> | undefined;
		expect(() => {
			firstResult = fn(1);
		}).not.toThrow();
		await expect(firstResult).rejects.toThrow("sync boom");

		// The single slot is released, so a later call still runs.
		shouldThrow = false;
		await expect(fn(2)).resolves.toBe(4);
		expect(invocations).toBe(2);
	});

	test("keeps draining queued calls after a queued call throws synchronously", async () => {
		// Arrange: first call blocks, second throws synchronously, third succeeds.
		let release: () => void = () => {};
		const gate = new Promise<void>((r) => {
			release = r;
		});
		const fn = throttleAsyncFn(
			((x: number) => {
				if (x === 1) return gate.then(() => 1);
				if (x === 2) throw new Error("queued sync boom");
				return Promise.resolve(x);
			}) as (x: number) => Promise<number>,
			1,
		);

		// Act
		const first = fn(1);
		const second = fn(2);
		const third = fn(3);
		release();

		// Assert
		await expect(first).resolves.toBe(1);
		await expect(second).rejects.toThrow("queued sync boom");
		await expect(third).resolves.toBe(3);
	});
});

describe("throttleAsyncFn parallelCalls validation", () => {
	test.each([0, -1, 1.5, Number.NaN, Number.NEGATIVE_INFINITY])(
		"throws a RangeError for parallelCalls = %s instead of queuing forever",
		(parallelCalls) => {
			// Arrange / Act / Assert
			expect(() => throttleAsyncFn(async () => 1, parallelCalls)).toThrow(RangeError);
		},
	);

	test("the executor rejects an invalid parallelCalls at construction", () => {
		expect(() => new ThrottleAsyncExecutor(async () => 1, 0)).toThrow(RangeError);
	});

	test("the decorator rejects an invalid parallelCalls at decoration time", () => {
		expect(() => {
			class Service {
				@throttleAsync(0)
				async run(): Promise<number> {
					return 1;
				}
			}
			return Service;
		}).toThrow(RangeError);
	});

	test("accepts Infinity as no limit", async () => {
		await expect(throttleAsyncFn(async () => 7, Number.POSITIVE_INFINITY)()).resolves.toBe(7);
	});

	test("accepts a positive integer", async () => {
		await expect(throttleAsyncFn(async () => 7, 3)()).resolves.toBe(7);
	});
});
