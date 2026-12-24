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

// `withResponse`: the headers phase runs as the verbs', then the callback gets
// the response unread. Its readers share one bounded read (or stream it), work
// only while the callback runs, and the connection, the span, `onSettled` and
// an `originLimit` permit all end with the callback.

import {
	Cause,
	Deferred,
	Duration,
	Effect,
	Exit,
	Fiber,
	Layer,
	Schema,
	Stream,
	Tracer,
} from "effect";
import { HttpClient, type HttpClientRequest, HttpClientResponse } from "effect/http";
import { TestClock } from "effect/testing";
import { describe, expect, it } from "vitest";
import {
	FetcherError,
	type FetcherFailure,
	FetcherValidationError,
	get,
	makeFetcher,
	originLimit,
	type SettledEvent,
	type StreamedResponse,
	withResponse,
} from "../src/index.js";

//#region Helpers

const API = "https://api.test/items";
const encoder = new TextEncoder();
const decoder = new TextDecoder();

type Reply = (request: HttpClientRequest.HttpClientRequest, index: number) => Response;

/** A client that answers each request with `reply`, recording the requests. */
const transport = (reply: Reply) => {
	const requests: HttpClientRequest.HttpClientRequest[] = [];
	const layer = Layer.succeed(
		HttpClient.HttpClient,
		HttpClient.make((request) =>
			Effect.sync(() => {
				requests.push(request);
				return HttpClientResponse.fromWeb(request, reply(request, requests.length));
			}),
		),
	);
	return { layer, requests };
};

/** A JSON reply. */
const okJson = (value: unknown, init: ResponseInit = {}): Response =>
	new Response(JSON.stringify(value), {
		...init,
		headers: { "content-type": "application/json", ...(init.headers as Record<string, string>) },
	});

interface Source {
	readonly body: ReadableStream<Uint8Array>;
	/** Reads the body answered. */
	readonly pulled: () => number;
	/** Times the body was cancelled. */
	readonly cancelled: () => number;
}

/**
 * A body that hands out `chunks` one pull at a time, then ends as `end` says:
 * closes, errors (a transport failure partway), or never ends.
 */
const chunked = (
	chunks: ReadonlyArray<string>,
	end: "close" | "error" | "hang" = "close",
): Source => {
	const queue = chunks.map((chunk) => encoder.encode(chunk));
	let index = 0;
	let pulled = 0;
	let cancelled = 0;
	const body = new ReadableStream<Uint8Array>(
		{
			pull: (controller) => {
				pulled++;
				const next = queue[index];
				index++;
				if (next !== undefined) {
					controller.enqueue(next);
					return;
				}
				if (end === "close") controller.close();
				else if (end === "error") controller.error(new Error("connection reset"));
				else return new Promise<void>(() => {});
			},
			cancel: () => {
				cancelled++;
			},
		},
		{ highWaterMark: 0 },
	);
	return { body, pulled: () => pulled, cancelled: () => cancelled };
};

/**
 * A body that hands out `first`, settles `started` as it does, then never ends:
 * a read of it is known to be in progress once `started` has settled.
 */
const stalling = (first: string) => {
	let markStarted: () => void = () => {};
	const started = new Promise<void>((resolve) => {
		markStarted = resolve;
	});
	let pulls = 0;
	const body = new ReadableStream<Uint8Array>(
		{
			pull: (controller) => {
				pulls++;
				if (pulls === 1) {
					controller.enqueue(encoder.encode(first));
					markStarted();
					return;
				}
				return new Promise<void>(() => {});
			},
		},
		{ highWaterMark: 0 },
	);
	return { body, started: Effect.promise(() => started) };
};

/**
 * A body whose one read waits at `gate` (settling `started` as it begins), then
 * ends with `late`: a read of it can be made to finish after the callback has.
 * Like the transport, it does not watch the request's abort signal.
 */
const gated = (late: string) => {
	let open: () => void = () => {};
	const gate = new Promise<void>((resolve) => {
		open = resolve;
	});
	let markStarted: () => void = () => {};
	const started = new Promise<void>((resolve) => {
		markStarted = resolve;
	});
	const body = new ReadableStream<Uint8Array>(
		{
			pull: async (controller) => {
				markStarted();
				await gate;
				controller.enqueue(encoder.encode(late));
				controller.close();
			},
		},
		{ highWaterMark: 0 },
	);
	return { body, started: Effect.promise(() => started), open: () => open() };
};

const run = <A, E>(
	effect: Effect.Effect<A, E, HttpClient.HttpClient>,
	layer: Layer.Layer<HttpClient.HttpClient>,
): Promise<Exit.Exit<A, E>> => Effect.runPromise(Effect.exit(Effect.provide(effect, layer)));

/** The typed failure of `exit`, failing the test when there is none. */
const failureOf = <A, E>(exit: Exit.Exit<A, E>): E => {
	if (Exit.isSuccess(exit)) throw new Error("expected a failure");
	const found = Cause.findErrorOption(exit.cause);
	if (found._tag === "None")
		throw new Error(`expected a typed failure: ${Cause.pretty(exit.cause)}`);
	return found.value;
};

const valueOf = <A, E>(exit: Exit.Exit<A, E>): A => {
	if (Exit.isFailure(exit)) throw new Error(`expected a success: ${Cause.pretty(exit.cause)}`);
	return exit.value;
};

const recordingTracer = () => {
	const spans: Tracer.Span[] = [];
	const tracer = Tracer.make({
		span(options) {
			const span = Tracer.nativeTracer.span(options);
			spans.push(span);
			return span;
		},
	});
	return { spans, layer: Layer.succeed(Tracer.Tracer, tracer) };
};

//#endregion

describe("withResponse – the response", () => {
	it("hands a 2xx response to the callback unread and resolves to what it returns", async () => {
		const source = chunked(['{"id":', "1}"]);
		const { layer } = transport(
			() =>
				new Response(source.body, {
					status: 201,
					headers: { "content-type": "application/json", "x-request-id": "r-1" },
				}),
		);
		let pulledBeforeRead = -1;
		const exit = await run(
			withResponse(`${API}?token=SECRET`, (res) =>
				Effect.gen(function* () {
					pulledBeforeRead = source.pulled();
					const body = yield* res.json();
					return {
						body,
						status: res.status,
						url: res.url,
						finalUrl: res.finalUrl,
						redirected: res.redirected,
						attempts: res.attempts,
						requestId: res.header("X-Request-ID"),
						missing: res.header("x-missing"),
					};
				}),
			),
			layer,
		);
		const value = valueOf(exit);
		expect(pulledBeforeRead).toBe(0);
		expect(value).toEqual({
			body: { id: 1 },
			status: 201,
			url: `${API}?token=REDACTED`,
			finalUrl: `${API}?token=REDACTED`,
			redirected: false,
			attempts: 1,
			requestId: "r-1",
			missing: undefined,
		});
	});

	it("takes the callback alone, without options", async () => {
		const { layer } = transport(() => new Response("hello", { status: 200 }));
		const exit = await run(
			withResponse(API, (res) => res.text()),
			layer,
		);
		expect(valueOf(exit)).toBe("hello");
	});

	it("reads the body once for bytes(), text(), json() and valid(), each bytes() a copy", async () => {
		const source = chunked(['{"name":"a"}']);
		const { layer } = transport(
			() => new Response(source.body, { headers: { "content-type": "application/json" } }),
		);
		const exit = await run(
			withResponse(API, (res) =>
				Effect.gen(function* () {
					const first = yield* res.bytes();
					first[0] = 0;
					const second = yield* res.bytes();
					const text = yield* res.text();
					const json = yield* res.json();
					const valid = yield* res.valid(Schema.Struct({ name: Schema.String }));
					return { second: decoder.decode(second), text, json, valid };
				}),
			),
			layer,
		);
		expect(valueOf(exit)).toEqual({
			second: '{"name":"a"}',
			text: '{"name":"a"}',
			json: { name: "a" },
			valid: { name: "a" },
		});
		// One chunk and the end: the body was read through once.
		expect(source.pulled()).toBe(2);
	});

	it("decodes text() with the charset the Content-Type names", async () => {
		const latin1 = new Uint8Array([0x63, 0x61, 0x66, 0xe9]);
		const { layer } = transport(
			() => new Response(latin1, { headers: { "content-type": "text/plain; charset=iso-8859-1" } }),
		);
		const exit = await run(
			withResponse(API, (res) => res.text()),
			layer,
		);
		expect(valueOf(exit)).toBe("café");
	});

	it("fails json() as parse for a body that is not JSON, and valid() as validation", async () => {
		const { layer } = transport(
			() => new Response("<html>", { headers: { "content-type": "text/html" } }),
		);
		const parse = failureOf(
			await run(
				withResponse(API, (res) => res.json()),
				layer,
			),
		);
		expect(parse).toBeInstanceOf(FetcherError);
		expect((parse as FetcherError).kind).toBe("parse");

		const { layer: jsonLayer } = transport(() => okJson({ name: 1 }));
		const invalid = failureOf(
			await run(
				withResponse(API, (res) => res.valid(Schema.Struct({ name: Schema.String }))),
				jsonLayer,
			),
		);
		expect(invalid).toBeInstanceOf(FetcherValidationError);
	});

	it("streams the body chunk by chunk", async () => {
		const source = chunked(["a", "b", "c"]);
		const { layer } = transport(() => new Response(source.body));
		const exit = await run(
			withResponse(API, (res) => Stream.runCollect(res.stream)),
			layer,
		);
		expect(valueOf(exit).map((chunk) => decoder.decode(chunk))).toEqual(["a", "b", "c"]);
	});

	it("sends the method, params and body the options give", async () => {
		const { layer, requests } = transport(() => new Response("ok"));
		const exit = await run(
			withResponse(API, { method: "POST", body: { q: 1 }, params: { page: 2 } }, (res) =>
				res.text(),
			),
			layer,
		);
		expect(valueOf(exit)).toBe("ok");
		expect(requests).toHaveLength(1);
		expect(requests[0]?.method).toBe("POST");
		expect(requests[0]?.url).toBe(`${API}?page=2`);
		expect(requests[0]?.body._tag).toBe("Uint8Array");
	});
});

describe("withResponse – the readers' rules", () => {
	const rejectedReason = (exit: Exit.Exit<unknown, unknown>) => {
		const error = failureOf(exit);
		expect(error).toBeInstanceOf(FetcherError);
		return { kind: (error as FetcherError).kind, reason: (error as FetcherError).reason };
	};

	it("refuses stream after another reader as body-consumed", async () => {
		const { layer } = transport(() => new Response("abc"));
		const exit = await run(
			withResponse(API, (res) => Effect.andThen(res.bytes(), Stream.runCollect(res.stream))),
			layer,
		);
		expect(rejectedReason(exit)).toEqual({ kind: "rejected", reason: "body-consumed" });
	});

	it("refuses any reader after stream as body-consumed", async () => {
		const { layer } = transport(() => new Response("abc"));
		const exit = await run(
			withResponse(API, (res) => Effect.andThen(Stream.runDrain(res.stream), res.text())),
			layer,
		);
		expect(rejectedReason(exit)).toEqual({ kind: "rejected", reason: "body-consumed" });
	});

	it("refuses stream run a second time as body-consumed", async () => {
		const { layer } = transport(() => new Response("abc"));
		const exit = await run(
			withResponse(API, (res) =>
				Effect.andThen(Stream.runDrain(res.stream), Stream.runDrain(res.stream)),
			),
			layer,
		);
		expect(rejectedReason(exit)).toEqual({ kind: "rejected", reason: "body-consumed" });
	});

	it("refuses a read after the callback ended as response-closed", async () => {
		const { layer } = transport(() => new Response("abc"));
		const kept = await run(
			withResponse(API, (res) => Effect.succeed(res)),
			layer,
		);
		const res: StreamedResponse = valueOf(kept);
		for (const read of [res.bytes(), res.text(), res.json(), Stream.runDrain(res.stream)]) {
			const exit = await Effect.runPromise(Effect.exit(read));
			expect(rejectedReason(exit)).toEqual({ kind: "rejected", reason: "response-closed" });
		}
	});

	it("releases the connection when the callback ends without reading", async () => {
		const source = chunked(["a", "b"], "hang");
		const { layer } = transport(() => new Response(source.body));
		const exit = await run(
			withResponse(API, () => Effect.succeed("done")),
			layer,
		);
		expect(valueOf(exit)).toBe("done");
		expect(source.cancelled()).toBe(1);
	});

	it("fails a buffering read past maxResponseBytes as too-large", async () => {
		const source = chunked(["12345", "67890"]);
		const { layer } = transport(() => new Response(source.body));
		const error = failureOf(
			await run(
				withResponse(API, { maxResponseBytes: 8 }, (res) => res.bytes()),
				layer,
			),
		) as FetcherError;
		expect(error.kind).toBe("too-large");
		expect(error).toMatchObject({ limit: 8, received: 10, source: "stream" });
	});

	it("fails a stream past maxResponseBytes as too-large, after the chunks within it", async () => {
		const source = chunked(["1234", "5678", "9"]);
		const { layer } = transport(() => new Response(source.body));
		const seen: string[] = [];
		const error = failureOf(
			await run(
				withResponse(API, { maxResponseBytes: 8 }, (res) =>
					Stream.runForEach(res.stream, (chunk) =>
						Effect.sync(() => {
							seen.push(decoder.decode(chunk));
						}),
					),
				),
				layer,
			),
		) as FetcherError;
		expect(seen).toEqual(["1234", "5678"]);
		expect(error.kind).toBe("too-large");
		expect(error).toMatchObject({ limit: 8, received: 9, source: "stream" });
	});

	it("fails a stream before a byte is read when Content-Length is past the limit", async () => {
		const source = chunked(["0123456789"]);
		const { layer } = transport(
			() => new Response(source.body, { headers: { "content-length": "10" } }),
		);
		const error = failureOf(
			await run(
				withResponse(API, { maxResponseBytes: 4 }, (res) => Stream.runDrain(res.stream)),
				layer,
			),
		) as FetcherError;
		expect(error).toMatchObject({
			kind: "too-large",
			limit: 4,
			received: 10,
			source: "content-length",
		});
		expect(source.pulled()).toBe(0);
	});

	it("fails a body whose transport fails partway as transport, body-read", async () => {
		const source = chunked(["abc"], "error");
		const { layer } = transport(() => new Response(source.body));
		for (const read of [
			(res: StreamedResponse) => Stream.runDrain(res.stream),
			(res: StreamedResponse) => res.text(),
		]) {
			const fresh = chunked(["abc"], "error");
			const { layer: freshLayer } = transport(() => new Response(fresh.body));
			const error = failureOf(await run(withResponse(API, read), freshLayer)) as FetcherError;
			expect(error.kind).toBe("transport");
			expect(error.reason).toBe("body-read");
			expect(error.status).toBe(200);
		}
		expect(layer).toBeDefined();
	});

	it("never retries once the response is handed over", async () => {
		const { layer, requests } = transport(() => new Response(chunked(["a"], "error").body));
		const error = failureOf(
			await run(
				withResponse(API, { retries: 3, retryDelay: 0 }, (res) => res.text()),
				layer,
			),
		) as FetcherError;
		expect(error.reason).toBe("body-read");
		expect(requests).toHaveLength(1);
	});
});

describe("withResponse – reads cut short, shared and scoped", () => {
	it("fails later reads as body-read once a read was cut short", async () => {
		const source = stalling("a");
		const { layer } = transport(() => new Response(source.body));
		const exit = await run(
			withResponse(API, (res) =>
				Effect.gen(function* () {
					// The read loses the race once its first chunk has arrived.
					const first = yield* Effect.exit(Effect.raceFirst(res.bytes(), source.started));
					const second = yield* Effect.exit(res.text());
					return { first, second };
				}),
			),
			layer,
		);
		const { first, second } = valueOf(exit);
		expect(Exit.isSuccess(first)).toBe(true);
		const error = failureOf(second) as FetcherError;
		expect(error).toMatchObject({ kind: "transport", reason: "body-read", status: 200 });
		expect(error.message).toContain("interrupted");
	});

	it("hands nothing out from reads that end after the callback did, as response-closed", async () => {
		const source = gated("late");
		const { layer } = transport(() => new Response(source.body));
		const exit = await run(
			Effect.gen(function* () {
				const [reader, waiter] = yield* withResponse(API, (res) =>
					Effect.gen(function* () {
						// Both outlive the callback: the first reads, the second waits on it.
						const first = yield* Effect.forkDetach(res.bytes());
						yield* source.started;
						const second = yield* Effect.forkDetach(res.text());
						yield* Effect.yieldNow;
						return [first, second] as const;
					}),
				);
				// The read finishes only now, on a backend that went on reading.
				source.open();
				return [yield* Fiber.await(reader), yield* Fiber.await(waiter)] as const;
			}),
			layer,
		);
		const [reader, waiter] = valueOf(exit);
		for (const late of [reader, waiter]) {
			expect(failureOf(late)).toMatchObject({ kind: "rejected", reason: "response-closed" });
		}
	});

	it("lets a reader waiting on another's read be interrupted", async () => {
		const source = stalling("a");
		const { layer } = transport(() => new Response(source.body));
		const exit = await run(
			withResponse(API, (res) =>
				Effect.gen(function* () {
					yield* Effect.forkChild(res.bytes());
					yield* source.started;
					// The read is under way and never ends: the second reader waits on it,
					// and must give way to the race's winner.
					return yield* Effect.raceFirst(res.text(), Effect.succeed("gave up"));
				}),
			),
			layer,
		);
		expect(valueOf(exit)).toBe("gave up");
	});

	it("shares one read between readers that run at once", async () => {
		const source = chunked(["ab", "cd"]);
		const { layer } = transport(() => new Response(source.body));
		const exit = await run(
			withResponse(API, (res) =>
				Effect.all([res.bytes(), res.text(), res.text()], { concurrency: "unbounded" }),
			),
			layer,
		);
		const [bytes, text, again] = valueOf(exit);
		expect(decoder.decode(bytes)).toBe("abcd");
		expect([text, again]).toEqual(["abcd", "abcd"]);
		expect(source.pulled()).toBe(3);
	});

	it("leaves the callback's own Scope to its caller", async () => {
		const { layer } = transport(() => new Response("ok"));
		const order: string[] = [];
		const exit = await run(
			Effect.scoped(
				Effect.gen(function* () {
					yield* withResponse(API, () =>
						Effect.acquireRelease(
							Effect.sync(() => {
								order.push("acquire");
							}),
							() =>
								Effect.sync(() => {
									order.push("release");
								}),
						),
					);
					order.push("after");
				}),
			),
			layer,
		);
		expect(Exit.isSuccess(exit)).toBe(true);
		expect(order).toEqual(["acquire", "after", "release"]);
	});

	it("reports the redirect it followed", async () => {
		const { layer, requests } = transport((_, index) =>
			index === 1
				? new Response(null, { status: 302, headers: { location: "https://api.test/moved" } })
				: new Response("moved here"),
		);
		const exit = await run(
			withResponse(API, (res) =>
				Effect.map(res.text(), (text) => ({
					text,
					finalUrl: res.finalUrl,
					redirected: res.redirected,
				})),
			),
			layer,
		);
		expect(valueOf(exit)).toEqual({
			text: "moved here",
			finalUrl: "https://api.test/moved",
			redirected: true,
		});
		expect(requests).toHaveLength(2);
	});

	it("answers header() for a name that is not a string with undefined", async () => {
		const { layer } = transport(() => new Response("ok", { headers: { etag: '"1"' } }));
		const exit = await run(
			withResponse(API, (res) =>
				Effect.succeed([
					res.header(42 as never),
					res.header(undefined as never),
					res.header("ETag"),
				]),
			),
			layer,
		);
		expect(valueOf(exit)).toEqual([undefined, undefined, '"1"']);
	});

	it("reports onSettled as interrupted when the callback is interrupted", async () => {
		const { layer } = transport(() => new Response("ok"));
		const settled: SettledEvent[] = [];
		const errors: FetcherFailure[] = [];
		const exit = await Effect.runPromise(
			Effect.gen(function* () {
				const started = yield* Deferred.make<void>();
				const fiber = yield* Effect.forkChild(
					withResponse(
						API,
						{
							onError: (error) => {
								errors.push(error);
							},
							onSettled: (event) => {
								settled.push(event);
							},
						},
						() => Effect.andThen(Deferred.succeed(started, undefined), Effect.never),
					),
				);
				yield* Deferred.await(started);
				yield* Fiber.interrupt(fiber);
				yield* Effect.yieldNow;
				return yield* Fiber.await(fiber);
			}).pipe(Effect.provide(layer)),
		);
		expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
		expect(errors).toEqual([]);
		expect(settled).toEqual([expect.objectContaining({ outcome: "interrupted", status: 200 })]);
		expect(settled[0]).not.toHaveProperty("error");
	});
});

describe("withResponse – the headers phase", () => {
	it("fails a non-2xx status before the callback, as the verbs do, and retries it", async () => {
		const { layer, requests } = transport((_, index) =>
			index === 1 ? new Response("busy", { status: 503 }) : new Response("ok"),
		);
		let calls = 0;
		const exit = await run(
			withResponse(API, { retries: 1, retryDelay: 0 }, (res) =>
				Effect.flatMap(res.text(), (text) =>
					Effect.sync(() => {
						calls++;
						return { text, attempts: res.attempts };
					}),
				),
			),
			layer,
		);
		expect(valueOf(exit)).toEqual({ text: "ok", attempts: 2 });
		expect(calls).toBe(1);
		expect(requests).toHaveLength(2);

		const { layer: notFound } = transport(() => new Response("missing", { status: 404 }));
		let ran = false;
		const error = failureOf(
			await run(
				withResponse(API, () =>
					Effect.sync(() => {
						ran = true;
					}),
				),
				notFound,
			),
		) as FetcherError;
		expect(ran).toBe(false);
		expect(error.kind).toBe("status");
		expect(error.status).toBe(404);
	});

	it("refuses schema, responseType and a missing callback before sending", async () => {
		const { layer, requests } = transport(() => new Response("ok"));
		for (const call of [
			withResponse(API, { schema: Schema.String } as never, (res) => res.text()),
			withResponse(API, { responseType: "text" } as never, (res) => res.text()),
			withResponse(API, {}, undefined as never),
			withResponse(`${API}?token=SECRET`, {}, "not a callback" as never),
		]) {
			const error = failureOf(await run(call, layer)) as FetcherError;
			expect(error.kind).toBe("rejected");
			expect(error.reason).toBe("invalid-option");
			expect(error.url.startsWith(API)).toBe(true);
			expect(error.url).not.toContain("SECRET");
		}
		expect(requests).toHaveLength(0);
	});

	it("bounds only the wait for the headers with timeout", async () => {
		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const body = new ReadableStream<Uint8Array>({
			pull: async (controller) => {
				await gate;
				controller.enqueue(encoder.encode('{"late":true}'));
				controller.close();
			},
		});
		const { layer } = transport(
			() => new Response(body, { headers: { "content-type": "application/json" } }),
		);
		const exit = await Effect.runPromise(
			Effect.gen(function* () {
				const started = yield* Deferred.make<void>();
				const fiber = yield* Effect.forkChild(
					withResponse(API, { timeout: 1_000 }, (res) =>
						Effect.andThen(Deferred.succeed(started, undefined), res.json()),
					),
				);
				yield* Deferred.await(started);
				yield* TestClock.adjust(Duration.seconds(5));
				release();
				return yield* Fiber.await(fiber);
			}).pipe(Effect.provide(Layer.merge(layer, TestClock.layer()))),
		);
		expect(valueOf(exit)).toEqual({ late: true });
	});
});

describe("withResponse – the deadline, the signal and the hooks", () => {
	it("ends the callback at the deadline with the call's deadline failure", async () => {
		const { layer } = transport(() => new Response("ok"));
		const errors: FetcherFailure[] = [];
		const settled: SettledEvent[] = [];
		let interrupted = false;
		const exit = await Effect.runPromise(
			Effect.gen(function* () {
				const started = yield* Deferred.make<void>();
				const fiber = yield* Effect.forkChild(
					withResponse(
						API,
						{
							deadline: 1_000,
							onError: (error) => {
								errors.push(error);
							},
							onSettled: (event) => {
								settled.push(event);
							},
						},
						() =>
							Effect.andThen(
								Deferred.succeed(started, undefined),
								Effect.sleep(Duration.seconds(10)),
							).pipe(
								Effect.onInterrupt(() =>
									Effect.sync(() => {
										interrupted = true;
									}),
								),
							),
					),
				);
				yield* Deferred.await(started);
				yield* TestClock.adjust(Duration.seconds(1));
				return yield* Fiber.await(fiber);
			}).pipe(Effect.provide(Layer.merge(layer, TestClock.layer()))),
		);
		const error = failureOf(exit) as FetcherError;
		expect(error.kind).toBe("deadline");
		expect(interrupted).toBe(true);
		expect(errors).toEqual([error]);
		expect(settled).toHaveLength(1);
		expect(settled[0]).toMatchObject({ outcome: "failure", attempts: 1, error });
	});

	it("ends the callback when the signal fires, as aborted", async () => {
		const { layer } = transport(() => new Response("ok"));
		const controller = new AbortController();
		const exit = await run(
			withResponse(API, { signal: controller.signal }, () =>
				Effect.andThen(
					Effect.sync(() => controller.abort()),
					Effect.never,
				),
			),
			layer,
		);
		const error = failureOf(exit) as FetcherError;
		expect(error.kind).toBe("aborted");
	});

	it("runs onError for a reader's failure the callback lets escape, once", async () => {
		const { layer } = transport(() => new Response("not json"));
		const errors: FetcherFailure[] = [];
		const settled: SettledEvent[] = [];
		const exit = await run(
			withResponse(
				API,
				{
					onError: (error) => {
						errors.push(error);
					},
					onSettled: (event) => {
						settled.push(event);
					},
				},
				(res) => res.json(),
			),
			layer,
		);
		const error = failureOf(exit);
		expect(errors).toEqual([error]);
		expect(settled).toEqual([expect.objectContaining({ outcome: "failure", status: 200, error })]);
	});

	it("never runs onError for a failure the callback handles, or one of its own", async () => {
		const { layer } = transport(() => new Response("not json"));
		const errors: FetcherFailure[] = [];
		const settled: SettledEvent[] = [];
		const options = {
			onError: (error: FetcherFailure) => {
				errors.push(error);
			},
			onSettled: (event: SettledEvent) => {
				settled.push(event);
			},
		};
		const handled = await run(
			withResponse(API, options, (res) =>
				Effect.catch(res.json(), () => Effect.succeed("fallback")),
			),
			layer,
		);
		expect(valueOf(handled)).toBe("fallback");

		const own = await run(
			withResponse(API, options, () => Effect.fail("mine" as const)),
			layer,
		);
		expect(failureOf(own)).toBe("mine");

		// The callback rethrowing a reader's failure it wrapped is its own failure.
		const wrapped = await run(
			withResponse(API, options, (res) =>
				Effect.mapError(res.json(), (error) => ({ wrapped: error })),
			),
			layer,
		);
		expect(failureOf(wrapped)).toHaveProperty("wrapped");

		expect(errors).toEqual([]);
		expect(settled.map((event) => [event.outcome, event.status, "error" in event])).toEqual([
			["success", 200, false],
			["failure", 200, false],
			["failure", 200, false],
		]);
	});

	it("reports onSettled once the callback has ended, with its outcome", async () => {
		const { layer } = transport(() => new Response("ok"));
		const order: string[] = [];
		const exit = await run(
			withResponse(
				API,
				{
					onSettled: (event) => {
						order.push(`settled:${event.outcome}`);
					},
				},
				(res) =>
					Effect.map(res.text(), (text) => {
						order.push("callback");
						return text;
					}),
			),
			layer,
		);
		expect(valueOf(exit)).toBe("ok");
		expect(order).toEqual(["callback", "settled:success"]);
	});
});

describe("withResponse – a hook that never settles", () => {
	const interruptDuringHook = async (status: number) => {
		const { layer } = transport(() => new Response("ok", { status }));
		return Effect.runPromise(
			Effect.gen(function* () {
				const hookRan = yield* Deferred.make<SettledEvent>();
				const fiber = yield* Effect.forkChild(
					withResponse(
						API,
						{
							onSettled: (event) => {
								Deferred.doneUnsafe(hookRan, Exit.succeed(event));
								return new Promise<void>(() => {});
							},
						},
						(res) => res.text(),
					),
				);
				const event = yield* Deferred.await(hookRan);
				yield* Fiber.interrupt(fiber);
				return { event, exit: yield* Fiber.await(fiber) };
			}).pipe(Effect.provide(layer)),
		);
	};

	it("lets the caller interrupt a close stuck on onSettled, after a 2xx", async () => {
		const { event, exit } = await interruptDuringHook(200);
		expect(event).toMatchObject({ outcome: "success", status: 200 });
		expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
	});

	it("lets the caller interrupt a close stuck on onSettled, after a status failure", async () => {
		const { event, exit } = await interruptDuringHook(500);
		expect(event).toMatchObject({ outcome: "failure", status: 500 });
		// As for the verbs: the interruption ends the wait, and the outcome stands.
		expect(Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause)).toBe(true);
		expect(failureOf(exit)).toMatchObject({ kind: "status", status: 500 });
	});
});

describe("withResponse – a stream still running at the close", () => {
	it("hands out no chunk once the callback has ended", async () => {
		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let pulls = 0;
		const body = new ReadableStream<Uint8Array>(
			{
				pull: async (controller) => {
					pulls++;
					if (pulls === 1) {
						controller.enqueue(encoder.encode("first"));
						return;
					}
					await gate;
					controller.enqueue(encoder.encode("late"));
					controller.close();
				},
			},
			{ highWaterMark: 0 },
		);
		const { layer } = transport(() => new Response(body));
		const seen: string[] = [];
		const exit = await run(
			Effect.gen(function* () {
				const fiber = yield* withResponse(API, (res) =>
					Effect.gen(function* () {
						const firstSeen = yield* Deferred.make<void>();
						const reader = yield* Effect.forkDetach(
							Stream.runForEach(res.stream, (chunk) =>
								Effect.andThen(
									Effect.sync(() => {
										seen.push(decoder.decode(chunk));
									}),
									Deferred.succeed(firstSeen, undefined),
								),
							),
						);
						yield* Deferred.await(firstSeen);
						return reader;
					}),
				);
				release();
				return yield* Fiber.await(fiber);
			}),
			layer,
		);
		const readerExit = valueOf(exit);
		expect(seen).toEqual(["first"]);
		expect(failureOf(readerExit)).toMatchObject({ kind: "rejected", reason: "response-closed" });
	});
});

describe("withResponse – originLimit", () => {
	it("holds the permit until the callback ends", async () => {
		const { layer } = transport(() => new Response("ok"));
		const limit = originLimit({ concurrency: 1, maxQueue: 0 });
		const exit = await run(
			Effect.gen(function* () {
				const inside = yield* withResponse(API, { originLimit: limit }, () =>
					Effect.exit(get(API, { originLimit: limit, responseType: "text" })),
				);
				const after = yield* get(API, { originLimit: limit, responseType: "text" });
				return { inside, after };
			}),
			layer,
		);
		const { inside, after } = valueOf(exit);
		const refused = failureOf(inside) as FetcherError;
		expect(refused.reason).toBe("concurrency-limited");
		expect(after).toBe("ok");
	});
});

describe("withResponse – a failure that ends the callback", () => {
	it("gives the connection and its permit back before onError runs", async () => {
		const { layer } = transport((_, index) =>
			index === 1 ? new Response(chunked(["abcdef"]).body) : new Response("ok"),
		);
		const limit = originLimit({ concurrency: 1, maxQueue: 0 });
		let duringOnError: Exit.Exit<string, FetcherFailure> | undefined;
		const exit = await run(
			withResponse(
				API,
				{
					originLimit: limit,
					maxResponseBytes: 3,
					// The limit refuses at once (no queue) while the permit is held.
					onError: () =>
						run(get(API, { originLimit: limit, responseType: "text" }), layer).then((inner) => {
							duringOnError = inner;
						}),
				},
				(res) => res.text(),
			),
			layer,
		);
		expect(failureOf(exit)).toMatchObject({ kind: "too-large" });
		expect(duringOnError === undefined ? undefined : valueOf(duringOnError)).toBe("ok");
	});
});

describe("withResponse – the span", () => {
	it("covers the callback and ends with nothing from the body or the result", async () => {
		const { layer } = transport(() => new Response("SECRET-BODY"));
		const tracer = recordingTracer();
		let statusInside: string | undefined;
		const exit = await run(
			withResponse(API, (res) =>
				Effect.map(res.text(), (text) => {
					statusInside = tracer.spans.find((span) => span.name === "GET")?.status._tag;
					return `${text}-RESULT`;
				}),
			).pipe(Effect.provide(tracer.layer)),
			layer,
		);
		expect(valueOf(exit)).toBe("SECRET-BODY-RESULT");
		const span = tracer.spans.find((candidate) => candidate.name === "GET");
		expect(statusInside).toBe("Started");
		expect(span?.status._tag).toBe("Ended");
		expect(span?.attributes.get("http.response.status_code")).toBe(200);
		const ended = span?.status._tag === "Ended" ? span.status.exit : undefined;
		expect(ended !== undefined && Exit.isSuccess(ended)).toBe(true);
		expect(JSON.stringify(ended)).not.toContain("SECRET");
	});

	it("ends failed, with a fixed phrase, when the callback fails", async () => {
		const { layer } = transport(() => new Response("ok"));
		const tracer = recordingTracer();
		await run(
			withResponse(API, () => Effect.fail(new Error("SECRET-REASON"))).pipe(
				Effect.provide(tracer.layer),
			),
			layer,
		);
		const span = tracer.spans.find((candidate) => candidate.name === "GET");
		const ended = span?.status._tag === "Ended" ? span.status.exit : undefined;
		expect(ended !== undefined && Exit.isFailure(ended)).toBe(true);
		expect(Cause.pretty((ended as Exit.Failure<unknown, unknown>).cause)).not.toContain("SECRET");
	});

	it("makes no span under tracing: false", async () => {
		const { layer } = transport(() => new Response("ok"));
		const tracer = recordingTracer();
		const exit = await run(
			withResponse(API, { tracing: false }, (res) => res.text()).pipe(Effect.provide(tracer.layer)),
			layer,
		);
		expect(valueOf(exit)).toBe("ok");
		expect(tracer.spans.filter((span) => span.name === "GET")).toEqual([]);
	});
});

describe("withResponse – a client's", () => {
	it("merges the client's defaults into the call", async () => {
		const { layer, requests } = transport(() => new Response("ok"));
		const client = makeFetcher({ headers: { "x-client": "yes" } });
		const exit = await run(
			client.withResponse(API, (res) => res.text()),
			layer,
		);
		expect(valueOf(exit)).toBe("ok");
		expect(requests[0]?.headers["x-client"]).toBe("yes");
	});
});
