/**
 * Copyright 2026 ResQ Systems, Inc.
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

// `future.boundedDefaults` applies 4.0's defaults early, so a call is bounded
// unless the caller lifts a bound on purpose: `maxResponseBytes` 10 MiB,
// `maxErrorBodyBytes` 64 KiB, full jitter, `maxRetryDelay` 30 seconds, and
// `retries: Infinity` refused without a finite `deadline`. Every default gives
// way to a value the caller sets, `Infinity` included.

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

//#region Helpers

const TARGET = "https://api.test/resource";
const ON = { boundedDefaults: true } as const;
const MIB = 1024 * 1024;
const KIB = 1024;

const unavailable = (): Response => new Response(null, { status: 503 });

/**
 * A client that answers each request with the next of `replies` (then `204`),
 * recording the time of each request.
 */
const scripted = (replies: ReadonlyArray<() => Response>) => {
	const times: number[] = [];
	const layer = Layer.succeed(
		HttpClient.HttpClient,
		HttpClient.make((request) =>
			Effect.map(Clock.currentTimeMillis, (now) => {
				times.push(now);
				const reply = replies[times.length - 1];
				return HttpClientResponse.fromWeb(
					request,
					reply === undefined ? new Response(null, { status: 204 }) : reply(),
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

/** `failures` `503`s, then `204`. */
const flaky = (failures: number) => scripted(Array.from({ length: failures }, () => unavailable));

/** A `Random` that draws `samples` in turn (repeating the last), counting draws. */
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
 * Runs a `GET` on a `TestClock` against `client`, with `random` as the `Random`
 * service when given, and reports how it ended and the waits between requests.
 */
const run = async (
	options: FetcherOptions<unknown>,
	client: ReturnType<typeof scripted>,
	random?: Random.Random,
): Promise<Run> => {
	const call = Effect.gen(function* () {
		const fiber = yield* Effect.forkChild(Effect.exit(fetcher(TARGET, "GET", options)));
		yield* TestClock.adjust(Duration.hours(24));
		return yield* Fiber.join(fiber);
	});
	const exit = await Effect.runPromise(
		(random === undefined ? call : Effect.provideService(call, Random.Random, random)).pipe(
			Effect.provide(Layer.merge(client.layer, TestClock.layer())),
		),
	);
	return { exit, waits: client.waits(), requests: client.requests() };
};

const failureOf = (exit: Run["exit"]): FetcherError => {
	if (!Exit.isFailure(exit)) throw new Error("expected the call to fail");
	const reason = exit.cause.reasons.find((candidate) => candidate._tag === "Fail");
	if (reason?._tag !== "Fail" || !(reason.error instanceof FetcherError)) {
		throw new Error("expected a FetcherError failure");
	}
	return reason.error;
};

/** Options a test can change after building them, as a `baseUrl` function might. */
type MutableOptions = {
	-readonly [K in keyof FetcherOptions<unknown>]: FetcherOptions<unknown>[K];
};

const valueOf = (exit: Run["exit"]): unknown => {
	if (!Exit.isSuccess(exit)) throw new Error("expected the call to succeed");
	return exit.value;
};

/** A JSON body of exactly `bytes` bytes: one string. */
const jsonOfSize = (bytes: number): string => `"${"a".repeat(bytes - 2)}"`;

const json =
	(body: string, status = 200) =>
	() =>
		new Response(body, { status, headers: { "content-type": "application/json" } });

//#endregion

//#region Backoff

describe("future.boundedDefaults: backoff", () => {
	it("waits a random share of each backoff (full jitter) by default", async () => {
		const on = fixedRandom(0.5);
		const off = fixedRandom(0.5);

		const bounded = await run({ retries: 3, retryDelay: 100, future: ON }, flaky(3), on.service);
		const today = await run({ retries: 3, retryDelay: 100 }, flaky(3), off.service);

		expect(bounded.waits).toEqual([50, 100, 200]);
		expect(on.draws()).toBe(3);
		expect(today.waits).toEqual([100, 200, 400]);
		expect(off.draws()).toBe(0);
	});

	it("caps each backoff at 30 seconds by default", async () => {
		const bounded = await run(
			{ retries: 3, retryDelay: 20_000, retryJitter: "none", future: ON },
			flaky(3),
		);
		const today = await run({ retries: 3, retryDelay: 20_000, retryJitter: "none" }, flaky(3));

		expect(bounded.waits).toEqual([20_000, 30_000, 30_000]);
		expect(today.waits).toEqual([20_000, 40_000, 80_000]);
	});

	it("caps before it jitters, so late waits stay spread out", async () => {
		const { service } = fixedRandom(0.25);

		const { waits } = await run({ retries: 3, retryDelay: 20_000, future: ON }, flaky(3), service);

		expect(waits).toEqual([5_000, 7_500, 7_500]);
	});

	it.each([
		["retryJitter", { retryJitter: "none" as const }, [100, 200, 400]],
		[
			"maxRetryDelay",
			{ maxRetryDelay: Number.POSITIVE_INFINITY, retryDelay: 20_000 },
			[10_000, 20_000, 40_000],
		],
		["maxRetryDelay", { maxRetryDelay: 150 }, [50, 75, 75]],
	] as const)("gives way to an explicit %s", async (_name, explicit, expected) => {
		const { service } = fixedRandom(0.5);

		const { waits } = await run(
			{ retries: 3, retryDelay: 100, ...explicit, future: ON },
			flaky(3),
			service,
		);

		expect(waits).toEqual(expected);
	});

	it("still honours a Retry-After past the cap, up to maxRetryAfter", async () => {
		const { service, draws } = fixedRandom(0.5);
		const client = scripted([
			() => new Response(null, { status: 503, headers: { "retry-after": "45" } }),
		]);

		const { exit, waits } = await run({ retries: 1, retryDelay: 100, future: ON }, client, service);

		expect(Exit.isSuccess(exit)).toBe(true);
		expect(waits).toEqual([45_000]);
		expect(draws()).toBe(1);
	});
});

//#endregion

//#region Unbounded retries

describe("future.boundedDefaults: retries: Infinity", () => {
	const expected =
		'Invalid option "retries": Infinity needs a finite "deadline" under future.boundedDefaults';

	it.each([
		["no deadline", {}],
		["deadline: Infinity", { deadline: Number.POSITIVE_INFINITY }],
		["deadline: undefined", { deadline: undefined }],
	] as const)(
		"refuses retries: Infinity with %s before anything is sent",
		async (_label, deadline) => {
			const errors: unknown[] = [];
			const client = flaky(0);

			const { exit, requests } = await run(
				{
					retries: Number.POSITIVE_INFINITY,
					...deadline,
					future: ON,
					onError: (error) => errors.push(error),
				},
				client,
			);

			const error = failureOf(exit);
			expect(error).toMatchObject({ kind: "rejected", reason: "invalid-option", attempt: 1 });
			expect(error.message).toBe(expected);
			expect(requests).toBe(0);
			expect(errors).toEqual([error]);
		},
	);

	it("allows retries: Infinity with a finite deadline, which bounds the call", async () => {
		const { exit, requests } = await run(
			{
				retries: Number.POSITIVE_INFINITY,
				retryDelay: 1_000,
				retryJitter: "none",
				deadline: 5_000,
				future: ON,
			},
			flaky(1_000),
		);

		expect(failureOf(exit)).toMatchObject({ kind: "deadline" });
		// Requests at 0, 1 s and 3 s; the next wait (4 s) would pass the deadline.
		expect(requests).toBe(3);
	});

	it("refuses it once to onError, body-free, with terminalOnError and bodyFreeMessages", async () => {
		const seen: string[] = [];

		const { exit, requests } = await run(
			{
				retries: Number.POSITIVE_INFINITY,
				future: { ...ON, terminalOnError: true, bodyFreeMessages: true },
				onError: (error) => seen.push(JSON.stringify(error)),
			},
			flaky(0),
		);

		const error = failureOf(exit);
		expect(error.message).toBe(expected);
		expect(seen).toEqual([JSON.stringify(error.toSafeJSON())]);
		expect(requests).toBe(0);
	});

	it("allows retries: Infinity without a deadline when the flag is off", async () => {
		const { exit, requests } = await run(
			{ retries: Number.POSITIVE_INFINITY, retryDelay: 1 },
			flaky(3),
		);

		expect(Exit.isSuccess(exit)).toBe(true);
		expect(requests).toBe(4);
	});

	it("allows a finite retries without a deadline", async () => {
		const { exit, requests } = await run({ retries: 2, retryDelay: 1, future: ON }, flaky(2));

		expect(Exit.isSuccess(exit)).toBe(true);
		expect(requests).toBe(3);
	});

	it("reports an invalid retries value first, as today", async () => {
		const { exit } = await run({ retries: -1, future: ON }, flaky(0));

		expect(failureOf(exit).message).toBe(
			'Invalid option "retries": expected a non-negative integer or Infinity, got -1',
		);
	});
});

describe("future.boundedDefaults: the options it bounds are read once", () => {
	it("stops at the first invalid option, never reading a later one", async () => {
		for (const future of [ON, {}]) {
			const reads: string[] = [];
			const notified: unknown[] = [];
			const options = {
				future,
				retries: -1,
				get timeout(): number {
					reads.push("timeout");
					throw new Error("unavailable");
				},
				get retryJitter(): "none" {
					reads.push("retryJitter");
					throw new Error("unavailable");
				},
				onError: (error: unknown) => {
					notified.push(error);
				},
			};

			const { exit, requests } = await run(options, flaky(0));

			const error = failureOf(exit);
			expect(error).toMatchObject({ kind: "rejected", reason: "invalid-option" });
			expect(error.message).toBe(
				'Invalid option "retries": expected a non-negative integer or Infinity, got -1',
			);
			expect(notified).toEqual([error]);
			expect(reads).toEqual([]);
			expect(requests).toBe(0);
		}
	});

	it("refuses a retries getter that answers Infinity first, reading it once", async () => {
		let reads = 0;
		const options = {
			future: ON,
			get retries() {
				reads += 1;
				return reads === 1 ? Number.POSITIVE_INFINITY : 0;
			},
		};

		const { exit, requests } = await run(options, flaky(5));

		expect(failureOf(exit)).toMatchObject({ kind: "rejected", reason: "invalid-option" });
		expect(requests).toBe(0);
		expect(reads).toBe(1);
	});

	it("runs a retries getter's first answer, not a later Infinity", async () => {
		let reads = 0;
		const options = {
			future: ON,
			retryDelay: 1,
			get retries() {
				reads += 1;
				return reads === 1 ? 0 : Number.POSITIVE_INFINITY;
			},
		};

		const { exit, requests } = await run(options, flaky(5));

		expect(failureOf(exit)).toMatchObject({ kind: "status", status: 503 });
		expect(requests).toBe(1);
		expect(reads).toBe(1);
	});

	it("keeps the deadline pre-flight saw when a baseUrl function removes it", async () => {
		const options: MutableOptions = {
			future: ON,
			retries: Number.POSITIVE_INFINITY,
			retryDelay: 1_000,
			retryJitter: "none",
			deadline: 2_500,
		};
		options.baseUrl = () => {
			options.deadline = undefined;
			return "https://api.test";
		};

		const { exit, requests } = await run(options, flaky(1_000));

		expect(failureOf(exit)).toMatchObject({ kind: "deadline" });
		// Requests at 0 and 1000 ms; the 2000 ms backoff would pass the 2500 ms deadline.
		expect(requests).toBe(2);
	});

	it("runs the retries pre-flight saw when a baseUrl function raises them", async () => {
		const options: MutableOptions = {
			future: ON,
			retries: 1,
			retryDelay: 1,
		};
		options.baseUrl = () => {
			options.retries = Number.POSITIVE_INFINITY;
			return "https://api.test";
		};

		const { exit, requests } = await run(options, flaky(1_000));

		expect(failureOf(exit)).toMatchObject({ kind: "status", status: 503 });
		expect(requests).toBe(2);
	});

	it("runs the retryJitter pre-flight saw when a baseUrl function changes it", async () => {
		for (const future of [ON, {}]) {
			const random = fixedRandom(0.5);
			const options: MutableOptions = {
				future,
				retries: 2,
				retryDelay: 100,
				retryJitter: "none",
			};
			options.baseUrl = () => {
				options.retryJitter = "full";
				return "https://api.test";
			};

			const { waits } = await run(options, flaky(2), random.service);

			expect(waits).toEqual([100, 200]);
			expect(random.draws()).toBe(0);
		}
	});

	it("reads every numeric option and retryJitter once, with or without the flag", async () => {
		for (const future of [ON, {}]) {
			const reads = new Map<string, number>();
			const counted = (name: string, value: unknown) => ({
				get: () => {
					reads.set(name, (reads.get(name) ?? 0) + 1);
					return value;
				},
				enumerable: true,
			});
			const options = Object.defineProperties({ future } as FetcherOptions<unknown>, {
				retries: counted("retries", 1),
				retryDelay: counted("retryDelay", 1),
				maxRetryDelay: counted("maxRetryDelay", 10),
				timeout: counted("timeout", 1_000),
				deadline: counted("deadline", 60_000),
				maxRetryAfter: counted("maxRetryAfter", 1_000),
				maxErrorBodyChars: counted("maxErrorBodyChars", 100),
				maxResponseBytes: counted("maxResponseBytes", MIB),
				maxErrorBodyBytes: counted("maxErrorBodyBytes", KIB),
				maxRedirects: counted("maxRedirects", 3),
				retryJitter: counted("retryJitter", "none"),
			});

			const { requests } = await run(options, flaky(1));

			expect(requests).toBe(2);
			expect(Object.fromEntries(reads)).toEqual({
				retries: 1,
				retryDelay: 1,
				maxRetryDelay: 1,
				timeout: 1,
				deadline: 1,
				maxRetryAfter: 1,
				maxErrorBodyChars: 1,
				maxResponseBytes: 1,
				maxErrorBodyBytes: 1,
				maxRedirects: 1,
				retryJitter: 1,
			});
		}
	});
});

//#endregion

//#region Response size

describe("future.boundedDefaults: maxResponseBytes", () => {
	it("fails a 2xx body over 10 MiB as too large", async () => {
		const { exit } = await run({ future: ON }, scripted([json(jsonOfSize(10 * MIB + 1))]));

		const error = failureOf(exit);
		expect(error).toMatchObject({ kind: "too-large", status: 200, limit: 10 * MIB });
	});

	it("reads a 2xx body of exactly 10 MiB", async () => {
		const { exit } = await run({ future: ON }, scripted([json(jsonOfSize(10 * MIB))]));

		expect((valueOf(exit) as string).length).toBe(10 * MIB - 2);
	});

	it.each([
		["the flag off", {}],
		["maxResponseBytes: Infinity", { maxResponseBytes: Number.POSITIVE_INFINITY, future: ON }],
	] as const)("reads a body over 10 MiB with %s", async (_label, options) => {
		const { exit } = await run(options, scripted([json(jsonOfSize(10 * MIB + 1))]));

		expect((valueOf(exit) as string).length).toBe(10 * MIB - 1);
	});

	it("keeps an explicit smaller limit", async () => {
		const { exit } = await run(
			{ maxResponseBytes: 10, future: ON },
			scripted([json(jsonOfSize(11))]),
		);

		expect(failureOf(exit)).toMatchObject({ kind: "too-large", limit: 10 });
	});
});

describe("future.boundedDefaults: maxErrorBodyBytes", () => {
	const errorBody = (bytes: number) => JSON.stringify({ detail: "x".repeat(bytes - 13) });

	it("reads at most 64 KiB of an error body, so a longer one is cut and not parsed", async () => {
		const body = errorBody(64 * KIB + 1);
		expect(body.length).toBe(64 * KIB + 1);

		const bounded = await run({ future: ON }, scripted([json(body, 500)]));
		const today = await run({}, scripted([json(body, 500)]));

		const error = failureOf(bounded.exit);
		expect(error).toMatchObject({ kind: "status", status: 500 });
		expect(error.responseData).toBeUndefined();
		// The text read is kept, cut short.
		expect(error.bodyExcerpt).toMatch(/^\{"detail":"x+\.\.\.$/);
		expect(failureOf(today.exit).responseData).toEqual(JSON.parse(body));
	});

	it("parses an error body of exactly 64 KiB", async () => {
		const body = errorBody(64 * KIB);

		const { exit } = await run({ future: ON }, scripted([json(body, 500)]));

		expect(failureOf(exit).responseData).toEqual(JSON.parse(body));
	});

	it("gives way to an explicit maxErrorBodyBytes", async () => {
		const body = errorBody(64 * KIB + 1);

		const { exit } = await run(
			{ maxErrorBodyBytes: Number.POSITIVE_INFINITY, future: ON },
			scripted([json(body, 500)]),
		);

		expect(failureOf(exit).responseData).toEqual(JSON.parse(body));
	});
});

//#endregion

//#region Explicit undefined

describe("future.boundedDefaults: an option set to undefined", () => {
	it("gets the bounded retryJitter and maxRetryDelay, as if left out", async () => {
		const { service, draws } = fixedRandom(0.5);

		const { waits } = await run(
			{
				retries: 3,
				retryDelay: 20_000,
				retryJitter: undefined,
				maxRetryDelay: undefined,
				future: ON,
			},
			flaky(3),
			service,
		);

		expect(waits).toEqual([10_000, 15_000, 15_000]);
		expect(draws()).toBe(3);
	});

	it("gets the bounded maxResponseBytes, as if left out", async () => {
		const { exit } = await run(
			{ maxResponseBytes: undefined, future: ON },
			scripted([json(jsonOfSize(10 * MIB + 1))]),
		);

		expect(failureOf(exit)).toMatchObject({ kind: "too-large", limit: 10 * MIB });
	});

	it("gets the bounded maxErrorBodyBytes, as if left out", async () => {
		const body = JSON.stringify({ detail: "x".repeat(64 * KIB + 1 - 13) });

		const { exit } = await run(
			{ maxErrorBodyBytes: undefined, future: ON },
			scripted([json(body, 500)]),
		);

		expect(failureOf(exit).responseData).toBeUndefined();
	});
});

//#endregion

//#region Option validation

describe("future.boundedDefaults: option validation", () => {
	const expected =
		'Invalid option "future": expected { strictRetry?: boolean; terminalOnError?: boolean; bodyFreeMessages?: boolean; strictBody?: boolean; boundedDefaults?: boolean; checkedRedirects?: boolean; strictUrls?: boolean }';

	it.each([
		["yes", "string"],
		[1, "number"],
		[null, "null"],
		[[], "array"],
		[{}, "object"],
	] as const)("refuses boundedDefaults: %o as %s", async (value, got) => {
		const { exit, requests } = await run(
			{ future: { boundedDefaults: value } as unknown as FetcherOptions<unknown>["future"] },
			flaky(0),
		);

		const error = failureOf(exit);
		expect(error).toMatchObject({ kind: "rejected", reason: "invalid-option" });
		expect(error.message).toBe(`${expected}, got { boundedDefaults: ${got} }`);
		expect(requests).toBe(0);
	});

	it.each([false, undefined])("keeps today's defaults with boundedDefaults: %s", async (value) => {
		const { service, draws } = fixedRandom(0.5);

		const { waits } = await run(
			{ retries: 2, retryDelay: 100, future: { boundedDefaults: value } },
			flaky(2),
			service,
		);

		expect(waits).toEqual([100, 200]);
		expect(draws()).toBe(0);
	});
});

//#endregion
