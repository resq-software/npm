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

// An endpoint's observability: a path parameter marked `redact: true` is
// masked wherever the call reports a URL (the response, errors, a status
// failure's headers, pre-flight refusals, spans), never on the wire, and the
// package span records the template as `http.route`.

import { Effect, Exit, Layer, Schema, Tracer } from "effect";
import {
	HttpClient,
	type HttpClientError,
	type HttpClientRequest,
	HttpClientResponse,
} from "effect/http";
import { describe, expect, it } from "vitest";
import { call, endpoint, json } from "../src/endpoint/index.js";
import { FetcherError, type FetcherFailure, FetcherStatusError } from "../src/index.js";

//#region Helpers

const BASE = "https://api.test";
const EMAIL = "alice@corp.test";
const SENT = "alice%40corp.test";

const User = Schema.Struct({ name: Schema.String });

const getUser = endpoint({
	method: "GET",
	path: "/users/:email",
	params: { email: { schema: Schema.String, redact: true } },
	responses: { 200: json(User) },
});

type Reply = (request: HttpClientRequest.HttpClientRequest, index: number) => Response;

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

/** A tracer that makes native spans and keeps every one it made. */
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

const named = (value: unknown, status = 200, headers: Record<string, string> = {}): Response =>
	new Response(JSON.stringify(value), {
		status,
		headers: { "content-type": "application/json", ...headers },
	});

const run = <A>(
	effect: Effect.Effect<A, FetcherFailure, HttpClient.HttpClient>,
	layer: Layer.Layer<HttpClient.HttpClient>,
): Promise<Exit.Exit<A, FetcherFailure>> =>
	Effect.runPromise(Effect.exit(Effect.provide(effect, layer)));

const failureOf = (exit: Exit.Exit<unknown, FetcherFailure>): FetcherFailure => {
	if (Exit.isSuccess(exit)) throw new Error("expected the call to fail");
	const failure = exit.cause.reasons.find((reason) => reason._tag === "Fail");
	if (failure === undefined || failure._tag !== "Fail") throw new Error("expected a typed failure");
	return failure.error;
};

const successOf = <A>(exit: Exit.Exit<A, FetcherFailure>): A => {
	if (Exit.isFailure(exit)) throw new Error(`expected success, got ${String(exit.cause)}`);
	return exit.value;
};

/** Whether any attribute of `span` holds `text`. */
const holds = (span: Tracer.Span, text: string): boolean =>
	[...span.attributes.values()].some((value) => String(value).includes(text));

const leaks = (value: unknown): boolean => {
	const text = JSON.stringify(value);
	return text.includes(EMAIL) || text.includes(SENT);
};

/** A body that breaks off before its first byte. */
const brokenBody = (): ReadableStream<Uint8Array> =>
	new ReadableStream<Uint8Array>({
		start: (controller) => controller.error(new Error("connection reset")),
	});

//#endregion

describe("call – a redacted path parameter", () => {
	it("is sent as it is, and masked in the response's url and finalUrl", async () => {
		const client = transport(() => named({ name: "Alice" }));
		const result = successOf(
			await run(call(getUser, { params: { email: EMAIL } }, { baseUrl: BASE }), client.layer),
		);
		expect(client.requests[0]?.url).toBe(`${BASE}/users/${SENT}`);
		expect(result.url).toBe(`${BASE}/users/REDACTED`);
		expect(result.finalUrl).toBe(`${BASE}/users/REDACTED`);
	});

	it("is masked in a failure, its message and its safe JSON", async () => {
		const client = transport(() => named({ error: "down" }, 500));
		const error = failureOf(
			await run(call(getUser, { params: { email: EMAIL } }, { baseUrl: BASE }), client.layer),
		);
		expect(error.url).toBe(`${BASE}/users/REDACTED`);
		expect(leaks(error.toSafeJSON())).toBe(false);
		expect(error.message.includes(EMAIL) || error.message.includes(SENT)).toBe(false);
	});

	it("is masked in a status failure's Location header", async () => {
		const client = transport(() =>
			named({ error: "moved" }, 409, { location: `${BASE}/users/${SENT}/v2` }),
		);
		const error = failureOf(
			await run(call(getUser, { params: { email: EMAIL } }, { baseUrl: BASE }), client.layer),
		);
		expect(error).toMatchObject({
			kind: "status",
			headers: { location: `${BASE}/users/REDACTED/v2` },
		});
	});

	it("is masked in a followed redirect's finalUrl", async () => {
		const client = transport((_request, index) =>
			index === 1
				? new Response(null, { status: 302, headers: { location: `/users/${SENT}/profile` } })
				: named({ name: "Alice" }),
		);
		const result = successOf(
			await run(call(getUser, { params: { email: EMAIL } }, { baseUrl: BASE }), client.layer),
		);
		expect(result.redirected).toBe(true);
		expect(result.finalUrl).toBe(`${BASE}/users/REDACTED/profile`);
	});

	it("is masked in the Location of a redirect the call does not follow", async () => {
		const client = transport(
			() => new Response(null, { status: 302, headers: { location: `/users/${SENT}/profile` } }),
		);
		const error = failureOf(
			await run(
				call(getUser, { params: { email: EMAIL } }, { baseUrl: BASE, maxRedirects: 0 }),
				client.layer,
			),
		);
		expect(error).toMatchObject({ kind: "rejected", reason: "redirect-limit" });
		expect(error).toMatchObject({ location: `${BASE}/users/REDACTED/profile` });
		expect(leaks(error.toSafeJSON())).toBe(false);
	});

	it("is masked in a pre-flight refusal", async () => {
		const client = transport(() => named({ name: "Alice" }));
		const errors: unknown[] = [];
		const error = failureOf(
			await run(
				call(
					getUser,
					{ params: { email: EMAIL } },
					{
						baseUrl: BASE,
						timeout: -1,
						onError: (failure) => {
							errors.push(failure);
						},
					},
				),
				client.layer,
			),
		);
		expect(error).toMatchObject({ kind: "rejected", reason: "invalid-option" });
		expect(leaks(error.toSafeJSON())).toBe(false);
		expect(leaks((errors[0] as FetcherFailure).toSafeJSON())).toBe(false);
		expect(client.requests).toHaveLength(0);
	});

	it.each([
		["a path segment, partly encoded", "/other/sec%20ret@x"],
		["a relative Location", "sec%20ret%40x/edit"],
		["a login redirect's next", "/login?next=%2Fusers%2Fsec%20ret%40x"],
		["a double-encoded next", "/login?next=%252Fusers%252Fsec%2520ret%2540x"],
		["a query value with + for the space", "/search?q=sec+ret@x"],
		["a segment with an extension", "/users/sec%20ret@x.json"],
		["another letter case", "/users/SEC%20RET%40X"],
		["every byte encoded, in capitals", "/users/%53%45%43%20%52%45%54%40%58"],
		["every byte encoded, in lower case", "/users/%73%65%63%20%72%65%74%40%78"],
		["one capital encoded among raw letters", "/users/%53ec%20ret@x"],
		[
			"every byte double-encoded, in capitals",
			"/users/%2553%2545%2543%2520%2552%2545%2554%2540%2558",
		],
	])("is masked in a header's URL: %s", async (_name, location) => {
		const secret = endpoint({
			method: "GET",
			path: "/users/:name",
			params: { name: { schema: Schema.String, redact: true } },
			responses: { 200: json(User) },
		});
		const client = transport(() =>
			named({ error: "moved" }, 500, { location, link: `<${location}>; rel="alternate"` }),
		);
		const error = failureOf(
			await run(call(secret, { params: { name: "sec ret@x" } }, { baseUrl: BASE }), client.layer),
		);
		const headers = (error as { headers?: Record<string, string> }).headers ?? {};
		for (const value of [headers.location, headers.link]) {
			expect(value).toContain("REDACTED");
			let decoded = String(value).replaceAll("+", " ");
			for (let round = 0; round < 3; round += 1) decoded = decodeURIComponent(decoded);
			expect(decoded.toLowerCase()).not.toContain("sec ret@x");
		}
	});

	it("is masked in a followed redirect's finalUrl that encodes it in capitals", async () => {
		const secret = endpoint({
			method: "GET",
			path: "/users/:name",
			params: { name: { schema: Schema.String, redact: true } },
			responses: { 200: json(User) },
		});
		const client = transport((_request, index) =>
			index === 1
				? new Response(null, {
						status: 302,
						headers: { location: "/users/%53%45%43%20%52%45%54%40%58/profile" },
					})
				: named({ name: "x" }),
		);
		const result = successOf(
			await run(call(secret, { params: { name: "sec ret@x" } }, { baseUrl: BASE }), client.layer),
		);
		expect(result.finalUrl).toBe(`${BASE}/users/REDACTED/profile`);
	});

	it("is masked in the Location and Link of failures a custom client raised, nested ones too", async () => {
		const raisedUrl = `${BASE}/users/${SENT}`;
		const raised = new FetcherStatusError("HTTP 409", raisedUrl, 409, undefined, 1, {
			headers: {
				location: `${raisedUrl}/v2`,
				link: `<${raisedUrl}/v3>; rel="next"`,
				etag: '"v1"',
			},
		});
		const wrapper = new FetcherError("Request exceeded deadline", raisedUrl, 409, undefined, 1, {
			kind: "deadline",
			deadlineMs: 500,
			cause: raised,
			lastFailure: raised,
		});
		for (const thrown of [raised, wrapper]) {
			const layer = Layer.succeed(
				HttpClient.HttpClient,
				HttpClient.make(() => Effect.fail(thrown as unknown as HttpClientError.HttpClientError)),
			);
			const error = failureOf(
				await run(call(getUser, { params: { email: EMAIL } }, { baseUrl: BASE }), layer),
			);
			const copy = thrown === raised ? error : error.lastFailure;
			expect(copy).toMatchObject({
				kind: "status",
				headers: {
					location: `${BASE}/users/REDACTED/v2`,
					link: `<${BASE}/users/REDACTED/v3>; rel="next"`,
					etag: '"v1"',
				},
			});
			expect(Object.isFrozen((copy as { headers?: object }).headers)).toBe(true);
			expect(JSON.stringify((copy as { headers?: object }).headers)).not.toContain(SENT);
		}
		// The client's own errors are not touched.
		expect(raised.headers?.location).toBe(`${raisedUrl}/v2`);
	});

	it.each([
		{ status: 200, retries: 0 },
		{ status: 404, retries: 0 },
		{ status: 404, retries: 2 },
	])(
		"is masked in the message of a declared $status body that breaks off (retries: $retries)",
		async ({ status, retries }) => {
			const withMissing = endpoint({
				method: "GET",
				path: "/users/:email",
				params: { email: { schema: Schema.String, redact: true } },
				responses: { 200: json(User), 404: json(User) },
			});
			const client = transport(
				() =>
					new Response(brokenBody(), {
						status,
						headers: { "content-type": "application/json" },
					}),
			);
			const error = failureOf(
				await run(
					call(
						withMissing,
						{ params: { email: EMAIL } },
						{ baseUrl: BASE, retries, retryDelay: 0 },
					),
					client.layer,
				),
			);
			expect(client.requests).toHaveLength(1);
			expect(error).toMatchObject({ kind: "transport", reason: "body-read", status });
			expect(error.message).toContain("Failed to parse response");
			expect(error.message).toContain(`${BASE}/users/REDACTED`);
			expect(error.message.includes(EMAIL) || error.message.includes(SENT)).toBe(false);
			expect(leaks(error)).toBe(false);
		},
	);

	it("is masked in a parse failure's content type and message", async () => {
		const client = transport(
			() =>
				new Response("<html>", {
					status: 200,
					headers: { "content-type": `text/html; origin=${BASE}/users/${SENT}` },
				}),
		);
		const error = failureOf(
			await run(call(getUser, { params: { email: EMAIL } }, { baseUrl: BASE }), client.layer),
		);
		expect(error).toMatchObject({ kind: "parse", status: 200 });
		expect(error.message).toContain("REDACTED");
		expect(error.message.includes(EMAIL) || error.message.includes(SENT)).toBe(false);
		expect(String((error as { contentType?: string }).contentType)).toContain("REDACTED");
		expect(leaks(error)).toBe(false);
	});

	it("masks only a whole token, so a segment that holds the value inside other text stays", async () => {
		const byId = endpoint({
			method: "GET",
			path: "/v1/users/:id",
			params: { id: { schema: Schema.String, redact: true } },
			responses: { 200: json(User) },
		});
		const client = transport(() => named({ name: "x" }));
		const result = successOf(
			await run(call(byId, { params: { id: "1" } }, { baseUrl: BASE }), client.layer),
		);
		expect(result.url).toBe(`${BASE}/v1/users/REDACTED`);
		const hex = endpoint({
			method: "GET",
			path: "/u/:name",
			params: { name: { schema: Schema.String, redact: true } },
			responses: { 200: json(User) },
		});
		const lower = transport(
			() => new Response(null, { status: 302, headers: { location: "/u/%c3%bcser/home" } }),
		);
		const error = failureOf(
			await run(
				call(hex, { params: { name: "üser" } }, { baseUrl: BASE, maxRedirects: 0 }),
				lower.layer,
			),
		);
		expect(error).toMatchObject({ location: `${BASE}/u/REDACTED/home` });
	});

	it("keeps out of every span, Effect's own client span skipped", async () => {
		const tracer = recordingTracer();
		const client = transport(() => named({ name: "Alice" }));
		successOf(
			await run(
				call(getUser, { params: { email: EMAIL } }, { baseUrl: BASE }).pipe(
					Effect.provide(tracer.layer),
				),
				client.layer,
			),
		);
		expect(tracer.spans.some((span) => holds(span, EMAIL) || holds(span, SENT))).toBe(false);
		const withUrl = tracer.spans.filter((span) => span.attributes.has("url.full"));
		expect(withUrl).toHaveLength(1);
		expect(withUrl[0]?.attributes.get("url.full")).toBe(`${BASE}/users/REDACTED`);
		expect(withUrl[0]?.attributes.get("http.route")).toBe("/users/:email");
	});
});

describe("call – spans without redaction", () => {
	it("records the template as http.route, and keeps Effect's own client span", async () => {
		const getItem = endpoint({
			method: "GET",
			path: "/items/:id",
			params: { id: Schema.String },
			responses: { 200: json(User) },
		});
		const tracer = recordingTracer();
		const client = transport(() => named({ name: "x" }));
		successOf(
			await run(
				call(getItem, { params: { id: "42" } }, { baseUrl: BASE }).pipe(
					Effect.provide(tracer.layer),
				),
				client.layer,
			),
		);
		const withUrl = tracer.spans.filter((span) => span.attributes.has("url.full"));
		expect(withUrl).toHaveLength(2);
		const routed = withUrl.filter((span) => span.attributes.get("http.route") === "/items/:id");
		expect(routed).toHaveLength(1);
		expect(routed[0]?.attributes.get("url.full")).toBe(`${BASE}/items/42`);
	});
});
