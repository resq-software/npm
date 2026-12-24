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

// `tracing: false`: the call is not traced. No package span, no Effect
// `HttpClient` span and no trace headers; nothing recorded on any span, the
// caller's included. The caller's own code (hooks, and fetcher calls a client
// makes from its send step) keeps the caller's tracer setting, and errors still
// carry a real trace ID.

import { Cause, Effect, Exit, Layer, Option, Tracer } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { describe, expect, it } from "vitest";
import { FetcherError, type FetcherOptions, get, makeFetcher } from "../src/index.js";

//#region Helpers

const BASE = "https://api.test";
const ORDERS = `${BASE}/orders`;
const TOKEN = `${BASE}/token`;
const UPSTREAM_TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736";
const UPSTREAM_TRACEPARENT = `00-${UPSTREAM_TRACE_ID}-00f067aa0ba902b7-01`;
const off = { tracing: false } as const;

type Handler = (
	request: HttpClientRequest.HttpClientRequest,
) => Effect.Effect<HttpClientResponse.HttpClientResponse>;

/** A tracer that records every span it makes, and the names of each span's events. */
const recordingTracer = () => {
	const spans: Tracer.Span[] = [];
	const events = new Map<Tracer.Span, string[]>();
	const tracer = Tracer.make({
		span(options) {
			const span = Tracer.nativeTracer.span(options);
			const names: string[] = [];
			const record = span.event.bind(span);
			events.set(span, names);
			spans.push(span);
			return Object.assign(span, {
				event: (name: string, startTime: bigint, attributes?: Record<string, unknown>) => {
					names.push(name);
					record(name, startTime, attributes);
				},
			});
		},
	});
	return { spans, events, layer: Layer.succeed(Tracer.Tracer, tracer) };
};

const respond = (
	request: HttpClientRequest.HttpClientRequest,
	body: BodyInit | null,
	init: ResponseInit = {},
): Effect.Effect<HttpClientResponse.HttpClientResponse> =>
	Effect.succeed(HttpClientResponse.fromWeb(request, new Response(body, init)));

const okJson: Handler = (request) =>
	respond(request, JSON.stringify({ ok: true }), {
		status: 200,
		headers: { "content-type": "application/json" },
	});

/** Answers each request with the next status in `statuses`, then `200`. */
const statusSequence = (statuses: ReadonlyArray<number>): Handler => {
	let call = 0;
	return (request) => {
		const status = statuses[call++];
		return status === undefined ? okJson(request) : respond(request, "busy", { status });
	};
};

const recordingClient = (handler: Handler = okJson) => {
	const requests: HttpClientRequest.HttpClientRequest[] = [];
	const client = HttpClient.make((request) => {
		requests.push(request);
		return handler(request);
	});
	return { requests, client, layer: Layer.succeed(HttpClient.HttpClient, client) };
};

/**
 * A client that runs `nested` before each request it sends, from its send step
 * (`mapRequestEffect`), as an auth middleware fetching a token would.
 */
const nestingClient = (
	nested: (base: HttpClient.HttpClient) => Effect.Effect<unknown, unknown, HttpClient.HttpClient>,
) => {
	const base = recordingClient();
	const client = HttpClient.mapRequestEffect(base.client, (request) =>
		nested(base.client).pipe(
			Effect.provideService(HttpClient.HttpClient, base.client),
			Effect.orDie,
			Effect.as(request),
		),
	);
	return { base, layer: Layer.succeed(HttpClient.HttpClient, client) };
};

const run = <A, E>(
	effect: Effect.Effect<A, E, HttpClient.HttpClient>,
	client: Layer.Layer<HttpClient.HttpClient>,
	// `Tracer.Tracer` is a reference, so a layer providing it provides `never`.
	tracer: Layer.Layer<never>,
): Promise<Exit.Exit<A, E>> =>
	Effect.runPromiseExit(Effect.provide(effect, Layer.mergeAll(client, tracer)));

const failureOf = <A, E>(exit: Exit.Exit<A, E>): FetcherError => {
	if (Exit.isSuccess(exit)) throw new Error("expected a failure");
	const error = Cause.findErrorOption(exit.cause);
	if (Option.isNone(error) || !(error.value instanceof FetcherError)) {
		throw new Error(`expected a FetcherError, got ${Cause.pretty(exit.cause)}`);
	}
	return error.value;
};

const traceHeadersOf = (request: HttpClientRequest.HttpClientRequest | undefined) => ({
	traceparent: request?.headers.traceparent,
	b3: request?.headers.b3,
});

const NO_TRACE_HEADERS = { traceparent: undefined, b3: undefined };

const spanNamed = (spans: ReadonlyArray<Tracer.Span>, name: string): Tracer.Span => {
	const span = spans.find((candidate) => candidate.name === name);
	if (span === undefined) throw new Error(`no span named ${name}`);
	return span;
};

const parentIdOf = (span: Tracer.Span): string | undefined =>
	Option.getOrUndefined(Option.map(span.parent, (parent) => parent.spanId));

const clientSpansFor = (spans: ReadonlyArray<Tracer.Span>, url: string) =>
	spans.filter((span) => span.kind === "client" && span.attributes.get("url.full") === url);

/** The attribute names a fetcher call writes, by prefix. */
const PACKAGE_ATTRIBUTE = /^(resq\.|http\.|url\.|server\.|error\.)/;

//#endregion

//#region Nothing traced

describe("tracing: false makes no span and writes no trace headers", () => {
	it("on a call that succeeds", async () => {
		const tracer = recordingTracer();
		const client = recordingClient();

		const exit = await run(get(ORDERS, off), client.layer, tracer.layer);

		expect(Exit.isSuccess(exit)).toBe(true);
		expect(tracer.spans).toEqual([]);
		expect(traceHeadersOf(client.requests[0])).toEqual(NO_TRACE_HEADERS);
	});

	it("on retries and on a call that fails", async () => {
		const retried = recordingTracer();
		const failed = recordingTracer();
		const flaky = recordingClient(statusSequence([503, 503]));
		const down = recordingClient((request) => respond(request, "boom", { status: 500 }));

		const ok = await run(
			get(ORDERS, { ...off, retries: 2, retryDelay: 0 }),
			flaky.layer,
			retried.layer,
		);
		const error = failureOf(await run(get(ORDERS, off), down.layer, failed.layer));

		expect(Exit.isSuccess(ok)).toBe(true);
		expect(flaky.requests).toHaveLength(3);
		expect(error.status).toBe(500);
		expect([...retried.spans, ...failed.spans]).toEqual([]);
		for (const request of [...flaky.requests, ...down.requests]) {
			expect(traceHeadersOf(request)).toEqual(NO_TRACE_HEADERS);
		}
	});

	it("on each redirect hop the fetcher follows", async () => {
		const tracer = recordingTracer();
		const client = recordingClient((request) =>
			request.url === ORDERS
				? respond(request, null, { status: 302, headers: { location: "/moved" } })
				: okJson(request),
		);

		const exit = await run(get(ORDERS, off), client.layer, tracer.layer);

		expect(Exit.isSuccess(exit)).toBe(true);
		expect(client.requests.map((request) => request.url)).toEqual([ORDERS, `${BASE}/moved`]);
		expect(tracer.spans).toEqual([]);
		for (const request of client.requests) {
			expect(traceHeadersOf(request)).toEqual(NO_TRACE_HEADERS);
		}
	});

	it("sends a traceparent you set in headers as it is", async () => {
		const tracer = recordingTracer();
		const client = recordingClient();

		await run(
			get(ORDERS, { ...off, headers: { traceparent: UPSTREAM_TRACEPARENT } }),
			client.layer,
			tracer.layer,
		);

		expect(traceHeadersOf(client.requests[0])).toEqual({
			traceparent: UPSTREAM_TRACEPARENT,
			b3: undefined,
		});
		expect(tracer.spans).toEqual([]);
	});

	it("records nothing on the span the call was made in, even when hooks fail", async () => {
		const tracer = recordingTracer();
		const fail = () => {
			throw new Error("hook failed");
		};

		const exit = await run(
			get(ORDERS, {
				...off,
				retries: 1,
				retryDelay: 0,
				onAttempt: fail,
				onAttemptError: fail,
				onRetry: fail,
				onSettled: fail,
			}).pipe(Effect.withSpan("caller")),
			recordingClient(statusSequence([503])).layer,
			tracer.layer,
		);

		expect(Exit.isSuccess(exit)).toBe(true);
		const caller = spanNamed(tracer.spans, "caller");
		expect(tracer.spans).toEqual([caller]);
		expect([...caller.attributes.keys()].filter((key) => PACKAGE_ATTRIBUTE.test(key))).toEqual([]);
		expect(tracer.events.get(caller)).toEqual([]);
	});

	it("covers an HttpClient request a custom client sends from its send step", async () => {
		const tracer = recordingTracer();
		const { base, layer } = nestingClient((client) => client.execute(HttpClientRequest.get(TOKEN)));

		const exit = await run(get(ORDERS, off), layer, tracer.layer);

		expect(Exit.isSuccess(exit)).toBe(true);
		expect(base.requests.map((request) => request.url)).toEqual([TOKEN, ORDERS]);
		expect(tracer.spans).toEqual([]);
		for (const request of base.requests) {
			expect(traceHeadersOf(request)).toEqual(NO_TRACE_HEADERS);
		}
	});
});

//#endregion

//#region The caller's setting

describe("tracing: false leaves the caller's own code traced", () => {
	it("records the spans hooks make, under the span the call was made in", async () => {
		const tracer = recordingTracer();
		const hook = (name: string) => () => Effect.void.pipe(Effect.withSpan(name));

		await run(
			Effect.exit(
				get(ORDERS, {
					...off,
					retries: 1,
					retryDelay: 0,
					onAttempt: hook("on-attempt"),
					onAttemptError: hook("on-attempt-error"),
					onRetry: hook("on-retry"),
					onError: hook("on-error"),
					onSettled: hook("on-settled"),
				}),
			).pipe(Effect.withSpan("caller")),
			recordingClient((request) => respond(request, "down", { status: 503 })).layer,
			tracer.layer,
		);

		const caller = spanNamed(tracer.spans, "caller");
		for (const name of ["on-attempt", "on-attempt-error", "on-retry", "on-error", "on-settled"]) {
			const span = spanNamed(tracer.spans, name);
			expect(parentIdOf(span)).toBe(caller.spanId);
			expect(span.traceId).toBe(caller.traceId);
		}
		expect(tracer.spans.filter((span) => span.kind === "client")).toEqual([]);
	});

	it("gives a fetcher call made from a client's send step its own tracing", async () => {
		const tracer = recordingTracer();
		const { base, layer } = nestingClient(() => get(TOKEN));

		const exit = await run(get(ORDERS, off), layer, tracer.layer);

		expect(Exit.isSuccess(exit)).toBe(true);
		const token = clientSpansFor(tracer.spans, TOKEN);
		// The nested call's package span, and Effect's span for its request under it.
		expect(token).toHaveLength(2);
		const effectSpan = token.find((span) =>
			token.some((other) => other !== span && parentIdOf(span) === other.spanId),
		);
		expect(effectSpan).toBeDefined();
		const tokenRequest = base.requests.find((request) => request.url === TOKEN);
		expect(tokenRequest?.headers.traceparent).toBe(
			`00-${effectSpan?.traceId}-${effectSpan?.spanId}-01`,
		);
		// The outer call itself is still untraced.
		expect(clientSpansFor(tracer.spans, ORDERS)).toEqual([]);
		const ordersRequest = base.requests.find((request) => request.url === ORDERS);
		expect(traceHeadersOf(ordersRequest)).toEqual(NO_TRACE_HEADERS);
	});

	it("keeps a nested tracing: false call untraced inside a traced call", async () => {
		const tracer = recordingTracer();
		const { base, layer } = nestingClient(() => get(TOKEN, off));

		const exit = await run(get(ORDERS), layer, tracer.layer);

		expect(Exit.isSuccess(exit)).toBe(true);
		expect(clientSpansFor(tracer.spans, TOKEN)).toEqual([]);
		expect(clientSpansFor(tracer.spans, ORDERS)).toHaveLength(2);
		const tokenRequest = base.requests.find((request) => request.url === TOKEN);
		expect(traceHeadersOf(tokenRequest)).toEqual(NO_TRACE_HEADERS);
	});

	it("turns the tracer back on once the call ends", async () => {
		const tracer = recordingTracer();

		await run(
			Effect.gen(function* () {
				yield* get(ORDERS, off);
				yield* Effect.void.pipe(Effect.withSpan("after"));
			}),
			recordingClient().layer,
			tracer.layer,
		);

		expect(tracer.spans.map((span) => span.name)).toEqual(["after"]);
	});

	it("leaves the tracer off for a caller who turned it off, hooks and traced calls included", async () => {
		const tracer = recordingTracer();
		const client = recordingClient();
		const hook = () => Effect.void.pipe(Effect.withSpan("hook"));

		await run(
			Effect.gen(function* () {
				yield* get(ORDERS, { ...off, onAttempt: hook });
				yield* get(ORDERS, { onAttempt: hook });
			}).pipe(Effect.withTracerEnabled(false)),
			client.layer,
			tracer.layer,
		);

		expect(tracer.spans).toEqual([]);
		for (const request of client.requests) {
			expect(traceHeadersOf(request)).toEqual(NO_TRACE_HEADERS);
		}
	});
});

//#endregion

//#region Trace IDs

describe("tracing: false still puts a real trace ID on errors", () => {
	const down = () => recordingClient((request) => respond(request, "boom", { status: 500 }));

	it("the enclosing span's", async () => {
		const tracer = recordingTracer();

		const error = failureOf(
			await run(get(ORDERS, off).pipe(Effect.withSpan("caller")), down().layer, tracer.layer),
		);

		expect(error.traceId).toBe(spanNamed(tracer.spans, "caller").traceId);
	});

	it("the response's traceparent trace ID when it has one", async () => {
		const tracer = recordingTracer();
		const client = recordingClient((request) =>
			respond(request, "boom", { status: 500, headers: { traceparent: UPSTREAM_TRACEPARENT } }),
		);

		const error = failureOf(
			await run(get(ORDERS, off).pipe(Effect.withSpan("caller")), client.layer, tracer.layer),
		);

		expect(error.traceId).toBe(UPSTREAM_TRACE_ID);
	});

	it("none outside any span", async () => {
		const error = failureOf(await run(get(ORDERS, off), down().layer, recordingTracer().layer));

		expect(error.traceId).toBeUndefined();
	});

	it.each([
		["tracing: false", off],
		["the default", {}],
	] as const)(
		"never Effect's noop trace ID, whatever turned the tracer off (%s)",
		async (_label, options) => {
			const offInside = recordingTracer();
			const offOutside = recordingTracer();

			// The caller's span is real; the tracer is turned off below it.
			const inside = failureOf(
				await run(
					get(ORDERS, options).pipe(Effect.withTracerEnabled(false), Effect.withSpan("caller")),
					down().layer,
					offInside.layer,
				),
			);
			// No real span anywhere.
			const outside = failureOf(
				await run(
					get(ORDERS, options).pipe(Effect.withSpan("caller"), Effect.withTracerEnabled(false)),
					down().layer,
					offOutside.layer,
				),
			);

			expect(inside.traceId).toBe(spanNamed(offInside.spans, "caller").traceId);
			expect(outside.traceId).toBeUndefined();
			expect(offOutside.spans).toEqual([]);
		},
	);
});

//#endregion

//#region The option

describe("tracing: the boolean forms", () => {
	it("takes true as the default spelled out", async () => {
		const tracer = recordingTracer();

		await run(get(ORDERS, { tracing: true }), recordingClient().layer, tracer.layer);

		// The package's span and Effect's span under it.
		expect(clientSpansFor(tracer.spans, ORDERS)).toHaveLength(2);
	});

	it("reads tracing once per call, however many attempts", async () => {
		let reads = 0;
		const options: FetcherOptions = {
			retries: 2,
			retryDelay: 0,
			get tracing() {
				reads++;
				return false;
			},
		};
		const client = recordingClient(statusSequence([503, 503]));

		const exit = await run(get(ORDERS, options), client.layer, recordingTracer().layer);

		expect(Exit.isSuccess(exit)).toBe(true);
		expect(client.requests).toHaveLength(3);
		expect(reads).toBe(1);
	});

	it("applies as a makeFetcher default, which a call's own tracing replaces", async () => {
		const api = makeFetcher({ tracing: false });
		const byDefault = recordingTracer();
		const traced = recordingTracer();
		const withoutClientSpan = recordingTracer();

		await run(api.get(ORDERS), recordingClient().layer, byDefault.layer);
		await run(api.get(ORDERS, { tracing: true }), recordingClient().layer, traced.layer);
		await run(
			api.get(ORDERS, { tracing: { clientSpan: false } }),
			recordingClient().layer,
			withoutClientSpan.layer,
		);

		expect(byDefault.spans).toEqual([]);
		expect(clientSpansFor(traced.spans, ORDERS)).toHaveLength(2);
		expect(clientSpansFor(withoutClientSpan.spans, ORDERS)).toHaveLength(1);
	});
});

//#endregion
