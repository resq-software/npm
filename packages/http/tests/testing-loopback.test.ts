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
 *
 * SPDX-License-Identifier: Apache-2.0
 */

// The loopback server of `@resq-systems/http/testing`, driven over a real
// socket by Effect's `FetchHttpClient`: what it records, how it answers, how
// it fails a connection, and its lifecycle. Then the plan's two integration
// checks: Effect's own combinators on a loopback client provided through
// `provideHttpClient`, and the retry budget and origin limit under concurrent
// load. Everything here runs in real time, as a real socket does.

import { Cause, Effect, Exit, Fiber, Layer } from "effect";
import { FetchHttpClient, HttpClient } from "effect/http";
import { CircuitBreaker, RateLimiter } from "effect/persistence";
import { request as httpRequest } from "node:http";
import { describe, expect, it, vi } from "vitest";
import { get, head, originLimit, post, provideHttpClient, retryBudget } from "../src/index.js";
import {
	empty,
	hang,
	json,
	type LoopbackServer,
	loopbackServer,
	type MockAnswer,
	networkError,
	redirect,
	startLoopbackServer,
	type TestDoubleOptions,
	text,
} from "../src/testing/index.js";

//#region Helpers

type AnyExit = Exit.Exit<unknown, unknown>;
type Call = Effect.Effect<unknown, unknown, HttpClient.HttpClient>;

/** Runs `effect` through Effect's fetch client. */
const run = (effect: Call): Promise<AnyExit> =>
	Effect.runPromise(Effect.exit(effect.pipe(Effect.provide(FetchHttpClient.layer))));

/** Starts a server for `use` and closes it afterwards, however `use` ends. */
const withServer = async <A>(
	answer: MockAnswer,
	use: (server: LoopbackServer) => Promise<A>,
	options?: TestDoubleOptions,
): Promise<A> => {
	const server = await startLoopbackServer(answer, options);
	try {
		return await use(server);
	} finally {
		await server.close();
	}
};

const valueOf = (exit: AnyExit): unknown => {
	if (Exit.isFailure(exit)) throw new Error(`expected success, got ${Cause.pretty(exit.cause)}`);
	return exit.value;
};

const failureOf = (exit: AnyExit): unknown => {
	if (Exit.isSuccess(exit)) return undefined;
	const reason = exit.cause.reasons[0];
	return reason !== undefined && reason._tag === "Fail" ? reason.error : undefined;
};

/** A one-shot signal a handler fires, so a test waits on an event, not on time. */
const signal = (): { readonly fire: () => void; readonly fired: Promise<void> } => {
	let fire!: () => void;
	const fired = new Promise<void>((resolve) => {
		fire = resolve;
	});
	return { fire, fired };
};

/**
 * A recorded header, by a name held in a variable: these tests read names such
 * as `__proto__` that must be looked up as keys, never as properties.
 */
const headerOf = (
	request: { readonly headers: Readonly<Record<string, string>> } | undefined,
	name: string,
) => request?.headers[name];

/** A call that fails fast, so a test sees the first failure. */
const once = { retries: 0 } as const;

//#endregion

//#region Recording

describe("loopback server: what it records", () => {
	it("listens on 127.0.0.1 and records each request, its headers and its body", async () => {
		await withServer(json({ ok: true }), async (server) => {
			expect(server.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
			expect(server.url).toBe(`http://127.0.0.1:${server.port}`);

			const first = await run(
				get(`${server.url}/users/1?fields=name`, { headers: { "x-trace": "t1" } }),
			);
			const second = await run(post(`${server.url}/users`, { name: "Ada" }));

			expect(valueOf(first)).toEqual({ ok: true });
			expect(valueOf(second)).toEqual({ ok: true });
			const [read, write] = server.requests;
			expect(read).toMatchObject({
				index: 0,
				method: "GET",
				url: `${server.url}/users/1?fields=name`,
				path: "/users/1",
				body: undefined,
			});
			expect(read?.headers["x-trace"]).toBe("t1");
			expect(write).toMatchObject({ index: 1, method: "POST", path: "/users" });
			expect(write?.json()).toEqual({ name: "Ada" });
			expect(write?.headers["content-type"]).toBe("application/json");
		});
	});

	it("keeps headers named __proto__ or constructor, in a request and in a reply", async () => {
		const reply = text("x", {
			headers: [
				["constructor", "hello"],
				["__proto__", "p"],
			],
		});
		await withServer(reply, async (server) => {
			const response = await fetch(server.url);
			// fetch drops a `__proto__` request header itself, so send these through node:http.
			await new Promise<void>((resolve, reject) => {
				const sent = httpRequest({ host: "127.0.0.1", port: server.port, path: "/" }, (answer) => {
					answer.resume();
					answer.on("end", resolve);
				});
				sent.setHeader("constructor", "c");
				sent.setHeader("__proto__", "q");
				sent.on("error", reject).end();
			});

			expect(response.headers.get("constructor")).toBe("hello");
			expect(response.headers.get("__proto__")).toBe("p");
			expect(headerOf(server.requests[1], "constructor")).toBe("c");
			expect(headerOf(server.requests[1], "__proto__")).toBe("q");
			expect(headerOf(server.requests[0], "constructor")).toBeUndefined();
		});
	});

	it("records an origin-form target starting with // as a path, and an absolute-form one as sent", async () => {
		await withServer(empty(), async (server) => {
			await fetch(`${server.url}//other.test/x?y=1`);
			await new Promise<void>((resolve, reject) => {
				httpRequest(
					{ host: "127.0.0.1", port: server.port, path: "http://other.test/x" },
					(response) => {
						response.resume();
						response.on("end", resolve);
					},
				)
					.on("error", reject)
					.end();
			});

			const [originForm, absoluteForm] = server.requests;
			expect(originForm).toMatchObject({
				path: "//other.test/x",
				url: `${server.url}//other.test/x?y=1`,
			});
			expect(absoluteForm).toMatchObject({ path: "/x", url: "http://other.test/x" });
		});
	});

	it("records a body sent with no length, as a stream is", async () => {
		await withServer(empty(), async (server) => {
			const stream = new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(new TextEncoder().encode("chunked"));
					controller.close();
				},
			});

			const response = await fetch(`${server.url}/upload`, {
				method: "POST",
				body: stream,
				duplex: "half",
			} as RequestInit);

			expect(response.status).toBe(204);
			expect(server.requests[0]?.text).toBe("chunked");
		});
	});
});

//#endregion

//#region Answers

describe("loopback server: how it answers", () => {
	it("answers a list in order, and a request past its end gets a 500 with the error kept", async () => {
		await withServer([json("first")], async (server) => {
			const first = await run(get(`${server.url}/x`, once));
			const second = await run(get(`${server.url}/x`, once));

			expect(valueOf(first)).toBe("first");
			expect(failureOf(second)).toMatchObject({ kind: "status", status: 500 });
			expect(server.errors).toHaveLength(1);
			expect(server.errors[0]).toBeInstanceOf(RangeError);
			expect(server.errors[0]).toMatchObject({
				message: `startLoopbackServer(): no reply left for request 1 (GET ${server.url}/x); the list has 1`,
			});
		});
	});

	it("gives a 500 to a request whose handler throws, keeping its error", async () => {
		const boom = new Error("boom");
		await withServer(
			() => {
				throw boom;
			},
			async (server) => {
				const response = await fetch(`${server.url}/x`);

				expect(response.status).toBe(500);
				expect(await response.text()).toBe("The loopback handler failed");
				expect(server.errors).toEqual([boom]);
			},
		);
	});

	it("takes a promise, an Effect or a web Response from a handler", async () => {
		await withServer(
			(request) => {
				if (request.path === "/promise") return Promise.resolve(json({ via: "promise" }));
				if (request.path === "/effect") return Effect.succeed(json({ via: "effect" }));
				return new Response(JSON.stringify({ via: "web" }), {
					headers: { "content-type": "application/json" },
				});
			},
			async (server) => {
				const values = [];
				for (const path of ["/promise", "/effect", "/web"]) {
					values.push(valueOf(await run(get(`${server.url}${path}`))));
				}

				expect(values).toEqual([{ via: "promise" }, { via: "effect" }, { via: "web" }]);
			},
		);
	});

	it("sends every value of a repeated header, and no body to a HEAD request", async () => {
		const reply = text("body", {
			headers: [
				["set-cookie", "a=1"],
				["set-cookie", "b=2"],
			],
		});
		await withServer(reply, async (server) => {
			const response = await fetch(server.url);
			const headResponse = await fetch(server.url, { method: "HEAD" });

			expect(response.headers.getSetCookie()).toEqual(["a=1", "b=2"]);
			expect(await response.text()).toBe("body");
			expect(headResponse.headers.get("content-type")).toBe("text/plain; charset=utf-8");
			expect(await headResponse.text()).toBe("");
			const viaHead = valueOf(await run(head(server.url)));
			expect(viaHead.data).toBeUndefined();
			expect(viaHead.headers["content-type"]).toBe("text/plain; charset=utf-8");
		});
	});

	it("sends a redirect over the wire for the client to follow", async () => {
		await withServer(
			(request) => (request.path === "/old" ? redirect("/new") : json({ at: request.path })),
			async (server) => {
				const exit = await run(get(`${server.url}/old`));

				expect(valueOf(exit)).toEqual({ at: "/new" });
				expect(server.requests.map((request) => request.path)).toEqual(["/old", "/new"]);
			},
		);
	});

	it("gives a 413 to a body over maxRequestBodyBytes, without recording or handling it", async () => {
		let handled = 0;
		await withServer(
			() => {
				handled += 1;
				return empty();
			},
			async (server) => {
				const exit = await run(post(`${server.url}/x`, "hello", { ...once, bodyType: "text" }));

				expect(failureOf(exit)).toMatchObject({ kind: "status", status: 413 });
				expect(server.requests).toEqual([]);
				expect(handled).toBe(0);
			},
			{ maxRequestBodyBytes: 4 },
		);
	});
});

//#endregion

//#region Failures

describe("loopback server: failures", () => {
	it("drops the connection for a networkError()", async () => {
		await withServer(networkError(), async (server) => {
			expect(failureOf(await run(get(server.url, once)))).toMatchObject({
				kind: "transport",
				reason: "network",
			});
		});
	});

	it("drops the connection after the body's bytes for an ending of reset", async () => {
		await withServer(json({ a: 1 }, { ending: "reset" }), async (server) => {
			expect(failureOf(await run(get(server.url, once)))).toMatchObject({
				kind: "transport",
				reason: "body-read",
			});
		});
	});

	it("never answers a hang(), so the timeout ends the call", async () => {
		await withServer(hang(), async (server) => {
			expect(failureOf(await run(get(server.url, { ...once, timeout: 200 })))).toMatchObject({
				kind: "timeout",
			});
		});
	});

	it("never ends a hanging body, so the deadline ends the call", async () => {
		await withServer(json({ a: 1 }, { ending: "hang" }), async (server) => {
			expect(failureOf(await run(get(server.url, { ...once, deadline: 300 })))).toMatchObject({
				kind: "deadline",
			});
		});
	});
});

//#endregion

//#region Lifecycle

describe("loopback server: lifecycle", () => {
	it("counts requests in flight, and reset() forgets the requests and the peak", async () => {
		await withServer(json(1, { delayMs: 50 }), async (server) => {
			const limit = originLimit({ concurrency: 2 });

			const exits = await Promise.all(
				Array.from({ length: 4 }, (_, index) =>
					run(get(`${server.url}/${index}`, { originLimit: limit })),
				),
			);

			expect(exits.map(valueOf)).toEqual([1, 1, 1, 1]);
			expect(server.peakInFlight).toBe(2);
			expect(server.inFlight).toBe(0);
			server.reset();
			expect(server.requests).toEqual([]);
			expect(server.peakInFlight).toBe(0);
		});
	});

	it("closes once, however often close() is called, and refuses calls afterwards", async () => {
		const server = await startLoopbackServer(json(1));
		const { url } = server;

		await Promise.all([server.close(), server.close()]);
		await server.close();

		expect(failureOf(await run(get(url, once)))).toMatchObject({
			kind: "transport",
			reason: "network",
		});
	});

	it("closes a server with a request still hanging", async () => {
		const arrived = signal();
		const server = await startLoopbackServer(() => {
			arrived.fire();
			return hang();
		});
		const call = Effect.runFork(get(server.url, once).pipe(Effect.provide(FetchHttpClient.layer)));
		await arrived.fired;

		await server.close();
		const exit = await Effect.runPromise(Fiber.await(call));

		expect(failureOf(exit)).toMatchObject({ kind: "transport", reason: "network" });
	});

	it("cancels a reply's delay when it closes, so no timer outlives it", async () => {
		const realSetTimeout = globalThis.setTimeout;
		const armed = signal();
		let delayTimer: unknown;
		const setSpy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
			handler: () => void,
			ms?: number,
		) => {
			const timer = realSetTimeout(handler, ms);
			if (ms === 60_000) {
				delayTimer = timer;
				armed.fire();
			}
			return timer;
		}) as typeof setTimeout);
		const clearSpy = vi.spyOn(globalThis, "clearTimeout");
		try {
			const server = await startLoopbackServer(json(1, { delayMs: 60_000 }));
			const pending = fetch(server.url).then(
				() => "answered",
				() => "dropped",
			);
			await armed.fired;

			await server.close();

			expect(clearSpy).toHaveBeenCalledWith(delayTimer);
			expect(await pending).toBe("dropped");
		} finally {
			setSpy.mockRestore();
			clearSpy.mockRestore();
		}
	});

	it("interrupts a handler still running when it closes, without keeping an error", async () => {
		const arrived = signal();
		let interrupted = false;
		const server = await startLoopbackServer(() =>
			Effect.andThen(Effect.sync(arrived.fire), Effect.never).pipe(
				Effect.onInterrupt(() =>
					Effect.sync(() => {
						interrupted = true;
					}),
				),
			),
		);
		const pending = fetch(server.url).then(
			() => "answered",
			() => "dropped",
		);
		await arrived.fired;

		await server.close();

		expect(interrupted).toBe(true);
		expect(await pending).toBe("dropped");
		expect(server.errors).toEqual([]);
	});

	it("keeps no error a handler ends with after reset(), since its request is gone", async () => {
		const arrived = signal();
		const gate = signal();
		await withServer(
			async (request) => {
				if (request.path === "/slow") {
					arrived.fire();
					await gate.fired;
					throw new Error("late");
				}
				throw new Error("current");
			},
			async (server) => {
				const slow = fetch(`${server.url}/slow`);
				await arrived.fired;
				server.reset();
				gate.fire();

				expect((await slow).status).toBe(500);
				expect((await fetch(`${server.url}/now`)).status).toBe(500);
				expect(server.errors.map((error) => (error as Error).message)).toEqual(["current"]);
				expect(server.requests.map((request) => [request.index, request.path])).toEqual([
					[0, "/now"],
				]);
			},
		);
	});

	it("loopbackServer() closes the server when its scope does", async () => {
		const program = Effect.gen(function* () {
			const server = yield* loopbackServer(json({ scoped: true }));
			const value = yield* get(server.url);
			return { url: server.url, value };
		}).pipe(Effect.scoped, Effect.provide(FetchHttpClient.layer));

		const { url, value } = await Effect.runPromise(program);

		expect(value).toEqual({ scoped: true });
		expect(failureOf(await run(get(url, once)))).toMatchObject({
			kind: "transport",
			reason: "network",
		});
	});

	it("checks its answer and options when called, before any server starts", () => {
		expect(() => startLoopbackServer(42 as never)).toThrow(
			new TypeError(
				"startLoopbackServer(): expected a handler function, a reply or a list of replies, got 42",
			),
		);
		expect(() => loopbackServer([])).toThrow(
			new TypeError("loopbackServer(): expected at least one reply in the list"),
		);
		expect(() => loopbackServer(json(1), { maxRequestBodyBytes: 0 })).toThrow(RangeError);
	});
});

//#endregion

//#region Composition

describe("composition: Effect's combinators on a loopback client", () => {
	it("reports an open circuit from withCircuitBreaker, without a second request reaching the server", async () => {
		await withServer(text("down", { status: 503 }), async (server) => {
			const program = Effect.gen(function* () {
				const breaker = yield* CircuitBreaker.make({
					tripPolicy: CircuitBreaker.consecutive(1),
					openDuration: "1 minute",
				});
				const client = (yield* HttpClient.HttpClient).pipe(
					HttpClient.withCircuitBreaker({ breaker }),
				);
				const first = yield* Effect.exit(get(server.url, once).pipe(provideHttpClient(client)));
				const second = yield* Effect.exit(get(server.url, once).pipe(provideHttpClient(client)));
				return { first, second };
			}).pipe(
				Effect.scoped,
				Effect.provide(Layer.merge(FetchHttpClient.layer, CircuitBreaker.layerStoreMemory())),
			);

			const { first, second } = await Effect.runPromise(program);

			expect(failureOf(first)).toMatchObject({ kind: "status", status: 503 });
			expect(failureOf(second)).toMatchObject({ kind: "rejected", reason: "circuit-open" });
			expect(server.requests).toHaveLength(1);
		});
	});

	it("sends through withRateLimiter, and reports its store failing as client-error without sending", async () => {
		const failure = () =>
			new RateLimiter.RateLimiterError({
				reason: new RateLimiter.RateLimitStoreError({ message: "the store is down" }),
			});
		const failingStore = Layer.succeed(RateLimiter.RateLimiterStore, {
			fixedWindow: () => Effect.fail(failure()),
			tokenBucket: () => Effect.fail(failure()),
			adaptiveConsume: () => Effect.fail(failure()),
			adaptiveFeedback: () => Effect.fail(failure()),
		});
		const call = (url: string) =>
			Effect.gen(function* () {
				const limiter = yield* RateLimiter.make;
				const client = (yield* HttpClient.HttpClient).pipe(
					HttpClient.withRateLimiter({
						limiter,
						key: "orders",
						limit: 10,
						window: "1 minute",
						times: 0,
					}),
				);
				return yield* Effect.exit(get(url, once).pipe(provideHttpClient(client)));
			});

		await withServer(json({ ok: true }), async (server) => {
			const passed = await Effect.runPromise(
				call(server.url).pipe(
					Effect.provide(Layer.merge(FetchHttpClient.layer, RateLimiter.layerStoreMemory)),
				),
			);
			const refused = await Effect.runPromise(
				call(server.url).pipe(Effect.provide(Layer.merge(FetchHttpClient.layer, failingStore))),
			);

			expect(valueOf(passed)).toEqual({ ok: true });
			expect(failureOf(refused)).toMatchObject({ kind: "rejected", reason: "client-error" });
			expect(server.requests).toHaveLength(1);
		});
	});
});

//#endregion

//#region Resilience

describe("resilience: the retry budget and the origin limit under concurrent load", () => {
	it("spends a shared budget across concurrent calls, with no more than the limit in flight", async () => {
		await withServer(text("busy", { status: 503, delayMs: 20 }), async (server) => {
			const budget = retryBudget({ initial: 2, ratio: 0 });
			const limit = originLimit({ concurrency: 2 });
			const options = {
				retries: 3,
				retryDelay: 10,
				retryJitter: "none",
				retryBudget: budget,
				originLimit: limit,
			} as const;

			const exits = await Promise.all(
				Array.from({ length: 5 }, (_, index) => run(get(`${server.url}/${index}`, options))),
			);

			for (const exit of exits)
				expect(failureOf(exit)).toMatchObject({ kind: "status", status: 503 });
			expect(server.requests).toHaveLength(5 + 2);
			expect(budget.tokens).toBeLessThan(1);
			expect(server.peakInFlight).toBe(2);
		});
	});

	it("frees a call's permit while it waits to retry, so another call goes first", async () => {
		const sent: string[] = [];
		const firstArrived = signal();
		await withServer(
			(request) => {
				sent.push(request.path);
				const firstTry = request.path === "/a" && sent.filter((path) => path === "/a").length === 1;
				if (firstTry) firstArrived.fire();
				return firstTry ? text("busy", { status: 503, delayMs: 50 }) : json(request.path);
			},
			async (server) => {
				const limit = originLimit({ concurrency: 1 });
				const a = run(
					get(`${server.url}/a`, {
						retries: 1,
						retryDelay: 300,
						retryJitter: "none",
						originLimit: limit,
					}),
				);
				await firstArrived.fired;
				const b = run(get(`${server.url}/b`, { ...once, originLimit: limit }));

				const [first, second] = await Promise.all([a, b]);

				expect(valueOf(first)).toBe("/a");
				expect(valueOf(second)).toBe("/b");
				expect(sent).toEqual(["/a", "/b", "/a"]);
				expect(server.peakInFlight).toBe(1);
			},
		);
	});
});

//#endregion
