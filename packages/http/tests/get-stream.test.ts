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

// `getStream`: the headers phase runs as the verbs', then the body is handed
// out as a stream whose connection the caller's scope owns. The stream is
// bounded as it is read, fails at the deadline, and the span and `onSettled`
// end with the scope; an `originLimit` permit is released at the headers.

import {
	Cause,
	Deferred,
	Duration,
	Effect,
	Exit,
	Fiber,
	Layer,
	Scope,
	Stream,
	Tracer,
} from "effect";
import { HttpClient, type HttpClientRequest, HttpClientResponse } from "effect/http";
import { TestClock } from "effect/testing";
import { describe, expect, it } from "vitest";
import {
	type FetcherError,
	type FetcherFailure,
	get,
	getStream,
	makeFetcher,
	originLimit,
	type SettledEvent,
} from "../src/index.js";

//#region Helpers

const API = "https://api.test/export";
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

interface Source {
	readonly body: ReadableStream<Uint8Array>;
	readonly pulled: () => number;
	readonly cancelled: () => number;
}

/** A body that hands out `chunks` one pull at a time, then closes or never ends. */
const chunked = (chunks: ReadonlyArray<string>, end: "close" | "hang" = "close"): Source => {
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

const run = <A, E>(
	effect: Effect.Effect<A, E, HttpClient.HttpClient>,
	layer: Layer.Layer<HttpClient.HttpClient>,
): Promise<Exit.Exit<A, E>> => Effect.runPromise(Effect.exit(Effect.provide(effect, layer)));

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

const text = (chunks: ReadonlyArray<Uint8Array>): string =>
	chunks.map((chunk) => decoder.decode(chunk)).join("");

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

describe("getStream – the stream", () => {
	it("resolves at the headers to the body as a stream, readable while the scope is open", async () => {
		const source = chunked(["a", "b", "c"]);
		const { layer } = transport(() => new Response(source.body));
		const exit = await run(
			Effect.scoped(
				Effect.gen(function* () {
					const body = yield* getStream(API);
					const pulledAtHeaders = source.pulled();
					const chunks = yield* Stream.runCollect(body);
					return { pulledAtHeaders, text: text(chunks) };
				}),
			),
			layer,
		);
		expect(valueOf(exit)).toEqual({ pulledAtHeaders: 0, text: "abc" });
	});

	it("releases the connection when the scope closes, read to the end or not", async () => {
		const source = chunked(["a", "b"], "hang");
		const { layer } = transport(() => new Response(source.body));
		const exit = await run(
			Effect.scoped(
				Effect.flatMap(getStream(API), (body) => Stream.runCollect(Stream.take(body, 1))),
			),
			layer,
		);
		expect(text(valueOf(exit))).toBe("a");
		expect(source.cancelled()).toBe(1);
	});

	it("refuses a stream run after its scope closed as response-closed, reporting nothing more", async () => {
		const { layer } = transport(() => new Response("abc"));
		const errors: FetcherFailure[] = [];
		const settled: SettledEvent[] = [];
		const kept = valueOf(
			await run(
				Effect.scoped(
					getStream(API, {
						onError: (error) => {
							errors.push(error);
						},
						onSettled: (event) => {
							settled.push(event);
						},
					}),
				),
				layer,
			),
		);
		const error = failureOf(
			await Effect.runPromise(Effect.exit(Stream.runDrain(kept))),
		) as FetcherError;
		expect(error).toMatchObject({ kind: "rejected", reason: "response-closed" });
		expect(errors).toEqual([]);
		expect(settled).toEqual([expect.objectContaining({ outcome: "success", status: 200 })]);
	});

	it("refuses a stream run twice as body-consumed", async () => {
		const { layer } = transport(() => new Response("abc"));
		const exit = await run(
			Effect.scoped(
				Effect.flatMap(getStream(API), (body) =>
					Effect.andThen(Stream.runDrain(body), Stream.runDrain(body)),
				),
			),
			layer,
		);
		expect(failureOf(exit)).toMatchObject({ kind: "rejected", reason: "body-consumed" });
	});

	it("reports onError once, for the first failure, when a failed stream is run again", async () => {
		const { layer } = transport(() => new Response(chunked(["1234", "5678"]).body));
		const errors: FetcherFailure[] = [];
		const settled: SettledEvent[] = [];
		const exit = await run(
			Effect.scoped(
				Effect.gen(function* () {
					const stream = yield* getStream(API, {
						maxResponseBytes: 6,
						onError: (error) => {
							errors.push(error);
						},
						onSettled: (event) => {
							settled.push(event);
						},
					});
					const first = failureOf(yield* Effect.exit(Stream.runDrain(stream)));
					const second = failureOf(yield* Effect.exit(Stream.runDrain(stream)));
					return { first, second };
				}),
			),
			layer,
		);
		const { first, second } = valueOf(exit);
		expect(first).toMatchObject({ kind: "too-large" });
		expect(second).toMatchObject({ kind: "rejected", reason: "body-consumed" });
		expect(errors).toEqual([first]);
		expect(settled).toEqual([expect.objectContaining({ outcome: "failure", error: first })]);
	});

	it("fails as too-large past maxResponseBytes, reporting onError once", async () => {
		const { layer } = transport(() => new Response(chunked(["1234", "5678"]).body));
		const errors: FetcherFailure[] = [];
		const exit = await run(
			Effect.scoped(
				Effect.flatMap(
					getStream(API, {
						maxResponseBytes: 6,
						onError: (error) => {
							errors.push(error);
						},
					}),
					Stream.runDrain,
				),
			),
			layer,
		);
		const error = failureOf(exit) as FetcherError;
		expect(error).toMatchObject({ kind: "too-large", limit: 6, received: 8 });
		expect(errors).toEqual([error]);
	});

	it("fails as status before resolving for a non-2xx response, reporting onSettled then", async () => {
		const { layer } = transport(() => new Response("gone", { status: 410 }));
		const settled: SettledEvent[] = [];
		const order: string[] = [];
		const exit = await run(
			Effect.scoped(
				Effect.gen(function* () {
					const opened = yield* Effect.exit(
						getStream(API, {
							onSettled: (event) => {
								settled.push(event);
								order.push("settled");
							},
						}),
					);
					order.push("after");
					return opened;
				}),
			),
			layer,
		);
		const error = failureOf(valueOf(exit)) as FetcherError;
		expect(error).toMatchObject({ kind: "status", status: 410 });
		expect(order).toEqual(["settled", "after"]);
		expect(settled).toEqual([expect.objectContaining({ outcome: "failure", status: 410, error })]);
	});
});

describe("getStream – its lifetime", () => {
	it("reports onSettled when the scope closes, not at the headers", async () => {
		const { layer } = transport(() => new Response("abc"));
		const order: string[] = [];
		const exit = await run(
			Effect.gen(function* () {
				const scope = yield* Scope.make();
				const body = yield* Scope.provide(
					getStream(API, {
						onSettled: (event) => {
							order.push(`settled:${event.outcome}:${event.status}`);
						},
					}),
					scope,
				);
				order.push("headers");
				const chunks = yield* Stream.runCollect(body);
				order.push("read");
				yield* Scope.close(scope, Exit.void);
				order.push("closed");
				return text(chunks);
			}),
			layer,
		);
		expect(valueOf(exit)).toBe("abc");
		expect(order).toEqual(["headers", "read", "settled:success:200", "closed"]);
	});

	it("fails the stream at the deadline with the call's deadline failure", async () => {
		const source = chunked(["first"], "hang");
		const { layer } = transport(() => new Response(source.body));
		const settled: SettledEvent[] = [];
		const exit = await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const body = yield* getStream(API, {
						deadline: 2_000,
						onSettled: (event) => {
							settled.push(event);
						},
					});
					const fiber = yield* Effect.forkChild(Stream.runCollect(body));
					yield* Effect.yieldNow;
					yield* TestClock.adjust(Duration.seconds(2));
					return yield* Fiber.await(fiber);
				}),
			).pipe(Effect.provide(Layer.merge(layer, TestClock.layer()))),
		);
		const error = failureOf(exit) as FetcherError;
		expect(error.kind).toBe("deadline");
		expect(settled).toEqual([expect.objectContaining({ outcome: "failure", error })]);
	});

	it("fails the stream when the signal fires partway, as aborted", async () => {
		const { layer } = transport(() => new Response(chunked(["first"], "hang").body));
		const controller = new AbortController();
		const errors: FetcherFailure[] = [];
		const seen: string[] = [];
		const exit = await run(
			Effect.scoped(
				Effect.gen(function* () {
					const stream = yield* getStream(API, {
						signal: controller.signal,
						onError: (error) => {
							errors.push(error);
						},
					});
					const firstSeen = yield* Deferred.make<void>();
					const fiber = yield* Effect.forkChild(
						Stream.runForEach(stream, (chunk) =>
							Effect.andThen(
								Effect.sync(() => {
									seen.push(decoder.decode(chunk));
								}),
								Deferred.succeed(firstSeen, undefined),
							),
						),
					);
					yield* Deferred.await(firstSeen);
					controller.abort();
					return yield* Fiber.join(fiber);
				}),
			),
			layer,
		);
		const error = failureOf(exit) as FetcherError;
		expect(error.kind).toBe("aborted");
		expect(seen).toEqual(["first"]);
		expect(errors).toEqual([error]);
	});

	it("cuts a stream never run off at the deadline: releases it, reports it, fails its run", async () => {
		const source = chunked(["a", "b"], "hang");
		const { layer } = transport(() => new Response(source.body));
		const errors: FetcherFailure[] = [];
		const settled: SettledEvent[] = [];
		const exit = await Effect.runPromise(
			Effect.exit(
				Effect.scoped(
					Effect.gen(function* () {
						const body = yield* getStream(API, {
							deadline: 1_000,
							onError: (error) => {
								errors.push(error);
							},
							onSettled: (event) => {
								settled.push(event);
							},
						});
						yield* TestClock.adjust(Duration.millis(999));
						const before = { errors: errors.length, cancelled: source.cancelled() };
						yield* TestClock.adjust(Duration.millis(1));
						const after = { errors: errors.length, cancelled: source.cancelled() };
						const ran = yield* Effect.exit(Stream.runDrain(body));
						return { before, after, ran, settledBeforeClose: settled.length };
					}),
				),
			).pipe(Effect.provide(Layer.merge(layer, TestClock.layer()))),
		);
		const { before, after, ran, settledBeforeClose } = valueOf(exit);
		expect(before).toEqual({ errors: 0, cancelled: 0 });
		expect(after).toEqual({ errors: 1, cancelled: 1 });
		const error = failureOf(ran);
		expect(error).toBe(errors[0]);
		expect((error as FetcherError).kind).toBe("deadline");
		expect(settledBeforeClose).toBe(0);
		expect(settled).toEqual([expect.objectContaining({ outcome: "failure", error })]);
	});

	it("reports the deadline while the consumer is busy between pulls, and fails its next pull", async () => {
		const { layer } = transport(() => new Response(chunked(["a", "b"]).body));
		const errors: FetcherFailure[] = [];
		const exit = await Effect.runPromise(
			Effect.exit(
				Effect.scoped(
					Effect.gen(function* () {
						const body = yield* getStream(API, {
							deadline: 1_000,
							onError: (error) => {
								errors.push(error);
							},
						});
						const busy = yield* Deferred.make<void>();
						const resume = yield* Deferred.make<void>();
						const fiber = yield* Effect.forkChild(
							Stream.runForEach(body, () =>
								Effect.andThen(Deferred.succeed(busy, undefined), Deferred.await(resume)),
							),
						);
						yield* Deferred.await(busy);
						yield* TestClock.adjust(Duration.seconds(1));
						const reportedWhileBusy = errors.length;
						yield* Deferred.succeed(resume, undefined);
						return { reportedWhileBusy, consumer: yield* Fiber.await(fiber) };
					}),
				),
			).pipe(Effect.provide(Layer.merge(layer, TestClock.layer()))),
		);
		const { reportedWhileBusy, consumer } = valueOf(exit);
		expect(reportedWhileBusy).toBe(1);
		const error = failureOf(consumer) as FetcherError;
		expect(error.kind).toBe("deadline");
		expect(errors).toEqual([error]);
	});

	it("keeps watching for the run that has the body when another run is refused it", async () => {
		const { layer } = transport(() => new Response(chunked(["a"], "hang").body));
		const exit = await Effect.runPromise(
			Effect.exit(
				Effect.scoped(
					Effect.gen(function* () {
						const body = yield* getStream(API, { deadline: 1_000 });
						const reading = yield* Deferred.make<void>();
						const owner = yield* Effect.forkChild(
							Stream.runForEach(body, () => Deferred.succeed(reading, undefined)),
						);
						yield* Deferred.await(reading);
						// A second run, refused while the first waits on a body that never ends.
						const refused = yield* Effect.exit(Stream.runDrain(body));
						yield* TestClock.adjust(Duration.seconds(1));
						// The watcher still ends the first run at the deadline.
						return { refused, owner: yield* Fiber.await(owner) };
					}),
				),
			).pipe(Effect.provide(Layer.merge(layer, TestClock.layer()))),
		);
		const { refused, owner } = valueOf(exit);
		expect(failureOf(refused)).toMatchObject({ kind: "rejected", reason: "body-consumed" });
		expect(failureOf(owner)).toMatchObject({ kind: "deadline" });
	});

	it("records a cut-off the consumer saw, when it closes its scope at once", async () => {
		const { layer } = transport(() => new Response(chunked(["a"], "hang").body));
		const errors: FetcherFailure[] = [];
		const settled: SettledEvent[] = [];
		const exit = await Effect.runPromise(
			Effect.exit(
				Effect.scoped(
					Effect.gen(function* () {
						const body = yield* getStream(API, {
							deadline: 1_000,
							// A report that never settles: past the deadline its wait ends at once.
							onError: (error) => {
								errors.push(error);
								return new Promise<void>(() => {});
							},
							onSettled: (event) => {
								settled.push(event);
							},
						});
						const fiber = yield* Effect.forkChild(Effect.exit(Stream.runDrain(body)));
						yield* Effect.yieldNow;
						yield* TestClock.adjust(Duration.seconds(1));
						// The consumer handles the failure, and the scope closes with success.
						return yield* Fiber.join(fiber);
					}),
				),
			).pipe(Effect.provide(Layer.merge(layer, TestClock.layer()))),
		);
		const error = failureOf(valueOf(exit)) as FetcherError;
		expect(error.kind).toBe("deadline");
		expect(errors).toEqual([error]);
		expect(settled).toEqual([expect.objectContaining({ outcome: "failure", error })]);
	});

	it("stops watching the deadline once the stream has been read to its end", async () => {
		const { layer } = transport(() => new Response(chunked(["a"]).body));
		const errors: FetcherFailure[] = [];
		const settled: SettledEvent[] = [];
		const exit = await Effect.runPromise(
			Effect.exit(
				Effect.scoped(
					Effect.gen(function* () {
						const body = yield* getStream(API, {
							deadline: 1_000,
							onError: (error) => {
								errors.push(error);
							},
							onSettled: (event) => {
								settled.push(event);
							},
						});
						const chunks = yield* Stream.runCollect(body);
						yield* TestClock.adjust(Duration.seconds(5));
						return text(chunks);
					}),
				),
			).pipe(Effect.provide(Layer.merge(layer, TestClock.layer()))),
		);
		expect(valueOf(exit)).toBe("a");
		expect(errors).toEqual([]);
		expect(settled).toEqual([expect.objectContaining({ outcome: "success", status: 200 })]);
	});

	it("lets the caller interrupt a scope close stuck on onSettled", async () => {
		const { layer } = transport(() => new Response("ok"));
		const exit = await Effect.runPromise(
			Effect.gen(function* () {
				const hookRan = yield* Deferred.make<void>();
				const fiber = yield* Effect.forkChild(
					Effect.scoped(
						Effect.flatMap(
							getStream(API, {
								onSettled: () => {
									Deferred.doneUnsafe(hookRan, Exit.void);
									return new Promise<void>(() => {});
								},
							}),
							Stream.runDrain,
						),
					),
				);
				yield* Deferred.await(hookRan);
				yield* Fiber.interrupt(fiber);
				return yield* Fiber.await(fiber);
			}).pipe(Effect.provide(layer)),
		);
		expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
	});

	it("releases the originLimit permit at the headers", async () => {
		const { layer } = transport(() => new Response("ok"));
		const limit = originLimit({ concurrency: 1, maxQueue: 0 });
		const exit = await run(
			Effect.scoped(
				Effect.gen(function* () {
					const body = yield* getStream(API, { originLimit: limit });
					const meanwhile = yield* get(API, { originLimit: limit, responseType: "text" });
					const chunks = yield* Stream.runCollect(body);
					return { meanwhile, body: text(chunks) };
				}),
			),
			layer,
		);
		expect(valueOf(exit)).toEqual({ meanwhile: "ok", body: "ok" });
	});

	it("keeps the call's span open until the scope closes, and ends it with nothing from the body", async () => {
		const { layer } = transport(() => new Response("SECRET-BODY"));
		const tracer = recordingTracer();
		const statuses: string[] = [];
		const spanStatus = () =>
			tracer.spans.find((span) => span.name === "GET")?.status._tag ?? "none";
		const exit = await run(
			Effect.gen(function* () {
				const scope = yield* Scope.make();
				const body = yield* Scope.provide(getStream(API), scope);
				statuses.push(spanStatus());
				const chunks = yield* Stream.runCollect(body);
				statuses.push(spanStatus());
				yield* Scope.close(scope, Exit.succeed("SECRET-RESULT"));
				statuses.push(spanStatus());
				return text(chunks);
			}).pipe(Effect.provide(tracer.layer)),
			layer,
		);
		expect(valueOf(exit)).toBe("SECRET-BODY");
		expect(statuses).toEqual(["Started", "Started", "Ended"]);
		const span = tracer.spans.find((candidate) => candidate.name === "GET");
		const ended = span?.status._tag === "Ended" ? span.status.exit : undefined;
		expect(ended !== undefined && Exit.isSuccess(ended)).toBe(true);
		expect(JSON.stringify(ended)).not.toContain("SECRET");
	});

	it("merges a client's defaults into the call", async () => {
		const { layer, requests } = transport(() => new Response("ok"));
		const client = makeFetcher({ headers: { "x-client": "yes" } });
		const exit = await run(
			Effect.scoped(Effect.flatMap(client.getStream(API), Stream.runCollect)),
			layer,
		);
		expect(text(valueOf(exit))).toBe("ok");
		expect(requests[0]?.headers["x-client"]).toBe("yes");
	});
});
