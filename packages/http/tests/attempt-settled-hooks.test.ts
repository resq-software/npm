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

// `onAttempt` fires before each attempt's send and `onSettled` once per call,
// after `onError`, with how the call ended. Both follow the 3.3 hook rules:
// what they return is waited for, and nothing they do changes the outcome.
// Every test that depends on time runs on a `TestClock`, with hooks that stay
// inside Effect, and acts at a fixed point of test time.

import { Clock, Duration, Effect, Exit, Fiber, Layer, Schema } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { TestClock } from "effect/testing";
import { describe, expect, it } from "vitest";
import {
	type AttemptEvent,
	asHttpClient,
	FetcherError,
	type FetcherOptions,
	FetcherValidationError,
	fetcher,
	get,
	head,
	makeFetcher,
	request,
	type SettledEvent,
} from "../src/index.js";
import { readOnce } from "../src/options.js";

//#region Helpers

const TARGET = "https://api.test/resource?token=SECRET-TOKEN";
const SAFE_TARGET = "https://api.test/resource?token=REDACTED";

type AnyEffect = Effect.Effect<unknown, unknown, HttpClient.HttpClient>;

/** A client that answers each send with the next of `responses` (the last one repeats). */
const scripted = (responses: ReadonlyArray<() => Response>, log: string[]) => {
	let sent = 0;
	return Layer.succeed(
		HttpClient.HttpClient,
		HttpClient.make((request) =>
			Effect.sync(() => {
				sent += 1;
				log.push(`send ${sent}`);
				const respond = responses[Math.min(sent, responses.length) - 1];
				return HttpClientResponse.fromWeb(request, respond?.() ?? new Response(null));
			}),
		),
	);
};

/** A client that answers its first send with `first` and never answers the next. */
const thenSilent = (first: () => Response, log: string[]) => {
	let sent = 0;
	return Layer.succeed(
		HttpClient.HttpClient,
		HttpClient.make((request) => {
			sent += 1;
			log.push(`send ${sent}`);
			return sent === 1
				? Effect.succeed(HttpClientResponse.fromWeb(request, first()))
				: Effect.never;
		}),
	);
};

/** A client that never answers. */
const silent = (log: string[]) =>
	Layer.succeed(
		HttpClient.HttpClient,
		HttpClient.make(() => {
			log.push("send");
			return Effect.never;
		}),
	);

const ok = (): Response =>
	new Response('{"id":1}', { status: 200, headers: { "content-type": "application/json" } });
const unavailable = (): Response => new Response(null, { status: 503 });
const notFound = (): Response => new Response(null, { status: 404 });

/** Runs a call on the real clock, for tests that do not depend on time. */
/** A client whose every send dies with `defect`. */
const dying = (defect: unknown) =>
	Layer.succeed(
		HttpClient.HttpClient,
		HttpClient.make(() => Effect.die(defect)),
	);

const run = (effect: AnyEffect, layer: Layer.Layer<HttpClient.HttpClient>) =>
	Effect.runPromise(Effect.exit(effect.pipe(Effect.provide(layer))));

interface Timed {
	/** How the call ended, or `undefined` if it was still running after a day. */
	readonly exit: Exit.Exit<unknown, unknown> | undefined;
	/** The test time the call took, or `undefined` if it had not ended. */
	readonly elapsed: number | undefined;
}

/**
 * Runs a call on a `TestClock`. With `act`, waits `act.at` milliseconds of test
 * time, then does `act.run` with the call's fiber; then lets a day pass. A call
 * still running by then has no exit and is interrupted in the background, so a
 * stuck call cannot hang the test.
 */
const runTimed = (
	effect: AnyEffect,
	layer: Layer.Layer<HttpClient.HttpClient>,
	act?: {
		readonly at: number;
		readonly run: (fiber: Fiber.Fiber<unknown, unknown>) => Effect.Effect<void>;
	},
): Promise<Timed> => {
	let elapsed: number | undefined;
	const timed = Effect.flatMap(Clock.currentTimeMillis, (startedAt) =>
		effect.pipe(
			Effect.ensuring(
				Effect.flatMap(Clock.currentTimeMillis, (now) =>
					Effect.sync(() => {
						elapsed = now - startedAt;
					}),
				),
			),
		),
	);
	return Effect.runPromise(
		Effect.gen(function* () {
			const fiber = yield* Effect.forkChild(timed);
			if (act !== undefined) {
				yield* TestClock.adjust(Duration.millis(act.at));
				yield* act.run(fiber);
			}
			yield* TestClock.adjust(Duration.hours(24));
			const exit = fiber.pollUnsafe();
			if (exit === undefined) yield* Effect.forkDetach(Fiber.interrupt(fiber));
			return { exit, elapsed };
		}).pipe(Effect.provide(Layer.merge(layer, TestClock.layer()))),
	);
};

/** Fires `controller`'s signal. */
const abortWith = (controller: AbortController) => () =>
	Effect.sync(() => {
		controller.abort();
	});

/** An Effect hook that logs as it starts, waits `ms` of test time, then logs again. */
const slowHook = (name: string, log: string[], ms: number) => () =>
	Effect.sync(() => log.push(`${name} started`)).pipe(
		Effect.andThen(Effect.sleep(Duration.millis(ms))),
		Effect.andThen(Effect.sync(() => log.push(`${name} finished`))),
		Effect.onInterrupt(() => Effect.sync(() => log.push(`${name} interrupted`))),
	);

/** Hooks that log, in order, each time they run. */
const logging = (log: string[], settled: SettledEvent[], attempts: AttemptEvent[] = []) => ({
	onAttempt: (event: AttemptEvent) => {
		attempts.push(event);
		log.push(`attempt ${event.attempt}`);
	},
	onAttemptError: (_error: unknown, context: { readonly attempt: number }) => {
		log.push(`attemptError ${context.attempt}`);
	},
	onRetry: (event: { readonly nextAttempt: number }) => {
		log.push(`retry ${event.nextAttempt}`);
	},
	onSettled: (event: SettledEvent) => {
		settled.push(event);
		log.push(`settled ${event.outcome}`);
	},
});

/** An `onSettled` that keeps each event. */
const keeping = (settled: SettledEvent[]) => (event: SettledEvent) => {
	settled.push(event);
};

/** The typed failure of `exit`; throws when it succeeded, died or is missing. */
const failureOf = (exit: Exit.Exit<unknown, unknown> | undefined): unknown => {
	if (exit === undefined || !Exit.isFailure(exit)) throw new Error("expected the call to fail");
	const reason = exit.cause.reasons.find((candidate) => candidate._tag === "Fail");
	if (reason?._tag !== "Fail") throw new Error(`expected a typed failure, not ${exit.cause}`);
	return reason.error;
};

/** Whether `exit` is an interruption and nothing else. */
const isInterruption = (exit: Exit.Exit<unknown, unknown> | undefined): boolean =>
	exit !== undefined &&
	Exit.isFailure(exit) &&
	exit.cause.reasons.length > 0 &&
	exit.cause.reasons.every((reason) => reason._tag === "Interrupt");

/** An options object whose `key` throws when it is read. */
const throwingOn = (key: string, rest: Record<string, unknown> = {}) =>
	Object.defineProperty({ ...rest }, key, {
		enumerable: true,
		get: () => {
			throw new Error("unreadable");
		},
	});

//#endregion

describe("onAttempt", () => {
	it("fires before each send, in the fixed order, with the attempt, method and redacted URL", async () => {
		const log: string[] = [];
		const settled: SettledEvent[] = [];
		const attempts: AttemptEvent[] = [];
		const exit = await run(
			fetcher(TARGET, "PUT", {
				retries: 2,
				retryDelay: 0,
				onError: () => log.push("error"),
				...logging(log, settled, attempts),
			}),
			scripted([unavailable, unavailable, ok], log),
		);
		expect(Exit.isSuccess(exit)).toBe(true);
		expect(log).toEqual([
			"attempt 1",
			"send 1",
			"attemptError 1",
			"retry 2",
			"attempt 2",
			"send 2",
			"attemptError 2",
			"retry 3",
			"attempt 3",
			"send 3",
			"settled success",
		]);
		expect(attempts).toEqual(
			[1, 2, 3].map((attempt) => ({ attempt, method: "PUT", url: SAFE_TARGET })),
		);
	});

	it("fires once per attempt, not per redirect hop", async () => {
		const log: string[] = [];
		const attempts: AttemptEvent[] = [];
		const moved = () => new Response(null, { status: 302, headers: { location: "/next" } });
		const exit = await run(
			get(TARGET, { ...logging(log, [], attempts) }),
			scripted([moved, ok], log),
		);
		expect(Exit.isSuccess(exit)).toBe(true);
		expect(log.filter((line) => line.startsWith("send"))).toHaveLength(2);
		expect(attempts).toEqual([{ attempt: 1, method: "GET", url: SAFE_TARGET }]);
	});

	it("does not fire for a call rejected before its first attempt", async () => {
		const log: string[] = [];
		const exit = await run(
			get(TARGET, { blockedHosts: ["api.test"], ...logging(log, []) }),
			scripted([ok], log),
		);
		expect(failureOf(exit)).toBeInstanceOf(FetcherError);
		expect(log).toEqual(["settled failure"]);
	});

	it("is waited for before the send, counting against the deadline, not the timeout", async () => {
		const log: string[] = [];
		const withinTimeout = await runTimed(
			get(TARGET, { timeout: 20, onAttempt: slowHook("attempt", log, 40) }),
			scripted([ok], log),
		);
		expect(withinTimeout.exit !== undefined && Exit.isSuccess(withinTimeout.exit)).toBe(true);
		expect(withinTimeout.elapsed).toBe(40);
		expect(log).toEqual(["attempt started", "attempt finished", "send 1"]);

		const sent: string[] = [];
		const pastDeadline = await runTimed(
			get(TARGET, { deadline: 15, onAttempt: slowHook("attempt", [], 40) }),
			scripted([ok], sent),
		);
		expect((failureOf(pastDeadline.exit) as FetcherError).kind).toBe("deadline");
		expect(pastDeadline.elapsed).toBe(15);
		expect(sent).toEqual([]);
	});

	it("sends nothing when it fires the signal itself", async () => {
		const log: string[] = [];
		const controller = new AbortController();
		const exit = await run(
			get(TARGET, {
				signal: controller.signal,
				onAttempt: () => {
					controller.abort();
				},
			}),
			scripted([ok], log),
		);
		expect((failureOf(exit) as FetcherError).kind).toBe("aborted");
		expect(log).toEqual([]);
	});

	it("is cut off by the signal, which fails the call as aborted before any send", async () => {
		const log: string[] = [];
		const controller = new AbortController();
		const timed = await runTimed(
			get(TARGET, { signal: controller.signal, onAttempt: slowHook("attempt", log, 1_000) }),
			scripted([ok], log),
			{ at: 10, run: abortWith(controller) },
		);
		expect((failureOf(timed.exit) as FetcherError).kind).toBe("aborted");
		expect(timed.elapsed).toBe(10);
		expect(log).toEqual(["attempt started", "attempt interrupted"]);
	});

	it("a hook that throws, rejects or fails leaves the call as it was", async () => {
		const throwing: ReadonlyArray<FetcherOptions["onAttempt"]> = [
			() => {
				throw new Error("hook");
			},
			() => Promise.reject(new Error("hook")),
			() => Effect.fail("hook"),
			() => Effect.die("hook"),
		];
		for (const onAttempt of throwing) {
			const log: string[] = [];
			const exit = await run(get(TARGET, { onAttempt }), scripted([ok], log));
			expect(Exit.isSuccess(exit)).toBe(true);
			expect(log).toEqual(["send 1"]);
		}
	});
});

describe("onSettled", () => {
	it("reports a success once, with the attempts, the status and a duration", async () => {
		const settled: SettledEvent[] = [];
		const exit = await run(
			get(TARGET, { retries: 1, retryDelay: 0, onSettled: keeping(settled) }),
			scripted([unavailable, ok], []),
		);
		expect(Exit.isSuccess(exit)).toBe(true);
		expect(settled).toHaveLength(1);
		const [event] = settled;
		expect(event).toMatchObject({ outcome: "success", attempts: 2, status: 200 });
		expect(event?.durationMs).toBeGreaterThanOrEqual(0);
		expect(event !== undefined && "error" in event).toBe(false);
	});

	it("measures the duration from the start of the call", async () => {
		const settled: SettledEvent[] = [];
		await runTimed(
			get(TARGET, { onAttempt: slowHook("attempt", [], 30), onSettled: keeping(settled) }),
			scripted([ok], []),
		);
		expect(settled.map((event) => event.durationMs)).toEqual([30]);
	});

	it("reports a failure after onError, with its error and status", async () => {
		const log: string[] = [];
		const settled: SettledEvent[] = [];
		const exit = await run(
			get(TARGET, {
				onError: () => {
					log.push("error");
				},
				onSettled: (event) => {
					settled.push(event);
					log.push("settled");
				},
			}),
			scripted([notFound], log),
		);
		const error = failureOf(exit);
		expect(log).toEqual(["send 1", "error", "settled"]);
		expect(settled).toEqual([
			{ outcome: "failure", attempts: 1, durationMs: settled[0]?.durationMs, status: 404, error },
		]);
	});

	it("reports a pre-flight rejection as a failure of attempt 1, with no status", async () => {
		const settled: SettledEvent[] = [];
		const exit = await run(
			get(TARGET, { blockedHosts: ["api.test"], onSettled: keeping(settled) }),
			scripted([ok], []),
		);
		const error = failureOf(exit) as FetcherError;
		expect(error.kind).toBe("rejected");
		expect(settled).toEqual([
			{ outcome: "failure", attempts: 1, durationMs: settled[0]?.durationMs, error },
		]);
	});

	it("reports a rejection for another invalid option", async () => {
		const settled: SettledEvent[] = [];
		const exit = await run(
			get(TARGET, { retries: -1, onSettled: keeping(settled) }),
			scripted([ok], []),
		);
		expect((failureOf(exit) as FetcherError).reason).toBe("invalid-option");
		expect(settled.map((event) => event.outcome)).toEqual(["failure"]);
	});

	it("reports a validation failure with its error and no status", async () => {
		const settled: SettledEvent[] = [];
		const exit = await run(
			get(TARGET, {
				schema: Schema.Struct({ id: Schema.String }),
				onSettled: keeping(settled),
			}),
			scripted([ok], []),
		);
		const error = failureOf(exit);
		expect(error).toBeInstanceOf(FetcherValidationError);
		expect(settled).toEqual([
			{ outcome: "failure", attempts: 1, durationMs: settled[0]?.durationMs, error },
		]);
	});

	it("counts this call's attempts, not those of a nested call whose error a client passes on", async () => {
		const settled: SettledEvent[] = [];
		const transport = HttpClient.make((request) =>
			Effect.sync(() => HttpClientResponse.fromWeb(request, unavailable())),
		);
		// The nested call fails on its third attempt; the client hands its error on
		// unchanged, and the outer call, with no retries, makes one attempt.
		const nesting = HttpClient.transform(transport, (send) =>
			Effect.flatMap(
				get("https://token.test/x", { retries: 2, retryDelay: 0 }).pipe(
					Effect.provideService(HttpClient.HttpClient, transport),
				),
				() => send,
			),
		);
		const exit = await run(
			get(TARGET, { retries: 0, onSettled: keeping(settled) }),
			Layer.succeed(HttpClient.HttpClient, asHttpClient(nesting)),
		);
		const error = failureOf(exit) as FetcherError;
		expect(error.attempt).toBe(3);
		expect(settled).toEqual([
			{ outcome: "failure", attempts: 1, durationMs: settled[0]?.durationMs, status: 503, error },
		]);
	});

	it("reports an aborted call as a failure", async () => {
		const settled: SettledEvent[] = [];
		const controller = new AbortController();
		const timed = await runTimed(
			get(TARGET, { signal: controller.signal, onSettled: keeping(settled) }),
			silent([]),
			{ at: 10, run: abortWith(controller) },
		);
		expect((failureOf(timed.exit) as FetcherError).kind).toBe("aborted");
		expect(settled.map((event) => [event.outcome, event.attempts])).toEqual([["failure", 1]]);
	});

	it("reports an interruption, starting the hook without waiting for it", async () => {
		const settled: SettledEvent[] = [];
		const log: string[] = [];
		const timed = await runTimed(
			get(TARGET, {
				onSettled: (event) => {
					settled.push(event);
					return slowHook("settled", log, 5_000)();
				},
			}),
			silent(log),
			{ at: 10, run: (fiber) => Fiber.interrupt(fiber) },
		);
		expect(isInterruption(timed.exit)).toBe(true);
		expect(timed.elapsed).toBe(10);
		// The hook ran on to its end on a fiber of its own; it was not interrupted.
		expect(log).toEqual(["send", "settled started", "settled finished"]);
		expect(settled.map((event) => [event.outcome, event.attempts, "error" in event])).toEqual([
			["interrupted", 1, false],
		]);
	});

	it("counts the attempt an interruption ended", async () => {
		const settled: SettledEvent[] = [];
		const log: string[] = [];
		const timed = await runTimed(
			get(TARGET, { retries: 1, retryDelay: 0, onSettled: keeping(settled) }),
			thenSilent(unavailable, log),
			{ at: 10, run: (fiber) => Fiber.interrupt(fiber) },
		);
		expect(isInterruption(timed.exit)).toBe(true);
		expect(log).toEqual(["send 1", "send 2"]);
		expect(settled.map((event) => [event.outcome, event.attempts])).toEqual([["interrupted", 2]]);
	});

	it("is waited for before the call resolves", async () => {
		const log: string[] = [];
		const timed = await runTimed(
			get(TARGET, { onSettled: slowHook("settled", log, 20) }).pipe(
				Effect.tap(() => Effect.sync(() => log.push("resolved"))),
			),
			scripted([ok], log),
		);
		expect(timed.exit !== undefined && Exit.isSuccess(timed.exit)).toBe(true);
		expect(timed.elapsed).toBe(20);
		expect(log).toEqual(["send 1", "settled started", "settled finished", "resolved"]);
	});

	it("stops waiting at the deadline or the signal, keeping the outcome it reported", async () => {
		const log: string[] = [];
		const byDeadline = await runTimed(
			get(TARGET, { deadline: 30, onSettled: slowHook("settled", log, 1_000) }),
			scripted([ok], []),
		);
		expect(byDeadline.exit !== undefined && Exit.isSuccess(byDeadline.exit)).toBe(true);
		expect(byDeadline.elapsed).toBe(30);
		expect(log).toEqual(["settled started", "settled interrupted"]);

		const controller = new AbortController();
		const bySignal = await runTimed(
			get(TARGET, { signal: controller.signal, onSettled: slowHook("settled", [], 1_000) }),
			scripted([notFound], []),
			{ at: 10, run: abortWith(controller) },
		);
		expect((failureOf(bySignal.exit) as FetcherError).status).toBe(404);
		expect(bySignal.elapsed).toBe(10);
	});

	it("bounds the wait after a rejection before the first attempt by the call's deadline", async () => {
		const settled: SettledEvent[] = [];
		const timed = await runTimed(
			get(TARGET, {
				blockedHosts: ["api.test"],
				deadline: 10,
				onSettled: (event) => {
					settled.push(event);
					return Effect.never;
				},
			}),
			scripted([ok], []),
		);
		const error = failureOf(timed.exit) as FetcherError;
		expect(error).toMatchObject({ kind: "rejected", reason: "host-blocked" });
		expect(timed.elapsed).toBe(10);
		expect(settled).toEqual([{ outcome: "failure", attempts: 1, durationMs: 0, error }]);
	});

	it("counts that deadline from when the call starts, not from time zero", async () => {
		const timed = await runTimed(
			Effect.andThen(
				Effect.sleep(Duration.millis(5)),
				get(TARGET, {
					blockedHosts: ["api.test"],
					deadline: 10,
					onSettled: () => Effect.never,
				}),
			),
			scripted([ok], []),
		);
		expect((failureOf(timed.exit) as FetcherError).reason).toBe("host-blocked");
		expect(timed.elapsed).toBe(15);
	});

	it("takes no bound from a deadline the call was refused for", async () => {
		const log: string[] = [];
		const timed = await runTimed(
			get(TARGET, { deadline: -1, onSettled: slowHook("settled", log, 5_000) }),
			scripted([ok], []),
		);
		expect((failureOf(timed.exit) as FetcherError).reason).toBe("invalid-option");
		expect(timed.elapsed).toBe(5_000);
		expect(log).toEqual(["settled started", "settled finished"]);
	});

	it("can be interrupted by the caller while the call waits for it; its event keeps the call's own outcome", async () => {
		const settled: SettledEvent[] = [];
		const log: string[] = [];
		const timed = await runTimed(
			get(TARGET, {
				onSettled: (event) => {
					settled.push(event);
					return slowHook("settled", log, 1_000)();
				},
			}),
			scripted([ok], []),
			{ at: 10, run: (fiber) => Fiber.interrupt(fiber) },
		);
		expect(isInterruption(timed.exit)).toBe(true);
		expect(timed.elapsed).toBe(10);
		expect(log).toEqual(["settled started", "settled interrupted"]);
		expect(settled.map((event) => event.outcome)).toEqual(["success"]);
	});

	it("a hook that throws, rejects, fails or interrupts itself leaves the outcome as it was", async () => {
		const throwing: ReadonlyArray<FetcherOptions["onSettled"]> = [
			() => {
				throw new Error("hook");
			},
			() => Promise.reject(new Error("hook")),
			() => Effect.fail("hook"),
			() => Effect.die("hook"),
			() => Effect.interrupt,
		];
		for (const onSettled of throwing) {
			const success = await run(get(TARGET, { onSettled }), scripted([ok], []));
			expect(Exit.isSuccess(success) && success.value).toEqual({ id: 1 });
			const failure = await run(get(TARGET, { onSettled }), scripted([notFound], []));
			expect((failureOf(failure) as FetcherError).status).toBe(404);
		}
	});

	it("reports a defect as a failure, without passing it on", async () => {
		const settled: SettledEvent[] = [];
		const exit = await run(
			get(TARGET, { onSettled: keeping(settled) }),
			dying(new Error("the client broke")),
		);
		expect(Exit.isFailure(exit) && exit.cause.reasons.some((reason) => reason._tag === "Die")).toBe(
			true,
		);
		expect(settled.map((event) => [event.outcome, "error" in event])).toEqual([["failure", false]]);
	});

	it("counts the attempt a defect ended", async () => {
		const settled: SettledEvent[] = [];
		let sent = 0;
		const layer = Layer.succeed(
			HttpClient.HttpClient,
			HttpClient.make((request) => {
				sent += 1;
				return sent === 1
					? Effect.succeed(HttpClientResponse.fromWeb(request, unavailable()))
					: Effect.die(new Error("the client broke"));
			}),
		);
		const exit = await run(
			get(TARGET, { retries: 1, retryDelay: 0, onSettled: keeping(settled) }),
			layer,
		);
		expect(Exit.isFailure(exit) && exit.cause.reasons.some((reason) => reason._tag === "Die")).toBe(
			true,
		);
		expect(settled.map((event) => [event.outcome, event.attempts])).toEqual([["failure", 2]]);
	});

	it("reports a HEAD call's status", async () => {
		const settled: SettledEvent[] = [];
		await run(head(TARGET, { onSettled: keeping(settled) }), scripted([ok], []));
		expect(settled.map((event) => [event.outcome, event.status])).toEqual([["success", 200]]);
	});
});

describe("hook options", () => {
	it.each(["onAttempt", "onSettled"])("refuses a %s that is not a function", async (name) => {
		const log: string[] = [];
		const exit = await run(
			(get as (url: string, options: unknown) => AnyEffect)(TARGET, { [name]: 5 }),
			scripted([ok], log),
		);
		const error = failureOf(exit) as FetcherError;
		expect(error.reason).toBe("invalid-option");
		expect(error.message).toBe(`Invalid option "${name}": expected a function, got number`);
		expect(log).toEqual([]);
		expect(() => makeFetcher({ [name]: 5 } as never)).toThrow(
			new TypeError(`makeFetcher: Invalid option "${name}": expected a function, got number`),
		);
	});

	it("a client composes both hooks: the default's first, then the call's, once each", async () => {
		const log: string[] = [];
		const api = makeFetcher({
			onAttempt: (event) => {
				log.push(`default attempt ${event.attempt}`);
			},
			onSettled: (event) => {
				log.push(`default ${event.outcome}`);
			},
		});
		await run(
			api.get(TARGET, {
				onAttempt: (event) => {
					log.push(`call attempt ${event.attempt}`);
				},
				onSettled: (event) => {
					log.push(`call ${event.outcome}`);
				},
			}),
			scripted([ok], log),
		);
		expect(log).toEqual([
			"default attempt 1",
			"call attempt 1",
			"send 1",
			"default success",
			"call success",
		]);

		const shared = (event: SettledEvent) => {
			log.push(`shared ${event.outcome}`);
		};
		log.length = 0;
		await run(
			makeFetcher({ onSettled: shared }).get(TARGET, { onSettled: shared }),
			scripted([ok], []),
		);
		expect(log).toEqual(["shared success"]);
	});

	it("a client's onSettled reports request()'s own refusals", async () => {
		const settled: SettledEvent[] = [];
		const api = makeFetcher({ onSettled: keeping(settled) });
		const refused = await run((api.request as (init: unknown) => AnyEffect)(5), scripted([ok], []));
		expect((failureOf(refused) as FetcherError).reason).toBe("invalid-option");
		expect(settled.map((event) => event.outcome)).toEqual(["failure"]);
	});

	it("a client's onSettled reports a call refused for its own onSettled", async () => {
		const settled: SettledEvent[] = [];
		const api = makeFetcher({ onSettled: keeping(settled) });
		const exit = await run(
			(api.get as (url: string, options: unknown) => AnyEffect)(TARGET, { onSettled: 5 }),
			scripted([ok], []),
		);
		const error = failureOf(exit) as FetcherError;
		expect(error.reason).toBe("invalid-option");
		expect(settled).toEqual([
			{ outcome: "failure", attempts: 1, durationMs: settled[0]?.durationMs, error },
		]);
	});

	it("an onSettled getter that throws falls back to the client's, and is skipped without one", async () => {
		const settled: SettledEvent[] = [];
		const api = makeFetcher({ onSettled: keeping(settled) });
		const viaClient = await run(
			(api.get as (url: string, options: unknown) => AnyEffect)(TARGET, throwingOn("onSettled")),
			scripted([ok], []),
		);
		const alone = await run(
			(request as (init: unknown) => AnyEffect)(throwingOn("onSettled", { url: TARGET })),
			scripted([ok], []),
		);
		// Pre-flight reads every option once its checks pass, and a getter that
		// throws there propagates, as it does for any option (see `readOnce`).
		expect(Exit.isFailure(viaClient)).toBe(true);
		expect(Exit.isFailure(alone)).toBe(true);
		expect(settled.map((event) => [event.outcome, "error" in event])).toEqual([["failure", false]]);
	});

	it("calls an onSettled getter that throws only once, whatever it would return next", async () => {
		const settled: SettledEvent[] = [];
		const secondRead: SettledEvent[] = [];
		let reads = 0;
		const options = {
			get onSettled() {
				reads += 1;
				if (reads === 1) throw new Error("unreadable");
				return keeping(secondRead);
			},
		};
		const api = makeFetcher({ onSettled: keeping(settled) });
		await run(
			(api.get as (url: string, options: unknown) => AnyEffect)(TARGET, options),
			scripted([ok], []),
		);
		expect(reads).toBe(1);
		expect(secondRead).toEqual([]);
		expect(settled.map((event) => event.outcome)).toEqual(["failure"]);
	});
});

describe("readOnce", () => {
	it("throws a getter's error again on a later read, without calling the getter", () => {
		const thrown = new Error("unreadable");
		let reads = 0;
		const { options } = readOnce({
			get timeout(): number {
				reads += 1;
				if (reads === 1) throw thrown;
				return 5;
			},
		});
		expect(() => options.timeout).toThrow(thrown);
		expect(() => options.timeout).toThrow(thrown);
		expect(reads).toBe(1);
	});
});
