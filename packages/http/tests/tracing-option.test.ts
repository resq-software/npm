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

// `tracing: { clientSpan: false }`: Effect's own HttpClient span (whose exit holds
// the raw response) is not made, and the package writes `traceparent` and `b3`
// from its own span instead, gated the way Effect gates its own write.

import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { runInNewContext } from "node:vm";
import { Cause, Effect, Exit, Layer, Option, Tracer } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { FetcherError, type FetcherOptions, fetcher, get, post } from "../src/index.js";

//#region Helpers

const BASE = "https://api.test";
const SECRET = "s3cr3t-key-7f3c";
const URL_WITH_SECRET = `${BASE}/orders?api_key=${SECRET}&page=2`;
const TRACEPARENT = /^00-([0-9a-f]{32})-([0-9a-f]{16})-(01|00)$/;

type Handler = (
	request: HttpClientRequest.HttpClientRequest,
) => Effect.Effect<HttpClientResponse.HttpClientResponse>;

/** A tracer that makes native spans (real hex ids) and keeps every one it made. */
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

/**
 * A client built with `HttpClient.make`, so Effect's own span and header write
 * run as they do for any real client. It records each request as the transport
 * receives it.
 */
const recordingClient = (handler: Handler = (request) => okJson(request)) => {
	const requests: HttpClientRequest.HttpClientRequest[] = [];
	const client = HttpClient.make((request) => {
		requests.push(request);
		return handler(request);
	});
	return { requests, client, layer: Layer.succeed(HttpClient.HttpClient, client) };
};

const respond = (
	request: HttpClientRequest.HttpClientRequest,
	body: BodyInit | null,
	init: ResponseInit = {},
): Effect.Effect<HttpClientResponse.HttpClientResponse> =>
	Effect.succeed(HttpClientResponse.fromWeb(request, new Response(body, init)));

const okJson = (request: HttpClientRequest.HttpClientRequest) =>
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

const run = <A, E>(
	effect: Effect.Effect<A, E, HttpClient.HttpClient>,
	client: Layer.Layer<HttpClient.HttpClient>,
	// `Tracer.Tracer` is a reference, so a layer providing it provides `never`.
	tracer?: Layer.Layer<never>,
): Promise<Exit.Exit<A, E>> =>
	Effect.runPromiseExit(
		tracer === undefined
			? Effect.provide(effect, client)
			: Effect.provide(effect, Layer.mergeAll(client, tracer)),
	);

const failureOf = <A, E>(exit: Exit.Exit<A, E>): FetcherError => {
	if (Exit.isSuccess(exit)) throw new Error("expected a failure");
	const error = Cause.findErrorOption(exit.cause);
	if (Option.isNone(error) || !(error.value instanceof FetcherError)) {
		throw new Error(`expected a FetcherError, got ${Cause.pretty(exit.cause)}`);
	}
	return error.value;
};

const header = (
	request: HttpClientRequest.HttpClientRequest | undefined,
	name: string,
): string | undefined => request?.headers[name];

/** The headers Effect's own write would produce for `span`. */
const headersFor = (span: Tracer.Span) => ({
	traceparent: `00-${span.traceId.padStart(32, "0")}-${span.spanId}-${span.sampled ? "01" : "00"}`,
	b3: `${span.traceId}-${span.spanId}-${span.sampled ? "1" : "0"}${Option.match(span.parent, {
		onNone: () => "",
		onSome: (parent) => `-${parent.spanId}`,
	})}`,
});

const isChildOf = (span: Tracer.Span, parent: Tracer.Span): boolean =>
	Option.isSome(span.parent) && span.parent.value.spanId === parent.spanId;

/** The package's call span: the client span with no client span above it. */
const packageSpanOf = (spans: ReadonlyArray<Tracer.Span>): Tracer.Span => {
	const span = spans.find(
		(candidate) =>
			candidate.kind === "client" &&
			!spans.some((other) => other.kind === "client" && isChildOf(candidate, other)),
	);
	if (span === undefined) throw new Error("no package span recorded");
	return span;
};

/** Effect's own client spans: client spans under the package's span. */
const effectClientSpansOf = (spans: ReadonlyArray<Tracer.Span>): ReadonlyArray<Tracer.Span> => {
	const pkg = packageSpanOf(spans);
	return spans.filter((span) => span.kind === "client" && isChildOf(span, pkg));
};

/** Whether `value`, searched through objects, arrays, maps and errors, holds `needle`. */
const holds = (value: unknown, needle: string, seen = new Set<unknown>()): boolean => {
	if (typeof value === "string") return value.includes(needle);
	if (typeof value !== "object" || value === null || seen.has(value)) return false;
	seen.add(value);
	if (value instanceof URL) return value.href.includes(needle);
	if (value instanceof Map) {
		return [...value.entries()].some(
			([key, entry]) => holds(key, needle, seen) || holds(entry, needle, seen),
		);
	}
	if (value instanceof Error && holds(value.message, needle, seen)) return true;
	return Reflect.ownKeys(value).some((key) => {
		try {
			return holds((value as Record<PropertyKey, unknown>)[key], needle, seen);
		} catch {
			return false;
		}
	});
};

const exitOf = (span: Tracer.Span): Exit.Exit<unknown, unknown> | undefined =>
	span.status._tag === "Ended" ? span.status.exit : undefined;

const off = { tracing: { clientSpan: false } } as const;

//#endregion

//#region The option

describe("tracing option: checked and read once in pre-flight", () => {
	const expected = 'Invalid option "tracing": expected { clientSpan?: boolean }';

	it.each([
		["a string", "off", `${expected}, got "off"`],
		["true", true, `${expected}, got boolean`],
		["a number", 0, `${expected}, got number`],
		["null", null, `${expected}, got null`],
		["an array", [], `${expected}, got array`],
		["a function", () => false, `${expected}, got function`],
		["a string clientSpan", { clientSpan: "no" }, `${expected}, got { clientSpan: "no" }`],
		["a null clientSpan", { clientSpan: null }, `${expected}, got { clientSpan: null }`],
		["a number clientSpan", { clientSpan: 0 }, `${expected}, got { clientSpan: number }`],
		[
			"a misspelt key",
			{ clientspan: false },
			`${expected}, got an object with the unknown key "clientspan"`,
		],
		[
			"an extra key",
			{ clientSpan: false, sample: true },
			`${expected}, got an object with the unknown key "sample"`,
		],
	])("refuses %s before sending, calling onError once", async (_label, tracing, message) => {
		const client = recordingClient();
		const seen: unknown[] = [];

		const exit = await run(
			get(`${BASE}/orders`, {
				tracing: tracing as FetcherOptions["tracing"],
				onError: (error) => seen.push(error),
			}),
			client.layer,
		);

		const error = failureOf(exit);
		expect(error).toMatchObject({
			kind: "rejected",
			reason: "invalid-option",
			attempt: 1,
			message,
		});
		expect(seen).toEqual([error]);
		expect(client.requests).toEqual([]);
	});

	it("caps a long unknown key in the message", async () => {
		const client = recordingClient();
		const key = `k${"x".repeat(500)}`;

		const error = failureOf(
			await run(
				get(`${BASE}/orders`, { tracing: { [key]: false } as FetcherOptions["tracing"] }),
				client.layer,
			),
		);

		expect(error.reason).toBe("invalid-option");
		expect(error.message.length).toBeLessThan(200);
	});

	it("refuses a getter that throws, without quoting what it threw", async () => {
		const client = recordingClient();
		const options = {
			get tracing(): FetcherOptions["tracing"] {
				throw new Error(SECRET);
			},
		};

		const error = failureOf(await run(get(`${BASE}/orders`, options), client.layer));

		expect(error).toMatchObject({
			reason: "invalid-option",
			message: `${expected}, got a value that cannot be read`,
		});
		expect(error.message).not.toContain(SECRET);
		expect(client.requests).toEqual([]);
	});

	it("refuses a clientSpan getter that throws", async () => {
		const client = recordingClient();
		const tracing = {
			get clientSpan(): boolean {
				throw new Error(SECRET);
			},
		};

		const error = failureOf(await run(get(`${BASE}/orders`, { tracing }), client.layer));

		expect(error.message).toBe(`${expected}, got an object whose clientSpan cannot be read`);
		expect(error.message).not.toContain(SECRET);
	});

	it("refuses a revoked proxy", async () => {
		const client = recordingClient();
		const { proxy, revoke } = Proxy.revocable({ clientSpan: false }, {});
		revoke();

		const error = failureOf(await run(get(`${BASE}/orders`, { tracing: proxy }), client.layer));

		expect(error).toMatchObject({ reason: "invalid-option" });
		expect(client.requests).toEqual([]);
	});

	it("reads the option and clientSpan once per call, however many attempts", async () => {
		const tracer = recordingTracer();
		const client = recordingClient(statusSequence([503, 503]));
		let tracingReads = 0;
		let clientSpanReads = 0;
		const tracing = {
			get clientSpan(): boolean {
				clientSpanReads++;
				// A later read answering differently must not turn the span back on.
				return clientSpanReads > 1;
			},
		};
		const options = {
			get tracing(): FetcherOptions["tracing"] {
				tracingReads++;
				return tracing;
			},
			retries: 2,
			retryDelay: 0,
		};

		const exit = await run(get(`${BASE}/orders`, options), client.layer, tracer.layer);

		expect(Exit.isSuccess(exit)).toBe(true);
		expect(tracingReads).toBe(1);
		expect(clientSpanReads).toBe(1);
		expect(client.requests).toHaveLength(3);
		expect(effectClientSpansOf(tracer.spans)).toEqual([]);
	});

	describe("keys it cannot list with Object.keys", () => {
		const refusal = async (tracing: unknown): Promise<string> => {
			const client = recordingClient();
			const error = failureOf(
				await run(
					get(`${BASE}/orders`, { tracing: tracing as FetcherOptions["tracing"] }),
					client.layer,
				),
			);
			expect(error.reason).toBe("invalid-option");
			expect(client.requests).toEqual([]);
			return error.message;
		};

		it("refuses a misspelt getter on a class, without calling it", async () => {
			let calls = 0;
			class Settings {
				get clientspan(): boolean {
					calls++;
					throw new Error(SECRET);
				}
			}

			expect(await refusal(new Settings())).toBe(
				`${expected}, got an object with the unknown key "clientspan"`,
			);
			expect(calls).toBe(0);
		});

		it("refuses a misspelt key that is not enumerable", async () => {
			const tracing = Object.defineProperty({}, "clientspan", { value: false, enumerable: false });

			expect(await refusal(tracing)).toBe(
				`${expected}, got an object with the unknown key "clientspan"`,
			);
		});

		it("refuses a misspelt key inherited from a plain prototype", async () => {
			expect(await refusal(Object.create({ clientspan: false }))).toBe(
				`${expected}, got an object with the unknown key "clientspan"`,
			);
		});

		it("refuses a misspelt key on a null-prototype root", async () => {
			const root = Object.assign(Object.create(null), { clientspan: false });

			expect(await refusal(Object.create(root))).toBe(
				`${expected}, got an object with the unknown key "clientspan"`,
			);
		});

		it("refuses a method a settings class adds, even one Object.prototype also has", async () => {
			class Settings {
				readonly clientSpan = false;
				toString(): string {
					return "off";
				}
			}

			expect(await refusal(new Settings())).toBe(
				`${expected}, got an object with the unknown key "toString"`,
			);
		});

		it("refuses a key Object.prototype has on an object with no prototype of its own", async () => {
			const tracing = Object.assign(Object.create(null), { clientSpan: false, valueOf: 1 });

			expect(await refusal(tracing)).toBe(
				`${expected}, got an object with the unknown key "valueOf"`,
			);
		});

		it("walks a chain of up to 32 prototypes and refuses a longer one", async () => {
			const chain = (length: number): object => {
				let current: object = { clientSpan: false };
				for (let i = 0; i < length; i++) current = Object.create(current);
				return current;
			};
			const tracer = recordingTracer();

			const exit = await run(
				get(`${BASE}/orders`, { tracing: chain(31) as FetcherOptions["tracing"] }),
				recordingClient().layer,
				tracer.layer,
			);

			expect(Exit.isSuccess(exit)).toBe(true);
			expect(effectClientSpansOf(tracer.spans)).toEqual([]);
			expect(await refusal(chain(33))).toBe(`${expected}, got an object whose keys cannot be read`);
		});

		it("refuses an object whose prototype cannot be read", async () => {
			const tracing = new Proxy(
				{},
				{
					getPrototypeOf() {
						throw new Error(SECRET);
					},
				},
			);

			const message = await refusal(tracing);
			expect(message).toBe(`${expected}, got an object whose keys cannot be read`);
		});

		it("refuses an endless prototype chain instead of walking it forever", async () => {
			const endless = (): object => new Proxy({}, { getPrototypeOf: () => endless() });

			expect(await refusal(endless())).toBe(`${expected}, got an object whose keys cannot be read`);
		});

		it("accepts a getter a subclass inherits, a null-prototype object, symbol keys and an object from another realm", async () => {
			class Base {
				get clientSpan(): boolean {
					return false;
				}
			}
			class Sub extends Base {}
			const nullPrototype = Object.assign(Object.create(null), { clientSpan: false });
			const withSymbol = { clientSpan: false, [Symbol.toStringTag]: "Tracing" };
			const otherRealm: unknown = runInNewContext("({ clientSpan: false })");

			for (const tracing of [new Sub(), nullPrototype, withSymbol, otherRealm]) {
				const tracer = recordingTracer();
				const exit = await run(
					get(`${BASE}/orders`, { tracing: tracing as FetcherOptions["tracing"] }),
					recordingClient().layer,
					tracer.layer,
				);
				expect(Exit.isSuccess(exit)).toBe(true);
				expect(effectClientSpansOf(tracer.spans)).toEqual([]);
			}
		});
	});

	it("accepts an empty object, clientSpan true and a getter on a prototype", async () => {
		class Settings {
			get clientSpan(): boolean {
				return false;
			}
		}
		const empty = recordingTracer();
		const on = recordingTracer();
		const fromPrototype = recordingTracer();

		await run(get(`${BASE}/a`, { tracing: {} }), recordingClient().layer, empty.layer);
		await run(
			get(`${BASE}/b`, { tracing: { clientSpan: true } }),
			recordingClient().layer,
			on.layer,
		);
		await run(
			get(`${BASE}/c`, { tracing: new Settings() }),
			recordingClient().layer,
			fromPrototype.layer,
		);

		expect(effectClientSpansOf(empty.spans)).toHaveLength(1);
		expect(effectClientSpansOf(on.spans)).toHaveLength(1);
		expect(effectClientSpansOf(fromPrototype.spans)).toEqual([]);
	});
});

//#endregion

//#region Default

describe("tracing option: by default Effect's client span stays", () => {
	it("records Effect's span under the package's and sends its trace headers", async () => {
		const tracer = recordingTracer();
		const client = recordingClient();

		await run(get(`${BASE}/orders`), client.layer, tracer.layer);

		const effectSpans = effectClientSpansOf(tracer.spans);
		expect(effectSpans).toHaveLength(1);
		const [effectSpan] = effectSpans;
		if (effectSpan === undefined) return;
		expect(header(client.requests[0], "traceparent")).toBe(headersFor(effectSpan).traceparent);
		expect(header(client.requests[0], "b3")).toBe(headersFor(effectSpan).b3);
	});

	it("leaves the raw response in the exit of Effect's span, as documented", async () => {
		const tracer = recordingTracer();

		await run(get(URL_WITH_SECRET), recordingClient().layer, tracer.layer);

		const [effectSpan] = effectClientSpansOf(tracer.spans);
		expect(effectSpan).toBeDefined();
		if (effectSpan === undefined) return;
		const exit = exitOf(effectSpan);
		expect(exit !== undefined && Exit.isSuccess(exit)).toBe(true);
		expect(holds(exit, SECRET)).toBe(true);
	});
});

//#endregion

//#region clientSpan: false

describe("tracing option: clientSpan false", () => {
	it("makes no Effect client span and sends trace headers from the package's span", async () => {
		const tracer = recordingTracer();
		const client = recordingClient();

		const exit = await run(get(`${BASE}/orders`, off), client.layer, tracer.layer);

		expect(Exit.isSuccess(exit)).toBe(true);
		const pkg = packageSpanOf(tracer.spans);
		expect(tracer.spans).toEqual([pkg]);
		expect(pkg.attributes.get("url.full")).toBe(`${BASE}/orders`);
		expect(header(client.requests[0], "traceparent")).toBe(headersFor(pkg).traceparent);
		expect(header(client.requests[0], "traceparent")).toMatch(TRACEPARENT);
		expect(header(client.requests[0], "b3")).toBe(headersFor(pkg).b3);
	});

	it("keeps the raw URL and response out of every span, on success and on failure", async () => {
		const ok = recordingTracer();
		const failed = recordingTracer();

		await run(get(URL_WITH_SECRET, off), recordingClient().layer, ok.layer);
		await run(
			get(URL_WITH_SECRET, off),
			recordingClient((request) => respond(request, `boom ${SECRET}`, { status: 500 })).layer,
			failed.layer,
		);

		expect(ok.spans).toHaveLength(1);
		expect(failed.spans).toHaveLength(1);
		for (const span of [...ok.spans, ...failed.spans]) {
			expect(holds(exitOf(span), SECRET)).toBe(false);
			expect(holds(span.attributes, SECRET)).toBe(false);
		}
	});

	it("sends the same package span's headers on every attempt", async () => {
		const tracer = recordingTracer();
		const client = recordingClient(statusSequence([503, 503]));

		await run(
			get(`${BASE}/orders`, { ...off, retries: 2, retryDelay: 0 }),
			client.layer,
			tracer.layer,
		);

		const pkg = packageSpanOf(tracer.spans);
		expect(tracer.spans).toEqual([pkg]);
		expect(client.requests.map((request) => header(request, "traceparent"))).toEqual([
			headersFor(pkg).traceparent,
			headersFor(pkg).traceparent,
			headersFor(pkg).traceparent,
		]);
	});

	it("sends the headers on each redirect hop the package follows, across origins too", async () => {
		const tracer = recordingTracer();
		const client = recordingClient((request) =>
			request.url.startsWith(`${BASE}/start`)
				? respond(request, null, {
						status: 302,
						headers: { location: "https://other.test/landing" },
					})
				: okJson(request),
		);

		const exit = await run(
			// Host lists make the package follow redirects itself.
			get(`${BASE}/start`, { ...off, allowedHosts: ["api.test", "other.test"] }),
			client.layer,
			tracer.layer,
		);

		expect(Exit.isSuccess(exit)).toBe(true);
		const pkg = packageSpanOf(tracer.spans);
		expect(tracer.spans).toEqual([pkg]);
		expect(client.requests.map((request) => request.url)).toEqual([
			`${BASE}/start`,
			"https://other.test/landing",
		]);
		expect(client.requests.map((request) => header(request, "traceparent"))).toEqual([
			headersFor(pkg).traceparent,
			headersFor(pkg).traceparent,
		]);
	});

	it("replaces a traceparent or b3 the caller set, as Effect's own write does", async () => {
		const tracer = recordingTracer();
		const client = recordingClient();

		await run(
			get(`${BASE}/orders`, {
				...off,
				headers: { traceparent: `00-${"a".repeat(32)}-${"b".repeat(16)}-01`, b3: "stale" },
			}),
			client.layer,
			tracer.layer,
		);

		const pkg = packageSpanOf(tracer.spans);
		expect(header(client.requests[0], "traceparent")).toBe(headersFor(pkg).traceparent);
		expect(header(client.requests[0], "b3")).toBe(headersFor(pkg).b3);
	});

	it("marks an unsampled span's headers as not sampled", async () => {
		const tracer = recordingTracer();
		const client = recordingClient();

		await run(
			get(`${BASE}/orders`, off).pipe(Effect.withSpan("outer", { sampled: false })),
			client.layer,
			tracer.layer,
		);

		const pkg = packageSpanOf(tracer.spans);
		const outer = tracer.spans.find((span) => span.name === "outer");
		expect(outer).toBeDefined();
		expect(pkg.sampled).toBe(false);
		expect(pkg.traceId).toBe(outer?.traceId);
		expect(header(client.requests[0], "traceparent")).toMatch(/-00$/);
		expect(header(client.requests[0], "b3")).toBe(
			`${pkg.traceId}-${pkg.spanId}-0-${outer?.spanId}`,
		);
	});

	it("writes valid headers with Effect's default tracer", async () => {
		const client = recordingClient();

		await run(get(`${BASE}/orders`, off), client.layer);

		expect(header(client.requests[0], "traceparent")).toMatch(TRACEPARENT);
	});

	it.each([
		[
			"TracerPropagationEnabled is false",
			<A, E, R>(effect: Effect.Effect<A, E, R>) =>
				Effect.provideService(effect, HttpClient.TracerPropagationEnabled, false),
		],
		[
			"Tracer.DisablePropagation is set",
			<A, E, R>(effect: Effect.Effect<A, E, R>) =>
				Effect.provideService(effect, Tracer.DisablePropagation, true),
		],
		[
			"the tracer is disabled",
			<A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.withTracerEnabled(effect, false),
		],
	])("writes no trace headers when %s, as Effect would not", async (_label, wrap) => {
		const tracer = recordingTracer();
		const client = recordingClient();

		const exit = await run(wrap(get(`${BASE}/orders`, off)), client.layer, tracer.layer);

		expect(Exit.isSuccess(exit)).toBe(true);
		expect(header(client.requests[0], "traceparent")).toBeUndefined();
		expect(header(client.requests[0], "b3")).toBeUndefined();
	});

	it("honours the caller's TracerDisabledWhen per request, and restores it after the call", async () => {
		const tracer = recordingTracer();
		const client = recordingClient();
		const skipHealth = (request: HttpClientRequest.HttpClientRequest) =>
			request.url.includes("/health");

		const exit = await run(
			Effect.gen(function* () {
				yield* get(`${BASE}/health`, off);
				yield* get(`${BASE}/orders`, off);
				return yield* HttpClient.TracerDisabledWhen;
			}).pipe(Effect.provideService(HttpClient.TracerDisabledWhen, skipHealth)),
			client.layer,
			tracer.layer,
		);

		expect(Exit.isSuccess(exit) && exit.value).toBe(skipHealth);
		expect(header(client.requests[0], "traceparent")).toBeUndefined();
		expect(header(client.requests[1], "traceparent")).toMatch(TRACEPARENT);
		expect(tracer.spans).toHaveLength(2);
	});

	it("leaves the span to Effect when the client sets its own TracerDisabledWhen inside its send step", async () => {
		const tracer = recordingTracer();
		const base = recordingClient();
		const client = HttpClient.transformResponse(
			base.client,
			Effect.provideService(HttpClient.TracerDisabledWhen, () => false),
		);

		await run(
			get(`${BASE}/orders`, off),
			Layer.succeed(HttpClient.HttpClient, client),
			tracer.layer,
		);

		const [effectSpan] = effectClientSpansOf(tracer.spans);
		expect(effectSpan).toBeDefined();
		if (effectSpan === undefined) return;
		expect(header(base.requests[0], "traceparent")).toBe(headersFor(effectSpan).traceparent);
	});

	it("writes nothing for a request the client's own TracerDisabledWhen, set around the whole send, skips", async () => {
		const tracer = recordingTracer();
		const base = recordingClient();
		const client = HttpClient.transformResponse(
			base.client,
			Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
		);

		await run(
			get(`${BASE}/orders`, off),
			Layer.succeed(HttpClient.HttpClient, client),
			tracer.layer,
		);

		expect(tracer.spans).toEqual([packageSpanOf(tracer.spans)]);
		expect(header(base.requests[0], "traceparent")).toBeUndefined();
		expect(header(base.requests[0], "b3")).toBeUndefined();
	});

	it("writes nothing when the client's send step disables the tracer", async () => {
		const tracer = recordingTracer();
		const base = recordingClient();
		const client = HttpClient.transformResponse(base.client, Effect.withTracerEnabled(false));

		await run(
			get(`${BASE}/orders`, off),
			Layer.succeed(HttpClient.HttpClient, client),
			tracer.layer,
		);

		expect(tracer.spans).toEqual([packageSpanOf(tracer.spans)]);
		expect(header(base.requests[0], "traceparent")).toBeUndefined();
	});

	it("writes nothing from a no-op span, even when the client turns the tracer back on", async () => {
		const tracer = recordingTracer();
		const base = recordingClient();
		const client = HttpClient.transformResponse(base.client, Effect.withTracerEnabled(true));

		const exit = await run(
			Effect.withTracerEnabled(get(`${BASE}/orders`, off), false),
			Layer.succeed(HttpClient.HttpClient, client),
			tracer.layer,
		);

		expect(Exit.isSuccess(exit)).toBe(true);
		expect(tracer.spans).toEqual([]);
		expect(header(base.requests[0], "traceparent")).toBeUndefined();
		expect(header(base.requests[0], "b3")).toBeUndefined();
	});

	it("ends a call whose TracerDisabledWhen throws as it ends without the option", async () => {
		const thrower = () => {
			throw new Error("predicate failed");
		};
		const outcome = async (options: FetcherOptions) => {
			const exit = await run(
				get(`${BASE}/orders`, options).pipe(
					Effect.provideService(HttpClient.TracerDisabledWhen, thrower),
				),
				recordingClient().layer,
				recordingTracer().layer,
			);
			return Exit.isFailure(exit) ? Cause.hasDies(exit.cause) : "success";
		};

		expect(await outcome(off)).toBe(await outcome({}));
		expect(await outcome(off)).toBe(true);
	});

	it("applies to post and fetcher too", async () => {
		const tracer = recordingTracer();
		const client = recordingClient();

		await run(post(`${BASE}/orders`, { id: 1 }, off), client.layer, tracer.layer);
		await run(
			fetcher(`${BASE}/orders`, "PUT", off, undefined, { id: 1 }),
			client.layer,
			tracer.layer,
		);

		expect(tracer.spans.filter((span) => span.kind === "client")).toHaveLength(2);
		expect(
			client.requests.every((request) => TRACEPARENT.test(header(request, "traceparent") ?? "")),
		).toBe(true);
	});

	it("keeps a client's own request preprocessing", async () => {
		const tracer = recordingTracer();
		const base = recordingClient();
		const client = HttpClient.mapRequest(
			base.client,
			HttpClientRequest.setHeader("x-rewritten", "1"),
		);

		await run(
			get(`${BASE}/orders`, off),
			Layer.succeed(HttpClient.HttpClient, client),
			tracer.layer,
		);

		expect(header(base.requests[0], "x-rewritten")).toBe("1");
		expect(header(base.requests[0], "traceparent")).toBe(
			headersFor(packageSpanOf(tracer.spans)).traceparent,
		);
	});
});

//#endregion

//#region Nested calls

describe("tracing option: calls made from inside a client's send step", () => {
	const TOKEN = `${BASE}/token`;
	const ORDERS = `${BASE}/orders`;

	/**
	 * A client that fetches a token with `nested` before each request it sends,
	 * from its send step (`mapRequestEffect`), as an auth middleware would.
	 */
	const authClient = (
		nested: (
			client: HttpClient.HttpClient,
		) => Effect.Effect<unknown, unknown, HttpClient.HttpClient>,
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

	const requestTo = (requests: ReadonlyArray<HttpClientRequest.HttpClientRequest>, url: string) =>
		requests.find((request) => request.url === url);

	/** The client spans recorded for `url`, by whether they are a package or an Effect span. */
	const spansFor = (spans: ReadonlyArray<Tracer.Span>, url: string) => {
		const outer = packageSpanOf(spans);
		const forUrl = spans.filter(
			(span) => span.kind === "client" && span.attributes.get("url.full") === url,
		);
		const nestedPackage = forUrl.find((span) => span !== outer && isChildOf(span, outer));
		return {
			outer,
			nestedPackage,
			effect: forUrl.filter(
				(span) => nestedPackage !== undefined && isChildOf(span, nestedPackage),
			),
		};
	};

	it("gives a nested call with the default its own Effect span back", async () => {
		const tracer = recordingTracer();
		const { base, layer } = authClient(() => get(TOKEN));

		const exit = await run(get(ORDERS, off), layer, tracer.layer);

		expect(Exit.isSuccess(exit)).toBe(true);
		const token = spansFor(tracer.spans, TOKEN);
		expect(token.nestedPackage).toBeDefined();
		expect(token.effect).toHaveLength(1);
		const [tokenEffect] = token.effect;
		if (tokenEffect === undefined) return;
		expect(header(requestTo(base.requests, TOKEN), "traceparent")).toBe(
			headersFor(tokenEffect).traceparent,
		);
		// The outer call still has no Effect span, and sends its own span's headers.
		expect(
			effectClientSpansOf(tracer.spans).filter(
				(span) => span.attributes.get("url.full") === ORDERS,
			),
		).toEqual([]);
		expect(header(requestTo(base.requests, ORDERS), "traceparent")).toBe(
			headersFor(token.outer).traceparent,
		);
	});

	it("sends a nested clientSpan false call's headers from its own span", async () => {
		const tracer = recordingTracer();
		const { base, layer } = authClient(() => get(TOKEN, off));

		const exit = await run(get(ORDERS, off), layer, tracer.layer);

		expect(Exit.isSuccess(exit)).toBe(true);
		const token = spansFor(tracer.spans, TOKEN);
		expect(token.nestedPackage).toBeDefined();
		expect(token.effect).toEqual([]);
		if (token.nestedPackage === undefined) return;
		expect(header(requestTo(base.requests, TOKEN), "traceparent")).toBe(
			headersFor(token.nestedPackage).traceparent,
		);
		expect(header(requestTo(base.requests, ORDERS), "traceparent")).toBe(
			headersFor(token.outer).traceparent,
		);
	});

	it.each([
		["the default", {}],
		["clientSpan false", off],
	] as const)(
		"still applies the caller's TracerDisabledWhen to a nested call with %s",
		async (_label, nestedOptions) => {
			const tracer = recordingTracer();
			const { base, layer } = authClient(() => get(TOKEN, nestedOptions));
			const skipToken = (request: HttpClientRequest.HttpClientRequest) => request.url === TOKEN;

			const exit = await run(
				get(ORDERS, off).pipe(Effect.provideService(HttpClient.TracerDisabledWhen, skipToken)),
				layer,
				tracer.layer,
			);

			expect(Exit.isSuccess(exit)).toBe(true);
			expect(spansFor(tracer.spans, TOKEN).effect).toEqual([]);
			expect(header(requestTo(base.requests, TOKEN), "traceparent")).toBeUndefined();
			expect(header(requestTo(base.requests, ORDERS), "traceparent")).toMatch(TRACEPARENT);
		},
	);

	it("leaves a nested call with the default unchanged when the outer call keeps its span", async () => {
		const tracer = recordingTracer();
		const { base, layer } = authClient(() => get(TOKEN));

		await run(get(ORDERS), layer, tracer.layer);

		expect(spansFor(tracer.spans, TOKEN).effect).toHaveLength(1);
		expect(header(requestTo(base.requests, TOKEN), "traceparent")).toMatch(TRACEPARENT);
	});

	it("lets a predicate the client wraps around the fetcher's skip everything, nested calls included", async () => {
		const tracer = recordingTracer();
		const base = recordingClient();
		// The client provides its own predicate, built on the one in force when it
		// sends, and fetches a token under it before each request.
		const client = HttpClient.transform(base.client, (effect) =>
			Effect.flatMap(HttpClient.TracerDisabledWhen, (ambient) =>
				get(TOKEN).pipe(
					Effect.provideService(HttpClient.HttpClient, base.client),
					Effect.orDie,
					Effect.andThen(effect),
					Effect.provideService(
						HttpClient.TracerDisabledWhen,
						(request: HttpClientRequest.HttpClientRequest) =>
							ambient(request) || request.url.endsWith("/never"),
					),
				),
			),
		);

		const exit = await run(
			get(ORDERS, off),
			Layer.succeed(HttpClient.HttpClient, client),
			tracer.layer,
		);

		expect(Exit.isSuccess(exit)).toBe(true);
		expect(spansFor(tracer.spans, TOKEN).nestedPackage).toBeDefined();
		expect(spansFor(tracer.spans, TOKEN).effect).toEqual([]);
		// Only the two calls' package spans: no Effect span for either request.
		expect(tracer.spans).toHaveLength(2);
		expect(header(requestTo(base.requests, TOKEN), "traceparent")).toBeUndefined();
		// `transform` provides the client's predicate after the fetcher prepared the
		// request, so the fetcher's headers were written before it took effect.
		expect(header(requestTo(base.requests, ORDERS), "traceparent")).toBe(
			headersFor(packageSpanOf(tracer.spans)).traceparent,
		);
	});

	it("sends a plain HttpClient request made inside the send step without an Effect span, as documented", async () => {
		const tracer = recordingTracer();
		const { base, layer } = authClient((client) => client.execute(HttpClientRequest.get(TOKEN)));

		const exit = await run(get(ORDERS, off), layer, tracer.layer);

		expect(Exit.isSuccess(exit)).toBe(true);
		expect(tracer.spans).toEqual([packageSpanOf(tracer.spans)]);
		expect(header(requestTo(base.requests, TOKEN), "traceparent")).toBeUndefined();
		expect(header(requestTo(base.requests, ORDERS), "traceparent")).toMatch(TRACEPARENT);
	});
});

//#endregion

//#region Real socket

describe("tracing option: over a real socket", () => {
	let server: Server;
	let port = 0;
	const seen: Array<{ path: string; headers: IncomingHttpHeaders }> = [];

	beforeAll(async () => {
		server = createServer((req, res) => {
			seen.push({ path: req.url ?? "", headers: req.headers });
			if (req.url === "/start") {
				res.writeHead(302, { location: "/landing" }).end();
				return;
			}
			res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true }));
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		port = (server.address() as AddressInfo).port;
	});

	afterAll(async () => {
		await new Promise<void>((resolve) => server.close(() => resolve()));
	});

	afterEach(() => {
		seen.length = 0;
	});

	it("delivers traceparent with no Effect span, on every hop fetch follows", async () => {
		const tracer = recordingTracer();

		const exit = await run(
			get(`http://127.0.0.1:${port}/start`, off),
			FetchHttpClient.layer,
			tracer.layer,
		);

		expect(Exit.isSuccess(exit)).toBe(true);
		const pkg = packageSpanOf(tracer.spans);
		expect(tracer.spans).toEqual([pkg]);
		expect(seen.map((request) => request.path)).toEqual(["/start", "/landing"]);
		expect(seen.map((request) => request.headers.traceparent)).toEqual([
			headersFor(pkg).traceparent,
			headersFor(pkg).traceparent,
		]);
	});

	it("delivers traceparent on every hop the package follows", async () => {
		const tracer = recordingTracer();

		const exit = await run(
			get(`http://127.0.0.1:${port}/start`, { ...off, allowedHosts: ["127.0.0.1"] }),
			FetchHttpClient.layer,
			tracer.layer,
		);

		expect(Exit.isSuccess(exit)).toBe(true);
		const pkg = packageSpanOf(tracer.spans);
		expect(tracer.spans).toEqual([pkg]);
		expect(seen.map((request) => request.headers.traceparent)).toEqual([
			headersFor(pkg).traceparent,
			headersFor(pkg).traceparent,
		]);
	});
});

//#endregion
