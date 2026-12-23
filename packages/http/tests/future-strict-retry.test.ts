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

// `future: { strictRetry: true }` applies 4.0's retry rule (§3 and §4 of the v4
// plan) in 3.x: only failures that can recover are retried by default, `POST`
// and `PATCH` only with an idempotency key, `Retry-After` is read on every status
// the rule retries, and a client's own refusal is final, as `kind: "rejected"`
// with the reason it had. Without the flag nothing changes, which
// `retry-characterisation.test.ts` pins.

import { Clock, Duration, Effect, Fiber, Layer, Schema } from "effect";
import { HttpClient, HttpClientError, HttpClientRequest, HttpClientResponse } from "effect/http";
import { CircuitBreaker, RateLimiter } from "effect/persistence";
import { TestClock } from "effect/testing";
import { describe, expect, it } from "vitest";
import {
	asHttpClient,
	del,
	FetcherError,
	type FetcherErrorKind,
	type FetcherErrorReason,
	type FetcherOptions,
	FetcherValidationError,
	get,
	patch,
	post,
	put,
	type RetryContext,
} from "../src/index.js";
import { decideRetry, type RetryPolicy } from "../src/retry.js";

//#region Helpers

type Handler = (
	request: HttpClientRequest.HttpClientRequest,
) => Effect.Effect<HttpClientResponse.HttpClientResponse, HttpClientError.HttpClientError>;

const ORIGIN = "https://api.test";
const TARGET = `${ORIGIN}/orders`;
const STRICT = { strictRetry: true } as const;

const respond = (
	request: HttpClientRequest.HttpClientRequest,
	body: BodyInit | null,
	init: ResponseInit = {},
) => Effect.succeed(HttpClientResponse.fromWeb(request, new Response(body, init)));

const status =
	(code: number, headers: Record<string, string> = {}): Handler =>
	(request) =>
		respond(request, code === 304 ? null : `upstream ${code}`, { status: code, headers });

/** Headers arrive with `code`, then the body never ends. */
const stalledBody =
	(code: number): Handler =>
	(request) =>
		respond(request, new ReadableStream<Uint8Array>({ start: () => undefined }), {
			status: code,
		});

/** No response ever arrives. */
const silent: Handler = () => Effect.never;

const transportFailure: Handler = (request) =>
	Effect.fail(
		new HttpClientError.HttpClientError({
			reason: new HttpClientError.TransportError({ request, description: "Connection refused" }),
		}),
	);

/** Headers arrive with a `2xx`, then reading the body fails. */
const failingBody: Handler = (request) =>
	respond(
		request,
		new ReadableStream<Uint8Array>({
			start: (controller) => controller.error(new Error("connection reset")),
		}),
		{ status: 200 },
	);

const notJson: Handler = (request) =>
	respond(request, "<html>", { status: 200, headers: { "content-type": "text/html" } });

const wrongShape: Handler = (request) =>
	respond(request, JSON.stringify({ ok: true }), {
		status: 200,
		headers: { "content-type": "application/json" },
	});

/** A client failure that is an `HttpClientError`, but not a transport failure. */
const invalidUrlFailure: Handler = (request) =>
	Effect.fail(
		new HttpClientError.HttpClientError({
			reason: new HttpClientError.InvalidUrlError({ request, description: "bad url" }),
		}),
	);

/** A client provided with a cast, failing with its own error, as a combinator's does. */
const foreignFailure: Handler = () =>
	Effect.fail(new Error("limiter said no")) as unknown as Effect.Effect<
		HttpClientResponse.HttpClientResponse,
		HttpClientError.HttpClientError
	>;

/** A custom client that fails with a `FetcherError` of its own. */
const raising =
	(error: FetcherError): Handler =>
	() =>
		Effect.fail(error) as unknown as Effect.Effect<
			HttpClientResponse.HttpClientResponse,
			HttpClientError.HttpClientError
		>;

/**
 * A client built on `base` that fails with `error` instead of sending, provided
 * through `asHttpClient` as a combinator's client is.
 */
const refusing =
	<E>(error: (request: HttpClientRequest.HttpClientRequest) => E) =>
	(base: HttpClient.HttpClient): HttpClient.HttpClient =>
		asHttpClient(
			HttpClient.transform(
				base,
				(
					_send,
					request,
				): Effect.Effect<
					HttpClientResponse.HttpClientResponse,
					E | HttpClientError.HttpClientError
				> => Effect.fail(error(request)),
			),
		);

const circuitOpen = () =>
	new CircuitBreaker.CircuitBreakerError({
		reason: new CircuitBreaker.CircuitOpen({ key: "orders", retryAfter: Duration.seconds(30) }),
	});

const circuitHalfOpen = () =>
	new CircuitBreaker.CircuitBreakerError({
		reason: new CircuitBreaker.CircuitHalfOpen({ key: "orders" }),
	});

const breakerStoreFailure = () =>
	new CircuitBreaker.CircuitBreakerError({
		reason: new CircuitBreaker.CircuitBreakerStoreError({ message: "store is down" }),
	});

const rateLimitExceeded = () =>
	new RateLimiter.RateLimiterError({
		reason: new RateLimiter.RateLimitExceeded({
			key: "orders",
			retryAfter: Duration.seconds(1),
			limit: 1,
			remaining: 0,
		}),
	});

const limiterStoreFailure = () =>
	new RateLimiter.RateLimiterError({
		reason: new RateLimiter.RateLimitStoreError({ message: "store is down" }),
	});

/** What `withRateLimiter({ failsWith: "HttpClientError" })` fails with. */
const inTransportError = (request: HttpClientRequest.HttpClientRequest, cause: unknown) =>
	new HttpClientError.HttpClientError({
		reason: new HttpClientError.TransportError({ request, cause }),
	});

type RetryMode = "default" | "retryAll" | "retryNone";

const MODES: ReadonlyArray<RetryMode> = ["default", "retryAll", "retryNone"];

type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

interface Call {
	readonly handler: Handler;
	/** Wraps the transport, as a caller's own client does. */
	readonly wrap?: (client: HttpClient.HttpClient) => HttpClient.HttpClient;
	readonly options?: FetcherOptions<unknown>;
	readonly method?: Method;
	readonly mode?: RetryMode;
}

interface Outcome {
	readonly error: FetcherError | FetcherValidationError;
	/** Clock time of each attempt that reached the client, sent or not. */
	readonly attempts: ReadonlyArray<number>;
	/** Requests that reached the transport. */
	readonly sent: ReadonlyArray<HttpClientRequest.HttpClientRequest>;
	readonly contexts: ReadonlyArray<RetryContext>;
}

const BODY = { item: 1 };

const callFor = (method: Method, options: FetcherOptions<unknown>) => {
	switch (method) {
		case "GET":
			return get(TARGET, options);
		case "POST":
			return post(TARGET, BODY, options);
		case "PUT":
			return put(TARGET, BODY, options);
		case "PATCH":
			return patch(TARGET, BODY, options);
		case "DELETE":
			return del(TARGET, options);
	}
};

/**
 * Runs a call that is expected to fail on a `TestClock`, under `strictRetry`
 * unless `options.future` says otherwise, with two retries and no backoff.
 */
const run = async ({
	handler,
	wrap,
	options = {},
	method = "GET",
	mode = "default",
}: Call): Promise<Outcome> => {
	const attempts: number[] = [];
	const sent: HttpClientRequest.HttpClientRequest[] = [];
	const contexts: RetryContext[] = [];
	const transport = HttpClient.make((request) => {
		sent.push(request);
		return handler(request);
	});
	// Every attempt reaches the client's request step once, whether or not the
	// client then sends it.
	const client = HttpClient.tapRequest(wrap === undefined ? transport : wrap(transport), () =>
		Effect.map(Clock.currentTimeMillis, (now) => {
			attempts.push(now);
		}),
	);
	const retryOn =
		mode === "default"
			? undefined
			: (context: RetryContext): boolean => {
					contexts.push(context);
					return mode === "retryAll";
				};
	const merged: FetcherOptions<unknown> = {
		retries: 2,
		retryDelay: 0,
		timeout: 1_000,
		future: STRICT,
		...options,
		...(retryOn === undefined ? {} : { retryOn }),
	};
	const error = await Effect.runPromise(
		Effect.gen(function* () {
			const fiber = yield* Effect.forkChild(Effect.flip(callFor(method, merged)));
			yield* TestClock.adjust(Duration.hours(24));
			return yield* Fiber.join(fiber);
		}).pipe(
			Effect.provide(Layer.merge(Layer.succeed(HttpClient.HttpClient, client), TestClock.layer())),
		),
	);
	return { error, attempts, sent, contexts };
};

const RETRIED = { default: 3, retryAll: 3, retryNone: 1 } as const;
const NOT_RETRIED = { default: 1, retryAll: 3, retryNone: 1 } as const;
const FINAL = { default: 1, retryAll: 1, retryNone: 1 } as const;

interface Scenario extends Call {
	readonly name: string;
	readonly attempts: Readonly<Record<RetryMode, number>>;
	readonly error: {
		readonly kind: FetcherErrorKind | "validation";
		readonly reason?: FetcherErrorReason;
		readonly status: number | undefined;
	};
	/** What `retryOn` is told, or `"never asked"` when the failure is final. */
	readonly retryableByDefault: boolean | "never asked";
	/** The error is a nested call's, handed on unchanged with its own attempt. */
	readonly nested?: true;
}

const retriedStatus = (code: number): Scenario => ({
	name: String(code),
	handler: status(code),
	attempts: RETRIED,
	error: { kind: "status", status: code },
	retryableByDefault: true,
});

const stoppedStatus = (code: number): Scenario => ({
	name: String(code),
	handler: status(code),
	attempts: NOT_RETRIED,
	error: { kind: "status", status: code },
	retryableByDefault: false,
});

const refusedBy = (
	name: string,
	wrap: (client: HttpClient.HttpClient) => HttpClient.HttpClient,
	reason: FetcherErrorReason,
): Scenario => ({
	name,
	handler: status(200),
	wrap,
	attempts: FINAL,
	error: { kind: "rejected", reason, status: undefined },
	retryableByDefault: "never asked",
});

const SCENARIOS: ReadonlyArray<Scenario> = [
	...[408, 429, 500, 502, 503, 504].map(retriedStatus),
	...[400, 401, 403, 404, 409, 413, 422, 501, 505, 511, 521].map(stoppedStatus),
	{
		name: "a 304",
		handler: status(304),
		attempts: NOT_RETRIED,
		error: { kind: "status", status: 304 },
		retryableByDefault: false,
	},
	{
		name: "a transport failure",
		handler: transportFailure,
		attempts: RETRIED,
		error: { kind: "transport", reason: "network", status: undefined },
		retryableByDefault: true,
	},
	{
		name: "a 2xx body that fails while being read",
		handler: failingBody,
		attempts: RETRIED,
		error: { kind: "transport", reason: "body-read", status: 200 },
		retryableByDefault: true,
	},
	{
		name: "a 2xx body that is not JSON",
		handler: notJson,
		attempts: NOT_RETRIED,
		error: { kind: "parse", status: 200 },
		retryableByDefault: false,
	},
	{
		name: "a schema failure",
		handler: wrongShape,
		options: { schema: Schema.Struct({ id: Schema.Number }) },
		attempts: NOT_RETRIED,
		error: { kind: "validation", status: undefined },
		retryableByDefault: false,
	},
	{
		name: "a timeout before any response",
		handler: silent,
		attempts: RETRIED,
		error: { kind: "timeout", status: undefined },
		retryableByDefault: true,
	},
	{
		name: "a timeout of a stalled 503 body",
		handler: stalledBody(503),
		attempts: RETRIED,
		error: { kind: "timeout", status: 503 },
		retryableByDefault: true,
	},
	{
		name: "a timeout of a stalled 501 body",
		handler: stalledBody(501),
		attempts: NOT_RETRIED,
		error: { kind: "timeout", status: 501 },
		retryableByDefault: false,
	},
	{
		name: "a timeout of a stalled 404 body",
		handler: stalledBody(404),
		attempts: NOT_RETRIED,
		error: { kind: "timeout", status: 404 },
		retryableByDefault: false,
	},
	{
		name: "a client's own error, provided with a cast",
		handler: foreignFailure,
		attempts: FINAL,
		error: { kind: "rejected", reason: "client-error", status: undefined },
		retryableByDefault: "never asked",
	},
	{
		name: "an HttpClientError other than a transport failure",
		handler: invalidUrlFailure,
		attempts: FINAL,
		error: { kind: "rejected", reason: "client-error", status: undefined },
		retryableByDefault: "never asked",
	},
	refusedBy("an open circuit", refusing(circuitOpen), "circuit-open"),
	refusedBy("a half-open circuit", refusing(circuitHalfOpen), "circuit-open"),
	refusedBy("a circuit breaker's store failure", refusing(breakerStoreFailure), "client-error"),
	refusedBy("an exceeded rate limit", refusing(rateLimitExceeded), "rate-limited"),
	refusedBy(
		"an exceeded rate limit inside a TransportError",
		refusing((request) => inTransportError(request, rateLimitExceeded())),
		"rate-limited",
	),
	refusedBy("a rate limiter's store failure", refusing(limiterStoreFailure), "client-error"),
	{
		name: "Effect's transport failure through asHttpClient",
		handler: transportFailure,
		wrap: (client) => asHttpClient(client),
		attempts: RETRIED,
		error: { kind: "transport", reason: "network", status: undefined },
		retryableByDefault: true,
	},
	{
		name: "a nested fetcher call's 503",
		handler: raising(
			new FetcherError("HTTP 503", "https://inner.test/x", 503, undefined, 1, { kind: "status" }),
		),
		attempts: RETRIED,
		error: { kind: "status", status: 503 },
		retryableByDefault: true,
		nested: true,
	},
	{
		name: "a nested fetcher call's 501",
		handler: raising(
			new FetcherError("HTTP 501", "https://inner.test/x", 501, undefined, 1, { kind: "status" }),
		),
		attempts: NOT_RETRIED,
		error: { kind: "status", status: 501 },
		retryableByDefault: false,
		nested: true,
	},
];

//#endregion

describe("future.strictRetry: which failures are retried", () => {
	describe.each(SCENARIOS)("$name", (scenario) => {
		it.each(MODES)("makes the expected attempts (%s)", async (mode) => {
			const outcome = await run({ ...scenario, mode });
			expect(outcome.attempts).toHaveLength(scenario.attempts[mode]);
		});

		it("ends with the expected error", async () => {
			const { error, attempts } = await run(scenario);
			expect(error).toBeInstanceOf(
				scenario.error.kind === "validation" ? FetcherValidationError : FetcherError,
			);
			expect(error.kind).toBe(scenario.error.kind);
			expect(error instanceof FetcherError ? error.reason : undefined).toBe(scenario.error.reason);
			expect(error instanceof FetcherError ? error.status : undefined).toBe(scenario.error.status);
			expect(error.attempt).toBe(scenario.nested ? 1 : attempts.length);
		});

		it("tells retryOn what the built-in rule would decide", async () => {
			const { contexts } = await run({ ...scenario, mode: "retryAll" });
			if (scenario.retryableByDefault === "never asked") {
				expect(contexts).toEqual([]);
				return;
			}
			expect(contexts.length).toBeGreaterThan(0);
			for (const context of contexts) {
				expect(context.retryableByDefault).toBe(scenario.retryableByDefault);
				expect(context.status).toBe(scenario.error.status);
			}
		});
	});

	it("keeps a refusal's words and names no URL", async () => {
		const { error } = await run({ handler: status(200), wrap: refusing(circuitOpen) });
		expect(error.message).toBe("The client's circuit breaker refused the request");
		expect(error instanceof FetcherError ? error.url : undefined).toBe(TARGET);
	});

	it("leaves a refusal retried, as transport, without the flag", async () => {
		const { error, attempts } = await run({
			handler: status(200),
			wrap: refusing(circuitOpen),
			options: { future: {} },
		});
		expect(attempts).toHaveLength(3);
		expect(error).toMatchObject({ kind: "transport", reason: "circuit-open" });
	});

	it("leaves a 501, a parse failure and a cast client's error retried without the flag", async () => {
		for (const handler of [status(501), notJson, foreignFailure]) {
			const { attempts } = await run({ handler, options: { future: { strictRetry: false } } });
			expect(attempts).toHaveLength(3);
		}
	});

	it("ends the call once a real circuit breaker opens, without asking again", async () => {
		const sent: HttpClientRequest.HttpClientRequest[] = [];
		const transport = HttpClient.make((request) => {
			sent.push(request);
			return status(503)(request);
		});
		const program = (future: FetcherOptions["future"]) =>
			Effect.gen(function* () {
				const breaker = yield* CircuitBreaker.make({
					tripPolicy: CircuitBreaker.consecutive(1),
					openDuration: "1 minute",
				});
				const client = asHttpClient(transport.pipe(HttpClient.withCircuitBreaker({ breaker })));
				return yield* Effect.flip(
					get(TARGET, { retries: 2, retryDelay: 0, future }).pipe(
						Effect.provideService(HttpClient.HttpClient, client),
					),
				);
			}).pipe(Effect.scoped, Effect.provide(CircuitBreaker.layerStoreMemory()));

		const strict = await Effect.runPromise(program(STRICT));
		expect(strict).toMatchObject({ kind: "rejected", reason: "circuit-open", attempt: 2 });
		expect(sent).toHaveLength(1);

		sent.length = 0;
		const lenient = await Effect.runPromise(program(undefined));
		expect(lenient).toMatchObject({ kind: "transport", reason: "circuit-open", attempt: 3 });
		expect(sent).toHaveLength(1);
	});
});

describe("future.strictRetry: POST and PATCH", () => {
	it.each(["POST", "PATCH"] as const)(
		"does not retry %s without an idempotency key, but lets retryOn",
		async (method) => {
			for (const mode of MODES) {
				const { attempts, contexts } = await run({ handler: status(503), method, mode });
				expect(attempts).toHaveLength(NOT_RETRIED[mode]);
				for (const context of contexts) {
					expect(context.retryableByDefault).toBe(false);
					expect(context.method).toBe(method);
				}
			}
		},
	);

	it("does not retry a POST after a transport failure either", async () => {
		const { attempts } = await run({ handler: transportFailure, method: "POST" });
		expect(attempts).toHaveLength(1);
	});

	it.each(["PUT", "DELETE"] as const)("retries %s as before", async (method) => {
		const { attempts } = await run({ handler: status(503), method });
		expect(attempts).toHaveLength(3);
	});

	it("retries a POST with idempotencyKey, sending the same key each time", async () => {
		const { attempts, sent } = await run({
			handler: status(503),
			method: "POST",
			options: { idempotencyKey: true },
		});
		expect(attempts).toHaveLength(3);
		const keys = sent.map((request) => request.headers["idempotency-key"]);
		expect(new Set(keys).size).toBe(1);
		expect(keys[0]).toMatch(/^[0-9a-f-]{36}$/);
	});

	it("retries a PATCH with a string idempotencyKey", async () => {
		const { attempts } = await run({
			handler: status(503),
			method: "PATCH",
			options: { idempotencyKey: "order-1" },
		});
		expect(attempts).toHaveLength(3);
	});

	it("counts an Idempotency-Key set in headers, in any case", async () => {
		for (const name of ["Idempotency-Key", "idempotency-key", "IDEMPOTENCY-KEY"]) {
			const { attempts } = await run({
				handler: status(503),
				method: "POST",
				options: { headers: { [name]: "order-1" } },
			});
			expect(attempts).toHaveLength(3);
		}
	});

	it("counts an Idempotency-Key in originHeaders only for the call's own origin", async () => {
		for (const origin of [ORIGIN, `${ORIGIN}/`, "https://API.test"]) {
			const own = await run({
				handler: status(503),
				method: "POST",
				options: { originHeaders: { [origin]: { "Idempotency-Key": "order-1" } } },
			});
			expect(own.attempts).toHaveLength(3);
		}
		const other = await run({
			handler: status(503),
			method: "POST",
			options: { originHeaders: { "https://other.test": { "Idempotency-Key": "order-1" } } },
		});
		expect(other.attempts).toHaveLength(1);
	});

	it("does not count an Idempotency-Key that is empty or not printable ASCII", async () => {
		for (const value of ["", "order\u00e91"]) {
			const { attempts } = await run({
				handler: status(503),
				method: "POST",
				options: { headers: { "Idempotency-Key": value } },
			});
			expect(attempts).toHaveLength(1);
		}
	});

	it("keeps a POST's other verdicts", async () => {
		const notFound = await run({ handler: status(404), method: "POST", mode: "retryAll" });
		expect(notFound.attempts).toHaveLength(3);
		expect(notFound.contexts.every((context) => !context.retryableByDefault)).toBe(true);
		const refused = await run({
			handler: status(200),
			method: "POST",
			wrap: refusing(circuitOpen),
			mode: "retryAll",
		});
		expect(refused.attempts).toHaveLength(1);
		expect(refused.contexts).toEqual([]);
	});

	it("reads the key the request carries, after every source is applied", async () => {
		const cases: ReadonlyArray<{
			readonly options: FetcherOptions<unknown>;
			readonly key: string;
			readonly attempts: number;
		}> = [
			// Set twice in headers: the last value is the one sent.
			{
				options: { headers: { "Idempotency-Key": "order-1", "idempotency-key": "" } },
				key: "",
				attempts: 1,
			},
			// The origin's headers override the call's.
			{
				options: {
					headers: { "Idempotency-Key": "order-1" },
					originHeaders: { [ORIGIN]: { "idempotency-key": "" } },
				},
				key: "",
				attempts: 1,
			},
			{
				options: {
					headers: { "Idempotency-Key": "" },
					originHeaders: { [ORIGIN]: { "idempotency-key": "order-1" } },
				},
				key: "order-1",
				attempts: 3,
			},
		];
		for (const { options, key, attempts: expected } of cases) {
			const { attempts, sent } = await run({ handler: status(503), method: "POST", options });
			expect(sent[0]?.headers["idempotency-key"]).toBe(key);
			expect(attempts).toHaveLength(expected);
		}
	});

	it("does not count an origin's key when the client sends the request elsewhere", async () => {
		const { attempts, sent } = await run({
			handler: status(503),
			method: "POST",
			options: { originHeaders: { [ORIGIN]: { "Idempotency-Key": "order-1" } } },
			wrap: (client) =>
				HttpClient.mapRequest(client, HttpClientRequest.setUrl("https://other.test/orders")),
		});
		expect(sent[0]?.url).toBe("https://other.test/orders");
		expect(sent[0]?.headers["idempotency-key"]).toBeUndefined();
		expect(attempts).toHaveLength(1);
	});

	it("counts a key the client's own request step sets, and not one it removes", async () => {
		const added = await run({
			handler: status(503),
			method: "POST",
			wrap: (client) =>
				HttpClient.mapRequest(client, HttpClientRequest.setHeader("Idempotency-Key", "client-1")),
		});
		expect(added.sent[0]?.headers["idempotency-key"]).toBe("client-1");
		expect(added.attempts).toHaveLength(3);
		const removed = await run({
			handler: status(503),
			method: "POST",
			options: { headers: { "Idempotency-Key": "order-1" } },
			wrap: (client) =>
				HttpClient.mapRequest(client, HttpClientRequest.removeHeader("idempotency-key")),
		});
		expect(removed.sent[0]?.headers["idempotency-key"]).toBeUndefined();
		expect(removed.attempts).toHaveLength(1);
	});

	it("judges the method the client sends, not the one the call was made with", async () => {
		const asPost = (client: HttpClient.HttpClient) =>
			HttpClient.mapRequest(client, HttpClientRequest.setMethod("POST"));
		const unkeyed = await run({ handler: status(503), method: "GET", wrap: asPost });
		expect(unkeyed.sent[0]?.method).toBe("POST");
		expect(unkeyed.attempts).toHaveLength(1);
		const keyed = await run({
			handler: status(503),
			method: "GET",
			options: { headers: { "Idempotency-Key": "order-1" } },
			wrap: asPost,
		});
		expect(keyed.attempts).toHaveLength(3);
		const asGet = await run({
			handler: status(503),
			method: "POST",
			wrap: (client) => HttpClient.mapRequest(client, HttpClientRequest.setMethod("GET")),
		});
		expect(asGet.sent[0]?.method).toBe("GET");
		expect(asGet.attempts).toHaveLength(3);
	});

	it("tells retryOn false for a GET the client sent as an unkeyed POST", async () => {
		const { contexts } = await run({
			handler: status(503),
			method: "GET",
			mode: "retryAll",
			wrap: (client) => HttpClient.mapRequest(client, HttpClientRequest.setMethod("POST")),
		});
		expect(contexts.map((context) => context.retryableByDefault)).toEqual([false, false]);
		expect(contexts.every((context) => context.method === "GET")).toBe(true);
	});

	it("counts a key set in the request step of a client provided through asHttpClient", async () => {
		// Its request step runs inside its send step, but still before the package's steps.
		const { attempts, sent } = await run({
			handler: status(503),
			method: "POST",
			wrap: (client) =>
				asHttpClient(
					HttpClient.mapRequest(client, HttpClientRequest.setHeader("Idempotency-Key", "client-1")),
				),
		});
		expect(sent[0]?.headers["idempotency-key"]).toBe("client-1");
		expect(attempts).toHaveLength(3);
	});

	it("does not count a key with a space at either end", async () => {
		for (const value of [" order-1", "order-1 "]) {
			const { sent, attempts } = await run({
				handler: status(503),
				method: "POST",
				options: { headers: { "Idempotency-Key": value } },
			});
			expect(sent[0]?.headers["idempotency-key"]).toBe(value);
			expect(attempts).toHaveLength(1);
		}
	});

	it("does not count an earlier attempt's key for an attempt whose request was never prepared", async () => {
		// The second attempt fails in the client's own request step, before the
		// package's steps run, so nothing says what it would have sent.
		let calls = 0;
		const { error, sent } = await run({
			handler: status(503),
			method: "POST",
			options: { idempotencyKey: "order-1" },
			wrap: (client) =>
				HttpClient.mapRequestEffect(client, (request) => {
					calls++;
					return calls === 2
						? Effect.fail(
								new HttpClientError.HttpClientError({
									reason: new HttpClientError.TransportError({ request }),
								}),
							)
						: Effect.succeed(request);
				}),
		});
		expect(error).toMatchObject({ kind: "transport", reason: "network", attempt: 2 });
		expect(sent).toHaveLength(1);
	});

	it("retries a GET whose attempt failed before its request was prepared", async () => {
		let calls = 0;
		const { error, sent } = await run({
			handler: status(503),
			method: "GET",
			wrap: (client) =>
				HttpClient.mapRequestEffect(client, (request) => {
					calls++;
					return calls === 2
						? Effect.fail(
								new HttpClientError.HttpClientError({
									reason: new HttpClientError.TransportError({ request }),
								}),
							)
						: Effect.succeed(request);
				}),
		});
		expect(error).toMatchObject({ kind: "status", status: 503, attempt: 3 });
		expect(sent).toHaveLength(2);
	});

	it("counts the key of a request the client prepared and then did not send", async () => {
		// `HttpClient.transform` runs the request step, the package's included,
		// before its own code decides not to send.
		let calls = 0;
		const { error, sent } = await run({
			handler: status(503),
			method: "POST",
			options: { idempotencyKey: "order-1" },
			wrap: (client) =>
				HttpClient.transform(client, (send, request) => {
					calls++;
					return calls === 2
						? Effect.fail(
								new HttpClientError.HttpClientError({
									reason: new HttpClientError.TransportError({ request }),
								}),
							)
						: send;
				}),
		});
		expect(error).toMatchObject({ kind: "status", status: 503, attempt: 3 });
		expect(sent).toHaveLength(2);
	});

	describe("redirects the fetcher follows", () => {
		/** Answers `code` with a `Location` of `to`, and `503` there. */
		const redirecting =
			(code: number, to: string): Handler =>
			(request) =>
				request.url.startsWith(to) ? status(503)(request) : status(code, { location: to })(request);
		const postsToTarget = (sent: ReadonlyArray<HttpClientRequest.HttpClientRequest>) =>
			sent.filter((request) => request.url === TARGET && request.method === "POST").length;

		it("retries a POST whose key every hop carried", async () => {
			const { error, sent } = await run({
				handler: redirecting(307, `${ORIGIN}/moved`),
				method: "POST",
				options: { idempotencyKey: "order-1" },
			});
			expect(error).toMatchObject({ kind: "status", status: 503 });
			expect(postsToTarget(sent)).toBe(3);
			for (const request of sent) expect(request.headers["idempotency-key"]).toBe("order-1");
		});

		it("does not retry a POST that a hop to another origin carried without its key", async () => {
			const { error, sent } = await run({
				handler: redirecting(307, "https://other.test/orders"),
				method: "POST",
				options: { idempotencyKey: "order-1" },
			});
			expect(error).toMatchObject({ kind: "status", status: 503 });
			const hop = sent.find((request) => request.url === "https://other.test/orders");
			expect(hop?.method).toBe("POST");
			expect(hop?.headers["idempotency-key"]).toBeUndefined();
			expect(postsToTarget(sent)).toBe(1);
		});

		it("does not retry a POST whose first request went without a key, even if a hop had one", async () => {
			const { sent } = await run({
				handler: redirecting(307, "https://other.test/orders"),
				method: "POST",
				options: { originHeaders: { "https://other.test": { "Idempotency-Key": "order-1" } } },
			});
			const hop = sent.find((request) => request.url === "https://other.test/orders");
			expect(hop?.headers["idempotency-key"]).toBe("order-1");
			expect(
				sent.find((request) => request.url === TARGET)?.headers["idempotency-key"],
			).toBeUndefined();
			expect(postsToTarget(sent)).toBe(1);
		});

		it("retries a keyed POST whose 303 hop became a GET without the key", async () => {
			const { error, sent } = await run({
				handler: redirecting(303, "https://other.test/orders"),
				method: "POST",
				options: { idempotencyKey: "order-1" },
			});
			expect(error).toMatchObject({ kind: "status", status: 503 });
			const hop = sent.find((request) => request.url === "https://other.test/orders");
			expect(hop?.method).toBe("GET");
			expect(postsToTarget(sent)).toBe(3);
		});
	});

	it("reads originHeaders no more often under the flag than without it", async () => {
		const reads = async (future: FetcherOptions<unknown>["future"]) => {
			let count = 0;
			const originHeaders = {
				get [ORIGIN]() {
					count++;
					return { "x-tenant": "t1" };
				},
			};
			await run({ handler: status(503), options: { originHeaders, future } });
			return count;
		};
		expect(await reads(STRICT)).toBe(await reads({}));
	});

	it("retries a POST without a key when the flag is off", async () => {
		const { attempts } = await run({
			handler: status(503),
			method: "POST",
			options: { future: {} },
		});
		expect(attempts).toHaveLength(3);
	});
});

describe("future.strictRetry: Retry-After", () => {
	const gaps = (times: ReadonlyArray<number>) =>
		times.slice(1).map((time, index) => time - (times[index] ?? 0));

	it.each([408, 429, 500, 502, 503, 504])("waits out a Retry-After on %i", async (code) => {
		const { attempts, error } = await run({
			handler: status(code, { "retry-after": "5" }),
			options: { retries: 1 },
		});
		expect(gaps(attempts)).toEqual([5_000]);
		expect(error instanceof FetcherError ? error.retryAfterMs : undefined).toBe(5_000);
	});

	it("reads it on 429 and 503 only without the flag", async () => {
		for (const [code, expected] of [
			[500, 0],
			[502, 0],
			[503, 5_000],
		] as const) {
			const { attempts, error } = await run({
				handler: status(code, { "retry-after": "5" }),
				options: { retries: 1, future: {} },
			});
			expect(gaps(attempts)).toEqual([expected]);
			expect(error instanceof FetcherError ? error.retryAfterMs : undefined).toBe(
				expected === 0 ? undefined : expected,
			);
		}
	});

	it("does not read it on a status the rule does not retry, even when retryOn does", async () => {
		const { attempts, error } = await run({
			handler: status(501, { "retry-after": "5" }),
			options: { retries: 1 },
			mode: "retryAll",
		});
		expect(gaps(attempts)).toEqual([0]);
		expect(error instanceof FetcherError ? error.retryAfterMs : undefined).toBeUndefined();
	});

	it("stops with the response when its Retry-After is beyond maxRetryAfter", async () => {
		const { attempts, error } = await run({
			handler: status(500, { "retry-after": "120" }),
			options: { maxRetryAfter: 60_000 },
		});
		expect(attempts).toHaveLength(1);
		expect(error).toMatchObject({ kind: "status", status: 500, retryAfterMs: 120_000 });
	});

	it("is ignored with respectRetryAfter: false", async () => {
		const { attempts } = await run({
			handler: status(500, { "retry-after": "5" }),
			options: { retries: 1, respectRetryAfter: false },
		});
		expect(gaps(attempts)).toEqual([0]);
	});
});

describe("future: the option", () => {
	it.each([
		["an empty object", {}],
		["strictRetry: false", { strictRetry: false }],
		["strictRetry: undefined", { strictRetry: undefined }],
	] as const)("keeps today's rule with %s", async (_label, future) => {
		const { attempts } = await run({ handler: status(501), options: { future } });
		expect(attempts).toHaveLength(3);
	});

	class Inherited {
		get strictRetries(): boolean {
			return true;
		}
	}

	const revoked = Proxy.revocable({}, {});
	revoked.revoke();

	/** Each refused value, and how the message names what it got. */
	const invalid: ReadonlyArray<readonly [string, unknown, string]> = [
		["true", true, "boolean"],
		["a string", "strict", "string"],
		["null", null, "null"],
		["an array", [], "array"],
		["a number", 1, "number"],
		["strictRetry as a string", { strictRetry: "yes" }, "{ strictRetry: string }"],
		["strictRetry as a number", { strictRetry: 1 }, "{ strictRetry: number }"],
		["strictRetry as null", { strictRetry: null }, "{ strictRetry: null }"],
		["an unknown key", { strictRetries: true }, 'an object with the unknown key "strictRetries"'],
		[
			"an unknown key in another case",
			{ strictretry: true },
			'an object with the unknown key "strictretry"',
		],
		["an inherited unknown key", new Inherited(), 'an object with the unknown key "strictRetries"'],
		[
			"a non-enumerable unknown key",
			Object.defineProperty({}, "strictRetrys", { value: true }),
			'an object with the unknown key "strictRetrys"',
		],
		["a revoked Proxy", revoked.proxy, "an object whose keys cannot be read"],
		[
			"a strictRetry getter that throws",
			Object.defineProperty({}, "strictRetry", {
				get: () => {
					throw new Error("boom");
				},
				enumerable: true,
			}),
			"an object whose strictRetry cannot be read",
		],
	];

	it.each(invalid)("refuses %s before sending", async (_label, future, got) => {
		const { error, attempts, sent } = await run({
			handler: status(200),
			options: { future: future as FetcherOptions["future"] },
		});
		expect(error).toMatchObject({ kind: "rejected", reason: "invalid-option", attempt: 1 });
		expect(error.message).toBe(
			`Invalid option "future": expected { strictRetry?: boolean; terminalOnError?: boolean; bodyFreeMessages?: boolean; strictBody?: boolean; boundedDefaults?: boolean; checkedRedirects?: boolean; strictUrls?: boolean }, got ${got}`,
		);
		expect(attempts).toHaveLength(0);
		expect(sent).toHaveLength(0);
	});

	it("refuses an options object whose future getter throws", async () => {
		// Passed as it is, not spread into run's defaults, which would call the getter.
		const options = Object.defineProperty({ retries: 2 }, "future", {
			get: () => {
				throw new Error("boom");
			},
			enumerable: true,
		}) as FetcherOptions<unknown>;
		const sent: HttpClientRequest.HttpClientRequest[] = [];
		const client = HttpClient.make((request) => {
			sent.push(request);
			return status(200)(request);
		});
		const error = await Effect.runPromise(
			Effect.flip(get(TARGET, options).pipe(Effect.provideService(HttpClient.HttpClient, client))),
		);
		expect(error).toMatchObject({ kind: "rejected", reason: "invalid-option" });
		expect(error.message).toBe(
			'Invalid option "future": expected { strictRetry?: boolean; terminalOnError?: boolean; bodyFreeMessages?: boolean; strictBody?: boolean; boundedDefaults?: boolean; checkedRedirects?: boolean; strictUrls?: boolean }, got a value that cannot be read',
		);
		expect(sent).toHaveLength(0);
	});

	it("does not echo a string it refuses", async () => {
		const { error } = await run({
			handler: status(200),
			options: { future: { strictRetry: "secret-token" } as unknown as FetcherOptions["future"] },
		});
		expect(error.message).not.toContain("secret-token");
	});

	it("reads strictRetry once per call", async () => {
		let reads = 0;
		const future = {
			get strictRetry() {
				reads++;
				return reads === 1;
			},
		};
		const { attempts } = await run({ handler: status(501), options: { future } });
		expect(reads).toBe(1);
		expect(attempts).toHaveLength(1);
	});
});

describe("decideRetry under strictRetry", () => {
	const strictPolicy = (overrides: Partial<RetryPolicy> = {}): RetryPolicy => ({
		retries: 1,
		retryDelay: 0,
		respectRetryAfter: true,
		maxRetryAfter: 60_000,
		retryOn: undefined,
		method: "GET",
		retryJitter: "none",
		maxRetryDelay: Number.POSITIVE_INFINITY,
		strictRetry: true,
		keyedSend: undefined,
		terminalOnError: false,
		...overrides,
	});

	/** What the rule tells retryOn about `error`, or "final" when it is not asked. */
	const told = (
		error: FetcherError | FetcherValidationError,
		overrides: Partial<RetryPolicy> = {},
	): boolean | "final" => {
		let verdict: boolean | undefined;
		decideRetry(
			error,
			0,
			strictPolicy({
				...overrides,
				retryOn: (context) => {
					verdict = context.retryableByDefault;
					return false;
				},
			}),
			0,
			undefined,
		);
		return verdict ?? "final";
	};

	const failure = (kind: FetcherErrorKind, statusCode?: number, reason?: FetcherErrorReason) =>
		new FetcherError("failed", TARGET, statusCode, undefined, 1, { kind, reason });

	it("retries only the 4.0 statuses, for status and timeout failures alike", () => {
		for (let code = 300; code < 600; code++) {
			const expected = [408, 429, 500, 502, 503, 504].includes(code);
			expect(told(failure("status", code))).toBe(expected);
			expect(told(failure("timeout", code))).toBe(expected);
		}
		expect(told(failure("timeout"))).toBe(true);
	});

	it("retries transport failures without a status or with a 2xx, and nothing else", () => {
		expect(told(failure("transport", undefined, "network"))).toBe(true);
		expect(told(failure("transport", 200, "body-read"))).toBe(true);
		expect(told(failure("transport", 206, "body-read"))).toBe(true);
		expect(told(failure("transport", 299, "body-read"))).toBe(true);
		expect(told(failure("transport", 300, "body-read"))).toBe(false);
		expect(told(failure("transport", 404, "body-read"))).toBe(false);
		expect(told(failure("transport", 503, "body-read"))).toBe(true);
	});

	it("stops on a parse failure and a schema failure", () => {
		expect(told(failure("parse", 200))).toBe(false);
		expect(told(new FetcherValidationError("invalid", TARGET, "", undefined, 1))).toBe(false);
	});

	it("never asks about a final failure", () => {
		for (const kind of ["rejected", "deadline", "too-large", "aborted"] as const) {
			expect(told(failure(kind))).toBe("final");
		}
	});

	it("tells retryOn false for POST and PATCH without a key, and the rule's verdict with one", () => {
		for (const method of ["POST", "PATCH"] as const) {
			expect(told(failure("status", 503), { method })).toBe(false);
			expect(told(failure("status", 503), { method, keyedSend: false })).toBe(false);
			expect(told(failure("status", 503), { method, keyedSend: true })).toBe(true);
			expect(told(failure("status", 501), { method, keyedSend: true })).toBe(false);
		}
		for (const method of ["GET", "HEAD", "OPTIONS", "PUT", "DELETE"] as const) {
			expect(told(failure("status", 503), { method })).toBe(true);
			expect(told(failure("status", 503), { method, keyedSend: true })).toBe(true);
		}
	});

	it("follows what was sent over the call's method once a request was prepared", () => {
		// A GET a client sent as an unkeyed POST.
		expect(told(failure("status", 503), { method: "GET", keyedSend: false })).toBe(false);
		expect(
			told(failure("transport", undefined, "network"), { method: "GET", keyedSend: false }),
		).toBe(false);
		// The other verdicts stand.
		expect(told(failure("status", 501), { method: "GET", keyedSend: false })).toBe(false);
		expect(told(failure("rejected"), { method: "GET", keyedSend: false })).toBe("final");
		// Flag off: today's rule.
		expect(
			told(failure("status", 503), { method: "GET", keyedSend: false, strictRetry: false }),
		).toBe(true);
	});

	it("compares the method in any case, and holds a method it does not know to the key", () => {
		const method = (name: string) => name as RetryPolicy["method"];
		expect(told(failure("status", 503), { method: method("post") })).toBe(false);
		expect(told(failure("status", 503), { method: method("get") })).toBe(true);
		expect(told(failure("status", 503), { method: method("PURGE") })).toBe(false);
		expect(told(failure("status", 503), { method: method("TRACE") })).toBe(true);
		expect(told(failure("status", 503), { method: method("PURGE"), keyedSend: true })).toBe(true);
		// Only a JavaScript caller can pass a method that is not a string.
		const notAString = 123 as unknown as RetryPolicy["method"];
		expect(told(failure("status", 503), { method: notAString })).toBe(false);
		expect(told(failure("status", 503), { method: notAString, keyedSend: true })).toBe(true);
	});

	it("holds a transport failure of the client itself to be final, a nested one included", () => {
		for (const reason of ["client-error", "circuit-open", "rate-limited"] as const) {
			expect(told(failure("transport", undefined, reason))).toBe("final");
			expect(told(failure("transport", undefined, reason), { strictRetry: false })).toBe(true);
		}
	});

	it("keeps today's rule without the flag, POST included", () => {
		expect(told(failure("status", 501), { strictRetry: false })).toBe(true);
		expect(told(failure("parse", 200), { strictRetry: false })).toBe(true);
		expect(told(failure("status", 503), { strictRetry: false, method: "POST" })).toBe(true);
	});
});
