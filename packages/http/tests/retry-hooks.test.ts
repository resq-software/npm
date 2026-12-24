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
 * The retry hooks: `onAttemptError` after every attempt that fails and
 * `onRetry` before every wait. They observe only: whatever a hook does, throws
 * or returns, the call's outcome stays the same, and the package span records
 * a failed hook by name alone. Interruption still ends a hook.
 *
 * Most calls run on a `TestClock` (see `backoff.test.ts`): the responses carry
 * no body, so every attempt completes inside the Effect scheduler and one large
 * `adjust` runs the whole retry chain in order. Promise hooks leave the
 * scheduler, so those calls run on the real clock with no backoff.
 */

import {
	Cause,
	Clock,
	Context,
	Duration,
	Effect,
	Exit,
	Fiber,
	Layer,
	Random,
	Schema,
	Tracer,
} from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { TestClock } from "effect/testing";
import { describe, expect, it } from "vitest";
import {
	type AttemptErrorContext,
	FetcherError,
	type FetcherOptions,
	FetcherValidationError,
	fetcher,
	type RequestBody,
	type RetryEvent,
} from "../src/index.js";

//#region Helpers

const TARGET = "https://api.test/resource?token=SECRET-TOKEN";

const unavailable = (): Response => new Response(null, { status: 503 });
const notFound = (): Response => new Response(null, { status: 404 });
const noContent = (): Response => new Response(null, { status: 204 });

type Failure = FetcherError | FetcherValidationError;

/**
 * A client that answers request `n` with `responses[n - 1]` (the last one again
 * once they run out), logging `send <n> @<clock time>` for every request.
 */
const scripted = (responses: ReadonlyArray<() => Response>, log: string[]) => {
	let sent = 0;
	const layer = Layer.succeed(
		HttpClient.HttpClient,
		HttpClient.make((request) =>
			Effect.map(Clock.currentTimeMillis, (now) => {
				sent += 1;
				log.push(`send ${sent} @${now}`);
				const respond = responses[Math.min(sent, responses.length) - 1] ?? noContent;
				return HttpClientResponse.fromWeb(request, respond());
			}),
		),
	);
	return { layer, requests: () => sent };
};

/** A client whose requests never answer. */
const silent = Layer.succeed(
	HttpClient.HttpClient,
	HttpClient.make(() => Effect.never),
);

interface EndedSpan {
	readonly name: string;
	readonly attributes: ReadonlyMap<string, unknown>;
	readonly events: ReadonlyArray<{
		readonly name: string;
		readonly attributes: Record<string, unknown> | undefined;
	}>;
	readonly exit: Exit.Exit<unknown, unknown>;
}

/** A tracer that keeps every span's attributes, events and exit, as an exporter would. */
const recordingTracer = () => {
	const ended: EndedSpan[] = [];
	const tracer = Tracer.make({
		span(options) {
			const attributes = new Map<string, unknown>();
			const events: Array<EndedSpan["events"][number]> = [];
			const span: Tracer.Span = {
				_tag: "Span",
				name: options.name,
				spanId: `span-${ended.length}`,
				traceId: "0af7651916cd43dd8448eb211c80319c",
				sampled: true,
				parent: options.parent,
				annotations: options.annotations,
				status: { _tag: "Started", startTime: options.startTime },
				attributes,
				links: [...options.links],
				kind: options.kind,
				end(_endTime, exit) {
					ended.push({ name: options.name, attributes, events, exit });
				},
				attribute(key, value) {
					attributes.set(key, value);
				},
				event(name, _startTime, eventAttributes) {
					events.push({ name, attributes: eventAttributes });
				},
				addLinks() {},
			};
			return span;
		},
	});
	return { ended, layer: Layer.succeed(Tracer.Tracer, tracer) };
};

interface Setup {
	readonly client?: Layer.Layer<HttpClient.HttpClient>;
	readonly tracer?: Layer.Layer<never>;
	readonly random?: Random.Random;
}

/**
 * Runs a call on a `TestClock` against `responses` (or `setup.client`), logging
 * every request into `log` next to whatever the hooks log there.
 */
const run = async (
	options: FetcherOptions<unknown>,
	responses: ReadonlyArray<() => Response>,
	log: string[] = [],
	setup: Setup = {},
	body?: unknown,
) => {
	const client = scripted(responses, log);
	const send =
		body === undefined
			? fetcher(TARGET, "GET", options)
			: fetcher(TARGET, "POST", options, undefined, body as RequestBody);
	const call = Effect.gen(function* () {
		const fiber = yield* Effect.forkChild(Effect.exit(send));
		yield* TestClock.adjust(Duration.hours(24));
		return yield* Fiber.join(fiber);
	});
	const withRandom =
		setup.random === undefined ? call : Effect.provideService(call, Random.Random, setup.random);
	const layers = Layer.mergeAll(
		setup.client ?? client.layer,
		TestClock.layer(),
		setup.tracer ?? Layer.empty,
	);
	const exit = await Effect.runPromise(withRandom.pipe(Effect.provide(layers)));
	return { exit, requests: client.requests() };
};

/**
 * Runs a call on the test clock for `ms` milliseconds and returns its exit if it
 * has ended by then, or `undefined` if it is still running. The call is then
 * interrupted in the background, so a stuck call cannot hang the test.
 */
const settledWithin = async (
	options: FetcherOptions<unknown>,
	responses: ReadonlyArray<() => Response>,
	ms: number,
): Promise<Exit.Exit<unknown, Failure> | undefined> => {
	const client = scripted(responses, []);
	const call = Effect.gen(function* () {
		const fiber = yield* Effect.forkChild(Effect.exit(fetcher(TARGET, "GET", options)));
		yield* TestClock.adjust(Duration.millis(ms));
		const settled = fiber.pollUnsafe();
		yield* Effect.forkDetach(Fiber.interrupt(fiber));
		return settled !== undefined && Exit.isSuccess(settled) ? settled.value : undefined;
	});
	return Effect.runPromise(
		call.pipe(Effect.provide(Layer.mergeAll(client.layer, TestClock.layer()))),
	);
};

/** Runs a call on the real clock, for hooks that leave the Effect scheduler. */
const runLive = async (
	options: FetcherOptions<unknown>,
	responses: ReadonlyArray<() => Response>,
	log: string[] = [],
	tracer: Layer.Layer<never> = Layer.empty,
) => {
	const client = scripted(responses, log);
	const exit = await Effect.runPromise(
		Effect.exit(fetcher(TARGET, "GET", { retryDelay: 0, ...options })).pipe(
			Effect.provide(Layer.merge(client.layer, tracer)),
		),
	);
	return { exit, requests: client.requests() };
};

/** The typed failure a call ended with; throws when it succeeded or died. */
const failureOf = (exit: Exit.Exit<unknown, Failure>): Failure => {
	if (!Exit.isFailure(exit)) throw new Error("expected the call to fail");
	const reason = exit.cause.reasons.find((candidate) => candidate._tag === "Fail");
	if (reason === undefined)
		throw new Error(`expected a typed failure: ${Cause.pretty(exit.cause)}`);
	return reason.error;
};

/** Records every `onAttemptError` call as `[error, context]`. */
const attemptErrors = () => {
	const calls: Array<readonly [Failure, AttemptErrorContext]> = [];
	const hook = (error: Failure, context: AttemptErrorContext): void => {
		calls.push([error, context]);
	};
	return { calls, hook, contexts: () => calls.map(([, context]) => context) };
};

/** Records every `onRetry` call. */
const retryEvents = () => {
	const calls: RetryEvent[] = [];
	const hook = (event: RetryEvent): void => {
		calls.push(event);
	};
	return { calls, hook };
};

/**
 * The package's own span. The HttpClient's spans for each request share its name,
 * but they end inside it, so the package span is the last to end.
 */
const packageSpan = (ended: ReadonlyArray<EndedSpan>): EndedSpan | undefined =>
	ended.filter((span) => span.name === "GET").at(-1);

/** The hook-failure marks on the package span: its attribute and its events. */
const hookMarks = (span: EndedSpan | undefined) => ({
	attribute: span?.attributes.get("resq.http.hook_failed"),
	events: (span?.events ?? [])
		.filter((event) => event.name === "resq.http.hook_failed")
		.map((event) => event.attributes?.["resq.http.hook"]),
});

/** Everything a tracer received from a span, as one string. */
const exported = (span: EndedSpan | undefined): string =>
	JSON.stringify({
		attributes: [...(span?.attributes ?? new Map()).entries()],
		events: span?.events ?? [],
		exit: span === undefined || Exit.isSuccess(span.exit) ? "" : Cause.pretty(span.exit.cause),
	});

//#endregion

//#region onAttemptError

describe("onAttemptError", () => {
	it("fires once per failed attempt, with the attempt, the retries left and whether it retries", async () => {
		const seen = attemptErrors();

		const { exit } = await run(
			{ retries: 2, retryDelay: 100, retryJitter: "none", onAttemptError: seen.hook },
			[unavailable],
		);

		expect(seen.contexts()).toEqual([
			{ attempt: 1, retriesLeft: 2, willRetry: true },
			{ attempt: 2, retriesLeft: 1, willRetry: true },
			{ attempt: 3, retriesLeft: 0, willRetry: false },
		]);
		for (const [error, context] of seen.calls) {
			expect(error).toBeInstanceOf(FetcherError);
			expect(error.attempt).toBe(context.attempt);
		}
		// The last attempt's error is the one the call fails with.
		expect(failureOf(exit)).toBe(seen.calls[2]?.[0]);
	});

	it("does not fire for the attempt that succeeds", async () => {
		const seen = attemptErrors();

		const { exit } = await run(
			{ retries: 2, retryDelay: 100, retryJitter: "none", onAttemptError: seen.hook },
			[unavailable, noContent],
		);

		expect(Exit.isSuccess(exit)).toBe(true);
		expect(seen.contexts()).toEqual([{ attempt: 1, retriesLeft: 2, willRetry: true }]);
	});

	it("reports willRetry: false for a failure that is not retried", async () => {
		const seen = attemptErrors();

		await run({ retries: 3, onAttemptError: seen.hook }, [notFound]);

		expect(seen.contexts()).toEqual([{ attempt: 1, retriesLeft: 3, willRetry: false }]);
	});

	it("runs after retryOn, and reports its refusal", async () => {
		const log: string[] = [];

		await run(
			{
				retries: 3,
				retryOn: (context) => {
					log.push(`retryOn ${context.attempt}`);
					return false;
				},
				onAttemptError: (_error, context) => {
					log.push(`onAttemptError ${context.attempt} ${context.willRetry}`);
				},
			},
			[unavailable],
			log,
		);

		expect(log).toEqual(["send 1 @0", "retryOn 1", "onAttemptError 1 false"]);
	});

	it("reports willRetry: false when the wait would pass the deadline", async () => {
		const seen = attemptErrors();
		const retried = retryEvents();

		const { exit } = await run(
			{
				retries: 5,
				retryDelay: 1_000,
				retryJitter: "none",
				deadline: 1_500,
				onAttemptError: seen.hook,
				onRetry: retried.hook,
			},
			[unavailable],
		);

		// The first wait (1000 ms) fits; the second (2000 ms) would end past 1500 ms.
		expect(seen.contexts()).toEqual([
			{ attempt: 1, retriesLeft: 5, willRetry: true },
			{ attempt: 2, retriesLeft: 4, willRetry: false },
		]);
		expect(retried.calls.map((event) => event.attempt)).toEqual([1]);
		expect(failureOf(exit)).toMatchObject({ kind: "deadline" });
	});

	it("reports willRetry: false when Retry-After exceeds maxRetryAfter", async () => {
		const seen = attemptErrors();

		await run({ retries: 2, maxRetryAfter: 10_000, onAttemptError: seen.hook }, [
			() => new Response(null, { status: 503, headers: { "retry-after": "60" } }),
		]);

		expect(seen.contexts()).toEqual([{ attempt: 1, retriesLeft: 2, willRetry: false }]);
	});

	it("reports Infinity retries left when retries is Infinity", async () => {
		const seen = attemptErrors();

		await run(
			{
				retries: Number.POSITIVE_INFINITY,
				deadline: 60_000,
				retryDelay: 100,
				retryJitter: "none",
				onAttemptError: seen.hook,
			},
			[unavailable, noContent],
		);

		expect(seen.contexts()).toEqual([
			{ attempt: 1, retriesLeft: Number.POSITIVE_INFINITY, willRetry: true },
		]);
	});

	it("receives a schema failure, which is not retried", async () => {
		const seen = attemptErrors();

		const { exit } = await run(
			{
				retries: 2,
				schema: Schema.Struct({ name: Schema.String }),
				onAttemptError: seen.hook,
			},
			[
				() =>
					new Response('{"name":1}', {
						status: 200,
						headers: { "content-type": "application/json" },
					}),
			],
		);

		expect(seen.contexts()).toEqual([{ attempt: 1, retriesLeft: 2, willRetry: false }]);
		expect(seen.calls[0]?.[0]).toBeInstanceOf(FetcherValidationError);
		expect(failureOf(exit)).toBe(seen.calls[0]?.[0]);
	});

	it("receives errors whose URL is redacted", async () => {
		const seen = attemptErrors();

		await run({ onAttemptError: seen.hook }, [unavailable]);

		expect(seen.calls[0]?.[0].url).toContain("api.test/resource");
		expect(seen.calls[0]?.[0].url).not.toContain("SECRET-TOKEN");
	});
});

//#endregion

//#region onRetry

describe("onRetry", () => {
	it("fires before each wait with the attempt, the next attempt and the wait", async () => {
		const retried = retryEvents();
		const log: string[] = [];

		const { exit } = await run(
			{ retries: 3, retryDelay: 100, retryJitter: "none", onRetry: retried.hook },
			[unavailable, unavailable, unavailable, noContent],
			log,
		);

		expect(Exit.isSuccess(exit)).toBe(true);
		expect(
			retried.calls.map(({ attempt, nextAttempt, delayMs }) => ({ attempt, nextAttempt, delayMs })),
		).toEqual([
			{ attempt: 1, nextAttempt: 2, delayMs: 100 },
			{ attempt: 2, nextAttempt: 3, delayMs: 200 },
			{ attempt: 3, nextAttempt: 4, delayMs: 400 },
		]);
		for (const event of retried.calls) {
			expect(event.error).toBeInstanceOf(FetcherError);
			expect(event.error.attempt).toBe(event.attempt);
			expect((event.error as FetcherError).status).toBe(503);
		}
		expect(log).toEqual(["send 1 @0", "send 2 @100", "send 3 @300", "send 4 @700"]);
	});

	it("reports the wait a server's Retry-After asked for", async () => {
		const retried = retryEvents();
		const log: string[] = [];

		await run(
			{ retries: 1, retryDelay: 100, retryJitter: "none", onRetry: retried.hook },
			[() => new Response(null, { status: 503, headers: { "retry-after": "3" } }), noContent],
			log,
		);

		expect(retried.calls.map((event) => event.delayMs)).toEqual([3_000]);
		expect(log).toEqual(["send 1 @0", "send 2 @3000"]);
	});

	it("reports the jittered wait it is about to sleep", async () => {
		const retried = retryEvents();
		const log: string[] = [];
		const random: Random.Random = { nextDoubleUnsafe: () => 0.25, nextIntUnsafe: () => 0 };

		await run(
			{ retries: 1, retryDelay: 1_000, retryJitter: "full", onRetry: retried.hook },
			[unavailable, noContent],
			log,
			{ random },
		);

		expect(retried.calls.map((event) => event.delayMs)).toEqual([250]);
		expect(log).toEqual(["send 1 @0", "send 2 @250"]);
	});

	it("does not fire when the call will not retry", async () => {
		const retried = retryEvents();

		await run({ retries: 3, onRetry: retried.hook }, [notFound]);
		await run({ retries: 1, retryDelay: 100, retryJitter: "none", onRetry: retried.hook }, [
			unavailable,
		]);

		// Only the first attempt of the second call is retried.
		expect(retried.calls.map((event) => event.attempt)).toEqual([1]);
	});

	it("runs after onAttemptError and before the wait", async () => {
		const log: string[] = [];
		/** Logs `entry @<clock time>` from inside the call. */
		const stamp = (entry: string) =>
			Effect.map(Clock.currentTimeMillis, (now) => {
				log.push(`${entry} @${now}`);
			});

		await run(
			{
				retries: 1,
				retryDelay: 100,
				retryJitter: "none",
				onAttemptError: (_error, { attempt }) => stamp(`onAttemptError ${attempt}`),
				onRetry: ({ attempt, nextAttempt }) => stamp(`onRetry ${attempt}->${nextAttempt}`),
				onError: () => {
					log.push("onError");
				},
			},
			[unavailable],
			log,
		);

		// Both hooks run at the failure's time: the wait starts after onRetry.
		expect(log).toEqual([
			"send 1 @0",
			"onAttemptError 1 @0",
			"onRetry 1->2 @0",
			"send 2 @100",
			"onAttemptError 2 @100",
			"onError",
		]);
	});
});

//#endregion

//#region Effects and promises

describe("a hook's Effect or promise", () => {
	it("runs an Effect a hook returns, inside the call", async () => {
		const log: string[] = [];

		await run(
			{
				retries: 1,
				retryDelay: 100,
				retryJitter: "none",
				onAttemptError: () => Effect.sync(() => log.push("attempt effect")),
				onRetry: () => Effect.sync(() => log.push("retry effect")),
			},
			[unavailable, noContent],
			log,
		);

		expect(log).toEqual(["send 1 @0", "attempt effect", "retry effect", "send 2 @100"]);
	});

	it("counts a hook's own time before the wait starts", async () => {
		const log: string[] = [];

		await run(
			{
				retries: 1,
				retryDelay: 100,
				retryJitter: "none",
				onRetry: () => Effect.sleep(Duration.millis(500)),
			},
			[unavailable, noContent],
			log,
		);

		expect(log).toEqual(["send 1 @0", "send 2 @600"]);
	});

	it("waits for a promise a hook returns", async () => {
		const log: string[] = [];

		const { exit } = await runLive(
			{
				retries: 1,
				onAttemptError: async () => {
					await new Promise((resolve) => setTimeout(resolve, 5));
					log.push("attempt promise settled");
				},
				// A macrotask, so the zero-delay wait would win if this were not awaited.
				onRetry: async () => {
					await new Promise((resolve) => setTimeout(resolve, 5));
					log.push("retry promise settled");
				},
			},
			[unavailable, noContent],
			log,
		);

		expect(Exit.isSuccess(exit)).toBe(true);
		expect(log.map((entry) => entry.replace(/ @\d+$/, ""))).toEqual([
			"send 1",
			"attempt promise settled",
			"retry promise settled",
			"send 2",
		]);
	});
});

//#endregion

//#region Failures

/** Ways a hook can fail, each carrying a message no tracer may see. */
const FAILURES = [
	[
		"throws",
		(): never => {
			throw new Error("SECRET-HOOK-MESSAGE");
		},
	],
	["fails its Effect", () => Effect.fail(new Error("SECRET-HOOK-MESSAGE"))],
	["dies in its Effect", () => Effect.die(new Error("SECRET-HOOK-MESSAGE"))],
] as const;

describe("a failing hook", () => {
	it.each(FAILURES)("never changes a call that recovers, when it %s", async (_label, failing) => {
		const retried = retryEvents();
		const seenErrors: unknown[] = [];

		const { exit, requests } = await run(
			{
				retries: 1,
				retryDelay: 100,
				retryJitter: "none",
				onAttemptError: failing,
				onRetry: (event) => {
					retried.hook(event);
					return failing();
				},
				onError: (error) => seenErrors.push(error),
			},
			[unavailable, noContent],
		);

		expect(Exit.isSuccess(exit)).toBe(true);
		expect(requests).toBe(2);
		// onRetry still ran after the failed onAttemptError.
		expect(retried.calls).toHaveLength(1);
		expect(seenErrors).toEqual([]);
	});

	it.each(FAILURES)("keeps the attempt's own error, when it %s", async (_label, failing) => {
		const seenErrors: unknown[] = [];

		const { exit } = await run(
			{ onAttemptError: failing, onError: (error) => seenErrors.push(error) },
			[unavailable],
		);

		const failure = failureOf(exit);
		expect(failure).toMatchObject({ kind: "status", status: 503 });
		expect(seenErrors).toEqual([failure]);
		// A typed failure only: no defect from the hook.
		if (Exit.isFailure(exit)) expect(Cause.hasDies(exit.cause)).toBe(false);
	});

	it.each(FAILURES)("is marked on the span by name only, when it %s", async (_label, failing) => {
		const { ended, layer: tracer } = recordingTracer();

		await run(
			{
				retries: 1,
				retryDelay: 100,
				retryJitter: "none",
				onAttemptError: failing,
				onRetry: () => failing(),
			},
			[unavailable, noContent],
			[],
			{ tracer },
		);

		const span = packageSpan(ended);
		expect(hookMarks(span)).toEqual({
			attribute: "onRetry",
			events: ["onAttemptError", "onRetry"],
		});
		expect(exported(span)).not.toContain("SECRET-HOOK-MESSAGE");
		expect(span !== undefined && Exit.isSuccess(span.exit)).toBe(true);
	});

	it("leaves the span unmarked when every hook succeeds", async () => {
		const { ended, layer: tracer } = recordingTracer();

		await run(
			{
				retries: 1,
				retryDelay: 100,
				retryJitter: "none",
				onAttemptError: () => {},
				onRetry: () => Effect.void,
			},
			[unavailable, noContent],
			[],
			{ tracer },
		);

		expect(hookMarks(packageSpan(ended))).toEqual({
			attribute: undefined,
			events: [],
		});
	});

	it("never changes the call when its promise rejects", async () => {
		const { ended, layer: tracer } = recordingTracer();
		const retried = retryEvents();

		const { exit, requests } = await runLive(
			{
				retries: 1,
				onAttemptError: async () => {
					await Promise.resolve();
					throw new Error("SECRET-HOOK-MESSAGE");
				},
				onRetry: retried.hook,
			},
			[unavailable, noContent],
			[],
			tracer,
		);

		expect(Exit.isSuccess(exit)).toBe(true);
		expect(requests).toBe(2);
		expect(retried.calls).toHaveLength(1);
		const span = packageSpan(ended);
		expect(hookMarks(span)).toEqual({ attribute: "onAttemptError", events: ["onAttemptError"] });
		expect(exported(span)).not.toContain("SECRET-HOOK-MESSAGE");
	});

	it("keeps the attempt's own error when its promise rejects on the last attempt", async () => {
		const { exit } = await runLive(
			{ onAttemptError: () => Promise.reject(new Error("SECRET-HOOK-MESSAGE")) },
			[unavailable],
		);

		expect(failureOf(exit)).toMatchObject({ kind: "status", status: 503 });
	});

	it("treats a thenable whose then throws like a throw", async () => {
		// biome-ignore lint/suspicious/noThenProperty: the hostile `then` getter is what this test exercises.
		const hostile = Object.defineProperty({}, "then", {
			get(): never {
				throw new Error("SECRET-HOOK-MESSAGE");
			},
		});
		const { ended, layer: tracer } = recordingTracer();

		const { exit } = await run(
			{
				retries: 1,
				retryDelay: 100,
				retryJitter: "none",
				onAttemptError: () => hostile as unknown as PromiseLike<void>,
			},
			[unavailable, noContent],
			[],
			{ tracer },
		);

		expect(Exit.isSuccess(exit)).toBe(true);
		expect(hookMarks(packageSpan(ended)).events).toEqual(["onAttemptError"]);
	});

	it("drops the defect of an Effect that needs a service nobody provided", async () => {
		const Missing = Context.Service<{ readonly value: number }>("test/Missing");
		const { ended, layer: tracer } = recordingTracer();

		const { exit } = await run(
			{
				retries: 1,
				retryDelay: 100,
				retryJitter: "none",
				onAttemptError: () => Effect.service(Missing) as unknown as Effect.Effect<unknown, unknown>,
			},
			[unavailable, noContent],
			[],
			{ tracer },
		);

		expect(Exit.isSuccess(exit)).toBe(true);
		expect(hookMarks(packageSpan(ended)).events).toEqual(["onAttemptError"]);
	});

	it("never changes the call when the tracer throws while recording it", async () => {
		const throwingTracer = Layer.succeed(
			Tracer.Tracer,
			Tracer.make({
				span(options) {
					return {
						_tag: "Span",
						name: options.name,
						spanId: "span",
						traceId: "0af7651916cd43dd8448eb211c80319c",
						sampled: true,
						parent: options.parent,
						annotations: options.annotations,
						status: { _tag: "Started", startTime: options.startTime },
						attributes: new Map(),
						links: [],
						kind: options.kind,
						end() {},
						attribute(key) {
							if (key === "resq.http.hook_failed") throw new Error("tracer attribute failed");
						},
						event() {
							throw new Error("tracer event failed");
						},
						addLinks() {},
					};
				},
			}),
		);

		const { exit, requests } = await run(
			{
				retries: 1,
				retryDelay: 100,
				retryJitter: "none",
				onAttemptError: () => {
					throw new Error("SECRET-HOOK-MESSAGE");
				},
			},
			[unavailable, noContent],
			[],
			{ tracer: throwingTracer },
		);

		expect(Exit.isSuccess(exit)).toBe(true);
		expect(requests).toBe(2);
	});
});

describe("a throwing retryOn", () => {
	it("is isolated: the call fails with the attempt's own error, after onAttemptError sees it", async () => {
		const seen = attemptErrors();
		const retried = retryEvents();

		const { exit } = await run(
			{
				retries: 2,
				retryOn: () => {
					throw new Error("retryOn failed");
				},
				onAttemptError: seen.hook,
				onRetry: retried.hook,
			},
			[unavailable],
		);

		expect(seen.contexts()).toEqual([{ attempt: 1, retriesLeft: 2, willRetry: false }]);
		expect(retried.calls).toEqual([]);
		expect(failureOf(exit)).toMatchObject({ kind: "status", status: 503, attempt: 1 });
		if (!Exit.isFailure(exit)) throw new Error("expected the call to fail");
		expect(Cause.hasDies(exit.cause)).toBe(false);
		expect(Cause.pretty(exit.cause)).not.toContain("retryOn failed");
	});

	it("keeps both throws out of the call when onAttemptError throws too", async () => {
		const { exit } = await run(
			{
				retries: 2,
				retryOn: () => {
					throw new Error("retryOn failed");
				},
				onAttemptError: () => {
					throw new Error("SECRET-HOOK-MESSAGE");
				},
			},
			[unavailable],
		);

		expect(failureOf(exit)).toMatchObject({ kind: "status", status: 503 });
		if (!Exit.isFailure(exit)) throw new Error("expected the call to fail");
		expect(Cause.hasDies(exit.cause)).toBe(false);
		expect(Cause.pretty(exit.cause)).not.toContain("retryOn failed");
		expect(Cause.pretty(exit.cause)).not.toContain("SECRET-HOOK-MESSAGE");
	});
});

describe("a failing hook when the deadline ends the call", () => {
	it.each(FAILURES)("still ends with the deadline error, when it %s", async (_label, failing) => {
		const seenErrors: unknown[] = [];

		const { exit } = await run(
			{
				retries: 3,
				retryDelay: 1_000,
				retryJitter: "none",
				deadline: 500,
				onAttemptError: failing,
				onError: (error) => seenErrors.push(error),
			},
			[unavailable],
		);

		const failure = failureOf(exit);
		expect(failure).toMatchObject({ kind: "deadline", attempt: 1 });
		expect(seenErrors).toEqual([failure]);
		if (Exit.isFailure(exit)) expect(Cause.hasDies(exit.cause)).toBe(false);
	});
});

//#endregion

//#region Interruption

describe("interruption", () => {
	it("lets the deadline end a hook that never finishes", async () => {
		const { exit, requests } = await run(
			{
				retries: 1,
				retryDelay: 100,
				retryJitter: "none",
				deadline: 5_000,
				onRetry: () => Effect.never,
			},
			[unavailable, noContent],
		);

		expect(failureOf(exit)).toMatchObject({ kind: "deadline", attempt: 1 });
		expect(requests).toBe(1);
	});

	it("lets the signal end a hook that never finishes", async () => {
		const controller = new AbortController();

		const { exit, requests } = await run(
			{
				retries: 1,
				retryDelay: 100,
				retryJitter: "none",
				signal: controller.signal,
				onRetry: () =>
					Effect.sync(() => controller.abort("stop")).pipe(Effect.andThen(Effect.never)),
			},
			[unavailable, noContent],
		);

		expect(failureOf(exit)).toMatchObject({ kind: "aborted", abortReason: "stop" });
		expect(requests).toBe(1);
	});

	it("propagates an interruption from inside a hook's Effect", async () => {
		const { exit } = await run({ onAttemptError: () => Effect.interrupt }, [unavailable]);

		expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
	});

	it("records a hook that fails while it is interrupted, then propagates the interruption", async () => {
		const { ended, layer } = recordingTracer();

		const { exit } = await run(
			{
				onAttemptError: () =>
					Effect.interrupt.pipe(Effect.ensuring(Effect.die(new Error("SECRET-HOOK-MESSAGE")))),
			},
			[unavailable],
			[],
			{ tracer: layer },
		);

		expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
		const span = packageSpan(ended);
		expect(hookMarks(span)).toEqual({ attribute: "onAttemptError", events: ["onAttemptError"] });
		expect(exported(span)).not.toContain("SECRET-HOOK-MESSAGE");
	});

	it("lets the deadline end a hook whose Effect is uninterruptible", async () => {
		const { exit, requests } = await run(
			{
				retries: 1,
				retryDelay: 100,
				retryJitter: "none",
				deadline: 5_000,
				onRetry: () => Effect.uninterruptible(Effect.never),
			},
			[unavailable, noContent],
		);

		expect(failureOf(exit)).toMatchObject({ kind: "deadline", attempt: 1 });
		expect(requests).toBe(1);
	});

	it("lets the signal end a hook whose Effect is uninterruptible", async () => {
		const controller = new AbortController();

		const { exit, requests } = await run(
			{
				retries: 1,
				retryDelay: 100,
				retryJitter: "none",
				signal: controller.signal,
				onRetry: () =>
					Effect.uninterruptible(
						Effect.sync(() => controller.abort("stop")).pipe(Effect.andThen(Effect.never)),
					),
			},
			[unavailable, noContent],
		);

		expect(failureOf(exit)).toMatchObject({ kind: "aborted", abortReason: "stop" });
		expect(requests).toBe(1);
	});

	it("ends at the deadline, not when an uninterruptible hook finishes", async () => {
		const exit = await settledWithin(
			{
				retries: 1,
				retryDelay: 100,
				retryJitter: "none",
				deadline: 500,
				onRetry: () => Effect.uninterruptible(Effect.sleep(Duration.minutes(1))),
			},
			[unavailable, noContent],
			500,
		);

		expect(exit).toBeDefined();
		if (exit !== undefined) expect(failureOf(exit)).toMatchObject({ kind: "deadline", attempt: 1 });
	});

	it("fails at once when the hooks leave too little time for the wait", async () => {
		const retried = retryEvents();

		// The wait (800 ms) fits the deadline when it is chosen, but not after a
		// 500 ms hook, so the call fails at 500 ms rather than sleeping until 1000.
		const exit = await settledWithin(
			{
				retries: 1,
				retryDelay: 800,
				retryJitter: "none",
				deadline: 1_000,
				onRetry: (event) =>
					Effect.andThen(
						Effect.sync(() => retried.hook(event)),
						Effect.sleep(500),
					),
			},
			[unavailable, noContent],
			500,
		);

		expect(retried.calls).toHaveLength(1);
		expect(exit).toBeDefined();
		if (exit === undefined) return;
		const failure = failureOf(exit);
		expect(failure).toMatchObject({ kind: "deadline", attempt: 1 });
		expect(failure.cause).toMatchObject({ status: 503 });
	});

	it("fires no onAttemptError for an attempt the deadline cuts off", async () => {
		const seen = attemptErrors();
		const seenErrors: unknown[] = [];

		const { exit } = await run(
			{
				timeout: Number.POSITIVE_INFINITY,
				deadline: 1_000,
				onAttemptError: seen.hook,
				onError: (error) => seenErrors.push(error),
			},
			[],
			[],
			{ client: silent },
		);

		expect(failureOf(exit)).toMatchObject({ kind: "deadline" });
		expect(seen.calls).toEqual([]);
		expect(seenErrors).toHaveLength(1);
	});

	it("fires no onAttemptError for an attempt the signal cuts off", async () => {
		const seen = attemptErrors();
		const controller = new AbortController();
		setTimeout(() => controller.abort(), 5);

		const exit = await Effect.runPromise(
			Effect.exit(
				fetcher(TARGET, "GET", {
					timeout: Number.POSITIVE_INFINITY,
					signal: controller.signal,
					onAttemptError: seen.hook,
				}),
			).pipe(Effect.provide(silent)),
		);

		expect(failureOf(exit)).toMatchObject({ kind: "aborted" });
		expect(seen.calls).toEqual([]);
	});
});

//#endregion

//#region Calls that never send

describe("a call that never sends", () => {
	it("fires neither hook on a pre-flight rejection, only onError", async () => {
		const seen = attemptErrors();
		const retried = retryEvents();
		const seenErrors: unknown[] = [];

		const { exit, requests } = await run(
			{
				retries: 2,
				timeout: -1,
				onAttemptError: seen.hook,
				onRetry: retried.hook,
				onError: (error) => seenErrors.push(error),
			},
			[unavailable],
		);

		expect(failureOf(exit)).toMatchObject({ kind: "rejected", reason: "invalid-option" });
		expect(requests).toBe(0);
		expect(seen.calls).toEqual([]);
		expect(retried.calls).toEqual([]);
		expect(seenErrors).toHaveLength(1);
	});

	it("fires neither hook when the body cannot be encoded, only onError", async () => {
		const seen = attemptErrors();
		const retried = retryEvents();
		const seenErrors: unknown[] = [];
		const circular: Record<string, unknown> = {};
		circular.self = circular;

		const { exit, requests } = await run(
			{
				retries: 2,
				onAttemptError: seen.hook,
				onRetry: retried.hook,
				onError: (error) => seenErrors.push(error),
			},
			[unavailable],
			[],
			{},
			circular,
		);

		expect(failureOf(exit)).toMatchObject({ kind: "rejected", reason: "body-encoding" });
		expect(requests).toBe(0);
		expect(seen.calls).toEqual([]);
		expect(retried.calls).toEqual([]);
		expect(seenErrors).toHaveLength(1);
	});
});

describe("an attempt the send step refuses", () => {
	it("reaches onAttemptError: the attempt began, though nothing left", async () => {
		const seen = attemptErrors();
		const retried = retryEvents();
		let transported = 0;
		// A custom client that retargets the request to a host the call blocks.
		const base = HttpClient.make((request) => {
			transported += 1;
			return Effect.succeed(HttpClientResponse.fromWeb(request, noContent()));
		});
		const client = Layer.succeed(
			HttpClient.HttpClient,
			HttpClient.mapRequest(base, HttpClientRequest.setUrl("https://evil.test/x")),
		);

		const { exit } = await run(
			{ retries: 2, blockedHosts: ["evil.test"], onAttemptError: seen.hook, onRetry: retried.hook },
			[],
			[],
			{ client },
		);

		const failure = failureOf(exit);
		expect(failure).toMatchObject({ kind: "rejected" });
		expect(transported).toBe(0);
		expect(seen.contexts()).toEqual([{ attempt: 1, retriesLeft: 2, willRetry: false }]);
		expect(seen.calls[0]?.[0]).toBe(failure);
		expect(retried.calls).toEqual([]);
	});
});

//#endregion

//#region Option validation

describe("option validation", () => {
	it.each([
		["onAttemptError", "handler", "string"],
		["onAttemptError", null, "null"],
		["onRetry", 1, "number"],
		["onRetry", {}, "object"],
	] as const)("rejects an %s of %j before sending", async (name, value, shown) => {
		const { exit, requests } = await run({ [name]: value } as FetcherOptions<unknown>, [
			unavailable,
		]);

		expect(requests).toBe(0);
		const error = failureOf(exit);
		expect(error).toMatchObject({ kind: "rejected", reason: "invalid-option" });
		expect(error.message).toBe(`Invalid option "${name}": expected a function, got ${shown}`);
	});

	it("accepts hooks set to undefined, as spread from optional config", async () => {
		const { exit, requests } = await run(
			{
				retries: 1,
				retryDelay: 100,
				retryJitter: "none",
				onAttemptError: undefined,
				onRetry: undefined,
			},
			[unavailable, noContent],
		);

		expect(Exit.isSuccess(exit)).toBe(true);
		expect(requests).toBe(2);
	});
});

//#endregion
