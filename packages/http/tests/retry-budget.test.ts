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

// A retry budget is a token bucket that calls share: each retry takes a token,
// an empty bucket vetoes the retry, and a call the service answered properly
// earns `ratio` tokens back. Every test that depends on time runs on a
// `TestClock` and acts at a fixed point of test time.

import { Clock, Duration, Effect, Exit, Fiber, Layer, Schema, Tracer } from "effect";
import { HttpClient, HttpClientError, HttpClientResponse } from "effect/http";
import { TestClock } from "effect/testing";
import { describe, expect, it } from "vitest";
import {
	FetcherError,
	type FetcherOptions,
	FetcherValidationError,
	fetcher,
	get,
	makeFetcher,
	request,
	retryBudget,
} from "../src/index.js";

//#region Helpers

const TARGET = "https://api.test/resource";

type AnyEffect = Effect.Effect<unknown, unknown, HttpClient.HttpClient>;

/** A client that answers every send with `respond()`, counting the sends. */
const answering = (respond: () => Response) => {
	const state = { sent: 0 };
	const layer = Layer.succeed(
		HttpClient.HttpClient,
		HttpClient.make((request) =>
			Effect.sync(() => {
				state.sent += 1;
				return HttpClientResponse.fromWeb(request, respond());
			}),
		),
	);
	return { state, layer };
};

/** A client that answers the first send with `first()` and never answers again. */
const thenSilent = (first: () => Response) => {
	const state = { sent: 0 };
	const layer = Layer.succeed(
		HttpClient.HttpClient,
		HttpClient.make((request) => {
			state.sent += 1;
			return state.sent === 1
				? Effect.succeed(HttpClientResponse.fromWeb(request, first()))
				: Effect.never;
		}),
	);
	return { state, layer };
};

/** A client that never answers. */
const silent = Layer.succeed(
	HttpClient.HttpClient,
	HttpClient.make(() => Effect.never),
);

/** A client whose every send fails to connect. */
const refusing = Layer.succeed(
	HttpClient.HttpClient,
	HttpClient.make((request) =>
		Effect.fail(
			new HttpClientError.HttpClientError({
				reason: new HttpClientError.TransportError({ request, description: "Connection refused" }),
			}),
		),
	),
);

const status = (code: number) => (): Response => new Response(null, { status: code });
const ok = (): Response =>
	new Response('{"id":1}', { status: 200, headers: { "content-type": "application/json" } });

const run = (effect: AnyEffect, layer: Layer.Layer<HttpClient.HttpClient>) =>
	Effect.runPromise(Effect.exit(effect.pipe(Effect.provide(layer))));

/** Runs on a `TestClock`, acting at `act.at` ms of test time, for at most a day. */
const runTimed = (
	effect: AnyEffect,
	layer: Layer.Layer<HttpClient.HttpClient>,
	act?: {
		readonly at: number;
		readonly run: (fiber: Fiber.Fiber<unknown, unknown>) => Effect.Effect<void>;
	},
) => {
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

/** An Effect hook that waits `ms` of test time. */
const waiting = (ms: number) => () => Effect.sleep(Duration.millis(ms));

const failureOf = (exit: Exit.Exit<unknown, unknown> | undefined): unknown => {
	if (exit === undefined || !Exit.isFailure(exit)) return undefined;
	const reason = exit.cause.reasons[0];
	return reason !== undefined && reason._tag === "Fail" ? reason.error : undefined;
};

const interrupted = (exit: Exit.Exit<unknown, unknown> | undefined): boolean =>
	exit !== undefined && Exit.hasInterrupts(exit);

/** A tracer that keeps every ended span's attributes. */
const recordingTracer = () => {
	const ended: Array<ReadonlyMap<string, unknown>> = [];
	const tracer = Tracer.make({
		span(options) {
			const attributes = new Map<string, unknown>();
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
				end() {
					ended.push(attributes);
				},
				attribute(key, value) {
					attributes.set(key, value);
				},
				event() {},
				addLinks() {},
			};
			return span;
		},
	});
	return { ended, layer: Layer.succeed(Tracer.Tracer, tracer) };
};

/** `calls` calls at once, each with `options`, against `layer`. */
const concurrently = (
	calls: number,
	options: FetcherOptions,
	layer: Layer.Layer<HttpClient.HttpClient>,
) =>
	Effect.runPromise(
		Effect.all(
			Array.from({ length: calls }, () => Effect.exit(get(TARGET, options))),
			{ concurrency: "unbounded" },
		).pipe(Effect.provide(layer)),
	);

//#endregion

describe("retryBudget()", () => {
	it("starts with the defaults: ratio 0.1, 10 tokens, at most 100", () => {
		const budget = retryBudget();
		expect({ ...budget }).toEqual({ ratio: 0.1, initial: 10, max: 100, tokens: 10 });
		expect(Object.isFrozen(budget)).toBe(true);
	});

	it("takes its own values, zero included", () => {
		expect({ ...retryBudget({ ratio: 0.5, initial: 2, max: 4 }) }).toEqual({
			ratio: 0.5,
			initial: 2,
			max: 4,
			tokens: 2,
		});
		expect(retryBudget({ ratio: 0, initial: 0, max: 0 }).tokens).toBe(0);
	});

	it("refuses options that are not an object", () => {
		for (const [value, shown] of [
			[null, "null"],
			[[], "array"],
			[5, "5"],
			["x", "string"],
		] as const) {
			expect(() => retryBudget(value as never)).toThrow(
				new TypeError(`retryBudget: expected an options object, got ${shown}`),
			);
		}
	});

	it("refuses a field it does not know, naming it", () => {
		expect(() => retryBudget({ maximum: 5 } as never)).toThrow(
			new TypeError('retryBudget: unknown option "maximum": expected "ratio", "initial" or "max"'),
		);
		const long = "k".repeat(100);
		expect(() => retryBudget({ [long]: 1 } as never)).toThrow(
			`unknown option "${"k".repeat(64)}"...: expected`,
		);
	});

	it("refuses a field that is not a finite, non-negative number", () => {
		for (const [value, shown] of [
			[-1, "-1"],
			[Number.NaN, "NaN"],
			[Number.POSITIVE_INFINITY, "Infinity"],
			["1", "string"],
			[null, "null"],
		] as const) {
			for (const name of ["ratio", "initial", "max"] as const) {
				expect(() => retryBudget({ [name]: value } as never)).toThrow(
					new TypeError(
						`retryBudget: invalid option "${name}": expected a finite, non-negative number, got ${shown}`,
					),
				);
			}
		}
	});

	it("refuses options it cannot read, keeping the reason as the cause", () => {
		const { proxy, revoke } = Proxy.revocable({}, {});
		revoke();
		let refusal: unknown;
		try {
			retryBudget(proxy);
		} catch (error) {
			refusal = error;
		}
		expect(refusal).toBeInstanceOf(TypeError);
		expect(refusal).toMatchObject({
			message: "retryBudget: expected an options object, got one that cannot be read",
			cause: expect.any(TypeError),
		});

		const reason = new Error("no ratio today");
		const throwing = {
			get ratio(): number {
				throw reason;
			},
		};
		expect(() => retryBudget(throwing)).toThrow(
			new TypeError('retryBudget: invalid option "ratio": its value cannot be read'),
		);
		try {
			retryBudget(throwing);
		} catch (error) {
			expect((error as TypeError).cause).toBe(reason);
		}
	});

	it("refuses more initial tokens than its maximum", () => {
		expect(() => retryBudget({ initial: 11, max: 10 })).toThrow(
			new TypeError('retryBudget: invalid option "initial": expected at most "max" (10), got 11'),
		);
		expect(() => retryBudget({ max: 5 })).toThrow('expected at most "max" (5), got 10');
	});
});

describe("the retryBudget option", () => {
	it("limits retries across concurrent calls, as the plan measured", async () => {
		// 40 calls with 3 retries each against a service that always answers 503.
		const counts: number[] = [];
		for (const budget of [undefined, retryBudget({ initial: 5, max: 10 }), retryBudget()]) {
			const service = answering(status(503));
			const exits = await concurrently(
				40,
				{ retries: 3, retryDelay: 0, ...(budget === undefined ? {} : { retryBudget: budget }) },
				service.layer,
			);
			expect(exits.every(Exit.isFailure)).toBe(true);
			counts.push(service.state.sent);
			if (budget !== undefined) expect(budget.tokens).toBe(0);
		}
		expect(counts).toEqual([160, 45, 50]);
	});

	it("vetoes the retry when the budget is empty: willRetry false, the attempt's own error, the span marked", async () => {
		const budget = retryBudget({ initial: 1, max: 1 });
		const service = answering(status(503));
		const tracer = recordingTracer();
		const seen: Array<{ attempt: number; willRetry: boolean }> = [];
		const retries: number[] = [];
		const exit = await run(
			get(TARGET, {
				retries: 3,
				retryDelay: 0,
				retryBudget: budget,
				onAttemptError: (_error, { attempt, willRetry }) => {
					seen.push({ attempt, willRetry });
				},
				onRetry: ({ nextAttempt }) => {
					retries.push(nextAttempt);
				},
			}).pipe(Effect.provide(tracer.layer)),
			service.layer,
		);
		expect(service.state.sent).toBe(2);
		expect(seen).toEqual([
			{ attempt: 1, willRetry: true },
			{ attempt: 2, willRetry: false },
		]);
		expect(retries).toEqual([2]);
		const error = failureOf(exit);
		expect(error).toBeInstanceOf(FetcherError);
		expect(error).toMatchObject({ kind: "status", status: 503, attempt: 2 });
		const span = tracer.ended[tracer.ended.length - 1];
		expect(span?.get("resq.http.retry_budget_exhausted")).toBe(true);
	});

	it("does not mark the span when the budget never vetoed", async () => {
		const tracer = recordingTracer();
		await run(
			get(TARGET, { retries: 1, retryDelay: 0, retryBudget: retryBudget() }).pipe(
				Effect.provide(tracer.layer),
			),
			answering(status(503)).layer,
		);
		const span = tracer.ended[tracer.ended.length - 1];
		expect(span?.has("resq.http.retry_budget_exhausted")).toBe(false);
	});

	it("takes no token when the decision does not retry", async () => {
		const budget = retryBudget({ initial: 3, max: 3, ratio: 0 });
		await run(get(TARGET, { retries: 0, retryBudget: budget }), answering(status(503)).layer);
		await run(
			get(TARGET, { retries: 3, retryOn: () => false, retryBudget: budget }),
			answering(status(503)).layer,
		);
		// A `Retry-After` past `maxRetryAfter` stops before the budget is asked.
		const longRetryAfter = () =>
			new Response(null, { status: 503, headers: { "retry-after": "120" } });
		await run(
			get(TARGET, { retries: 3, maxRetryAfter: 1_000, retryBudget: budget }),
			answering(longRetryAfter).layer,
		);
		expect(budget.tokens).toBe(3);
	});

	it("takes no token when the next wait cannot fit in the deadline", async () => {
		const budget = retryBudget({ initial: 3, max: 3, ratio: 0 });
		const { exit } = await runTimed(
			get(TARGET, { retries: 3, retryDelay: 1_000, deadline: 500, retryBudget: budget }),
			answering(status(503)).layer,
		);
		expect(failureOf(exit)).toMatchObject({ kind: "deadline" });
		expect(budget.tokens).toBe(3);
	});

	it("cannot be overridden by retryOn", async () => {
		const service = answering(status(404));
		const budget = retryBudget({ initial: 0, max: 0 });
		const exit = await run(
			get(TARGET, { retries: 3, retryDelay: 0, retryOn: () => true, retryBudget: budget }),
			service.layer,
		);
		expect(service.state.sent).toBe(1);
		expect(failureOf(exit)).toMatchObject({ status: 404, attempt: 1 });
	});

	it("never adds a retry: retries still bound the call", async () => {
		const service = answering(status(503));
		const budget = retryBudget({ initial: 100, max: 100 });
		await run(get(TARGET, { retries: 2, retryDelay: 0, retryBudget: budget }), service.layer);
		expect(service.state.sent).toBe(3);
		expect(budget.tokens).toBe(98);
	});

	it("shares one budget between calls made at different times", async () => {
		const budget = retryBudget({ initial: 2, max: 2, ratio: 0 });
		const first = answering(status(503));
		await run(get(TARGET, { retries: 5, retryDelay: 0, retryBudget: budget }), first.layer);
		expect(first.state.sent).toBe(3);
		const second = answering(status(503));
		await run(get(TARGET, { retries: 5, retryDelay: 0, retryBudget: budget }), second.layer);
		expect(second.state.sent).toBe(1);
	});

	it("fails pre-flight for anything but a budget retryBudget() made", async () => {
		const service = answering(ok);
		for (const [value, shown] of [
			[{ ratio: 0.1, initial: 10, max: 100, tokens: 10 }, "object"],
			[{ ...retryBudget() }, "object"],
			[null, "null"],
			[5, "5"],
		] as const) {
			const exit = await run(get(TARGET, { retryBudget: value as never }), service.layer);
			const error = failureOf(exit);
			expect(error).toBeInstanceOf(FetcherError);
			expect(error).toMatchObject({
				kind: "rejected",
				reason: "invalid-option",
				message: `Invalid option "retryBudget": expected a budget made by retryBudget(), got ${shown}`,
			});
		}
		expect(service.state.sent).toBe(0);
	});

	it("is refused as a makeFetcher default unless retryBudget() made it", () => {
		expect(() => makeFetcher({ retryBudget: {} as never })).toThrow(
			new TypeError(
				'makeFetcher: Invalid option "retryBudget": expected a budget made by retryBudget(), got object',
			),
		);
	});

	it("refuses a revoked Proxy as a budget like any other value, onError included", async () => {
		const { proxy, revoke } = Proxy.revocable({}, {});
		revoke();
		const service = answering(ok);
		const reported: Array<unknown> = [];
		const exit = await run(
			get(TARGET, {
				retryBudget: proxy as never,
				onError: (error) => {
					reported.push(error);
				},
			}),
			service.layer,
		);
		const error = failureOf(exit);
		expect(error).toMatchObject({
			kind: "rejected",
			reason: "invalid-option",
			message: 'Invalid option "retryBudget": expected a budget made by retryBudget(), got object',
		});
		expect(reported).toEqual([error]);
		expect(service.state.sent).toBe(0);
		expect(() => makeFetcher({ retryBudget: proxy as never })).toThrow(
			'makeFetcher: Invalid option "retryBudget": expected a budget made by retryBudget(), got object',
		);
	});

	it("works as a makeFetcher default, and a call's own budget replaces it", async () => {
		const shared = retryBudget({ initial: 1, max: 1, ratio: 0 });
		const own = retryBudget({ initial: 2, max: 2, ratio: 0 });
		const api = makeFetcher({ retries: 5, retryDelay: 0, retryBudget: shared });
		const first = answering(status(503));
		await run(api.get(TARGET), first.layer);
		expect(first.state.sent).toBe(2);
		expect(shared.tokens).toBe(0);
		const second = answering(status(503));
		await run(api.get(TARGET, { retryBudget: own }), second.layer);
		expect(second.state.sent).toBe(3);
		expect(own.tokens).toBe(0);
	});

	it("applies to request() and fetcher() the same way", async () => {
		const budget = retryBudget({ initial: 1, max: 1, ratio: 0 });
		const viaRequest = answering(status(503));
		await run(
			request({ method: "GET", url: TARGET, retries: 3, retryDelay: 0, retryBudget: budget }),
			viaRequest.layer,
		);
		expect(viaRequest.state.sent).toBe(2);
		const viaFetcher = answering(status(503));
		await run(
			fetcher(TARGET, "GET", { retries: 3, retryDelay: 0, retryBudget: budget }),
			viaFetcher.layer,
		);
		expect(viaFetcher.state.sent).toBe(1);
	});

	it("leaves onError to fire once, with the vetoed attempt's error, under terminalOnError", async () => {
		const errors: unknown[] = [];
		const exit = await run(
			get(TARGET, {
				retries: 3,
				retryDelay: 0,
				retryBudget: retryBudget({ initial: 0, max: 0 }),
				future: { terminalOnError: true },
				onError: (error) => {
					errors.push(error);
				},
			}),
			answering(status(503)).layer,
		);
		expect(errors).toEqual([failureOf(exit)]);
		expect(errors[0]).toMatchObject({ status: 503, attempt: 1 });
	});
});

describe("earning tokens", () => {
	const earnsAfter = async (
		respond: () => Response,
		options: FetcherOptions = {},
	): Promise<number> => {
		const budget = retryBudget({ initial: 0, max: 10, ratio: 0.5 });
		await run(get(TARGET, { ...options, retryBudget: budget }), answering(respond).layer);
		return budget.tokens;
	};

	it("earns ratio for a success, up to max", async () => {
		expect(await earnsAfter(ok)).toBe(0.5);
		const full = retryBudget({ initial: 2, max: 2, ratio: 1 });
		await run(get(TARGET, { retryBudget: full }), answering(ok).layer);
		expect(full.tokens).toBe(2);
	});

	it("earns once per call, after retries that ended in a success", async () => {
		const budget = retryBudget({ initial: 1, max: 10, ratio: 0.5 });
		let sent = 0;
		const service = answering(() => {
			sent += 1;
			return sent === 1 ? status(503)() : ok();
		});
		await run(get(TARGET, { retries: 3, retryDelay: 0, retryBudget: budget }), service.layer);
		expect(service.state.sent).toBe(2);
		expect(budget.tokens).toBe(0.5);
	});

	it("lets ten earnings of 0.1 pay for a retry, floating-point error and all", async () => {
		const budget = retryBudget({ initial: 0, max: 100 });
		for (let index = 0; index < 10; index += 1) {
			await run(get(TARGET, { retryBudget: budget }), answering(ok).layer);
		}
		expect(budget.tokens).toBeCloseTo(1, 12);
		const service = answering(status(503));
		await run(get(TARGET, { retries: 3, retryDelay: 0, retryBudget: budget }), service.layer);
		expect(service.state.sent).toBe(2);
		expect(budget.tokens).toBe(0);
	});

	it("keeps every fraction: three earnings of a third pay for a retry", async () => {
		const budget = retryBudget({ initial: 0, max: 10, ratio: 1 / 3 });
		for (let index = 0; index < 3; index += 1) {
			await run(get(TARGET, { retryBudget: budget }), answering(ok).layer);
		}
		const service = answering(status(503));
		await run(get(TARGET, { retries: 3, retryDelay: 0, retryBudget: budget }), service.layer);
		expect(service.state.sent).toBe(2);
	});

	it("keeps an earning far smaller than the tolerance", async () => {
		const budget = retryBudget({ initial: 0, max: 10, ratio: 1e-10 });
		await run(get(TARGET, { retryBudget: budget }), answering(ok).layer);
		await run(get(TARGET, { retryBudget: budget }), answering(ok).layer);
		expect(budget.tokens).toBe(2e-10);
	});

	it("does not let a count clearly short of a token pay for a retry", async () => {
		const budget = retryBudget({ initial: 0.999_999, max: 10, ratio: 0 });
		const service = answering(status(503));
		await run(get(TARGET, { retries: 3, retryDelay: 0, retryBudget: budget }), service.layer);
		expect(service.state.sent).toBe(1);
		expect(budget.tokens).toBe(0.999_999);
	});

	it("earns for a status the built-in rule does not retry", async () => {
		expect(await earnsAfter(status(404))).toBe(0.5);
		expect(await earnsAfter(status(400))).toBe(0.5);
		expect(await earnsAfter(status(304))).toBe(0.5);
		// Today's rule does not retry a 408; 4.0's does.
		expect(await earnsAfter(status(408))).toBe(0.5);
		expect(await earnsAfter(status(408), { future: { strictRetry: true } })).toBe(0);
	});

	it("earns nothing for a status a struggling service gives", async () => {
		expect(await earnsAfter(status(503))).toBe(0);
		expect(await earnsAfter(status(429))).toBe(0);
		expect(await earnsAfter(status(500))).toBe(0);
		// Today's rule retries every 5xx; 4.0's only those on its list.
		expect(await earnsAfter(status(501))).toBe(0);
		expect(await earnsAfter(status(501), { future: { strictRetry: true } })).toBe(0.5);
	});

	it("earns for a 2xx body that was not JSON or did not match the schema", async () => {
		const notJson = () => new Response("<html>", { status: 200 });
		expect(await earnsAfter(notJson)).toBe(0.5);
		const budget = retryBudget({ initial: 0, max: 10, ratio: 0.5 });
		const exit = await run(
			get(TARGET, { schema: Schema.Struct({ name: Schema.String }), retryBudget: budget }),
			answering(ok).layer,
		);
		expect(failureOf(exit)).toBeInstanceOf(FetcherValidationError);
		expect(budget.tokens).toBe(0.5);
	});

	it("earns nothing without an answer: a transport failure, a refusal, a timeout", async () => {
		const budget = retryBudget({ initial: 0, max: 10, ratio: 0.5 });
		const refused = await run(get(TARGET, { retryBudget: budget }), refusing);
		expect(failureOf(refused)).toMatchObject({ kind: "transport" });
		const blocked = await run(
			get(TARGET, { blockedHosts: ["api.test"], retryBudget: budget }),
			answering(ok).layer,
		);
		expect(failureOf(blocked)).toMatchObject({ kind: "rejected" });
		const { exit } = await runTimed(get(TARGET, { timeout: 10, retryBudget: budget }), silent);
		expect(failureOf(exit)).toMatchObject({ kind: "timeout" });
		expect(budget.tokens).toBe(0);
	});

	it("earns nothing for a refusal at a redirect hop", async () => {
		const budget = retryBudget({ initial: 0, max: 10, ratio: 0.5 });
		const toBlocked = () =>
			new Response(null, { status: 302, headers: { location: "https://evil.test/x" } });
		const exit = await run(
			get(TARGET, {
				blockedHosts: ["evil.test"],
				future: { checkedRedirects: true },
				retryBudget: budget,
			}),
			answering(toBlocked).layer,
		);
		expect(failureOf(exit)).toMatchObject({ kind: "rejected", reason: "redirect-refused" });
		expect(budget.tokens).toBe(0);
	});

	it("earns nothing at the deadline or by the signal", async () => {
		const budget = retryBudget({ initial: 0, max: 10, ratio: 0.5 });
		const atDeadline = await runTimed(get(TARGET, { deadline: 10, retryBudget: budget }), silent);
		expect(failureOf(atDeadline.exit)).toMatchObject({ kind: "deadline" });
		const controller = new AbortController();
		const bySignal = await runTimed(
			get(TARGET, { signal: controller.signal, retryBudget: budget }),
			silent,
			{ at: 5, run: () => Effect.sync(() => controller.abort()) },
		);
		expect(failureOf(bySignal.exit)).toMatchObject({ kind: "aborted" });
		expect(budget.tokens).toBe(0);
	});

	it("earns nothing for an interrupted call", async () => {
		const budget = retryBudget({ initial: 0, max: 10, ratio: 0.5 });
		const { exit } = await runTimed(get(TARGET, { retryBudget: budget }), silent, {
			at: 5,
			run: (fiber) => Fiber.interrupt(fiber),
		});
		expect(interrupted(exit)).toBe(true);
		expect(budget.tokens).toBe(0);
	});

	it("earns nothing when the call is interrupted while its terminal onError runs", async () => {
		const budget = retryBudget({ initial: 0, max: 10, ratio: 0.5 });
		let errorsSeen = 0;
		const { exit } = await runTimed(
			get(TARGET, {
				retryBudget: budget,
				future: { terminalOnError: true },
				onError: () => {
					errorsSeen += 1;
					return Effect.sleep(Duration.millis(1_000));
				},
			}),
			answering(status(404)).layer,
			{ at: 500, run: (fiber) => Fiber.interrupt(fiber) },
		);
		expect(errorsSeen).toBe(1);
		expect(interrupted(exit)).toBe(true);
		expect(budget.tokens).toBe(0);
	});

	it("earns once its terminal onError has run, for a status it does not retry", async () => {
		const budget = retryBudget({ initial: 0, max: 10, ratio: 0.5 });
		let tokensDuringOnError: number | undefined;
		const { exit } = await runTimed(
			get(TARGET, {
				retryBudget: budget,
				future: { terminalOnError: true },
				onError: () => {
					tokensDuringOnError = budget.tokens;
					return Effect.sleep(Duration.millis(100));
				},
			}),
			answering(status(404)).layer,
		);
		expect(failureOf(exit)).toMatchObject({ kind: "status", status: 404 });
		expect(tokensDuringOnError).toBe(0);
		expect(budget.tokens).toBe(0.5);
	});
});

describe("giving a token back", () => {
	it("gives it back when the hooks leave the wait no room before the deadline", async () => {
		// Decided at 0 with a 100 ms wait inside the 150 ms deadline; the hook
		// takes 60 ms, after which the wait no longer fits.
		const budget = retryBudget({ initial: 1, max: 1 });
		const service = answering(status(503));
		const { exit, elapsed } = await runTimed(
			get(TARGET, {
				retries: 3,
				retryDelay: 100,
				deadline: 150,
				retryBudget: budget,
				onAttemptError: waiting(60),
			}),
			service.layer,
		);
		expect(failureOf(exit)).toMatchObject({ kind: "deadline" });
		expect(elapsed).toBe(60);
		expect(service.state.sent).toBe(1);
		expect(budget.tokens).toBe(1);
	});

	it("gives it back when the deadline cuts the hooks short", async () => {
		const budget = retryBudget({ initial: 1, max: 1 });
		const service = answering(status(503));
		const { exit, elapsed } = await runTimed(
			get(TARGET, {
				retries: 3,
				retryDelay: 10,
				deadline: 150,
				retryBudget: budget,
				onRetry: waiting(1_000),
			}),
			service.layer,
		);
		expect(failureOf(exit)).toMatchObject({ kind: "deadline" });
		expect(elapsed).toBe(150);
		expect(service.state.sent).toBe(1);
		expect(budget.tokens).toBe(1);
	});

	it("gives it back when the signal fires during the wait", async () => {
		const budget = retryBudget({ initial: 1, max: 1 });
		const service = answering(status(503));
		const controller = new AbortController();
		const { exit, elapsed } = await runTimed(
			get(TARGET, {
				retries: 3,
				retryDelay: 1_000,
				signal: controller.signal,
				retryBudget: budget,
			}),
			service.layer,
			{ at: 500, run: () => Effect.sync(() => controller.abort()) },
		);
		expect(failureOf(exit)).toMatchObject({ kind: "aborted" });
		expect(elapsed).toBe(500);
		expect(service.state.sent).toBe(1);
		expect(budget.tokens).toBe(1);
	});

	it("gives it back when the caller interrupts the call during the wait", async () => {
		const budget = retryBudget({ initial: 1, max: 1 });
		const service = answering(status(503));
		const { exit } = await runTimed(
			get(TARGET, { retries: 3, retryDelay: 1_000, retryBudget: budget }),
			service.layer,
			{ at: 500, run: (fiber) => Fiber.interrupt(fiber) },
		);
		expect(interrupted(exit)).toBe(true);
		expect(service.state.sent).toBe(1);
		expect(budget.tokens).toBe(1);
	});

	it("gives it back when the deadline cuts the retry's onAttempt short", async () => {
		const budget = retryBudget({ initial: 1, max: 1 });
		const service = answering(status(503));
		const started: Array<number> = [];
		const { exit, elapsed } = await runTimed(
			get(TARGET, {
				retries: 3,
				retryDelay: 10,
				deadline: 150,
				retryBudget: budget,
				onAttempt: ({ attempt }) => {
					started.push(attempt);
					return attempt === 1 ? undefined : Effect.sleep(Duration.millis(1_000));
				},
			}),
			service.layer,
		);
		expect(failureOf(exit)).toMatchObject({ kind: "deadline" });
		expect(elapsed).toBe(150);
		expect(started).toEqual([1, 2]);
		expect(service.state.sent).toBe(1);
		expect(budget.tokens).toBe(1);
	});

	it("gives it back when the signal fires during the retry's onAttempt", async () => {
		const budget = retryBudget({ initial: 1, max: 1 });
		const service = answering(status(503));
		const controller = new AbortController();
		const { exit } = await runTimed(
			get(TARGET, {
				retries: 3,
				retryDelay: 10,
				signal: controller.signal,
				retryBudget: budget,
				onAttempt: ({ attempt }) => {
					// Fires the signal and returns: the send must not start.
					if (attempt === 2) controller.abort();
				},
			}),
			service.layer,
		);
		expect(failureOf(exit)).toMatchObject({ kind: "aborted" });
		expect(service.state.sent).toBe(1);
		expect(budget.tokens).toBe(1);
	});

	it("gives it back when the caller interrupts the retry's onAttempt", async () => {
		const budget = retryBudget({ initial: 1, max: 1 });
		const service = answering(status(503));
		const { exit } = await runTimed(
			get(TARGET, {
				retries: 3,
				retryDelay: 10,
				retryBudget: budget,
				onAttempt: ({ attempt }) =>
					attempt === 1 ? undefined : Effect.sleep(Duration.millis(1_000)),
			}),
			service.layer,
			{ at: 500, run: (fiber) => Fiber.interrupt(fiber) },
		);
		expect(interrupted(exit)).toBe(true);
		expect(service.state.sent).toBe(1);
		expect(budget.tokens).toBe(1);
	});

	it("keeps it once the retry has sent", async () => {
		const budget = retryBudget({ initial: 1, max: 1 });
		const service = thenSilent(status(503));
		const controller = new AbortController();
		const { exit } = await runTimed(
			get(TARGET, {
				retries: 3,
				retryDelay: 10,
				signal: controller.signal,
				retryBudget: budget,
			}),
			service.layer,
			{ at: 500, run: () => Effect.sync(() => controller.abort()) },
		);
		expect(failureOf(exit)).toMatchObject({ kind: "aborted", attempt: 2 });
		expect(service.state.sent).toBe(2);
		expect(budget.tokens).toBe(0);
	});

	it("never holds more than max after giving back", async () => {
		// One call takes the only token and waits; another call earns a full
		// token meanwhile; the first call's give-back is then capped at max.
		const budget = retryBudget({ initial: 1, max: 1, ratio: 1 });
		const controller = new AbortController();
		const waiter = runTimed(
			get(TARGET, {
				retries: 3,
				retryDelay: 1_000,
				signal: controller.signal,
				retryBudget: budget,
			}),
			answering(status(503)).layer,
			{
				at: 100,
				run: () =>
					Effect.gen(function* () {
						expect(budget.tokens).toBe(0);
						yield* get(TARGET, { retryBudget: budget }).pipe(
							Effect.provide(answering(ok).layer),
							Effect.orDie,
						);
						expect(budget.tokens).toBe(1);
						controller.abort();
					}),
			},
		);
		const { exit } = await waiter;
		expect(failureOf(exit)).toMatchObject({ kind: "aborted" });
		expect(budget.tokens).toBe(1);
	});
});

describe("very large budgets", () => {
	it("still take and earn tokens without losing the count", async () => {
		const budget = retryBudget({ initial: Number.MAX_VALUE, max: Number.MAX_VALUE });
		const service = answering(status(503));
		await run(get(TARGET, { retries: 2, retryDelay: 0, retryBudget: budget }), service.layer);
		expect(service.state.sent).toBe(3);
		expect(Number.isFinite(budget.tokens)).toBe(true);
		await run(get(TARGET, { retryBudget: budget }), answering(ok).layer);
		expect(budget.tokens).toBe(Number.MAX_VALUE);
	});
});
