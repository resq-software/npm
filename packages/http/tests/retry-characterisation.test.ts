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
// error (kind, reason, status, message) the call ends with. The table was first
// written against the 3.2.1 code and now pins 4.0's rule: only the statuses in
// `DEFAULT_RETRY_STATUSES` and failures that can recover are retried, a failure
// of the client itself is a final `rejected`, and no message quotes a body.

import { Effect, Layer, Schema } from "effect";
import { HttpClient, HttpClientError, HttpClientRequest, HttpClientResponse } from "effect/http";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	FetcherError,
	type FetcherErrorKind,
	type FetcherErrorReason,
	type FetcherOptions,
	FetcherValidationError,
	fetcher,
	type RequestBody,
	type RetryContext,
} from "../src/index.js";
import { decideRetry, type RetryPolicy } from "../src/retry.js";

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

/** Headers arrive with a `2xx`, then reading the body fails. */
const failingBody: Handler = (req) =>
	respond(
		req,
		new ReadableStream<Uint8Array>({
			start: (controller) => controller.error(new Error("connection reset")),
		}),
		{ status: 200 },
	);

/** A client failure that is an `HttpClientError`, but not a transport failure. */
const invalidUrlFailure: Handler = (request) =>
	Effect.fail(
		new HttpClientError.HttpClientError({
			reason: new HttpClientError.InvalidUrlError({ request, description: "bad url" }),
		}),
	);

/** A custom client that fails with a `FetcherError` of its own. */
const raising =
	(error: FetcherError): Handler =>
	() =>
		Effect.fail(error) as unknown as Effect.Effect<
			HttpClientResponse.HttpClientResponse,
			HttpClientError.HttpClientError
		>;

/** A client whose request preprocessing sends the request somewhere else. */
const rewritingTo =
	(url: string) =>
	(client: HttpClient.HttpClient): HttpClient.HttpClient =>
		HttpClient.mapRequest(client, (request) => HttpClientRequest.setUrl(request, url));

/** Blocking an unrelated host turns on the fetcher's own redirect following. */
const FOLLOW = { blockedHosts: ["evil.test"] } as const;

/** Enough of `location` for the fetcher to see a page. */
const PAGE_LOCATION = {
	href: "https://app.test/page",
	origin: "https://app.test",
	protocol: "https:",
	host: "app.test",
	hostname: "app.test",
	pathname: "/page",
};

type RetryMode = "default" | "retryAll" | "retryNone";

const MODES: ReadonlyArray<RetryMode> = ["default", "retryAll", "retryNone"];

interface Scenario {
	readonly name: string;
	/** The URL passed to the fetcher; `TARGET` when absent. */
	readonly input?: string;
	readonly handler: Handler;
	/** Wraps the test client, as a caller's own client preprocessing does. */
	readonly mapClient?: (client: HttpClient.HttpClient) => HttpClient.HttpClient;
	/** Runs the call as if on a web page (`location` is defined). */
	readonly page?: boolean;
	readonly options?: FetcherOptions<unknown>;
	readonly method?: "GET" | "POST";
	readonly body?: RequestBody;
	/** Requests to the original URL, per mode (redirect hops are not counted). */
	readonly attempts: Readonly<Record<RetryMode, number>>;
	readonly error: {
		readonly name: Exclude<FetcherErrorTag, "FetcherError">;
		readonly kind: FetcherErrorKind | "validation";
		readonly reason?: FetcherErrorReason;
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
		error: {
			name: "FetcherStatusError",
			kind: "status",
			status: 500,
			message: /^HTTP 500$/,
		},
		retryableByDefault: true,
	},
	{
		name: "503",
		handler: status(503),
		attempts: RETRIED,
		error: { name: "FetcherStatusError", kind: "status", status: 503, message: /^HTTP 503/ },
		retryableByDefault: true,
	},
	{
		name: "429",
		handler: status(429),
		attempts: RETRIED,
		error: {
			name: "FetcherStatusError",
			kind: "status",
			status: 429,
			message: /^HTTP 429$/,
		},
		retryableByDefault: true,
	},
	{
		name: "404",
		handler: status(404),
		attempts: NOT_RETRIED,
		error: { name: "FetcherStatusError", kind: "status", status: 404, message: /^HTTP 404/ },
		retryableByDefault: false,
	},
	{
		name: "400",
		handler: status(400),
		attempts: NOT_RETRIED,
		error: { name: "FetcherStatusError", kind: "status", status: 400, message: /^HTTP 400/ },
		retryableByDefault: false,
	},
	{
		name: "408",
		handler: status(408),
		attempts: RETRIED,
		error: { name: "FetcherStatusError", kind: "status", status: 408, message: /^HTTP 408$/ },
		retryableByDefault: true,
	},
	{
		name: "501, a 5xx left out of DEFAULT_RETRY_STATUSES",
		handler: status(501),
		attempts: NOT_RETRIED,
		error: { name: "FetcherStatusError", kind: "status", status: 501, message: /^HTTP 501$/ },
		retryableByDefault: false,
	},
	{
		name: "304",
		handler: status(304),
		attempts: NOT_RETRIED,
		error: { name: "FetcherStatusError", kind: "status", status: 304, message: /^HTTP 304/ },
		retryableByDefault: false,
	},
	{
		name: "a Retry-After beyond maxRetryAfter",
		handler: status(503, { "retry-after": "120" }),
		options: { maxRetryAfter: 1_000 },
		attempts: FINAL,
		error: { name: "FetcherStatusError", kind: "status", status: 503, message: /^HTTP 503/ },
		retryableByDefault: true,
	},
	{
		name: "a 2xx body that is not JSON",
		handler: (req) =>
			respond(req, "<html>", { status: 200, headers: { "content-type": "text/html" } }),
		attempts: NOT_RETRIED,
		error: {
			name: "FetcherParseError",
			kind: "parse",
			status: 200,
			message: /^Response is not valid JSON \(status 200, content-type text\/html\)$/,
		},
		retryableByDefault: false,
	},
	{
		name: "a transport failure",
		handler: transportFailure,
		attempts: RETRIED,
		error: {
			name: "FetcherTransportError",
			kind: "transport",
			reason: "network",
			status: undefined,
			message: /Connection refused/,
		},
		retryableByDefault: true,
	},
	{
		name: "a client failure that is not an HttpClientError",
		handler: foreignFailure,
		attempts: FINAL,
		error: {
			name: "FetcherRejectedError",
			kind: "rejected",
			reason: "client-error",
			status: undefined,
			message: /^limiter said no$/,
		},
		retryableByDefault: "never asked",
	},
	{
		name: "a header timeout",
		handler: () => Effect.never,
		options: { timeout: 30 },
		attempts: RETRIED,
		error: {
			name: "FetcherTimeoutError",
			kind: "timeout",
			status: undefined,
			message: /^Request timed out$/,
		},
		retryableByDefault: true,
	},
	{
		name: "a stalled 2xx body",
		handler: stalledBody(200),
		options: { timeout: 30 },
		attempts: RETRIED,
		error: {
			name: "FetcherTimeoutError",
			kind: "timeout",
			status: undefined,
			message: /^Request timed out$/,
		},
		retryableByDefault: true,
	},
	{
		name: "a stalled 503 body",
		handler: stalledBody(503),
		options: { timeout: 30 },
		attempts: RETRIED,
		error: {
			name: "FetcherTimeoutError",
			kind: "timeout",
			status: 503,
			message: /^Request timed out$/,
		},
		retryableByDefault: true,
	},
	{
		name: "a stalled 404 body",
		handler: stalledBody(404),
		options: { timeout: 30 },
		attempts: NOT_RETRIED,
		error: {
			name: "FetcherTimeoutError",
			kind: "timeout",
			status: 404,
			message: /^Request timed out$/,
		},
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
			kind: "validation",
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
			name: "FetcherRejectedError",
			kind: "rejected",
			reason: "redirect-refused",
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
			name: "FetcherRejectedError",
			kind: "rejected",
			reason: "redirect-refused",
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
			name: "FetcherRejectedError",
			kind: "rejected",
			reason: "redirect-limit",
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
			name: "FetcherRejectedError",
			kind: "rejected",
			reason: "redirect-invalid-location",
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
		error: {
			name: "FetcherRejectedError",
			kind: "rejected",
			reason: "host-blocked",
			status: undefined,
			message: /^Host 'api\.test' is blocked$/,
		},
		retryableByDefault: "never asked",
	},
	{
		name: "a host outside allowedHosts (pre-flight)",
		handler: status(200),
		options: { allowedHosts: ["other.test"] },
		attempts: NEVER_SENT,
		error: {
			name: "FetcherRejectedError",
			kind: "rejected",
			reason: "host-not-allowed",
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
		error: {
			name: "FetcherRejectedError",
			kind: "rejected",
			reason: "invalid-option",
			status: undefined,
			message: /^Invalid option "timeout"/,
		},
		retryableByDefault: "never asked",
	},
	{
		name: "a body that cannot be serialised",
		handler: status(200),
		method: "POST",
		body: cyclic as RequestBody,
		attempts: NEVER_SENT,
		error: {
			name: "FetcherRejectedError",
			kind: "rejected",
			reason: "body-encoding",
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
			name: "FetcherRejectedError",
			kind: "rejected",
			reason: "body-type-mismatch",
			status: undefined,
			message: /^bodyType 'form' requires a FormData body$/,
		},
		retryableByDefault: "never asked",
	},
	{
		name: "an invalid URL (pre-flight)",
		input: "http://",
		handler: status(200),
		attempts: NEVER_SENT,
		error: {
			name: "FetcherRejectedError",
			kind: "rejected",
			reason: "invalid-url",
			status: undefined,
			message: /^Invalid URL: http:\/\/$/,
		},
		retryableByDefault: "never asked",
	},
	{
		name: "an invalid baseUrl (pre-flight)",
		input: "/resource",
		handler: status(200),
		options: { baseUrl: "not a url" },
		attempts: NEVER_SENT,
		error: {
			name: "FetcherRejectedError",
			kind: "rejected",
			reason: "invalid-base-url",
			status: undefined,
			message: /^Invalid baseUrl: /,
		},
		retryableByDefault: "never asked",
	},
	{
		name: "a baseUrl function that throws (pre-flight)",
		input: "/resource",
		handler: status(200),
		options: {
			baseUrl: () => {
				throw new Error("no configuration");
			},
		},
		attempts: NEVER_SENT,
		error: {
			name: "FetcherRejectedError",
			kind: "rejected",
			reason: "invalid-base-url",
			status: undefined,
			message: /^Failed to resolve the base URL$/,
		},
		retryableByDefault: "never asked",
	},
	{
		name: "a non-http(s) scheme on a page with host lists (pre-flight)",
		input: "file:///etc/passwd",
		page: true,
		handler: status(200),
		options: FOLLOW,
		attempts: NEVER_SENT,
		error: {
			name: "FetcherRejectedError",
			kind: "rejected",
			reason: "scheme-not-allowed",
			status: undefined,
			message: /^URL scheme 'file:' is not allowed$/,
		},
		retryableByDefault: "never asked",
	},
	{
		name: "a client that rewrites the URL to another scheme (first send)",
		handler: status(200),
		mapClient: rewritingTo("ftp://api.test/resource"),
		options: FOLLOW,
		attempts: NEVER_SENT,
		error: {
			name: "FetcherRejectedError",
			kind: "rejected",
			reason: "scheme-not-allowed",
			status: undefined,
			message: /^URL scheme 'ftp:' is not allowed$/,
		},
		retryableByDefault: "never asked",
	},
	{
		name: "a client that rewrites the URL to a blocked host (first send)",
		handler: status(200),
		mapClient: rewritingTo("https://evil.test/resource"),
		options: FOLLOW,
		attempts: NEVER_SENT,
		error: {
			name: "FetcherRejectedError",
			kind: "rejected",
			reason: "host-blocked",
			status: undefined,
			message: /^Host 'evil\.test' is blocked$/,
		},
		retryableByDefault: "never asked",
	},
	{
		name: "a redirect the runtime hides (status 0)",
		handler: (req) => Effect.succeed(HttpClientResponse.fromWeb(req, Response.error())),
		options: FOLLOW,
		attempts: FINAL,
		error: {
			name: "FetcherRejectedError",
			kind: "rejected",
			reason: "redirect-unfollowable",
			status: undefined,
			message: /^Redirect not followed: the runtime hides where it leads/,
		},
		retryableByDefault: "never asked",
	},
	{
		name: "a redirect with origin-scoped headers on a page",
		page: true,
		handler: redirectTo(`${ORIGIN}/next`),
		options: { originHeaders: { [ORIGIN]: { authorization: "Bearer token" } } },
		attempts: FINAL,
		error: {
			name: "FetcherRejectedError",
			kind: "rejected",
			reason: "redirect-unfollowable",
			status: 302,
			message: /^Redirect not followed: origin-scoped headers are set/,
		},
		retryableByDefault: "never asked",
	},
	{
		name: "a 2xx body that fails while being read",
		handler: failingBody,
		attempts: RETRIED,
		error: {
			name: "FetcherTransportError",
			kind: "transport",
			reason: "body-read",
			status: 200,
			message: /^Failed to parse response: /,
		},
		retryableByDefault: true,
	},
	{
		name: "an HttpClientError other than a transport failure",
		handler: invalidUrlFailure,
		attempts: FINAL,
		error: {
			name: "FetcherRejectedError",
			kind: "rejected",
			reason: "client-error",
			status: undefined,
			message: /^InvalidUrl: bad url/,
		},
		retryableByDefault: "never asked",
	},
];

/** The scenario called `scenarioName`, as a base for variations. */
const only = (scenarioName: string): Scenario => {
	const scenario = SCENARIOS.find(({ name }) => name === scenarioName);
	if (scenario === undefined) throw new Error(`no scenario named ${scenarioName}`);
	return scenario;
};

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
	const base = HttpClient.make((req) => {
		requests++;
		if (req.url === TARGET) attempts++;
		return scenario.handler(req);
	});
	const client = scenario.mapClient === undefined ? base : scenario.mapClient(base);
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
	const input = scenario.input ?? TARGET;
	const call =
		scenario.method === "POST"
			? fetcher(input, "POST", options, undefined, scenario.body)
			: fetcher(input, "GET", options);
	if (scenario.page) vi.stubGlobal("location", PAGE_LOCATION);
	try {
		const error = await Effect.runPromise(
			Effect.flip(Effect.provide(call, Layer.succeed(HttpClient.HttpClient, client))),
		);
		return { error, attempts, requests, contexts };
	} finally {
		vi.unstubAllGlobals();
	}
};

//#endregion

describe("retry decision characterisation", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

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
			expect(error).toBeInstanceOf(FetcherError);
			expect(error.constructor.name).toBe(expected.name);
			expect(error.name).toBe(expected.name);
			expect(error._tag).toBe(expected.name);
			expect(error.kind).toBe(expected.kind);
			expect(error instanceof FetcherError ? error.reason : undefined).toBe(expected.reason);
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
						fetcher(TARGET, "GET", {
							retries: 5,
							retryDelay: 10_000,
							retryJitter: "none",
							deadline: 2_000,
						}),
						Layer.succeed(HttpClient.HttpClient, client),
					),
				),
			);
			expect(attempts).toBe(1);
			expect(error).toBeInstanceOf(FetcherError);
			expect(error.message).toBe("Request exceeded deadline");
			expect(error.kind).toBe("deadline");
			expect(error instanceof FetcherError ? error.deadlineMs : undefined).toBe(2_000);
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
			expect(error.kind).toBe("deadline");
			expect(error instanceof FetcherError ? error.deadlineMs : undefined).toBe(40);
			expect(error instanceof FetcherError ? error.timeoutMs : "not a FetcherError").toBe(
				undefined,
			);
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
							retryJitter: "none",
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

	describe("the fields each kind carries", () => {
		it("a timeout reports the timeout that elapsed", async () => {
			const { error } = await run(only("a header timeout"), "retryNone");
			expect(error instanceof FetcherError ? error.timeoutMs : undefined).toBe(30);
		});

		it("a parse failure reports the content type", async () => {
			const { error } = await run(only("a 2xx body that is not JSON"), "retryNone");
			expect(error instanceof FetcherError ? error.contentType : undefined).toBe("text/html");
		});

		it("a parse failure without a content type leaves it out", async () => {
			const scenario: Scenario = {
				...only("a 2xx body that is not JSON"),
				handler: (req) => respond(req, new Blob(["<html>"]), { status: 200 }),
			};
			const { error } = await run(scenario, "retryNone");
			expect(error.kind).toBe("parse");
			expect(error instanceof FetcherError ? error.contentType : "not a FetcherError").toBe(
				undefined,
			);
			expect(error.message).toBe("Response is not valid JSON (status 200)");
		});

		it("a timeout of a stalled body reports the timeout that elapsed", async () => {
			const { error } = await run(only("a stalled 2xx body"), "retryNone");
			expect(error.kind).toBe("timeout");
			expect(error instanceof FetcherError ? error.timeoutMs : undefined).toBe(30);
		});

		it("a parse failure caps a long content type", async () => {
			const contentType = `text/${"a".repeat(500)}`;
			const scenario: Scenario = {
				...only("a 2xx body that is not JSON"),
				handler: (req) =>
					respond(req, "<html>", { status: 200, headers: { "content-type": contentType } }),
			};
			const { error } = await run(scenario, "retryNone");
			expect(error instanceof FetcherError ? error.contentType : undefined).toBe(
				`${contentType.slice(0, 200)}...`,
			);
		});

		it("a parse failure cleans control characters out of the content type", async () => {
			const scenario: Scenario = {
				...only("a 2xx body that is not JSON"),
				handler: (req) =>
					respond(req, "<html>", {
						status: 200,
						headers: { "content-type": "text/html;\tcharset=utf-8" },
					}),
			};
			const { error } = await run(scenario, "retryNone");
			expect(error instanceof FetcherError ? error.contentType : undefined).toBe(
				"text/html; charset=utf-8",
			);
			expect(error.message).toBe(
				"Response is not valid JSON (status 200, content-type text/html; charset=utf-8)",
			);
		});

		it("a parse failure with a blank content type leaves it out", async () => {
			const scenario: Scenario = {
				...only("a 2xx body that is not JSON"),
				handler: (req) => respond(req, "<html>", { status: 200, headers: { "content-type": "" } }),
			};
			const { error } = await run(scenario, "retryNone");
			expect(error.kind).toBe("parse");
			expect(error instanceof FetcherError ? error.contentType : "not a FetcherError").toBe(
				undefined,
			);
			expect(error.message).toBe("Response is not valid JSON (status 200)");
		});

		it.each([200, 201, 500])(
			"a parse failure with a content type of %i non-breaking spaces leaves it out",
			async (length) => {
				// Blank once cleaned, at any length: the cap's "..." must not count.
				const scenario: Scenario = {
					...only("a 2xx body that is not JSON"),
					handler: (req) =>
						respond(req, "<html>", {
							status: 200,
							headers: { "content-type": "\u00a0".repeat(length) },
						}),
				};
				const { error } = await run(scenario, "retryNone");
				expect(error.kind).toBe("parse");
				expect(error instanceof FetcherError ? error.contentType : "not a FetcherError").toBe(
					undefined,
				);
			},
		);

		it("a deadline that ends a stalled body reports the deadline, not the timeout", async () => {
			const scenario: Scenario = {
				...only("a stalled 2xx body"),
				options: { timeout: 1_000, deadline: 30 },
			};
			const { error } = await run(scenario, "retryNone");
			expect(error.kind).toBe("deadline");
			expect(error instanceof FetcherError ? error.deadlineMs : undefined).toBe(30);
			expect(error instanceof FetcherError ? error.timeoutMs : "not a FetcherError").toBe(
				undefined,
			);
		});

		it("an infinite deadline leaves the timeout in charge", async () => {
			const scenario: Scenario = {
				...only("a stalled 2xx body"),
				options: { timeout: 20, deadline: Number.POSITIVE_INFINITY },
			};
			const { error, attempts } = await run(scenario, "default");
			expect(attempts).toBe(3);
			expect(error.kind).toBe("timeout");
			expect(error instanceof FetcherError ? error.timeoutMs : undefined).toBe(20);
			expect(error instanceof FetcherError ? error.deadlineMs : "not a FetcherError").toBe(
				undefined,
			);
		});

		it("the other kinds carry none of the kind-specific fields", async () => {
			const { error } = await run(only("500"), "retryNone");
			expect(error).toBeInstanceOf(FetcherError);
			if (!(error instanceof FetcherError)) return;
			expect(error.reason).toBeUndefined();
			expect(error.timeoutMs).toBeUndefined();
			expect(error.deadlineMs).toBeUndefined();
			expect(error.contentType).toBeUndefined();
		});
	});

	describe("errors constructed by callers", () => {
		it("default to status when given a status and to transport otherwise", () => {
			expect(new FetcherError("boom", "https://api.test/", 503).kind).toBe("status");
			expect(new FetcherError("boom", "https://api.test/").kind).toBe("transport");
			expect(new FetcherError("boom", "https://api.test/").reason).toBeUndefined();
		});

		it("keep the kind and reason they are given", () => {
			const error = new FetcherError("no", "https://api.test/", undefined, undefined, 1, {
				kind: "rejected",
				reason: "host-blocked",
			});
			expect(error.kind).toBe("rejected");
			expect(error.reason).toBe("host-blocked");
		});

		it("a validation error is always of kind validation", () => {
			expect(new FetcherValidationError("bad", "https://api.test/", "", null).kind).toBe(
				"validation",
			);
		});
	});

	// The rule by kind and status: a `rejected`, `deadline`, `too-large` or
	// `aborted` failure is final (`retryOn` is not asked); a schema or parse
	// failure is not retried; a status failure or a timeout is retried when its
	// status is in DEFAULT_RETRY_STATUSES (or a timeout has none); a transport
	// failure is retried with no status, a listed one or a 2xx. The scenarios
	// above pin, end to end, that every refused or unfollowed redirect is
	// `rejected`; this grid pins every kind against every status.
	describe("the built-in rule, case by case", () => {
		/**
		 * 4.0's rule, written out independently of `decideRetry`: what `retryOn`
		 * is told for a failure of a `GET`, or "final" when it is never asked.
		 */
		const expectedRule = (error: FetcherError | FetcherValidationError): boolean | "final" => {
			if (error instanceof FetcherValidationError) return false;
			const { status } = error;
			const listed = status === undefined || [408, 429, 500, 502, 503, 504].includes(status);
			switch (error.kind) {
				case "parse":
					return false;
				case "rejected":
				case "deadline":
				case "too-large":
				case "aborted":
					return "final";
				case "status":
				case "timeout":
					return listed;
				case "transport":
					return listed || (status !== undefined && status >= 200 && status < 300);
			}
		};

		/** What decideRetry makes of `error`: what retryOn is told, or "final". */
		const currentRule = (error: FetcherError | FetcherValidationError): boolean | "final" => {
			let told: boolean | undefined;
			const policy: RetryPolicy = {
				retries: 1,
				retryDelay: 0,
				respectRetryAfter: true,
				maxRetryAfter: 60_000,
				retryOn: (context) => {
					told = context.retryableByDefault;
					return false;
				},
				method: "GET",
				retryJitter: "none",
				maxRetryDelay: Number.POSITIVE_INFINITY,
				keyedSend: undefined,
			};
			decideRetry(error, 0, policy, 0, undefined);
			return told ?? "final";
		};

		const STATUSES = [
			undefined,
			200,
			204,
			299,
			300,
			301,
			302,
			304,
			307,
			308,
			399,
			400,
			401,
			403,
			404,
			405,
			408,
			409,
			410,
			413,
			422,
			428,
			429,
			431,
			499,
			500,
			501,
			502,
			503,
			504,
			505,
			511,
			520,
			599,
		];
		const KINDS: ReadonlyArray<FetcherErrorKind> = [
			"status",
			"timeout",
			"transport",
			"parse",
			"rejected",
			"deadline",
			"too-large",
			"aborted",
		];
		const cases = KINDS.flatMap((kind) => STATUSES.map((status) => ({ kind, status })));

		it.each(cases)("$kind with status $status decides as 4.0's rule says", ({ kind, status }) => {
			const error = new FetcherError("x", "https://api.test/", status, undefined, 1, { kind });
			expect(currentRule(error)).toBe(expectedRule(error));
		});

		it("a schema failure is not retried", () => {
			const error = new FetcherValidationError("x", "https://api.test/", "", null, 1);
			expect(currentRule(error)).toBe(false);
		});

		it.each(["client-error", "circuit-open", "rate-limited"] as const)(
			"a transport failure of the client itself (%s), from an older nested call, is final",
			(reason) => {
				const error = new FetcherError("x", "https://api.test/", undefined, undefined, 1, {
					kind: "transport",
					reason,
				});
				expect(currentRule(error)).toBe("final");
			},
		);
	});

	describe("running a call", () => {
		const clientCounting = (handler: Handler) => {
			const counter = { requests: 0 };
			const client = HttpClient.make((req) => {
				counter.requests++;
				return handler(req);
			});
			return { counter, layer: Layer.succeed(HttpClient.HttpClient, client) };
		};

		it("starts afresh each time the same effect runs, and calls onError once per run", async () => {
			const { counter, layer } = clientCounting(status(500));
			const onError = vi.fn();
			const call = fetcher(TARGET, "GET", {
				retries: 2,
				retryDelay: 0,
				timeout: 1_000,
				deadline: 5_000,
				onError,
			}).pipe(Effect.flip, Effect.provide(layer));

			const first = await Effect.runPromise(call);
			const second = await Effect.runPromise(call);

			expect(counter.requests).toBe(6);
			expect(first.attempt).toBe(3);
			expect(second.attempt).toBe(3);
			expect(onError).toHaveBeenCalledTimes(2);
			expect(onError.mock.calls[0]?.[0]).toBe(first);
			expect(onError.mock.calls[1]?.[0]).toBe(second);
		});

		it("calls onError once, with the deadline error, when the deadline ends the call", async () => {
			const { counter, layer } = clientCounting(status(500));
			const onError = vi.fn();
			const error = await Effect.runPromise(
				fetcher(TARGET, "GET", {
					retries: 1,
					retryDelay: 10_000,
					retryJitter: "none",
					timeout: 1_000,
					deadline: 1_000,
					onError,
				}).pipe(Effect.flip, Effect.provide(layer)),
			);

			expect(counter.requests).toBe(1);
			expect(error.kind).toBe("deadline");
			expect(onError).toHaveBeenCalledTimes(1);
			expect(onError.mock.calls[0]?.[0]).toBe(error);
		});
	});

	describe("a FetcherError raised by a custom client", () => {
		it("passes through as a body-free copy, classified by its own kind", async () => {
			const inner = new FetcherError("inner deadline", "https://inner.test/", 503, undefined, 1, {
				kind: "deadline",
			});
			const { error, attempts, contexts } = await run(
				{ ...only("500"), handler: raising(inner) },
				"retryAll",
			);
			// A copy: the caller's error is never touched.
			expect(error).not.toBe(inner);
			expect(error).toBeInstanceOf(FetcherError);
			expect(error).toMatchObject({
				kind: "deadline",
				status: 503,
				url: "https://inner.test/",
				message: "inner deadline",
			});
			expect(attempts).toBe(1);
			expect(contexts).toEqual([]);
		});

		it("without a kind, is retried by its status, its message made body-free", async () => {
			const inner = new FetcherError("inner", "https://inner.test/", 503);
			const { error, attempts } = await run({ ...only("500"), handler: raising(inner) }, "default");
			expect(error).not.toBe(inner);
			expect(error).toMatchObject({ kind: "status", status: 503, message: "HTTP 503" });
			expect(inner.message).toBe("inner");
			expect(attempts).toBe(3);
		});
	});
});
