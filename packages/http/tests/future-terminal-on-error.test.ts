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
 * `future.terminalOnError`, 4.0's `onError` ahead of 4.0: it fires once per failed
 * call, for the failure the call ends with, and follows the hook rules (what it
 * returns is waited for within the call; a failure of it is recorded by name and
 * dropped). A throw from `retryOn` is isolated the same way: the attempt is not
 * retried and the call fails with that attempt's own error.
 */

import { Cause, Clock, Duration, Effect, Exit, Fiber, Layer, Random, Schema, Tracer } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { TestClock } from "effect/testing";
import { describe, expect, it } from "vitest";
import {
	type AttemptErrorContext,
	type FetcherError,
	type FetcherOptions,
	FetcherValidationError,
	fetcher,
	type RequestBody,
	type RetryEvent,
} from "../src/index.js";
import { runObserver } from "../src/hooks.js";

//#region Helpers

const TARGET = "https://api.test/resource?token=SECRET-TOKEN";

/** The flag under test, on. */
const ON = { terminalOnError: true } as const;

const unavailable = (): Response => new Response(null, { status: 503 });
const notFound = (): Response => new Response(null, { status: 404 });
const noContent = (): Response => new Response(null, { status: 204 });
/** A body the {@link NAMED} schema rejects. */
const wrongShape = (): Response =>
	new Response('{"name":1}', { status: 200, headers: { "content-type": "application/json" } });

const NAMED = Schema.Struct({ name: Schema.String });

type Failure = FetcherError | FetcherValidationError;
type Call = Effect.Effect<unknown, Failure, HttpClient.HttpClient>;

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

interface EndedSpan {
	readonly name: string;
	readonly attributes: ReadonlyMap<string, unknown>;
	readonly events: ReadonlyArray<{
		readonly name: string;
		readonly attributes: Record<string, unknown> | undefined;
	}>;
	readonly exit: Exit.Exit<unknown, unknown>;
}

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

/** A client that never answers, so only the deadline or the signal ends an attempt. */
const silent = Layer.succeed(
	HttpClient.HttpClient,
	HttpClient.make(() => Effect.never),
);

interface Setup {
	readonly tracer?: Layer.Layer<never>;
	/** Replaces the scripted client. */
	readonly client?: Layer.Layer<HttpClient.HttpClient>;
	/** Where requests and hooks log; a fresh log when left out. */
	readonly log?: string[];
	/** A body to send, which makes the call a `POST`. */
	readonly body?: unknown;
	/** Wraps the call, for instance in a caller's own span. */
	readonly wrap?: (call: Call) => Call;
}

interface Run {
	/** How the call ended, or `undefined` while it is still running. */
	readonly exit: Exit.Exit<unknown, Failure> | undefined;
	readonly requests: number;
	readonly log: ReadonlyArray<string>;
	/** The test time the call ended at. */
	readonly endedAt: number | undefined;
}

/**
 * Runs a call on a `TestClock` for a day of test time. A call still running by
 * then has no exit and is interrupted in the background, so a stuck call cannot
 * hang the test.
 */
const run = async (
	options: FetcherOptions<unknown>,
	responses: ReadonlyArray<() => Response>,
	setup: Setup = {},
): Promise<Run> => {
	const log = setup.log ?? [];
	const client = scripted(responses, log);
	let endedAt: number | undefined;
	const send: Call =
		setup.body === undefined
			? fetcher(TARGET, "GET", options)
			: fetcher(TARGET, "POST", options, undefined, setup.body as RequestBody);
	const timed = send.pipe(
		Effect.ensuring(
			Effect.flatMap(Clock.currentTimeMillis, (now) =>
				Effect.sync(() => {
					endedAt = now;
				}),
			),
		),
	);
	const call = Effect.gen(function* () {
		const fiber = yield* Effect.forkChild(
			Effect.exit(setup.wrap === undefined ? timed : setup.wrap(timed)),
		);
		yield* TestClock.adjust(Duration.hours(24));
		const settled = fiber.pollUnsafe();
		if (settled === undefined) yield* Effect.forkDetach(Fiber.interrupt(fiber));
		return settled !== undefined && Exit.isSuccess(settled) ? settled.value : undefined;
	});
	const exit = await Effect.runPromise(
		call.pipe(
			Effect.provide(
				Layer.mergeAll(
					setup.client ?? client.layer,
					TestClock.layer(),
					setup.tracer ?? Layer.empty,
				),
			),
		),
	);
	return { exit, requests: client.requests(), log, endedAt };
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
		Effect.exit(fetcher(TARGET, "GET", options)).pipe(
			Effect.provide(Layer.merge(client.layer, tracer)),
		),
	);
	log.push("call ended");
	return { exit, requests: client.requests() };
};

/**
 * Runs a call on a `TestClock`, does `act` with the call's fiber once `at`
 * milliseconds of test time have passed, then lets a day pass. Returns how the
 * call ended, or `undefined` while it is still running.
 */
const runActing = (
	options: FetcherOptions<unknown>,
	client: Layer.Layer<HttpClient.HttpClient>,
	at: number,
	act: (fiber: Fiber.Fiber<unknown, Failure>) => Effect.Effect<void>,
): Promise<Exit.Exit<unknown, Failure> | undefined> =>
	Effect.runPromise(
		Effect.gen(function* () {
			const fiber = yield* Effect.forkChild(fetcher(TARGET, "GET", options));
			yield* TestClock.adjust(Duration.millis(at));
			yield* act(fiber);
			yield* TestClock.adjust(Duration.hours(24));
			return fiber.pollUnsafe();
		}).pipe(Effect.provide(Layer.merge(client, TestClock.layer()))),
	);

/** An Effect that logs `name` as it starts, then whether it was interrupted or finished. */
const slowHook = (name: string, log: string[], first: () => void = () => {}) =>
	Effect.sync(() => {
		first();
		log.push(`${name} started`);
	}).pipe(
		Effect.andThen(Effect.sleep(Duration.seconds(5))),
		Effect.andThen(Effect.sync(() => log.push(`${name} finished`))),
		Effect.onInterrupt(() => Effect.sync(() => log.push(`${name} interrupted`))),
	);

/** The typed failure a call ended with; throws when it succeeded, died or never ended. */
const failureOf = (exit: Exit.Exit<unknown, Failure> | undefined): Failure => {
	if (exit === undefined) throw new Error("expected the call to have ended");
	if (!Exit.isFailure(exit)) throw new Error("expected the call to fail");
	const reason = exit.cause.reasons.find((candidate) => candidate._tag === "Fail");
	if (reason === undefined)
		throw new Error(`expected a typed failure: ${Cause.pretty(exit.cause)}`);
	return reason.error;
};

/** Whether a call ended with a defect anywhere in its cause. */
const died = (exit: Exit.Exit<unknown, Failure> | undefined): boolean =>
	exit !== undefined && Exit.isFailure(exit) && Cause.hasDies(exit.cause);

/** Records every error a hook is given. */
const errors = () => {
	const seen: unknown[] = [];
	return {
		seen,
		hook: (error: unknown): void => {
			seen.push(error);
		},
	};
};

/**
 * The package's own span. The HttpClient's spans for each request share its name,
 * but they end inside it, so the package span is the last to end.
 */
const packageSpan = (
	ended: ReadonlyArray<EndedSpan>,
	method: "GET" | "POST" = "GET",
): EndedSpan | undefined => ended.filter((span) => span.name === method).at(-1);

/** The hook-failure marks on a span: its attribute and its events. */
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

/** A body JSON cannot encode. */
const circular: Record<string, unknown> = {};
circular.self = circular;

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

//#endregion

//#region Once per failed call

describe("onError under future.terminalOnError: once per failed call", () => {
	it("fires once for a schema failure, which today it reports twice", async () => {
		const terminal = errors();
		const today = errors();

		const on = await run({ schema: NAMED, future: ON, onError: terminal.hook }, [wrongShape]);
		const off = await run({ schema: NAMED, onError: today.hook }, [wrongShape]);

		const failure = failureOf(on.exit);
		expect(failure).toBeInstanceOf(FetcherValidationError);
		expect(terminal.seen).toHaveLength(1);
		expect(terminal.seen[0]).toBe(failure);
		expect(today.seen).toHaveLength(2);
		expect(today.seen.every((error) => error === failureOf(off.exit))).toBe(true);
	});

	it("fires once, for the last attempt, when retryOn retries schema failures", async () => {
		const terminal = errors();
		const today = errors();
		const retried = { schema: NAMED, retries: 2, retryDelay: 10, retryOn: () => true } as const;

		const on = await run({ ...retried, future: ON, onError: terminal.hook }, [wrongShape]);
		const off = await run({ ...retried, onError: today.hook }, [wrongShape]);

		expect(on.requests).toBe(3);
		const failure = failureOf(on.exit);
		expect(failure).toMatchObject({ attempt: 3 });
		expect(terminal.seen).toHaveLength(1);
		expect(terminal.seen[0]).toBe(failure);
		// Today: once per rejected decode, then once more for the failure.
		expect(off.requests).toBe(3);
		expect(today.seen).toHaveLength(4);
	});

	it.each([
		["a status error", {}, undefined, { kind: "status", status: 404, attempt: 1 }],
		[
			"the last of several retried failures",
			{ retries: 2, retryDelay: 10 },
			undefined,
			{ kind: "status", status: 503, attempt: 3 },
		],
		[
			"a deadline",
			{ retries: 3, retryDelay: 1_000, deadline: 500 },
			undefined,
			{ kind: "deadline" },
		],
		["an abort", { signal: AbortSignal.abort("stop") }, undefined, { kind: "aborted", attempt: 1 }],
		[
			"a pre-flight rejection",
			{ timeout: -1 },
			undefined,
			{ kind: "rejected", reason: "invalid-option", attempt: 1 },
		],
		[
			"a body that cannot be encoded",
			{},
			circular,
			{ kind: "rejected", reason: "body-encoding", attempt: 1 },
		],
	] as const)("fires once for %s", async (_label, options, body, expected) => {
		const terminal = errors();
		const responses = "retries" in options ? [unavailable] : [notFound];

		const { exit } = await run(
			{ ...options, future: ON, onError: terminal.hook },
			responses,
			body === undefined ? {} : { body },
		);

		const failure = failureOf(exit);
		expect(failure).toMatchObject(expected);
		expect(terminal.seen).toHaveLength(1);
		expect(terminal.seen[0]).toBe(failure);
		expect(died(exit)).toBe(false);
	});

	it("does not fire for a call that recovers", async () => {
		const terminal = errors();

		const { exit } = await run({ retries: 1, retryDelay: 10, future: ON, onError: terminal.hook }, [
			unavailable,
			noContent,
		]);

		expect(exit !== undefined && Exit.isSuccess(exit)).toBe(true);
		expect(terminal.seen).toEqual([]);
	});

	it("fires after the last onAttemptError, once the retries are spent", async () => {
		const log: string[] = [];

		await run(
			{
				retries: 1,
				retryDelay: 10,
				future: ON,
				onAttemptError: (_error, { attempt }: AttemptErrorContext) => {
					log.push(`onAttemptError ${attempt}`);
				},
				onRetry: ({ nextAttempt }: RetryEvent) => {
					log.push(`onRetry ${nextAttempt}`);
				},
				onError: () => {
					log.push("onError");
				},
			},
			[unavailable],
			{ log },
		);

		expect(log).toEqual([
			"send 1 @0",
			"onAttemptError 1",
			"onRetry 2",
			"send 2 @10",
			"onAttemptError 2",
			"onError",
		]);
	});
});

//#endregion

//#region The hook rules

describe("onError under future.terminalOnError: the hook rules", () => {
	it.each(FAILURES)(
		"keeps the call's own failure when onError %s, and marks the span by name only",
		async (_label, failing) => {
			const { ended, layer: tracer } = recordingTracer();

			const { exit } = await run({ future: ON, onError: failing }, [notFound], { tracer });

			expect(failureOf(exit)).toMatchObject({ kind: "status", status: 404 });
			expect(died(exit)).toBe(false);
			const span = packageSpan(ended);
			expect(hookMarks(span)).toEqual({ attribute: "onError", events: ["onError"] });
			expect(exported(span)).not.toContain("SECRET-HOOK-MESSAGE");
		},
	);

	it("keeps the call's own failure when onError's promise rejects", async () => {
		const { ended, layer: tracer } = recordingTracer();

		const { exit } = await runLive(
			{ future: ON, onError: () => Promise.reject(new Error("SECRET-HOOK-MESSAGE")) },
			[notFound],
			[],
			tracer,
		);

		expect(failureOf(exit)).toMatchObject({ kind: "status", status: 404 });
		expect(hookMarks(packageSpan(ended))).toEqual({ attribute: "onError", events: ["onError"] });
	});

	it("still lets a throw from onError end the call as a defect without the flag", async () => {
		const { exit } = await run(
			{
				onError: () => {
					throw new Error("onError failed");
				},
			},
			[notFound],
		);

		expect(died(exit)).toBe(true);
	});

	it("runs an Effect onError returns, inside the call", async () => {
		const log: string[] = [];

		const { exit, endedAt } = await run(
			{
				future: ON,
				onError: () =>
					Effect.sleep(Duration.seconds(1)).pipe(
						Effect.andThen(Clock.currentTimeMillis),
						Effect.flatMap((now) => Effect.sync(() => log.push(`onError done @${now}`))),
					),
			},
			[notFound],
			{ log },
		);

		expect(failureOf(exit)).toMatchObject({ kind: "status", status: 404 });
		expect(log).toEqual(["send 1 @0", "onError done @1000"]);
		expect(endedAt).toBe(1_000);
	});

	it("waits for a promise onError returns", async () => {
		const log: string[] = [];
		let reach = (): void => {};
		let release = (): void => {};
		const reached = new Promise<void>((resolve) => {
			reach = resolve;
		});
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let ended = false;

		const call = runLive(
			{
				future: ON,
				onError: async () => {
					reach();
					await gate;
					log.push("onError settled");
				},
			},
			[notFound],
			log,
		).then(() => {
			ended = true;
		});
		await reached;
		// A few turns of the event loop (no time passes): a call that did not wait
		// for the promise would have ended by now.
		for (let turn = 0; turn < 5; turn += 1) {
			await new Promise<void>((resolve) => setImmediate(resolve));
		}
		expect(ended).toBe(false);
		release();
		await call;

		expect(log.map((entry) => entry.replace(/ @\d+$/, ""))).toEqual([
			"send 1",
			"onError settled",
			"call ended",
		]);
	});

	it("waits without a bound when the call has neither a deadline nor a signal", async () => {
		const { exit, endedAt } = await run(
			{ future: ON, onError: () => Effect.sleep(Duration.hours(1)) },
			[notFound],
		);

		expect(failureOf(exit)).toMatchObject({ kind: "status", status: 404 });
		expect(endedAt).toBe(3_600_000);
	});
});

//#endregion

//#region Deadline and signal

describe("onError under future.terminalOnError: the deadline and the signal", () => {
	it("stops waiting at the deadline, and still fails with the call's own error", async () => {
		const log: string[] = [];

		const { exit, endedAt } = await run(
			{
				deadline: 1_000,
				future: ON,
				onError: () => slowHook("onError", log),
			},
			[notFound],
			{ log },
		);

		expect(failureOf(exit)).toMatchObject({ kind: "status", status: 404 });
		expect(endedAt).toBe(1_000);
		expect(log).toEqual(["send 1 @0", "onError started", "onError interrupted"]);
	});

	it("gives onError what is left of the deadline when the next wait would pass it", async () => {
		const log: string[] = [];

		// The deadline error comes at once, from the retry decision; the deadline
		// itself passes at 500.
		const { exit, endedAt } = await run(
			{
				retries: 3,
				retryDelay: 1_000,
				deadline: 500,
				future: ON,
				onError: () =>
					Effect.sync(() => log.push("onError called")).pipe(Effect.andThen(Effect.never)),
			},
			[unavailable],
			{ log },
		);

		expect(failureOf(exit)).toMatchObject({ kind: "deadline", attempt: 1 });
		expect(endedAt).toBe(500);
		expect(log).toEqual(["send 1 @0", "onError called"]);
	});

	it("does not wait once the deadline has passed, though onError still runs", async () => {
		const log: string[] = [];

		const { exit, endedAt } = await run(
			{
				timeout: 10_000,
				deadline: 500,
				future: ON,
				onError: () =>
					Effect.sync(() => log.push("onError called")).pipe(Effect.andThen(Effect.never)),
			},
			[],
			{ log, client: silent },
		);

		expect(failureOf(exit)).toMatchObject({ kind: "deadline", attempt: 1 });
		expect(endedAt).toBe(500);
		expect(log).toEqual(["onError called"]);
	});

	it("stops waiting when the signal fires, and still fails with the call's own error", async () => {
		const controller = new AbortController();
		const log: string[] = [];

		const { exit } = await run(
			{
				signal: controller.signal,
				future: ON,
				onError: () => slowHook("onError", log, () => controller.abort("stop")),
			},
			[notFound],
			{ log },
		);

		expect(failureOf(exit)).toMatchObject({ kind: "status", status: 404 });
		expect(log).toEqual(["send 1 @0", "onError started", "onError interrupted"]);
	});

	it("does not wait once the signal has ended the call, though onError still runs", async () => {
		const log: string[] = [];

		const { exit } = await run(
			{
				signal: AbortSignal.abort("stop"),
				future: ON,
				onError: () =>
					Effect.sync(() => log.push("onError called")).pipe(Effect.andThen(Effect.never)),
			},
			[noContent],
			{ log },
		);

		expect(failureOf(exit)).toMatchObject({ kind: "aborted", abortReason: "stop" });
		expect(log).toEqual(["onError called"]);
	});
});

describe("hooks the call stops waiting for", () => {
	it.each([
		["onAttemptError", "without the flag", {}],
		["onAttemptError", "under the flag", { future: ON }],
		["onRetry", "without the flag", {}],
		["onRetry", "under the flag", { future: ON }],
	] as const)("interrupts %s that aborts the call itself (%s)", async (hook, _label, flags) => {
		const controller = new AbortController();
		const log: string[] = [];
		const observe = () => slowHook(hook, log, () => controller.abort("stop"));

		const { exit } = await run(
			{
				retries: 1,
				retryDelay: 10,
				signal: controller.signal,
				...flags,
				...(hook === "onAttemptError" ? { onAttemptError: observe } : { onRetry: observe }),
			},
			[unavailable, noContent],
			{ log },
		);

		expect(failureOf(exit)).toMatchObject({ kind: "aborted", abortReason: "stop" });
		expect(log).toEqual(["send 1 @0", `${hook} started`, `${hook} interrupted`]);
	});

	// The interrupt lands while the hook's synchronous part runs, before the
	// caller starts waiting for it: the hook must still be interrupted.
	it.each([
		["with no bound", undefined],
		["with a bound", (wait: Effect.Effect<void>) => wait],
	] as const)(
		"interrupts a hook whose caller was interrupted as it started (%s)",
		async (_label, limitWait) => {
			const log: string[] = [];
			let caller: Fiber.Fiber<void> | undefined;

			await Effect.runPromise(
				Effect.gen(function* () {
					caller = yield* Effect.forkChild(
						runObserver(
							"onError",
							() => slowHook("onError", log, () => caller?.interruptUnsafe()),
							limitWait === undefined ? {} : { limitWait },
						),
					);
					yield* Fiber.await(caller);
					yield* TestClock.adjust(Duration.hours(1));
				}).pipe(Effect.provide(TestClock.layer())),
			);

			expect(log).toEqual(["onError started", "onError interrupted"]);
		},
	);

	it("interrupts a pending onError with the call", async () => {
		const log: string[] = [];

		const exit = await runActing(
			{ future: ON, onError: () => slowHook("onError", log) },
			scripted([notFound], log).layer,
			1_000,
			(fiber) => Fiber.interrupt(fiber),
		);

		expect(exit !== undefined && Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause)).toBe(
			true,
		);
		expect(log).toEqual(["send 1 @0", "onError started", "onError interrupted"]);
	});

	it("fires onError once, with the aborted error, when the signal fires during a backoff wait", async () => {
		const controller = new AbortController();
		const log: string[] = [];
		const seen: unknown[] = [];

		const exit = await runActing(
			{
				retries: 3,
				retryDelay: 1_000,
				signal: controller.signal,
				future: ON,
				onError: (error) => {
					seen.push(error);
				},
			},
			scripted([unavailable], log).layer,
			500,
			() => Effect.sync(() => controller.abort("stop")),
		);

		expect(failureOf(exit)).toMatchObject({ kind: "aborted", abortReason: "stop" });
		expect(seen).toEqual([failureOf(exit)]);
		expect(log).toEqual(["send 1 @0"]);
	});

	it("fires onError once, with the aborted error, when the signal fires during an attempt", async () => {
		const controller = new AbortController();
		const seen: unknown[] = [];

		const exit = await runActing(
			{
				timeout: 10_000,
				retries: 3,
				signal: controller.signal,
				future: ON,
				onError: (error) => {
					seen.push(error);
				},
			},
			silent,
			100,
			() => Effect.sync(() => controller.abort("stop")),
		);

		expect(failureOf(exit)).toMatchObject({ kind: "aborted", abortReason: "stop" });
		expect(seen).toEqual([failureOf(exit)]);
	});
});

//#endregion

//#region Calls that never send

describe("onError under future.terminalOnError: calls that never send", () => {
	it("waits for onError on a pre-flight rejection, which no deadline bounds yet", async () => {
		const { exit, endedAt } = await run(
			{ timeout: -1, deadline: 500, future: ON, onError: () => Effect.sleep(Duration.seconds(2)) },
			[noContent],
		);

		expect(failureOf(exit)).toMatchObject({ kind: "rejected", reason: "invalid-option" });
		expect(endedAt).toBe(2_000);
	});

	it.each(FAILURES)(
		"drops a pre-flight onError that %s, and records nothing on the caller's span",
		async (_label, failing) => {
			const { ended, layer: tracer } = recordingTracer();

			const { exit, requests } = await run(
				{ timeout: -1, future: ON, onError: failing },
				[noContent],
				{ tracer, wrap: (call) => Effect.withSpan(call, "caller") },
			);

			expect(failureOf(exit)).toMatchObject({ kind: "rejected", reason: "invalid-option" });
			expect(died(exit)).toBe(false);
			expect(requests).toBe(0);
			const caller = ended.find((span) => span.name === "caller");
			expect(caller).toBeDefined();
			expect(hookMarks(caller)).toEqual({ attribute: undefined, events: [] });
		},
	);

	it("marks the package span when onError fails for a body that cannot be encoded", async () => {
		const { ended, layer: tracer } = recordingTracer();

		const { exit } = await run(
			{
				future: ON,
				onError: () => {
					throw new Error("SECRET-HOOK-MESSAGE");
				},
			},
			[noContent],
			{ tracer, body: circular },
		);

		expect(failureOf(exit)).toMatchObject({ kind: "rejected", reason: "body-encoding" });
		expect(died(exit)).toBe(false);
		const span = packageSpan(ended, "POST");
		expect(hookMarks(span)).toEqual({ attribute: "onError", events: ["onError"] });
		expect(exported(span)).not.toContain("SECRET-HOOK-MESSAGE");
	});
});

//#endregion

//#region A throwing retryOn

describe("retryOn under future.terminalOnError", () => {
	it.each([
		["without the flag", {}],
		["under the flag", { future: ON }],
	] as const)("calls retryOn on the same receiver as before (%s)", async (_label, flags) => {
		const receivers: unknown[] = [];

		const { exit } = await run(
			{
				retries: 1,
				...flags,
				retryOn: function (this: unknown) {
					receivers.push(this);
					return true;
				},
			},
			[unavailable, noContent],
		);

		expect(exit !== undefined && Exit.isSuccess(exit)).toBe(true);
		expect(receivers).toHaveLength(1);
		expect(receivers[0]).toMatchObject({ retries: 1 });
	});

	it("does not take a throw from the jitter sampler for retryOn's", async () => {
		const sampler: Random.Random = {
			nextDoubleUnsafe: () => {
				throw new Error("sampler failed");
			},
			nextIntUnsafe: () => 0,
		};

		const { exit } = await run(
			{ retries: 2, retryJitter: "full", future: ON, retryOn: () => true },
			[unavailable, noContent],
			{ wrap: (call) => Effect.provideService(call, Random.Random, sampler) },
		);

		expect(died(exit)).toBe(true);
		expect(exit !== undefined && Exit.isFailure(exit) && Cause.pretty(exit.cause)).toContain(
			"sampler failed",
		);
	});

	const throwing = (): never => {
		throw new Error("SECRET-RETRYON-MESSAGE");
	};

	it("stops the retries when it throws; the call fails with the attempt's own error", async () => {
		const { ended, layer: tracer } = recordingTracer();
		const attempts: AttemptErrorContext[] = [];
		const retries: RetryEvent[] = [];
		const terminal = errors();

		const { exit, requests } = await run(
			{
				retries: 2,
				retryDelay: 10,
				future: ON,
				retryOn: throwing,
				onAttemptError: (_error, context) => {
					attempts.push(context);
				},
				onRetry: (event) => {
					retries.push(event);
				},
				onError: terminal.hook,
			},
			[unavailable],
			{ tracer },
		);

		const failure = failureOf(exit);
		expect(failure).toMatchObject({ kind: "status", status: 503, attempt: 1 });
		expect(died(exit)).toBe(false);
		expect(requests).toBe(1);
		expect(attempts).toEqual([{ attempt: 1, retriesLeft: 2, willRetry: false }]);
		expect(retries).toEqual([]);
		expect(terminal.seen).toEqual([failure]);
		const span = packageSpan(ended);
		expect(hookMarks(span)).toEqual({ attribute: "retryOn", events: ["retryOn"] });
		expect(exported(span)).not.toContain("SECRET-RETRYON-MESSAGE");
	});

	it("records retryOn before a failing onAttemptError and onError, in order", async () => {
		const { ended, layer: tracer } = recordingTracer();

		const { exit } = await run(
			{
				retries: 2,
				future: ON,
				retryOn: throwing,
				onAttemptError: () => Effect.fail(new Error("SECRET-HOOK-MESSAGE")),
				onError: () => Effect.die(new Error("SECRET-HOOK-MESSAGE")),
			},
			[unavailable],
			{ tracer },
		);

		expect(failureOf(exit)).toMatchObject({ kind: "status", status: 503 });
		expect(hookMarks(packageSpan(ended))).toEqual({
			attribute: "onError",
			events: ["retryOn", "onAttemptError", "onError"],
		});
	});

	it("still ends the call as its defect without the flag, the very value it threw", async () => {
		const thrown = new Error("retryOn failed");
		const { exit } = await run(
			{
				retries: 2,
				retryOn: () => {
					throw thrown;
				},
			},
			[unavailable],
		);

		expect(died(exit)).toBe(true);
		const defects =
			exit !== undefined && Exit.isFailure(exit)
				? exit.cause.reasons.flatMap((reason) => (reason._tag === "Die" ? [reason.defect] : []))
				: [];
		expect(defects).toEqual([thrown]);
		expect(defects[0]).toBe(thrown);
	});
});

//#endregion

//#region Option validation

describe("future.terminalOnError: option validation", () => {
	it.each([
		["onError", "a function name", "string"],
		["onError", null, "null"],
		["retryOn", 5, "number"],
		["retryOn", {}, "object"],
	] as const)("refuses a %s of %s that is not a function", async (name, value, got) => {
		const terminal = errors();
		const options = {
			future: ON,
			...(name === "retryOn" ? { onError: terminal.hook } : {}),
			[name]: value,
		} as unknown as FetcherOptions<unknown>;

		const { exit, requests } = await run(options, [noContent]);

		const failure = failureOf(exit);
		expect(failure).toMatchObject({ kind: "rejected", reason: "invalid-option", attempt: 1 });
		expect(failure.message).toBe(`Invalid option "${name}": expected a function, got ${got}`);
		expect(requests).toBe(0);
		expect(died(exit)).toBe(false);
		if (name === "retryOn") expect(terminal.seen).toEqual([failure]);
	});

	it("accepts onError and retryOn set to undefined, as spread from optional config", async () => {
		const { exit } = await run({ future: ON, onError: undefined, retryOn: undefined }, [noContent]);

		expect(exit !== undefined && Exit.isSuccess(exit)).toBe(true);
	});

	it("leaves hooks that are not functions alone without the flag, as today", async () => {
		const options = { onError: "nope", retryOn: 5 } as unknown as FetcherOptions<unknown>;

		const { exit } = await run(options, [noContent]);

		expect(exit !== undefined && Exit.isSuccess(exit)).toBe(true);
	});

	it("reports an invalid future, not the hooks it would have governed", async () => {
		const terminal = errors();
		const options = {
			future: { terminalOnError: "yes" },
			retryOn: 5,
			onError: terminal.hook,
		} as unknown as FetcherOptions<unknown>;

		const { exit } = await run(options, [noContent]);

		const failure = failureOf(exit);
		expect(failure.message).toBe(
			'Invalid option "future": expected { strictRetry?: boolean; terminalOnError?: boolean; bodyFreeMessages?: boolean; strictBody?: boolean; boundedDefaults?: boolean; checkedRedirects?: boolean; strictUrls?: boolean }, got { terminalOnError: string }',
		);
		expect(terminal.seen).toEqual([failure]);
	});

	it.each([
		["yes", "string"],
		[1, "number"],
		[null, "null"],
		[[], "array"],
		[{}, "object"],
	] as const)("refuses terminalOnError: %j", async (value, got) => {
		const options = { future: { terminalOnError: value } } as unknown as FetcherOptions<unknown>;

		const { exit } = await run(options, [noContent]);

		expect(failureOf(exit).message).toBe(
			`Invalid option "future": expected { strictRetry?: boolean; terminalOnError?: boolean; bodyFreeMessages?: boolean; strictBody?: boolean; boundedDefaults?: boolean; checkedRedirects?: boolean; strictUrls?: boolean }, got { terminalOnError: ${got} }`,
		);
	});

	it("turns each flag on on its own", async () => {
		const told: boolean[] = [];

		const { exit, requests } = await run(
			{
				retries: 2,
				future: { strictRetry: true, terminalOnError: true },
				retryOn: ({ retryableByDefault }) => {
					told.push(retryableByDefault);
					throw new Error("retryOn failed");
				},
			},
			[unavailable],
			{ body: { id: 1 } },
		);

		// strictRetry: a POST without a key is not retried by default.
		expect(told).toEqual([false]);
		// terminalOnError: the throw is isolated.
		expect(failureOf(exit)).toMatchObject({ kind: "status", status: 503 });
		expect(died(exit)).toBe(false);
		expect(requests).toBe(1);
	});
});

//#endregion
