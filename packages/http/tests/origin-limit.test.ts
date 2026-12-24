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

// A per-origin limit caps the attempts every call given it has in flight to one
// origin, and how many calls may wait for a permit. Every test runs on a
// `TestClock`, and the service records when each request was sent, so the
// order of sends is exact. The service's bodies are Effect streams, not web
// streams, so reading one never waits on a promise the clock cannot see: a
// permit freed by a body read wakes its waiter at the same test time.

import { Clock, Duration, Effect, Exit, Fiber, Layer, Stream } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { TestClock } from "effect/testing";
import { describe, expect, it } from "vitest";
import {
	FetcherError,
	type FetcherOptions,
	fetcher,
	get,
	makeFetcher,
	originLimit,
	request,
	retryBudget,
	type SettledEvent,
} from "../src/index.js";
import { trackedOrigins } from "../src/origin-limit.js";

//#region Helpers

const A = "https://a.test";
const B = "https://b.test";

type AnyEffect = Effect.Effect<unknown, unknown, HttpClient.HttpClient>;

interface Send {
	readonly url: string;
	readonly at: number;
}

/** What the service answers: a status, headers, and a body that may never end. */
interface Reply {
	readonly status: number;
	readonly headers?: Readonly<Record<string, string>>;
	readonly body?: string;
	readonly endless?: boolean;
}

/**
 * The response for `reply`, with its body as an Effect stream (the only way the
 * fetcher reads a body), so reading it runs on the fiber, under the clock.
 */
const toResponse = (
	req: Parameters<typeof HttpClientResponse.fromWeb>[0],
	reply: Reply,
): HttpClientResponse.HttpClientResponse => {
	const response = HttpClientResponse.fromWeb(
		req,
		new Response(null, { status: reply.status, headers: reply.headers }),
	);
	const stream = reply.endless
		? Stream.never
		: reply.body === undefined
			? Stream.empty
			: Stream.make(new TextEncoder().encode(reply.body));
	return new Proxy(response, {
		get: (target, key) => {
			if (key === "stream") return stream;
			const value: unknown = Reflect.get(target, key, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
};

/**
 * A service that answers each request after `delayMs(url)` ms of test time with
 * `respond(url, n)` (`n` counting every request), recording when each was sent
 * and the most requests in flight to each origin at once.
 */
const service = (
	options: {
		readonly delayMs?: (url: URL) => number;
		readonly respond?: (url: URL, n: number) => Reply;
	} = {},
) => {
	const { delayMs = () => 100, respond = () => ok() } = options;
	const sends: Array<Send> = [];
	const inFlight = new Map<string, number>();
	const peak = new Map<string, number>();
	const layer = Layer.succeed(
		HttpClient.HttpClient,
		HttpClient.make((req) =>
			Effect.gen(function* () {
				const url = new URL(req.url);
				const at = yield* Clock.currentTimeMillis;
				sends.push({ url: req.url, at });
				const n = sends.length;
				const now = (inFlight.get(url.origin) ?? 0) + 1;
				inFlight.set(url.origin, now);
				peak.set(url.origin, Math.max(peak.get(url.origin) ?? 0, now));
				yield* Effect.sleep(Duration.millis(delayMs(url))).pipe(
					Effect.ensuring(
						Effect.sync(() => inFlight.set(url.origin, (inFlight.get(url.origin) ?? 1) - 1)),
					),
				);
				return toResponse(req, respond(url, n));
			}),
		),
	);
	return { sends, peak, layer };
};

const JSON_TYPE = { "content-type": "application/json" } as const;
const ok = (): Reply => ({ status: 200, headers: JSON_TYPE, body: '{"id":1}' });
const status = (code: number): Reply => ({ status: code });
const redirect = (location: string): Reply => ({ status: 302, headers: { location } });
/** A 200 whose body never ends. */
const endlessBody = (): Reply => ({ status: 200, headers: JSON_TYPE, endless: true });

/** Starts `effect` after `ms` of test time. */
const startingAt = (ms: number, effect: AnyEffect): AnyEffect =>
	Effect.andThen(Effect.sleep(Duration.millis(ms)), effect);

/**
 * Runs `effects` together on a `TestClock` for a day of test time, acting at
 * `act.at` ms, and gives each one's exit (`undefined` if it never ended) and
 * when it ended.
 */
const runTogether = (
	effects: ReadonlyArray<AnyEffect>,
	layer: Layer.Layer<HttpClient.HttpClient>,
	act?: {
		readonly at: number;
		readonly run: (fibers: ReadonlyArray<Fiber.Fiber<unknown, unknown>>) => Effect.Effect<void>;
	},
) =>
	Effect.runPromise(
		Effect.gen(function* () {
			const endedAt: Array<number | undefined> = effects.map(() => undefined);
			const fibers: Array<Fiber.Fiber<unknown, unknown>> = [];
			for (const [index, effect] of effects.entries()) {
				fibers.push(
					yield* Effect.forkChild(
						effect.pipe(
							Effect.ensuring(
								Effect.flatMap(Clock.currentTimeMillis, (now) =>
									Effect.sync(() => {
										endedAt[index] = now;
									}),
								),
							),
						),
					),
				);
			}
			if (act !== undefined) {
				yield* TestClock.adjust(Duration.millis(act.at));
				yield* act.run(fibers);
			}
			yield* TestClock.adjust(Duration.hours(24));
			const exits = fibers.map((fiber) => fiber.pollUnsafe());
			for (const fiber of fibers) {
				if (fiber.pollUnsafe() === undefined) yield* Effect.forkDetach(Fiber.interrupt(fiber));
			}
			return { exits, endedAt };
		}).pipe(Effect.provide(Layer.merge(layer, TestClock.layer()))),
	);

const failureOf = (exit: Exit.Exit<unknown, unknown> | undefined): unknown => {
	if (exit === undefined || Exit.isSuccess(exit)) return undefined;
	const reason = exit.cause.reasons[0];
	return reason !== undefined && reason._tag === "Fail" ? reason.error : undefined;
};

const interrupted = (exit: Exit.Exit<unknown, unknown> | undefined): boolean =>
	exit !== undefined &&
	Exit.isFailure(exit) &&
	exit.cause.reasons.length > 0 &&
	exit.cause.reasons.every((reason) => reason._tag === "Interrupt");

const succeeded = (exit: Exit.Exit<unknown, unknown> | undefined): boolean =>
	exit !== undefined && Exit.isSuccess(exit);

/** When each request to `path` (or every request) was sent. */
const sentAt = (sends: ReadonlyArray<Send>, path?: string): ReadonlyArray<number> =>
	sends
		.filter((send) => path === undefined || new URL(send.url).pathname === path)
		.map((send) => send.at);

/** When each request to `origin` was sent, comparing the parsed origin exactly. */
const sentToOrigin = (sends: ReadonlyArray<Send>, origin: string): ReadonlyArray<number> =>
	sends.filter((send) => new URL(send.url).origin === origin).map((send) => send.at);

const refusedMessage = (concurrency: number, maxQueue: number): string =>
	`Too many calls for this origin: originLimit allows ${concurrency} at a time and ${maxQueue} waiting`;

//#endregion

describe("originLimit()", () => {
	it("waits for at most 1,000 calls by default", () => {
		const limit = originLimit({ concurrency: 2 });
		expect({ ...limit }).toEqual({ concurrency: 2, maxQueue: 1_000 });
		expect(Object.isFrozen(limit)).toBe(true);
	});

	it("takes its own values, a maxQueue of 0 or Infinity included", () => {
		expect({ ...originLimit({ concurrency: 1, maxQueue: 0 }) }).toEqual({
			concurrency: 1,
			maxQueue: 0,
		});
		expect(originLimit({ concurrency: 3, maxQueue: Number.POSITIVE_INFINITY }).maxQueue).toBe(
			Number.POSITIVE_INFINITY,
		);
	});

	it("refuses options that are not an object", () => {
		for (const [value, shown] of [
			[undefined, "undefined"],
			[null, "null"],
			[[], "array"],
			[5, "5"],
			["x", "string"],
		] as const) {
			expect(() => originLimit(value as never)).toThrow(
				new TypeError(`originLimit: expected an options object, got ${shown}`),
			);
		}
	});

	it("refuses a field it does not know, naming it", () => {
		expect(() => originLimit({ concurrency: 1, limit: 2 } as never)).toThrow(
			new TypeError('originLimit: unknown option "limit": expected "concurrency" or "maxQueue"'),
		);
	});

	it("refuses a concurrency that is not a positive integer, a missing one included", () => {
		for (const [value, shown] of [
			[undefined, "undefined"],
			[0, "0"],
			[-1, "-1"],
			[1.5, "1.5"],
			[Number.NaN, "NaN"],
			[Number.POSITIVE_INFINITY, "Infinity"],
			[2 ** 53, String(2 ** 53)],
			["2", "string"],
			[null, "null"],
		] as const) {
			expect(() => originLimit({ concurrency: value } as never)).toThrow(
				new TypeError(
					`originLimit: invalid option "concurrency": expected a positive integer, got ${shown}`,
				),
			);
		}
	});

	it("refuses a maxQueue that is neither a non-negative integer nor Infinity", () => {
		for (const [value, shown] of [
			[-1, "-1"],
			[1.5, "1.5"],
			[Number.NaN, "NaN"],
			[Number.NEGATIVE_INFINITY, "-Infinity"],
			[2 ** 53, String(2 ** 53)],
			["2", "string"],
			[null, "null"],
		] as const) {
			expect(() => originLimit({ concurrency: 1, maxQueue: value } as never)).toThrow(
				new TypeError(
					`originLimit: invalid option "maxQueue": expected a non-negative integer or Infinity, got ${shown}`,
				),
			);
		}
	});

	it("refuses options it cannot read, keeping the reason as the cause", () => {
		const { proxy, revoke } = Proxy.revocable({}, {});
		revoke();
		let refusal: unknown;
		try {
			originLimit(proxy as never);
		} catch (error) {
			refusal = error;
		}
		expect(refusal).toBeInstanceOf(TypeError);
		expect(refusal).toMatchObject({
			message: "originLimit: expected an options object, got one that cannot be read",
			cause: expect.any(TypeError),
		});

		const reason = new Error("no concurrency today");
		const throwing = {
			get concurrency(): number {
				throw reason;
			},
		};
		let fieldRefusal: unknown;
		try {
			originLimit(throwing);
		} catch (error) {
			fieldRefusal = error;
		}
		expect(fieldRefusal).toBeInstanceOf(TypeError);
		expect(fieldRefusal).toMatchObject({
			message: 'originLimit: invalid option "concurrency": its value cannot be read',
			cause: reason,
		});
	});
});

describe("limiting attempts per origin", () => {
	it("keeps at most `concurrency` attempts in flight to an origin", async () => {
		const limit = originLimit({ concurrency: 3 });
		const svc = service();
		const { exits, endedAt } = await runTogether(
			Array.from({ length: 10 }, () => get(`${A}/r`, { originLimit: limit })),
			svc.layer,
		);
		expect(exits.every(succeeded)).toBe(true);
		expect(svc.peak.get(A)).toBe(3);
		expect(sentAt(svc.sends)).toEqual([0, 0, 0, 100, 100, 100, 200, 200, 200, 300]);
		expect(Math.max(...endedAt.map((at) => at ?? Number.NaN))).toBe(400);
		expect(trackedOrigins(limit)).toBe(0);
	});

	it("runs forty calls four at a time", async () => {
		const limit = originLimit({ concurrency: 4 });
		const svc = service({ delayMs: () => 10 });
		const { exits } = await runTogether(
			Array.from({ length: 40 }, (_, index) => get(`${A}/${index}`, { originLimit: limit })),
			svc.layer,
		);
		expect(exits.every(succeeded)).toBe(true);
		expect(svc.peak.get(A)).toBe(4);
		expect(sentAt(svc.sends)).toEqual(
			Array.from({ length: 40 }, (_, index) => Math.floor(index / 4) * 10),
		);
		expect(trackedOrigins(limit)).toBe(0);
	});

	it("gives each origin its own permits", async () => {
		const limit = originLimit({ concurrency: 1 });
		const svc = service();
		const { exits } = await runTogether(
			[
				get(`${A}/1`, { originLimit: limit }),
				get(`${A}/2`, { originLimit: limit }),
				get(`${B}/1`, { originLimit: limit }),
				get(`${B}/2`, { originLimit: limit }),
			],
			svc.layer,
		);
		expect(exits.every(succeeded)).toBe(true);
		expect(svc.peak.get(A)).toBe(1);
		expect(svc.peak.get(B)).toBe(1);
		expect(sentToOrigin(svc.sends, A)).toEqual([0, 100]);
		expect(sentToOrigin(svc.sends, B)).toEqual([0, 100]);
	});

	it("is shared by every fetcher given it, and limits no call without it", async () => {
		const limit = originLimit({ concurrency: 1 });
		const first = makeFetcher({ originLimit: limit });
		const second = makeFetcher({ originLimit: limit });
		const svc = service();
		await runTogether(
			[
				first.get(`${A}/first`),
				second.get(`${A}/second`),
				get(`${A}/unlimited`),
				get(`${A}/other`, { originLimit: originLimit({ concurrency: 1 }) }),
			],
			svc.layer,
		);
		expect(sentAt(svc.sends, "/first")).toEqual([0]);
		expect(sentAt(svc.sends, "/second")).toEqual([100]);
		expect(sentAt(svc.sends, "/unlimited")).toEqual([0]);
		expect(sentAt(svc.sends, "/other")).toEqual([0]);
	});

	it("keys a relative URL by the base URL's origin", async () => {
		const limit = originLimit({ concurrency: 1 });
		const api = makeFetcher({ baseUrl: A, originLimit: limit });
		const svc = service();
		await runTogether(
			[api.get("/relative"), startingAt(10, get(`${A}/absolute`, { originLimit: limit }))],
			svc.layer,
		);
		expect(sentAt(svc.sends, "/relative")).toEqual([0]);
		expect(sentAt(svc.sends, "/absolute")).toEqual([100]);
	});

	it("takes the call's own limit over a makeFetcher default", async () => {
		const shared = originLimit({ concurrency: 1 });
		const api = makeFetcher({ originLimit: shared });
		const svc = service();
		await runTogether(
			[
				api.get(`${A}/default`),
				api.get(`${A}/own`, { originLimit: originLimit({ concurrency: 1 }) }),
			],
			svc.layer,
		);
		expect(sentAt(svc.sends, "/default")).toEqual([0]);
		expect(sentAt(svc.sends, "/own")).toEqual([0]);
	});

	it("releases the permit before the backoff sleep", async () => {
		const limit = originLimit({ concurrency: 1 });
		const svc = service({
			delayMs: () => 0,
			respond: (url, n) => (url.pathname === "/flaky" && n === 1 ? status(503) : ok()),
		});
		const { exits } = await runTogether(
			[
				get(`${A}/flaky`, { originLimit: limit, retries: 1, retryDelay: 1_000 }),
				startingAt(10, get(`${A}/other`, { originLimit: limit })),
			],
			svc.layer,
		);
		expect(exits.every(succeeded)).toBe(true);
		expect(sentAt(svc.sends, "/flaky")).toEqual([0, 1_000]);
		expect(sentAt(svc.sends, "/other")).toEqual([10]);
	});

	it("holds the permit through the redirect hops of an attempt", async () => {
		const limit = originLimit({ concurrency: 1 });
		const svc = service({
			respond: (url) => (url.pathname === "/start" ? redirect(`${A}/next`) : ok()),
		});
		const { exits } = await runTogether(
			[
				get(`${A}/start`, { originLimit: limit, future: { checkedRedirects: true } }),
				startingAt(10, get(`${A}/other`, { originLimit: limit })),
			],
			svc.layer,
		);
		expect(exits.every(succeeded)).toBe(true);
		expect(sentAt(svc.sends, "/start")).toEqual([0]);
		expect(sentAt(svc.sends, "/next")).toEqual([100]);
		expect(sentAt(svc.sends, "/other")).toEqual([200]);
	});

	it("keys the permit by the first request's origin: hops elsewhere are not limited", async () => {
		const limit = originLimit({ concurrency: 1 });
		const svc = service({
			respond: (url) => (url.pathname === "/away" ? redirect(`${B}/landing`) : ok()),
		});
		const { exits } = await runTogether(
			[
				get(`${A}/away`, { originLimit: limit, future: { checkedRedirects: true } }),
				startingAt(10, get(`${B}/direct`, { originLimit: limit })),
				startingAt(20, get(`${A}/after`, { originLimit: limit })),
			],
			svc.layer,
		);
		expect(exits.every(succeeded)).toBe(true);
		// The hop to b.test (at 100) runs alongside the call made to b.test (at 10).
		expect(sentAt(svc.sends, "/direct")).toEqual([10]);
		expect(sentAt(svc.sends, "/landing")).toEqual([100]);
		expect(svc.peak.get(B)).toBe(2);
		// a.test's permit is held until the hop is answered: the next a.test call waits.
		expect(sentAt(svc.sends, "/after")).toEqual([200]);
	});

	it("holds the permit until the body has been read", async () => {
		const limit = originLimit({ concurrency: 1 });
		const svc = service({
			delayMs: () => 0,
			respond: (url) => (url.pathname === "/endless" ? endlessBody() : ok()),
		});
		const { exits, endedAt } = await runTogether(
			[
				// The headers arrive at once; the body never ends, so only the
				// deadline (at 500) ends the attempt and frees the permit.
				get(`${A}/endless`, { originLimit: limit, deadline: 500 }),
				startingAt(10, get(`${A}/other`, { originLimit: limit })),
			],
			svc.layer,
		);
		expect(failureOf(exits[0])).toMatchObject({ kind: "deadline" });
		expect(endedAt[0]).toBe(500);
		expect(succeeded(exits[1])).toBe(true);
		expect(sentAt(svc.sends, "/other")).toEqual([500]);
		expect(trackedOrigins(limit)).toBe(0);
	});

	it("takes the permit before onAttempt", async () => {
		const limit = originLimit({ concurrency: 1 });
		const svc = service();
		const announced: Array<{ path: string; at: number }> = [];
		const watching =
			(path: string): FetcherOptions["onAttempt"] =>
			() =>
				Effect.flatMap(Clock.currentTimeMillis, (at) =>
					Effect.sync(() => {
						announced.push({ path, at });
					}),
				);
		await runTogether(
			[
				get(`${A}/1`, { originLimit: limit, onAttempt: watching("/1") }),
				startingAt(10, get(`${A}/2`, { originLimit: limit, onAttempt: watching("/2") })),
			],
			svc.layer,
		);
		expect(announced).toEqual([
			{ path: "/1", at: 0 },
			{ path: "/2", at: 100 },
		]);
	});

	it("holds the permit while onAttempt runs", async () => {
		const limit = originLimit({ concurrency: 1 });
		const svc = service({ delayMs: () => 0 });
		await runTogether(
			[
				get(`${A}/slow-hook`, {
					originLimit: limit,
					onAttempt: () => Effect.sleep(Duration.millis(300)),
				}),
				startingAt(10, get(`${A}/other`, { originLimit: limit })),
			],
			svc.layer,
		);
		expect(sentAt(svc.sends, "/slow-hook")).toEqual([300]);
		expect(sentAt(svc.sends, "/other")).toEqual([300]);
		expect(svc.sends.map((send) => new URL(send.url).pathname)).toEqual(["/slow-hook", "/other"]);
	});

	it("leaves a call onAttempt awaits through the same limit waiting until the deadline", async () => {
		const limit = originLimit({ concurrency: 1 });
		const svc = service();
		const { exits, endedAt } = await runTogether(
			[
				get(`${A}/outer`, {
					originLimit: limit,
					deadline: 500,
					// The hook runs under the outer call's only permit, so the call it
					// awaits waits for that permit until the outer call's deadline.
					onAttempt: () => Effect.provide(get(`${A}/nested`, { originLimit: limit }), svc.layer),
				}),
			],
			svc.layer,
		);
		expect(failureOf(exits[0])).toMatchObject({ kind: "deadline" });
		expect(endedAt[0]).toBe(500);
		expect(svc.sends).toEqual([]);
		expect(trackedOrigins(limit)).toBe(0);
	});

	it("runs a call onAttempt awaits through its own limit", async () => {
		const limit = originLimit({ concurrency: 1 });
		const forHooks = originLimit({ concurrency: 1 });
		const svc = service();
		const { exits } = await runTogether(
			[
				get(`${A}/outer`, {
					originLimit: limit,
					onAttempt: () => Effect.provide(get(`${A}/nested`, { originLimit: forHooks }), svc.layer),
				}),
			],
			svc.layer,
		);
		expect(succeeded(exits[0])).toBe(true);
		expect(sentAt(svc.sends, "/nested")).toEqual([0]);
		expect(sentAt(svc.sends, "/outer")).toEqual([100]);
	});

	it("works the same through request() and fetcher()", async () => {
		const limit = originLimit({ concurrency: 1 });
		const svc = service();
		await runTogether(
			[
				request({ method: "GET", url: `${A}/request`, originLimit: limit }),
				startingAt(10, fetcher(`${A}/fetcher`, "GET", { originLimit: limit })),
			],
			svc.layer,
		);
		expect(sentAt(svc.sends, "/request")).toEqual([0]);
		expect(sentAt(svc.sends, "/fetcher")).toEqual([100]);
	});
});

describe("waiting for a permit", () => {
	it("counts against the deadline, not the timeout", async () => {
		const limit = originLimit({ concurrency: 1 });
		const svc = service({ delayMs: (url) => (url.pathname === "/hold" ? 1_000 : 0) });
		const { exits, endedAt } = await runTogether(
			[
				get(`${A}/hold`, { originLimit: limit }),
				startingAt(10, get(`${A}/deadline`, { originLimit: limit, deadline: 200 })),
				startingAt(10, get(`${A}/timeout`, { originLimit: limit, timeout: 50 })),
			],
			svc.layer,
		);
		expect(failureOf(exits[1])).toMatchObject({ kind: "deadline", attempt: 1 });
		expect(endedAt[1]).toBe(210);
		expect(sentAt(svc.sends, "/deadline")).toEqual([]);
		expect(succeeded(exits[2])).toBe(true);
		expect(sentAt(svc.sends, "/timeout")).toEqual([1_000]);
	});

	it("ends with the signal, nothing sent, and leaves the queue", async () => {
		const limit = originLimit({ concurrency: 1, maxQueue: 1 });
		const svc = service({ delayMs: () => 1_000 });
		const controller = new AbortController();
		const { exits } = await runTogether(
			[
				get(`${A}/hold`, { originLimit: limit }),
				get(`${A}/aborted`, { originLimit: limit, signal: controller.signal }),
				// Fits in the queue only once the aborted call has left it.
				startingAt(600, get(`${A}/later`, { originLimit: limit })),
			],
			svc.layer,
			{ at: 500, run: () => Effect.sync(() => controller.abort()) },
		);
		expect(failureOf(exits[1])).toMatchObject({ kind: "aborted" });
		expect(sentAt(svc.sends, "/aborted")).toEqual([]);
		expect(succeeded(exits[2])).toBe(true);
		expect(sentAt(svc.sends, "/later")).toEqual([1_000]);
		expect(trackedOrigins(limit)).toBe(0);
	});

	it("sends nothing when the signal fires as its permit frees up", async () => {
		const limit = originLimit({ concurrency: 1 });
		const svc = service();
		const controller = new AbortController();
		const { exits } = await runTogether(
			[
				// The holder's permit is released, waking the waiter, and only then
				// does its own finalizer fire the waiter's signal: the waiter resumes
				// with the signal already fired.
				get(`${A}/hold`, { originLimit: limit }).pipe(
					Effect.ensuring(Effect.sync(() => controller.abort())),
				),
				get(`${A}/aborted`, { originLimit: limit, signal: controller.signal }),
			],
			svc.layer,
		);
		expect(succeeded(exits[0])).toBe(true);
		expect(failureOf(exits[1])).toMatchObject({ kind: "aborted" });
		expect(sentAt(svc.sends, "/aborted")).toEqual([]);
		expect(trackedOrigins(limit)).toBe(0);
	});

	it("ends when the caller interrupts, and leaves the queue", async () => {
		const limit = originLimit({ concurrency: 1, maxQueue: 1 });
		const svc = service({ delayMs: () => 1_000 });
		const { exits } = await runTogether(
			[
				get(`${A}/hold`, { originLimit: limit }),
				get(`${A}/interrupted`, { originLimit: limit }),
				startingAt(600, get(`${A}/later`, { originLimit: limit })),
			],
			svc.layer,
			{
				at: 500,
				run: (fibers) => {
					const waiting = fibers[1];
					return waiting === undefined ? Effect.void : Fiber.interrupt(waiting);
				},
			},
		);
		expect(interrupted(exits[1])).toBe(true);
		expect(sentAt(svc.sends, "/interrupted")).toEqual([]);
		expect(succeeded(exits[2])).toBe(true);
		expect(sentAt(svc.sends, "/later")).toEqual([1_000]);
		expect(trackedOrigins(limit)).toBe(0);
	});

	it("tracks an origin only while a call holds or waits for its permit", async () => {
		const limit = originLimit({ concurrency: 1 });
		const svc = service();
		let duringCall: number | undefined;
		await runTogether(
			[
				get(`${A}/1`, {
					originLimit: limit,
					onAttempt: () => {
						duringCall = trackedOrigins(limit);
					},
				}),
			],
			svc.layer,
		);
		expect(duringCall).toBe(1);
		expect(trackedOrigins(limit)).toBe(0);
	});
});

describe("refusing past maxQueue", () => {
	it("refuses a call once concurrency + maxQueue calls hold or wait, before anything is sent", async () => {
		const limit = originLimit({ concurrency: 1, maxQueue: 1 });
		const svc = service();
		const seen = { attempts: 0, attemptErrors: 0, retryOn: 0, errors: [] as Array<unknown> };
		const settled: Array<SettledEvent> = [];
		const { exits, endedAt } = await runTogether(
			[
				get(`${A}/1`, { originLimit: limit }),
				get(`${A}/2`, { originLimit: limit }),
				get(`${A}/3`, {
					originLimit: limit,
					onAttempt: () => {
						seen.attempts += 1;
					},
					onAttemptError: () => {
						seen.attemptErrors += 1;
					},
					retries: 3,
					retryOn: () => {
						seen.retryOn += 1;
						return true;
					},
					onError: (error) => {
						seen.errors.push(error);
					},
					onSettled: (event) => {
						settled.push(event);
					},
				}),
			],
			svc.layer,
		);
		expect(succeeded(exits[0])).toBe(true);
		expect(succeeded(exits[1])).toBe(true);
		const refusal = failureOf(exits[2]);
		expect(refusal).toBeInstanceOf(FetcherError);
		expect(refusal).toMatchObject({
			kind: "rejected",
			reason: "concurrency-limited",
			attempt: 1,
			url: `${A}/3`,
			message: refusedMessage(1, 1),
		});
		expect(endedAt[2]).toBe(0);
		expect(sentAt(svc.sends, "/3")).toEqual([]);
		expect(seen).toEqual({ attempts: 0, attemptErrors: 0, retryOn: 0, errors: [refusal] });
		expect(settled).toHaveLength(1);
		expect(settled[0]).toMatchObject({ attempts: 1 });
	});

	it("refuses instead of waiting with a maxQueue of 0", async () => {
		const limit = originLimit({ concurrency: 2, maxQueue: 0 });
		const svc = service();
		const { exits } = await runTogether(
			[
				get(`${A}/1`, { originLimit: limit }),
				get(`${A}/2`, { originLimit: limit }),
				get(`${A}/3`, { originLimit: limit }),
				startingAt(100, get(`${A}/4`, { originLimit: limit })),
			],
			svc.layer,
		);
		expect(failureOf(exits[2])).toMatchObject({
			reason: "concurrency-limited",
			message: refusedMessage(2, 0),
		});
		expect(succeeded(exits[3])).toBe(true);
	});

	it("never refuses with a maxQueue of Infinity", async () => {
		const limit = originLimit({ concurrency: 1, maxQueue: Number.POSITIVE_INFINITY });
		const svc = service({ delayMs: () => 1 });
		const { exits } = await runTogether(
			Array.from({ length: 50 }, () => get(`${A}/r`, { originLimit: limit })),
			svc.layer,
		);
		expect(exits.every(succeeded)).toBe(true);
		expect(svc.peak.get(A)).toBe(1);
	});

	it("refuses a retry as the attempt it was about to make, and gives its budget token back", async () => {
		const limit = originLimit({ concurrency: 1, maxQueue: 1 });
		const budget = retryBudget({ initial: 1, max: 1, ratio: 0 });
		const svc = service({
			delayMs: (url) => (url.pathname === "/flaky" ? 0 : 1_000),
			respond: (url) => (url.pathname === "/flaky" ? status(503) : ok()),
		});
		const attemptErrors: Array<number> = [];
		const retried: Array<number> = [];
		const { exits } = await runTogether(
			[
				get(`${A}/flaky`, {
					originLimit: limit,
					retryBudget: budget,
					retries: 3,
					retryDelay: 100,
					onAttemptError: (_error, { attempt }) => {
						attemptErrors.push(attempt);
					},
					onRetry: ({ attempt }) => {
						retried.push(attempt);
					},
				}),
				// During the flaky call's backoff, one call takes the permit and one waits.
				startingAt(10, get(`${A}/hold`, { originLimit: limit })),
				startingAt(20, get(`${A}/queued`, { originLimit: limit })),
			],
			svc.layer,
		);
		expect(failureOf(exits[0])).toMatchObject({
			kind: "rejected",
			reason: "concurrency-limited",
			attempt: 2,
		});
		expect(attemptErrors).toEqual([1]);
		expect(retried).toHaveLength(1);
		expect(sentAt(svc.sends, "/flaky")).toEqual([0]);
		expect(budget.tokens).toBe(1);
		expect(succeeded(exits[1])).toBe(true);
		expect(succeeded(exits[2])).toBe(true);
	});

	it("earns no budget tokens for a refused call", async () => {
		const limit = originLimit({ concurrency: 1, maxQueue: 0 });
		const budget = retryBudget({ initial: 0, max: 10, ratio: 0.5 });
		const svc = service();
		const { exits } = await runTogether(
			[
				get(`${A}/1`, { originLimit: limit }),
				get(`${A}/2`, { originLimit: limit, retryBudget: budget }),
			],
			svc.layer,
		);
		expect(failureOf(exits[1])).toMatchObject({ reason: "concurrency-limited" });
		expect(budget.tokens).toBe(0);
	});

	it("gives a retry's budget token back when the deadline ends its wait for a permit", async () => {
		const limit = originLimit({ concurrency: 1 });
		const budget = retryBudget({ initial: 1, max: 1, ratio: 0 });
		const svc = service({
			delayMs: (url) => (url.pathname === "/flaky" ? 0 : 1_000),
			respond: (url) => (url.pathname === "/flaky" ? status(503) : ok()),
		});
		const { exits, endedAt } = await runTogether(
			[
				get(`${A}/flaky`, {
					originLimit: limit,
					retryBudget: budget,
					retries: 3,
					retryDelay: 100,
					deadline: 300,
				}),
				startingAt(10, get(`${A}/hold`, { originLimit: limit })),
			],
			svc.layer,
		);
		expect(failureOf(exits[0])).toMatchObject({ kind: "deadline", attempt: 2 });
		expect(endedAt[0]).toBe(300);
		expect(sentAt(svc.sends, "/flaky")).toEqual([0]);
		expect(budget.tokens).toBe(1);
	});

	it("fires onError once for a refusal under terminalOnError", async () => {
		const limit = originLimit({ concurrency: 1, maxQueue: 0 });
		const svc = service();
		const errors: Array<unknown> = [];
		const { exits } = await runTogether(
			[
				get(`${A}/1`, { originLimit: limit }),
				get(`${A}/2`, {
					originLimit: limit,
					future: { terminalOnError: true },
					onError: (error) => {
						errors.push(error);
					},
				}),
			],
			svc.layer,
		);
		expect(errors).toEqual([failureOf(exits[1])]);
		expect(errors[0]).toMatchObject({ reason: "concurrency-limited" });
	});
});

describe("the originLimit option", () => {
	it("fails pre-flight for anything but a limit originLimit() made", async () => {
		const { proxy, revoke } = Proxy.revocable({}, {});
		revoke();
		const svc = service();
		for (const [value, shown] of [
			[{ concurrency: 1, maxQueue: 1_000 }, "object"],
			[{ ...originLimit({ concurrency: 1 }) }, "object"],
			[proxy, "object"],
			[null, "null"],
			[5, "5"],
		] as const) {
			const errors: Array<unknown> = [];
			const { exits } = await runTogether(
				[
					get(`${A}/r`, {
						originLimit: value as never,
						onError: (error) => {
							errors.push(error);
						},
					}),
				],
				svc.layer,
			);
			const error = failureOf(exits[0]);
			expect(error).toMatchObject({
				kind: "rejected",
				reason: "invalid-option",
				message: `Invalid option "originLimit": expected a limit made by originLimit(), got ${shown}`,
			});
			expect(errors).toEqual([error]);
		}
		expect(svc.sends).toEqual([]);
	});

	it("is refused as a makeFetcher default unless originLimit() made it", () => {
		expect(() => makeFetcher({ originLimit: { concurrency: 1, maxQueue: 1 } as never })).toThrow(
			/Invalid option "originLimit": expected a limit made by originLimit\(\), got object/,
		);
	});
});
