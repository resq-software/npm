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

// Characterisation of the retry decision: for every kind of failure the fetcher
// produces, how many attempts it makes by default, when `retryOn` accepts
// everything and when it refuses everything, what `retryOn` is told, and which
// error the call ends with. The table pins today's behaviour so that moving the
// decision (and the code around it) cannot change it unnoticed.

import { Effect, Layer, Schema } from "effect";
import {
	HttpClient,
	HttpClientError,
	type HttpClientRequest,
	HttpClientResponse,
} from "effect/http";
import { describe, expect, it } from "vitest";
import {
	FetcherError,
	type FetcherOptions,
	FetcherValidationError,
	fetcher,
	type RequestBody,
	type RetryContext,
} from "../src/index.js";

//#region Helpers

type Handler = (
	req: HttpClientRequest.HttpClientRequest,
) => Effect.Effect<HttpClientResponse.HttpClientResponse, HttpClientError.HttpClientError>;

const ORIGIN = "https://api.test";
const TARGET = `${ORIGIN}/resource`;

const respond = (
	req: HttpClientRequest.HttpClientRequest,
	body: BodyInit | null,
	init: ResponseInit = {},
) => Effect.succeed(HttpClientResponse.fromWeb(req, new Response(body, init)));

const status =
	(code: number, headers: Record<string, string> = {}): Handler =>
	(req) =>
		respond(req, code === 304 ? null : `upstream ${code}`, { status: code, headers });

/** Headers arrive with `code`, then the body never ends. */
const stalledBody =
	(code: number): Handler =>
	(req) =>
		respond(req, new ReadableStream<Uint8Array>({ start: () => undefined }), { status: code });

const redirectTo =
	(location: string): Handler =>
	(req) =>
		respond(req, null, { status: 302, headers: { location } });

const transportFailure: Handler = (request) =>
	Effect.fail(
		new HttpClientError.HttpClientError({
			reason: new HttpClientError.TransportError({ request, description: "Connection refused" }),
		}),
	);

/**
 * A client that fails with something other than an `HttpClientError`, as a
 * client built with a combinator (a circuit breaker, a rate limiter) does.
 */
const foreignFailure: Handler = () =>
	Effect.fail(new Error("limiter said no")) as unknown as Effect.Effect<
		HttpClientResponse.HttpClientResponse,
		HttpClientError.HttpClientError
	>;

/** Blocking an unrelated host turns on the fetcher's own redirect following. */
const FOLLOW = { blockedHosts: ["evil.test"] } as const;

type RetryMode = "default" | "retryAll" | "retryNone";

const MODES: ReadonlyArray<RetryMode> = ["default", "retryAll", "retryNone"];

interface Scenario {
	readonly name: string;
	readonly handler: Handler;
	readonly options?: FetcherOptions<unknown>;
	readonly method?: "GET" | "POST";
	readonly body?: RequestBody;
	/** Requests to the original URL, per mode (redirect hops are not counted). */
	readonly attempts: Readonly<Record<RetryMode, number>>;
	readonly error: {
		readonly name: "FetcherError" | "FetcherValidationError";
		readonly status: number | undefined;
		readonly message: RegExp;
	};
	/** What `retryOn` is told, or `"never asked"` when the failure is final. */
	readonly retryableByDefault: boolean | "never asked";
}

const RETRIED = { default: 3, retryAll: 3, retryNone: 1 } as const;
const NOT_RETRIED = { default: 1, retryAll: 3, retryNone: 1 } as const;
const FINAL = { default: 1, retryAll: 1, retryNone: 1 } as const;
const NEVER_SENT = { default: 0, retryAll: 0, retryNone: 0 } as const;

const cyclic: Record<string, unknown> = {};
cyclic.self = cyclic;

const SCENARIOS: ReadonlyArray<Scenario> = [
	{
		name: "500",
		handler: status(500),
		attempts: RETRIED,
		error: { name: "FetcherError", status: 500, message: /^HTTP 500: upstream 500$/ },
		retryableByDefault: true,
	},
	{
		name: "503",
		handler: status(503),
		attempts: RETRIED,
		error: { name: "FetcherError", status: 503, message: /^HTTP 503/ },
		retryableByDefault: true,
	},
	{
		name: "429",
		handler: status(429),
		attempts: RETRIED,
		error: { name: "FetcherError", status: 429, message: /^Rate limit exceeded \(429\)/ },
		retryableByDefault: true,
	},
	{
		name: "404",
		handler: status(404),
		attempts: NOT_RETRIED,
		error: { name: "FetcherError", status: 404, message: /^HTTP 404/ },
		retryableByDefault: false,
	},
	{
		name: "400",
		handler: status(400),
		attempts: NOT_RETRIED,
		error: { name: "FetcherError", status: 400, message: /^HTTP 400/ },
		retryableByDefault: false,
	},
	{
		name: "408",
		handler: status(408),
		attempts: NOT_RETRIED,
		error: { name: "FetcherError", status: 408, message: /^HTTP 408/ },
		retryableByDefault: false,
	},
	{
		name: "304",
		handler: status(304),
		attempts: NOT_RETRIED,
		error: { name: "FetcherError", status: 304, message: /^HTTP 304/ },
		retryableByDefault: false,
	},
	{
		name: "a Retry-After beyond maxRetryAfter",
		handler: status(503, { "retry-after": "120" }),
		options: { maxRetryAfter: 1_000 },
		attempts: FINAL,
		error: { name: "FetcherError", status: 503, message: /^HTTP 503/ },
		retryableByDefault: true,
	},
	{
		name: "a 2xx body that is not JSON",
		handler: (req) =>
			respond(req, "<html>", { status: 200, headers: { "content-type": "text/html" } }),
		attempts: RETRIED,
		error: { name: "FetcherError", status: 200, message: /^Failed to parse JSON response/ },
		retryableByDefault: true,
	},
	{
		name: "a transport failure",
		handler: transportFailure,
		attempts: RETRIED,
		error: { name: "FetcherError", status: undefined, message: /Connection refused/ },
		retryableByDefault: true,
	},
	{
		name: "a client failure that is not an HttpClientError",
		handler: foreignFailure,
		attempts: RETRIED,
		error: { name: "FetcherError", status: undefined, message: /^limiter said no$/ },
		retryableByDefault: true,
	},
	{
		name: "a header timeout",
		handler: () => Effect.never,
		options: { timeout: 30 },
		attempts: RETRIED,
		error: { name: "FetcherError", status: undefined, message: /^Request timed out$/ },
		retryableByDefault: true,
	},
	{
		name: "a stalled 2xx body",
		handler: stalledBody(200),
		options: { timeout: 30 },
		attempts: RETRIED,
		error: { name: "FetcherError", status: undefined, message: /^Request timed out$/ },
		retryableByDefault: true,
	},
	{
		name: "a stalled 503 body",
		handler: stalledBody(503),
		options: { timeout: 30 },
		attempts: RETRIED,
		error: { name: "FetcherError", status: 503, message: /^Request timed out$/ },
		retryableByDefault: true,
	},
	{
		name: "a stalled 404 body",
		handler: stalledBody(404),
		options: { timeout: 30 },
		attempts: NOT_RETRIED,
		error: { name: "FetcherError", status: 404, message: /^Request timed out$/ },
		retryableByDefault: false,
	},
	{
		name: "a schema failure",
		handler: (req) =>
			respond(req, JSON.stringify({ ok: true }), {
				status: 200,
				headers: { "content-type": "application/json" },
			}),
		options: { schema: Schema.Struct({ id: Schema.Number }) },
		attempts: NOT_RETRIED,
		error: {
			name: "FetcherValidationError",
			status: undefined,
			message: /^Response validation failed$/,
		},
		retryableByDefault: false,
	},
	{
		name: "a redirect to a blocked host",
		handler: (req) =>
			req.url === TARGET ? redirectTo("https://evil.test/x")(req) : status(200)(req),
		options: FOLLOW,
		attempts: FINAL,
		error: {
			name: "FetcherError",
			status: undefined,
			message: /^Redirect to host 'evil\.test' is blocked$/,
		},
		retryableByDefault: "never asked",
	},
	{
		name: "a redirect to another scheme",
		handler: (req) => (req.url === TARGET ? redirectTo("ftp://api.test/x")(req) : status(200)(req)),
		options: FOLLOW,
		attempts: FINAL,
		error: {
			name: "FetcherError",
			status: undefined,
			message: /^Redirect to a 'ftp:' URL is not allowed$/,
		},
		retryableByDefault: "never asked",
	},
	{
		name: "the redirect limit",
		handler: redirectTo(`${ORIGIN}/loop`),
		options: { ...FOLLOW, maxRedirects: 1 },
		attempts: FINAL,
		error: {
			name: "FetcherError",
			status: 302,
			message: /^Redirect limit reached \(maxRedirects: 1\)$/,
		},
		retryableByDefault: "never asked",
	},
	{
		name: "a redirect with an invalid Location",
		handler: redirectTo("http://[::1"),
		options: FOLLOW,
		attempts: FINAL,
		error: {
			name: "FetcherError",
			status: 302,
			message: /^Redirect has an invalid Location header$/,
		},
		retryableByDefault: "never asked",
	},
	{
		name: "a blocked host (pre-flight)",
		handler: status(200),
		options: { blockedHosts: ["api.test"] },
		attempts: NEVER_SENT,
		error: { name: "FetcherError", status: undefined, message: /^Host 'api\.test' is blocked$/ },
		retryableByDefault: "never asked",
	},
	{
		name: "a host outside allowedHosts (pre-flight)",
		handler: status(200),
		options: { allowedHosts: ["other.test"] },
		attempts: NEVER_SENT,
		error: {
			name: "FetcherError",
			status: undefined,
			message: /^Host 'api\.test' is not allowed$/,
		},
		retryableByDefault: "never asked",
	},
	{
		name: "an invalid option (pre-flight)",
		handler: status(200),
		options: { timeout: -5 },
		attempts: NEVER_SENT,
		error: { name: "FetcherError", status: undefined, message: /^Invalid option "timeout"/ },
		retryableByDefault: "never asked",
	},
	{
		name: "a body that cannot be serialised",
		handler: status(200),
		method: "POST",
		body: cyclic as RequestBody,
		attempts: NEVER_SENT,
		error: {
			name: "FetcherError",
			status: undefined,
			message: /^Failed to serialize request body as JSON$/,
		},
		retryableByDefault: "never asked",
	},
	{
		name: "bodyType 'form' without FormData",
		handler: status(200),
		method: "POST",
		body: { a: 1 },
		options: { bodyType: "form" },
		attempts: NEVER_SENT,
		error: {
			name: "FetcherError",
			status: undefined,
			message: /^bodyType 'form' requires a FormData body$/,
		},
		retryableByDefault: "never asked",
	},
];

interface Outcome {
	readonly error: FetcherError | FetcherValidationError;
	readonly attempts: number;
	/** Every request the client received, redirect hops included. */
	readonly requests: number;
	readonly contexts: ReadonlyArray<RetryContext>;
}

const run = async (scenario: Scenario, mode: RetryMode): Promise<Outcome> => {
	let attempts = 0;
	let requests = 0;
	const contexts: RetryContext[] = [];
	const client = HttpClient.make((req) => {
		requests++;
		if (req.url === TARGET) attempts++;
		return scenario.handler(req);
	});
	const retryOn =
		mode === "default"
			? undefined
			: (context: RetryContext): boolean => {
					contexts.push(context);
					return mode === "retryAll";
				};
	const options: FetcherOptions<unknown> = {
		retries: 2,
		retryDelay: 0,
		timeout: 1_000,
		...scenario.options,
		...(retryOn === undefined ? {} : { retryOn }),
	};
	const call =
		scenario.method === "POST"
			? fetcher(TARGET, "POST", options, undefined, scenario.body)
			: fetcher(TARGET, "GET", options);
	const error = await Effect.runPromise(
		Effect.flip(Effect.provide(call, Layer.succeed(HttpClient.HttpClient, client))),
	);
	return { error, attempts, requests, contexts };
};

//#endregion

describe("retry decision characterisation", () => {
	describe.each(SCENARIOS)("$name", (scenario) => {
		it.each(MODES)("makes the expected attempts (%s)", async (mode) => {
			const outcome = await run(scenario, mode);
			expect(outcome.attempts).toBe(scenario.attempts[mode]);
			// Nothing at all reaches the client when a failure comes before the send.
			if (scenario.attempts[mode] === 0) expect(outcome.requests).toBe(0);
		});

		it.each(MODES)("ends with the expected error (%s)", async (mode) => {
			const { error, attempts } = await run(scenario, mode);
			const expected = scenario.error;
			expect(error).toBeInstanceOf(
				expected.name === "FetcherError" ? FetcherError : FetcherValidationError,
			);
			expect(error.name).toBe(expected.name);
			expect(error.message).toMatch(expected.message);
			expect(error instanceof FetcherError ? error.status : undefined).toBe(expected.status);
			// The attempt that failed last; a failure before any send reports 1.
			expect(error.attempt).toBe(Math.max(attempts, 1));
		});

		it("tells retryOn what the built-in rule would decide", async () => {
			const { contexts } = await run(scenario, "retryAll");
			if (scenario.retryableByDefault === "never asked") {
				expect(contexts).toEqual([]);
				return;
			}
			expect(contexts.length).toBeGreaterThan(0);
			for (const [index, context] of contexts.entries()) {
				expect(context.retryableByDefault).toBe(scenario.retryableByDefault);
				expect(context.attempt).toBe(index + 1);
				expect(context.method).toBe(scenario.method ?? "GET");
				expect(context.status).toBe(scenario.error.status);
			}
		});
	});

	describe("the deadline", () => {
		it("fails at once when the next wait cannot fit, keeping the last failure", async () => {
			let attempts = 0;
			const client = HttpClient.make((req) => {
				attempts++;
				return status(500)(req);
			});
			const error = await Effect.runPromise(
				Effect.flip(
					Effect.provide(
						fetcher(TARGET, "GET", { retries: 5, retryDelay: 10_000, deadline: 2_000 }),
						Layer.succeed(HttpClient.HttpClient, client),
					),
				),
			);
			expect(attempts).toBe(1);
			expect(error).toBeInstanceOf(FetcherError);
			expect(error.message).toBe("Request exceeded deadline");
			expect(error instanceof FetcherError ? error.status : undefined).toBe(500);
			expect(error.attempt).toBe(1);
			const cause: unknown = error.cause;
			expect(cause).toBeInstanceOf(FetcherError);
			expect(cause instanceof FetcherError ? cause.message : "").toMatch(/^HTTP 500/);
		});

		it("ends an attempt in flight, with no last failure to report", async () => {
			const client = HttpClient.make(() => Effect.never);
			const error = await Effect.runPromise(
				Effect.flip(
					Effect.provide(
						fetcher(TARGET, "GET", { retries: 5, timeout: 10_000, deadline: 40 }),
						Layer.succeed(HttpClient.HttpClient, client),
					),
				),
			);
			expect(error.message).toBe("Request exceeded deadline");
			expect(error instanceof FetcherError ? error.status : "not a FetcherError").toBeUndefined();
			expect(error.attempt).toBe(1);
			expect(error.cause).toBeUndefined();
		});

		it("is not retried even when retryOn accepts everything", async () => {
			let attempts = 0;
			const client = HttpClient.make((req) => {
				attempts++;
				return status(500)(req);
			});
			const error = await Effect.runPromise(
				Effect.flip(
					Effect.provide(
						fetcher(TARGET, "GET", {
							retries: 5,
							retryDelay: 10_000,
							deadline: 2_000,
							retryOn: () => true,
						}),
						Layer.succeed(HttpClient.HttpClient, client),
					),
				),
			);
			expect(attempts).toBe(1);
			expect(error.message).toBe("Request exceeded deadline");
		});
	});
});
