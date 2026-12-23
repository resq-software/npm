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

import { Effect, Exit, Fiber, Layer, Schema } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { describe, expect, it } from "vitest";
import {
	type AttemptEvent,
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

const run = (effect: AnyEffect, layer: Layer.Layer<HttpClient.HttpClient>) =>
	Effect.runPromise(Effect.exit(effect.pipe(Effect.provide(layer))));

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

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The typed failure of `exit`; throws when it succeeded or died. */
const failureOf = (exit: Exit.Exit<unknown, unknown>): unknown => {
	if (!Exit.isFailure(exit)) throw new Error("expected the call to fail");
	const reason = exit.cause.reasons.find((candidate) => candidate._tag === "Fail");
	if (reason?._tag !== "Fail") throw new Error(`expected a typed failure, not ${exit.cause}`);
	return reason.error;
};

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
			get(TARGET, { future: { checkedRedirects: true }, ...logging(log, [], attempts) }),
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
		const slow = () =>
			sleep(40).then(() => {
				log.push("hook done");
			});
		const withinTimeout = await run(
			get(TARGET, { timeout: 20, onAttempt: slow }),
			scripted([ok], log),
		);
		expect(Exit.isSuccess(withinTimeout)).toBe(true);
		expect(log).toEqual(["hook done", "send 1"]);

		const pastDeadline = await run(
			get(TARGET, { deadline: 15, onAttempt: slow }),
			scripted([ok], []),
		);
		expect((failureOf(pastDeadline) as FetcherError).kind).toBe("deadline");
	});

	it("is cut off by the signal, which fails the call as aborted before any send", async () => {
		const log: string[] = [];
		const controller = new AbortController();
		const exit = await run(
			get(TARGET, {
				signal: controller.signal,
				onAttempt: () => {
					setTimeout(() => controller.abort(), 10);
					return new Promise<void>(() => {});
				},
			}),
			scripted([ok], log),
		);
		expect((failureOf(exit) as FetcherError).kind).toBe("aborted");
		expect(log).toEqual([]);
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
			get(TARGET, {
				retries: 1,
				retryDelay: 0,
				onSettled: (event) => {
					settled.push(event);
				},
			}),
			scripted([unavailable, ok], []),
		);
		expect(Exit.isSuccess(exit)).toBe(true);
		expect(settled).toHaveLength(1);
		const [event] = settled;
		expect(event).toMatchObject({ outcome: "success", attempts: 2, status: 200 });
		expect(event?.durationMs).toBeGreaterThanOrEqual(0);
		expect(event !== undefined && "error" in event).toBe(false);
	});

	it("reports a failure after onError, in both modes, with its error and status", async () => {
		for (const future of [undefined, { terminalOnError: true }]) {
			const log: string[] = [];
			const settled: SettledEvent[] = [];
			const exit = await run(
				get(TARGET, {
					future,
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
		}
	});

	it("reports a pre-flight rejection as a failure of attempt 1, with no status", async () => {
		const settled: SettledEvent[] = [];
		const exit = await run(
			get(TARGET, {
				blockedHosts: ["api.test"],
				onSettled: (event) => {
					settled.push(event);
				},
			}),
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
			get(TARGET, {
				retries: -1,
				onSettled: (event) => {
					settled.push(event);
				},
			}),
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
				onSettled: (event) => {
					settled.push(event);
				},
			}),
			scripted([ok], []),
		);
		const error = failureOf(exit);
		expect(error).toBeInstanceOf(FetcherValidationError);
		expect(settled).toEqual([
			{ outcome: "failure", attempts: 1, durationMs: settled[0]?.durationMs, error },
		]);
	});

	it("reports an aborted call as a failure", async () => {
		const settled: SettledEvent[] = [];
		const controller = new AbortController();
		const fiber = Effect.runFork(
			get(TARGET, {
				signal: controller.signal,
				onSettled: (event) => {
					settled.push(event);
				},
			}).pipe(Effect.provide(silent([])), Effect.exit),
		);
		await sleep(10);
		controller.abort();
		const exit = await Effect.runPromise(Fiber.join(fiber));
		expect((failureOf(exit) as FetcherError).kind).toBe("aborted");
		expect(settled.map((event) => [event.outcome, event.attempts])).toEqual([["failure", 1]]);
	});

	it("reports an interruption without waiting for the hook", async () => {
		const settled: SettledEvent[] = [];
		const log: string[] = [];
		const fiber = Effect.runFork(
			get(TARGET, {
				onSettled: (event) => {
					settled.push(event);
					// Never settles: the interrupted call must not wait for it.
					return new Promise<void>(() => {});
				},
			}).pipe(Effect.provide(silent(log))),
		);
		await sleep(10);
		const exit = await Effect.runPromise(
			Fiber.interrupt(fiber).pipe(Effect.andThen(Fiber.await(fiber))),
		);
		expect(
			Exit.isFailure(exit) && exit.cause.reasons.every((reason) => reason._tag === "Interrupt"),
		).toBe(true);
		expect(log).toEqual(["send"]);
		expect(settled.map((event) => [event.outcome, event.attempts, "error" in event])).toEqual([
			["interrupted", 1, false],
		]);
	});

	it("measures the duration from the start of the call", async () => {
		const settled: SettledEvent[] = [];
		await run(
			get(TARGET, {
				onAttempt: () => sleep(30),
				onSettled: (event) => {
					settled.push(event);
				},
			}),
			scripted([ok], []),
		);
		expect(settled[0]?.durationMs).toBeGreaterThanOrEqual(25);
	});

	it("can be interrupted by the caller while the call waits for it", async () => {
		const reached: string[] = [];
		const fiber = Effect.runFork(
			get(TARGET, {
				onSettled: () => {
					reached.push("settled");
					return new Promise<void>(() => {});
				},
			}).pipe(Effect.provide(scripted([ok], []))),
		);
		await sleep(20);
		expect(reached).toEqual(["settled"]);
		const exit = await Effect.runPromise(
			Fiber.interrupt(fiber).pipe(Effect.andThen(Fiber.await(fiber))),
		);
		expect(Exit.isFailure(exit)).toBe(true);
	});

	it("counts the attempt an interruption ended", async () => {
		const settled: SettledEvent[] = [];
		let sent = 0;
		const thenSilent = Layer.succeed(
			HttpClient.HttpClient,
			HttpClient.make((request) => {
				sent += 1;
				return sent === 1
					? Effect.succeed(HttpClientResponse.fromWeb(request, unavailable()))
					: Effect.never;
			}),
		);
		const fiber = Effect.runFork(
			get(TARGET, {
				retries: 1,
				retryDelay: 0,
				onSettled: (event) => {
					settled.push(event);
				},
			}).pipe(Effect.provide(thenSilent)),
		);
		await sleep(20);
		expect(sent).toBe(2);
		await Effect.runPromise(Fiber.interrupt(fiber));
		expect(settled.map((event) => [event.outcome, event.attempts])).toEqual([["interrupted", 2]]);
	});

	it("is waited for before the call resolves", async () => {
		const log: string[] = [];
		const exit = await run(
			get(TARGET, {
				onSettled: () =>
					sleep(20).then(() => {
						log.push("settled done");
					}),
			}).pipe(Effect.tap(() => Effect.sync(() => log.push("resolved")))),
			scripted([ok], log),
		);
		expect(Exit.isSuccess(exit)).toBe(true);
		expect(log).toEqual(["send 1", "settled done", "resolved"]);
	});

	it("stops waiting at the deadline or the signal, keeping the outcome it reported", async () => {
		const never = () => new Promise<void>(() => {});
		const byDeadline = await run(
			get(TARGET, { deadline: 30, onSettled: never }),
			scripted([ok], []),
		);
		expect(Exit.isSuccess(byDeadline)).toBe(true);

		const controller = new AbortController();
		const bySignal = await run(
			get(TARGET, {
				signal: controller.signal,
				onSettled: () => {
					setTimeout(() => controller.abort(), 10);
					return never();
				},
			}),
			scripted([notFound], []),
		);
		expect((failureOf(bySignal) as FetcherError).status).toBe(404);
	});

	it("a hook that throws, rejects or fails leaves the outcome as it was", async () => {
		const throwing: ReadonlyArray<FetcherOptions["onSettled"]> = [
			() => {
				throw new Error("hook");
			},
			() => Promise.reject(new Error("hook")),
			() => Effect.fail("hook"),
			() => Effect.die("hook"),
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
			get(TARGET, {
				onError: () => {
					throw new Error("legacy onError");
				},
				onSettled: (event) => {
					settled.push(event);
				},
			}),
			scripted([notFound], []),
		);
		expect(Exit.isFailure(exit) && exit.cause.reasons.some((reason) => reason._tag === "Die")).toBe(
			true,
		);
		expect(settled.map((event) => [event.outcome, "error" in event])).toEqual([["failure", false]]);
	});

	it("counts the attempt a defect ended", async () => {
		const settled: SettledEvent[] = [];
		await run(
			get(TARGET, {
				retries: 1,
				retryDelay: 0,
				onError: () => {
					throw new Error("legacy onError");
				},
				onSettled: (event) => {
					settled.push(event);
				},
			}),
			scripted([unavailable], []),
		);
		expect(settled.map((event) => [event.outcome, event.attempts])).toEqual([["failure", 2]]);
	});

	it("reports a HEAD call's status", async () => {
		const settled: SettledEvent[] = [];
		await run(
			head(TARGET, {
				onSettled: (event) => {
					settled.push(event);
				},
			}),
			scripted([ok], []),
		);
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
		const api = makeFetcher({
			onSettled: (event) => {
				settled.push(event);
			},
		});
		const refused = await run((api.request as (init: unknown) => AnyEffect)(5), scripted([ok], []));
		expect((failureOf(refused) as FetcherError).reason).toBe("invalid-option");
		expect(settled.map((event) => event.outcome)).toEqual(["failure"]);
	});

	it("a client's onSettled reports a call refused for its own onSettled", async () => {
		const settled: SettledEvent[] = [];
		const api = makeFetcher({
			onSettled: (event) => {
				settled.push(event);
			},
		});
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
		const api = makeFetcher({
			onSettled: (event) => {
				settled.push(event);
			},
		});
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
});
