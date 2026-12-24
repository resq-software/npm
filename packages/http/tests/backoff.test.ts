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
 * Backoff shaping: `maxRetryDelay` (30 seconds by default) caps the computed
 * backoff and `retryJitter: "full"` (the default) waits a random share of it,
 * drawn from Effect's `Random`. A server's `Retry-After` is never shaped.
 *
 * Waits are measured on a `TestClock`: every request records the clock time it
 * was sent at, and one large `adjust` runs the whole retry chain in order. The
 * responses carry no body, so each attempt completes without leaving the
 * Effect scheduler and every wait starts exactly when the attempt ended.
 */

import { Clock, Duration, Effect, Exit, Fiber, Layer, Random } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { TestClock } from "effect/testing";
import { describe, expect, it } from "vitest";
import {
	FetcherError,
	type FetcherOptions,
	type FetcherValidationError,
	fetcher,
} from "../src/index.js";
import { decideRetry, type RetryPolicy } from "../src/retry.js";

//#region Helpers

const TARGET = "https://api.test/resource";

const unavailable = (): Response => new Response(null, { status: 503 });

/**
 * A client that fails the first `failures` requests with `failure()`, then
 * answers `204`, recording the clock time of every request.
 */
const flaky = (failures: number, failure: () => Response = unavailable) => {
	const times: number[] = [];
	const layer = Layer.succeed(
		HttpClient.HttpClient,
		HttpClient.make((request) =>
			Effect.map(Clock.currentTimeMillis, (now) => {
				times.push(now);
				return HttpClientResponse.fromWeb(
					request,
					times.length <= failures ? failure() : new Response(null, { status: 204 }),
				);
			}),
		),
	);
	return {
		layer,
		requests: () => times.length,
		/** The time between each request and the one before it. */
		waits: () => times.slice(1).map((time, index) => time - (times[index] ?? 0)),
	};
};

/** A `Random` that hands out `samples` in turn (the last one again once used up). */
const fixedRandom = (...samples: ReadonlyArray<number>) => {
	let draws = 0;
	const service: Random.Random = {
		nextDoubleUnsafe: () => samples[Math.min(draws++, samples.length - 1)] ?? 0,
		nextIntUnsafe: () => 0,
	};
	return { service, draws: () => draws };
};

interface Run {
	readonly exit: Exit.Exit<unknown, FetcherError | FetcherValidationError>;
	readonly waits: ReadonlyArray<number>;
	readonly requests: number;
}

/**
 * Runs a call on a `TestClock` against {@link flaky}, with `random` as the
 * `Random` service when given, and reports how it ended and the waits between
 * its requests.
 */
const run = async (
	options: FetcherOptions<unknown>,
	failures: number,
	setup: {
		readonly random?: Random.Random;
		readonly seed?: string;
		readonly failure?: () => Response;
	} = {},
): Promise<Run> => {
	const client = flaky(failures, setup.failure);
	const call = Effect.gen(function* () {
		const fiber = yield* Effect.forkChild(Effect.exit(fetcher(TARGET, "GET", options)));
		yield* TestClock.adjust(Duration.hours(24));
		return yield* Fiber.join(fiber);
	});
	const withRandom =
		setup.random !== undefined
			? Effect.provideService(call, Random.Random, setup.random)
			: setup.seed !== undefined
				? Random.withSeed(call, setup.seed)
				: call;
	const exit = await Effect.runPromise(
		withRandom.pipe(Effect.provide(Layer.merge(client.layer, TestClock.layer()))),
	);
	return { exit, waits: client.waits(), requests: client.requests() };
};

const failureOf = (exit: Run["exit"]): FetcherError => {
	if (!Exit.isFailure(exit)) throw new Error("expected the call to fail");
	const error = exit.cause.reasons.find((reason) => reason._tag === "Fail");
	if (error === undefined || !(error.error instanceof FetcherError)) {
		throw new Error("expected a FetcherError failure");
	}
	return error.error;
};

const rejection = async (options: FetcherOptions<unknown>): Promise<FetcherError> => {
	const { exit, requests } = await run(options, 0);
	expect(requests).toBe(0);
	return failureOf(exit);
};

const policy = (overrides: Partial<RetryPolicy> = {}): RetryPolicy => ({
	retries: Number.POSITIVE_INFINITY,
	retryDelay: 100,
	respectRetryAfter: true,
	maxRetryAfter: 60_000,
	retryOn: undefined,
	method: "GET",
	retryJitter: "none",
	maxRetryDelay: Number.POSITIVE_INFINITY,
	keyedSend: undefined,
	...overrides,
});

const HTTP_503 = new FetcherError("HTTP 503", TARGET, 503);

//#endregion

describe("the computed backoff", () => {
	it("waits a random share of the doubled retryDelay by default, one draw per wait", async () => {
		const random = fixedRandom(0.5);
		const { exit, waits } = await run({ retries: 3, retryDelay: 100 }, 3, {
			random: random.service,
		});

		expect(Exit.isSuccess(exit)).toBe(true);
		expect(waits).toEqual([50, 100, 200]);
		expect(random.draws()).toBe(3);
	});

	it("doubles retryDelay per retry with retryJitter: none, drawing nothing from Random", async () => {
		const random = fixedRandom(0.5);
		const { exit, waits } = await run({ retries: 3, retryDelay: 100, retryJitter: "none" }, 3, {
			random: random.service,
		});

		expect(Exit.isSuccess(exit)).toBe(true);
		expect(waits).toEqual([100, 200, 400]);
		expect(random.draws()).toBe(0);
	});

	it("caps the doubling at 30 seconds by default", async () => {
		const { waits } = await run({ retries: 3, retryDelay: 20_000, retryJitter: "none" }, 3);

		expect(waits).toEqual([20_000, 30_000, 30_000]);
	});

	it("is capped at maxRetryDelay", async () => {
		const { waits } = await run(
			{ retries: 4, retryDelay: 100, maxRetryDelay: 250, retryJitter: "none" },
			4,
		);

		expect(waits).toEqual([100, 200, 250, 250]);
	});

	it("never waits under a maxRetryDelay of 0", async () => {
		const { waits } = await run(
			{ retries: 2, retryDelay: 100, retryJitter: "none", maxRetryDelay: 0 },
			2,
		);

		expect(waits).toEqual([0, 0]);
	});

	it("waits a random share of it under full jitter, one draw per wait", async () => {
		const random = fixedRandom(0.5, 0.25, 0.75);
		const { waits } = await run({ retries: 3, retryDelay: 1_000, retryJitter: "full" }, 3, {
			random: random.service,
		});

		expect(waits).toEqual([500, 500, 3_000]);
		expect(random.draws()).toBe(3);
	});

	it("is capped before it is jittered", async () => {
		const { waits } = await run(
			{ retries: 2, retryDelay: 1_000, maxRetryDelay: 1_500, retryJitter: "full" },
			2,
			{ random: fixedRandom(0.5).service },
		);

		// 1000 × 0.5, then min(1500, 2000) × 0.5: jittering first would wait min(1500, 1000).
		expect(waits).toEqual([500, 750]);
	});

	it("retries at once on a sample of 0", async () => {
		const { waits } = await run({ retries: 1, retryDelay: 1_000, retryJitter: "full" }, 1, {
			random: fixedRandom(0).service,
		});

		expect(waits).toEqual([0]);
	});

	it("repeats its waits under the same seed", async () => {
		const options: FetcherOptions<unknown> = {
			retries: 4,
			retryDelay: 1_000,
			retryJitter: "full",
		};
		const first = await run(options, 4, { seed: "backoff" });
		const second = await run(options, 4, { seed: "backoff" });

		expect(second.waits).toEqual(first.waits);
		first.waits.forEach((wait, retry) => {
			expect(wait).toBeGreaterThanOrEqual(0);
			expect(wait).toBeLessThan(1_000 * 2 ** retry);
		});
	});

	it("leaves the retry count and the final failure unchanged", async () => {
		const { exit, requests } = await run(
			{ retries: 2, retryDelay: 100, maxRetryDelay: 50, retryJitter: "full" },
			5,
			{ random: fixedRandom(0.5).service },
		);

		expect(requests).toBe(3);
		expect(failureOf(exit).status).toBe(503);
	});
});

describe("Retry-After", () => {
	const rateLimited = (seconds: string) => () =>
		new Response(null, { status: 429, headers: { "retry-after": seconds } });

	it("is neither capped nor jittered", async () => {
		const { waits } = await run(
			{ retries: 1, retryDelay: 100, maxRetryDelay: 1_000, retryJitter: "full" },
			1,
			{ random: fixedRandom(0).service, failure: rateLimited("5") },
		);

		expect(waits).toEqual([5_000]);
	});

	it("loses to a longer shaped backoff", async () => {
		const { waits } = await run({ retries: 1, retryDelay: 4_000, retryJitter: "full" }, 1, {
			random: fixedRandom(0.5).service,
			failure: rateLimited("1"),
		});

		expect(waits).toEqual([2_000]);
	});

	it("wins over a backoff the cap brought below it", async () => {
		const { waits } = await run(
			{ retries: 1, retryDelay: 4_000, retryJitter: "none", maxRetryDelay: 500 },
			1,
			{
				failure: rateLimited("1"),
			},
		);

		expect(waits).toEqual([1_000]);
	});

	it("still ends the retries when above maxRetryAfter, whatever the cap", async () => {
		const { exit, requests } = await run(
			{ retries: 3, retryDelay: 100, retryJitter: "none", maxRetryDelay: 1_000 },
			3,
			{
				failure: rateLimited("120"),
			},
		);

		expect(requests).toBe(1);
		expect(failureOf(exit).status).toBe(429);
	});
});

describe("the deadline", () => {
	it("counts the jittered wait, not the full backoff", async () => {
		const options: FetcherOptions<unknown> = { retries: 1, retryDelay: 10_000, deadline: 5_000 };

		const unshaped = await run({ ...options, retryJitter: "none" }, 1);
		expect(unshaped.requests).toBe(1);
		expect(failureOf(unshaped.exit).kind).toBe("deadline");

		const jittered = await run({ ...options, retryJitter: "full" }, 1, {
			random: fixedRandom(0.1).service,
		});
		expect(Exit.isSuccess(jittered.exit)).toBe(true);
		expect(jittered.waits).toEqual([1_000]);
	});

	it("counts the capped wait", async () => {
		const { exit, waits } = await run(
			{
				retries: 1,
				retryDelay: 10_000,
				deadline: 5_000,
				maxRetryDelay: 2_000,
				retryJitter: "none",
			},
			1,
		);

		expect(Exit.isSuccess(exit)).toBe(true);
		expect(waits).toEqual([2_000]);
	});
});

describe("decideRetry", () => {
	it("keeps a capped backoff finite however many retries were done", () => {
		const capped = policy({ maxRetryDelay: 30_000 });

		expect(decideRetry(HTTP_503, 5_000, capped, 0, undefined)).toEqual({
			_tag: "Wait",
			delayMs: 30_000,
		});
		expect(
			decideRetry(HTTP_503, 5_000, { ...capped, retryJitter: "full" }, 0, undefined, () => 0.5),
		).toEqual({ _tag: "Wait", delayMs: 15_000 });
	});

	it("never waits with a retryDelay of 0, however many retries were done", () => {
		expect(decideRetry(HTTP_503, 2_000, policy({ retryDelay: 0 }), 0, undefined)).toEqual({
			_tag: "Wait",
			delayMs: 0,
		});
	});

	it("retries at once on a share of 0, even when the uncapped backoff overflowed", () => {
		const jittered = policy({ retryJitter: "full" });

		expect(decideRetry(HTTP_503, 2_000, jittered, 0, undefined, () => 0)).toEqual({
			_tag: "Wait",
			delayMs: 0,
		});
	});

	it.each([
		{ share: 2, delayMs: 1_000, label: "above 1 as 1, never passing the cap" },
		{ share: 1, delayMs: 1_000, label: "of exactly 1 as 1" },
		{ share: -0.1, delayMs: 0, label: "below 0 as 0" },
		{ share: Number.NaN, delayMs: 1_000, label: "that is NaN as 1 (no jitter)" },
		{ share: Number.POSITIVE_INFINITY, delayMs: 1_000, label: "that is Infinity as 1" },
	])("takes a share $label from a custom Random", ({ share, delayMs }) => {
		const jittered = policy({ retryJitter: "full", retryDelay: 100, maxRetryDelay: 1_000 });

		expect(decideRetry(HTTP_503, 5, jittered, 0, undefined, () => share)).toEqual({
			_tag: "Wait",
			delayMs,
		});
	});

	it("still applies the deadline when a custom Random returns NaN", () => {
		const jittered = policy({ retryJitter: "full", retryDelay: 100, maxRetryDelay: 1_000 });

		expect(decideRetry(HTTP_503, 5, jittered, 0, 500, () => Number.NaN)).toEqual({
			_tag: "DeadlineExceeded",
		});
	});

	it("draws no sample unless jitter is full", () => {
		let draws = 0;
		const sample = () => {
			draws++;
			return 0.5;
		};

		expect(decideRetry(HTTP_503, 1, policy(), 0, undefined, sample)).toEqual({
			_tag: "Wait",
			delayMs: 200,
		});
		expect(draws).toBe(0);
	});

	it("draws no sample when it will not wait", () => {
		let draws = 0;
		const sample = () => {
			draws++;
			return 0.5;
		};
		const jittered = policy({ retryJitter: "full" });

		expect(decideRetry(HTTP_503, 3, { ...jittered, retries: 3 }, 0, undefined, sample)).toEqual({
			_tag: "Stop",
		});
		expect(
			decideRetry(new FetcherError("HTTP 404", TARGET, 404), 0, jittered, 0, undefined, sample),
		).toEqual({ _tag: "Stop" });
		expect(draws).toBe(0);
	});
});

describe("option validation", () => {
	it.each([
		["partial", '"partial"'],
		["", '""'],
		["FULL", '"FULL"'],
		["x".repeat(40), `"${"x".repeat(32)}"...`],
		[null, "null"],
		[1, "number"],
		[true, "boolean"],
	])("rejects a retryJitter of %j before sending", async (value, shown) => {
		const error = await rejection({
			retryJitter: value as unknown as FetcherOptions<unknown>["retryJitter"],
		});

		expect(error.kind).toBe("rejected");
		expect(error.reason).toBe("invalid-option");
		expect(error.message).toBe(
			`Invalid option "retryJitter": expected "none" or "full", got ${shown}`,
		);
	});

	it.each([
		[-1, "-1"],
		[Number.NaN, "NaN"],
		["10", "string"],
	])("rejects a maxRetryDelay of %j before sending", async (value, shown) => {
		const error = await rejection({ maxRetryDelay: value as number });

		expect(error.kind).toBe("rejected");
		expect(error.reason).toBe("invalid-option");
		expect(error.message).toBe(
			`Invalid option "maxRetryDelay": expected a non-negative number or Infinity, got ${shown}`,
		);
	});

	it.each([
		{ retryJitter: "none" },
		{ retryJitter: "full" },
		{ maxRetryDelay: 0 },
		{ maxRetryDelay: 1.5 },
		{ maxRetryDelay: Number.POSITIVE_INFINITY },
	] as const)("accepts %j", async (options) => {
		const { exit, requests } = await run(options, 0);

		expect(Exit.isSuccess(exit)).toBe(true);
		expect(requests).toBe(1);
	});
});
