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

// `call()`: a declared status is the result, its body read in full and
// decoded by its own schema; everything else stays in the error channel, as
// for the verbs. Declaring a status does not change retries.

import { Duration, Effect, Exit, Fiber, Layer, Schema } from "effect";
import {
	HttpClient,
	type HttpClientError,
	type HttpClientRequest,
	HttpClientResponse,
} from "effect/http";
import { TestClock } from "effect/testing";
import { describe, expect, it } from "vitest";
import { call, empty, endpoint, json } from "../src/endpoint/index.js";
import {
	FetcherError,
	type FetcherFailure,
	FetcherValidationError,
	retryBudget,
	type SettledEvent,
} from "../src/index.js";

//#region Helpers

const BASE = "https://api.test";
const encoder = new TextEncoder();

const Item = Schema.Struct({ id: Schema.String, name: Schema.String });
const NotFound = Schema.Struct({ error: Schema.String });

const getItem = endpoint({
	method: "GET",
	path: "/items/:id",
	params: { id: Schema.String },
	responses: { 200: json(Item), 304: empty(), 404: json(NotFound), 503: json(NotFound) },
});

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

const jsonReply = (value: unknown, status = 200, headers: Record<string, string> = {}): Response =>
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

/**
 * A body of `count` chunks of `size` bytes, counting how many were pulled. No
 * chunk is pulled ahead of a read (`highWaterMark: 0`), so the count is what
 * the reader asked for.
 */
const counted = (count: number, size: number) => {
	let pulled = 0;
	const body = new ReadableStream<Uint8Array>(
		{
			pull(controller) {
				if (pulled >= count) {
					controller.close();
					return;
				}
				pulled += 1;
				controller.enqueue(encoder.encode("x".repeat(size)));
			},
		},
		{ highWaterMark: 0 },
	);
	return { body, pulled: () => pulled };
};

//#endregion

describe("call – a declared status is the result", () => {
	it("resolves with a declared 2xx, decoded by its schema, with the response metadata", async () => {
		const client = transport(() => jsonReply({ id: "42", name: "Widget" }));
		const settled: SettledEvent[] = [];
		const errors: unknown[] = [];
		const result = successOf(
			await run(
				call(
					getItem,
					{ params: { id: "42" } },
					{
						baseUrl: BASE,
						onError: (error) => {
							errors.push(error);
						},
						onSettled: (event) => {
							settled.push(event);
						},
					},
				),
				client.layer,
			),
		);
		expect(result.status).toBe(200);
		expect(result.data).toEqual({ id: "42", name: "Widget" });
		expect(result.url).toBe(`${BASE}/items/42`);
		expect(result.finalUrl).toBe(`${BASE}/items/42`);
		expect(result.attempts).toBe(1);
		expect(client.requests[0]?.method).toBe("GET");
		expect(client.requests[0]?.url).toBe(`${BASE}/items/42`);
		expect(errors).toEqual([]);
		expect(settled.map((event) => [event.outcome, event.status])).toEqual([["success", 200]]);
	});

	it("resolves with a declared 404, not as a failure: onError does not fire", async () => {
		const client = transport(() => jsonReply({ error: "no such item" }, 404));
		const settled: SettledEvent[] = [];
		const errors: unknown[] = [];
		const result = successOf(
			await run(
				call(
					getItem,
					{ params: { id: "7" } },
					{
						baseUrl: BASE,
						onError: (error) => {
							errors.push(error);
						},
						onSettled: (event) => {
							settled.push(event);
						},
					},
				),
				client.layer,
			),
		);
		expect(result.status).toBe(404);
		expect(result.data).toEqual({ error: "no such item" });
		expect(errors).toEqual([]);
		expect(settled.map((event) => [event.outcome, event.status])).toEqual([["success", 404]]);
	});

	it("resolves a status declared empty with data null", async () => {
		const client = transport(() => new Response(null, { status: 304, headers: { etag: '"v1"' } }));
		const result = successOf(
			await run(call(getItem, { params: { id: "1" } }, { baseUrl: BASE }), client.layer),
		);
		expect(result.status).toBe(304);
		expect(result.data).toBeNull();
	});

	it("resolves a 304 whose Content-Length describes the representation, past maxResponseBytes", async () => {
		const client = transport(
			() => new Response(null, { status: 304, headers: { "content-length": "5000" } }),
		);
		const result = successOf(
			await run(
				call(getItem, { params: { id: "1" } }, { baseUrl: BASE, maxResponseBytes: 1_000 }),
				client.layer,
			),
		);
		expect(result).toMatchObject({ status: 304, data: null });
	});

	it("reads a declared non-2xx body in full past maxErrorBodyBytes, within maxResponseBytes", async () => {
		const long = "y".repeat(5_000);
		const client = transport(() => jsonReply({ error: long }, 404));
		const result = successOf(
			await run(
				call(
					getItem,
					{ params: { id: "1" } },
					{ baseUrl: BASE, maxErrorBodyBytes: 64, maxResponseBytes: 10_000 },
				),
				client.layer,
			),
		);
		expect(result.data).toEqual({ error: long });
	});
});

describe("call – what stays in the error channel", () => {
	it("fails an undeclared status as the verbs' status failure", async () => {
		const client = transport(() => jsonReply({ error: "boom" }, 500));
		const error = failureOf(
			await run(call(getItem, { params: { id: "1" } }, { baseUrl: BASE }), client.layer),
		);
		expect(error).toBeInstanceOf(FetcherError);
		expect(error).toMatchObject({ kind: "status", status: 500, responseData: { error: "boom" } });
	});

	it("fails an undeclared 2xx as a status failure that says it was not declared", async () => {
		const client = transport(() => jsonReply({ id: "1", name: "x" }, 201));
		const error = failureOf(
			await run(call(getItem, { params: { id: "1" } }, { baseUrl: BASE }), client.layer),
		);
		expect(error).toMatchObject({ kind: "status", status: 201 });
		expect(error.message).toBe("Response status 201 is not declared by the endpoint");
	});

	it("fails a declared body that is not JSON as parse, and one its schema rejects as validation", async () => {
		const notJson = transport(() => new Response("<html>", { status: 200 }));
		expect(
			failureOf(
				await run(call(getItem, { params: { id: "1" } }, { baseUrl: BASE }), notJson.layer),
			),
		).toMatchObject({ kind: "parse" });
		const wrong = transport(() => jsonReply({ id: 1 }));
		const error = failureOf(
			await run(call(getItem, { params: { id: "1" } }, { baseUrl: BASE }), wrong.layer),
		);
		expect(error).toBeInstanceOf(FetcherValidationError);
	});

	it("fails a non-empty body on a status declared empty as parse", async () => {
		// fetch refuses a body on a 204 or 304, so the declared status is a 202.
		const accept = endpoint({ method: "POST", path: "/jobs", responses: { 202: empty() } });
		const client = transport(() => new Response("queued", { status: 202 }));
		const error = failureOf(await run(call(accept, {}, { baseUrl: BASE }), client.layer));
		expect(error).toMatchObject({ kind: "parse", status: 202 });
		expect(error.message).toBe("Expected an empty body for status 202");
	});

	it("fails a declared body past maxResponseBytes as too-large, never truncated", async () => {
		const big = "z".repeat(2_000);
		for (const status of [200, 404]) {
			const client = transport(() =>
				jsonReply(status === 200 ? { id: big, name: "x" } : { error: big }, status),
			);
			const error = failureOf(
				await run(
					call(getItem, { params: { id: "1" } }, { baseUrl: BASE, maxResponseBytes: 1_000 }),
					client.layer,
				),
			);
			expect(error).toMatchObject({ kind: "too-large", status });
		}
	});
});

describe("call – declaring a status does not change retries", () => {
	it("retries a declared retryable status, and resolves with it on the last attempt", async () => {
		const client = transport((_request, index) => jsonReply({ error: `try ${index}` }, 503));
		const result = successOf(
			await run(
				call(getItem, { params: { id: "1" } }, { baseUrl: BASE, retries: 2, retryDelay: 0 }),
				client.layer,
			),
		);
		expect(client.requests).toHaveLength(3);
		expect(result).toMatchObject({ status: 503, data: { error: "try 3" }, attempts: 3 });
	});

	it("resolves with what a retry brings back", async () => {
		const client = transport((_request, index) =>
			index === 1 ? jsonReply({ error: "busy" }, 503) : jsonReply({ id: "1", name: "x" }),
		);
		const result = successOf(
			await run(
				call(getItem, { params: { id: "1" } }, { baseUrl: BASE, retries: 2, retryDelay: 0 }),
				client.layer,
			),
		);
		expect(client.requests).toHaveLength(2);
		expect(result).toMatchObject({ status: 200, attempts: 2 });
	});

	it("reads a retried response's body no further than maxErrorBodyBytes", async () => {
		const first = counted(10, 4);
		const client = transport((_request, index) =>
			index === 1
				? new Response(first.body, { status: 503 })
				: jsonReply({ error: "still busy" }, 503),
		);
		const result = successOf(
			await run(
				call(
					getItem,
					{ params: { id: "1" } },
					{ baseUrl: BASE, retries: 1, retryDelay: 0, maxErrorBodyBytes: 4 },
				),
				client.layer,
			),
		);
		expect(result).toMatchObject({ status: 503, data: { error: "still busy" } });
		// The prefix limit is 4 bytes: one chunk fits, the next crosses it.
		expect(first.pulled()).toBeLessThanOrEqual(2);
	});

	it("ends an attempt told nothing follows with whatever it then fails with, asking retryOn once", async () => {
		// The prefix arrives, the decision is final (the Retry-After is too long),
		// and the rest of the body then breaks: that failure is not decided again.
		const breaking = () =>
			new ReadableStream<Uint8Array>({
				pull(controller) {
					controller.enqueue(encoder.encode("x".repeat(8)));
					controller.error(new Error("connection reset"));
				},
			});
		const client = transport(
			() => new Response(breaking(), { status: 503, headers: { "retry-after": "3600" } }),
		);
		const error = failureOf(
			await run(
				call(
					getItem,
					{ params: { id: "1" } },
					{ baseUrl: BASE, retries: 3, retryDelay: 0, maxErrorBodyBytes: 4 },
				),
				client.layer,
			),
		);
		expect(client.requests).toHaveLength(1);
		expect(error).toMatchObject({ kind: "transport", reason: "body-read" });

		const asked: string[] = [];
		const counting = transport(() => new Response(breaking(), { status: 503 }));
		failureOf(
			await run(
				call(
					getItem,
					{ params: { id: "1" } },
					{
						baseUrl: BASE,
						retries: 3,
						retryDelay: 0,
						maxErrorBodyBytes: 4,
						retryOn: ({ attempt, error: failure }) => {
							asked.push(`${attempt}:${failure.kind}`);
							return false;
						},
					},
				),
				counting.layer,
			),
		);
		expect(counting.requests).toHaveLength(1);
		expect(asked).toEqual(["1:status"]);
	});

	it("leaves the result to retryOn: a status it does not retry is the result at once", async () => {
		const client = transport(() => jsonReply({ error: "busy" }, 503));
		const result = successOf(
			await run(
				call(
					getItem,
					{ params: { id: "1" } },
					{ baseUrl: BASE, retries: 3, retryDelay: 0, retryOn: () => false },
				),
				client.layer,
			),
		);
		expect(client.requests).toHaveLength(1);
		expect(result.status).toBe(503);
	});

	it("resolves with the status when retryOn throws, as the verbs fail with theirs", async () => {
		const client = transport(() => jsonReply({ error: "busy" }, 503));
		const result = successOf(
			await run(
				call(
					getItem,
					{ params: { id: "1" } },
					{
						baseUrl: BASE,
						retries: 3,
						retryDelay: 0,
						retryOn: () => {
							throw new Error("hook bug");
						},
					},
				),
				client.layer,
			),
		);
		expect(client.requests).toHaveLength(1);
		expect(result.status).toBe(503);
	});

	it("spends a retry budget's tokens as the verbs do, and resolves once it is empty", async () => {
		const budget = retryBudget({ ratio: 0, initial: 1, max: 1 });
		const client = transport(() => jsonReply({ error: "busy" }, 503));
		const result = successOf(
			await run(
				call(
					getItem,
					{ params: { id: "1" } },
					{ baseUrl: BASE, retries: 3, retryDelay: 0, retryBudget: budget },
				),
				client.layer,
			),
		);
		expect(client.requests).toHaveLength(2);
		expect(result).toMatchObject({ status: 503, attempts: 2 });
		expect(budget.tokens).toBe(0);
	});

	it("gives back the token a decision took when the call is interrupted in its backoff", async () => {
		const budget = retryBudget({ ratio: 0, initial: 1, max: 1 });
		const client = transport(() => jsonReply({ error: "busy" }, 503));
		const tokens = await Effect.runPromise(
			Effect.gen(function* () {
				const fiber = yield* Effect.forkChild(
					call(
						getItem,
						{ params: { id: "1" } },
						{ baseUrl: BASE, retries: 3, retryDelay: 60_000, retryBudget: budget },
					),
				);
				yield* TestClock.adjust(Duration.millis(1));
				const during = budget.tokens;
				yield* Fiber.interrupt(fiber);
				return { during, after: budget.tokens };
			}).pipe(Effect.provide(Layer.merge(client.layer, TestClock.layer()))),
		);
		expect(client.requests).toHaveLength(1);
		expect(tokens).toEqual({ during: 0, after: 1 });
	});
});

describe("call – the limits, the deadline and the retry budget", () => {
	it("refuses a declared non-2xx Content-Length past maxResponseBytes unread, once no retry can follow", async () => {
		const body = counted(10, 500);
		const client = transport(
			() =>
				new Response(body.body, {
					status: 404,
					headers: { "content-type": "application/json", "content-length": "5000" },
				}),
		);
		const error = failureOf(
			await run(
				call(getItem, { params: { id: "1" } }, { baseUrl: BASE, maxResponseBytes: 1_000 }),
				client.layer,
			),
		);
		expect(error).toMatchObject({
			kind: "too-large",
			status: 404,
			source: "content-length",
			limit: 1_000,
		});
		expect(body.pulled()).toBe(0);
	});

	it("still reads the prefix first while a retry can follow, and refuses the rest by its Content-Length", async () => {
		const body = counted(10, 500);
		const client = transport(
			() =>
				new Response(body.body, {
					status: 404,
					headers: { "content-type": "application/json", "content-length": "5000" },
				}),
		);
		const error = failureOf(
			await run(
				call(
					getItem,
					{ params: { id: "1" } },
					{ baseUrl: BASE, retries: 2, maxResponseBytes: 1_000, maxErrorBodyBytes: 600 },
				),
				client.layer,
			),
		);
		expect(client.requests).toHaveLength(1);
		expect(error).toMatchObject({ kind: "too-large", status: 404, source: "content-length" });
		expect(body.pulled()).toBe(2);
	});

	it("fails with the deadline when a declared status's retry cannot wait within it, the rest unread", async () => {
		const body = counted(10, 4);
		const client = transport(
			() => new Response(body.body, { status: 503, headers: { "retry-after": "10" } }),
		);
		const attempts: boolean[] = [];
		const error = failureOf(
			await run(
				call(
					getItem,
					{ params: { id: "1" } },
					{
						baseUrl: BASE,
						retries: 3,
						retryDelay: 0,
						deadline: 1_000,
						maxErrorBodyBytes: 4,
						onAttemptError: (_failure, { willRetry }) => {
							attempts.push(willRetry);
						},
					},
				),
				client.layer,
			),
		);
		expect(client.requests).toHaveLength(1);
		expect(error).toMatchObject({ kind: "deadline" });
		expect(error.lastFailure).toMatchObject({ kind: "status", status: 503 });
		expect(attempts).toEqual([false]);
		expect(body.pulled()).toBeLessThanOrEqual(2);
	});

	it("keeps the status on a declared body its schema rejects, and earns no tokens for a 503", async () => {
		const budget = retryBudget({ ratio: 0.5, initial: 0, max: 10 });
		const overloaded = transport(() => jsonReply({ unexpected: true }, 503));
		const error = failureOf(
			await run(
				call(getItem, { params: { id: "1" } }, { baseUrl: BASE, retryBudget: budget }),
				overloaded.layer,
			),
		);
		expect(error).toBeInstanceOf(FetcherValidationError);
		expect(error).toMatchObject({ kind: "validation", status: 503 });
		expect(error.toSafeJSON()).toMatchObject({ kind: "validation", status: 503 });
		expect(budget.tokens).toBe(0);

		const answered = transport(() => jsonReply({ unexpected: true }, 200));
		const other = failureOf(
			await run(
				call(getItem, { params: { id: "1" } }, { baseUrl: BASE, retryBudget: budget }),
				answered.layer,
			),
		);
		expect(other).toMatchObject({ kind: "validation", status: 200 });
		expect(budget.tokens).toBe(0.5);
	});

	it("keeps the status of a validation failure a custom client raised, earning as that status does", async () => {
		const budget = retryBudget({ ratio: 0.5, initial: 0, max: 10 });
		const raise = (status: number | undefined) =>
			Layer.succeed(
				HttpClient.HttpClient,
				HttpClient.make(() =>
					Effect.fail(
						new FetcherValidationError("nested", `${BASE}/items/1`, "problems", undefined, 1, {
							status,
						}) as unknown as HttpClientError.HttpClientError,
					),
				),
			);
		const overloaded = failureOf(
			await run(
				call(getItem, { params: { id: "1" } }, { baseUrl: BASE, retryBudget: budget }),
				raise(503),
			),
		);
		expect(overloaded).toBeInstanceOf(FetcherValidationError);
		expect(overloaded).toMatchObject({ kind: "validation", status: 503 });
		expect(budget.tokens).toBe(0);
		// A verb's validation failure carries no status, and earns as it always did.
		const plain = failureOf(
			await run(
				call(getItem, { params: { id: "1" } }, { baseUrl: BASE, retryBudget: budget }),
				raise(undefined),
			),
		);
		expect(plain.status).toBeUndefined();
		expect(budget.tokens).toBe(0.5);
	});
});

describe("call – encoding the input", () => {
	const byNumber = endpoint({
		method: "GET",
		path: "/orders/:n/lines/:line",
		params: { n: Schema.NumberFromString, line: Schema.String },
		query: {
			full: Schema.optionalKey(Schema.Boolean),
			tags: Schema.optionalKey(Schema.Array(Schema.String)),
		},
		responses: { 200: json(Schema.Unknown) },
	});

	it("encodes each parameter by its schema, then percent-encodes it", async () => {
		const client = transport(() => jsonReply({}));
		successOf(
			await run(
				call(byNumber, { params: { n: 42, line: "a b&ü" } }, { baseUrl: BASE }),
				client.layer,
			),
		);
		expect(client.requests[0]?.url).toBe(`${BASE}/orders/42/lines/a%20b%26%C3%BC`);
	});

	it("encodes the query by its schema, leaving out what is left out", async () => {
		const client = transport(() => jsonReply({}));
		successOf(
			await run(
				call(
					byNumber,
					{ params: { n: 1, line: "x" }, query: { full: true, tags: ["a", "b"] } },
					{ baseUrl: BASE },
				),
				client.layer,
			),
		);
		successOf(
			await run(call(byNumber, { params: { n: 1, line: "x" } }, { baseUrl: BASE }), client.layer),
		);
		const [withQuery, without] = client.requests;
		expect(withQuery?.url).toBe(`${BASE}/orders/1/lines/x?full=true&tags=a&tags=b`);
		expect(without?.url).toBe(`${BASE}/orders/1/lines/x`);
	});

	it.each([
		["a/b", "must not be"],
		["..", "must not be"],
		[".", "must not be"],
		["back\\slash", "must not be"],
		["ctrl\u0001", "must not be"],
		["", "non-empty"],
		["\uD800", "not well-formed"],
	])("refuses the parameter %j before sending, without the value", async (value, message) => {
		const client = transport(() => jsonReply({}));
		const errors: unknown[] = [];
		const error = failureOf(
			await run(
				call(
					getItem,
					{ params: { id: value } },
					{ baseUrl: BASE, onError: (failure) => errors.push(failure) },
				),
				client.layer,
			),
		);
		expect(error).toMatchObject({ kind: "rejected", reason: "invalid-url", url: "/items/:id" });
		expect(error.message).toContain(message);
		// The longer values cannot be told apart from the message's own words otherwise.
		if (value.length > 2) expect(JSON.stringify(error.toSafeJSON())).not.toContain(value);
		expect(client.requests).toHaveLength(0);
		expect(errors).toHaveLength(1);
	});

	it("refuses a parameter its schema rejects, as invalid-url", async () => {
		const client = transport(() => jsonReply({}));
		const error = failureOf(
			await run(
				call(byNumber, { params: { n: "x" as never, line: "a" } }, { baseUrl: BASE }),
				client.layer,
			),
		);
		expect(error).toMatchObject({ kind: "rejected", reason: "invalid-url" });
		expect(error.message).toBe('Path parameter "n" does not match its schema');
	});

	it("refuses a query its schema rejects, or that encodes to an object, as invalid-option", async () => {
		const client = transport(() => jsonReply({}));
		const mismatch = failureOf(
			await run(
				call(
					byNumber,
					{ params: { n: 1, line: "x" }, query: { full: "yes" as never } },
					{ baseUrl: BASE },
				),
				client.layer,
			),
		);
		expect(mismatch).toMatchObject({ kind: "rejected", reason: "invalid-option" });
		const nested = endpoint({
			method: "GET",
			path: "/n",
			query: { filter: Schema.Struct({ a: Schema.String }) },
			responses: { 200: json(Schema.Unknown) },
		});
		const object = failureOf(
			await run(call(nested, { query: { filter: { a: "1" } } }, { baseUrl: BASE }), client.layer),
		);
		expect(object.message).toContain('field "filter" must encode to a string');
		const none = failureOf(
			await run(
				call(getItem, { params: { id: "1" }, query: {} } as never, { baseUrl: BASE }),
				client.layer,
			),
		);
		expect(none.message).toContain("declares no query");
		expect(client.requests).toHaveLength(0);
	});

	it("refuses input whose getters throw, as it refuses input its schemas reject", async () => {
		const create = endpoint({
			method: "POST",
			path: "/orders/:n",
			params: { n: Schema.NumberFromString },
			query: { full: Schema.optionalKey(Schema.Boolean) },
			body: Schema.Struct({ name: Schema.String }),
			responses: { 201: json(Schema.Unknown) },
		});
		const throwing = (): never => {
			throw new Error("getter");
		};
		const client = transport(() => jsonReply({}, 201));
		const cases = [
			[
				{
					params: {
						get n() {
							return throwing();
						},
					},
					body: { name: "x" },
				},
				"invalid-url",
			],
			[
				{
					params: { n: 1 },
					query: {
						get full() {
							return throwing();
						},
					},
					body: { name: "x" },
				},
				"invalid-option",
			],
			[
				{
					params: { n: 1 },
					body: {
						get name() {
							return throwing();
						},
					},
				},
				"body-encoding",
			],
		] as const;
		for (const [input, reason] of cases) {
			const errors: unknown[] = [];
			const error = failureOf(
				await run(
					call(create, input as never, {
						baseUrl: BASE,
						onError: (failure) => {
							errors.push(failure);
						},
					}),
					client.layer,
				),
			);
			expect(error).toMatchObject({ kind: "rejected", reason });
			expect(errors).toHaveLength(1);
		}
		expect(client.requests).toHaveLength(0);
	});

	it("sends the body encoded by its schema, and refuses one it rejects without sending", async () => {
		const create = endpoint({
			method: "POST",
			path: "/items",
			body: Schema.Struct({ name: Schema.String, at: Schema.DateFromString }),
			responses: { 201: json(Item) },
		});
		const client = transport(() => jsonReply({ id: "9", name: "x" }, 201));
		const at = new Date("2026-01-02T03:04:05.000Z");
		const result = successOf(
			await run(call(create, { body: { name: "x", at } }, { baseUrl: BASE }), client.layer),
		);
		expect(result.status).toBe(201);
		const sent = client.requests[0]?.body;
		expect(sent?._tag).toBe("Uint8Array");
		if (sent?._tag === "Uint8Array") {
			expect(JSON.parse(new TextDecoder().decode(sent.body))).toEqual({
				name: "x",
				at: "2026-01-02T03:04:05.000Z",
			});
		}
		const refused = failureOf(
			await run(call(create, { body: { name: 7 } as never }, { baseUrl: BASE }), client.layer),
		);
		expect(refused).toMatchObject({ kind: "rejected", reason: "body-encoding" });
		expect(refused.message).toBe("Request body does not match the endpoint's body schema");
		expect(client.requests).toHaveLength(1);
	});

	it.each(["schema", "responseType", "method", "body", "bodyType", "params"])(
		"refuses the option %s, which the endpoint sets",
		async (option) => {
			const client = transport(() => jsonReply({ id: "1", name: "x" }));
			const options = { baseUrl: BASE, [option]: option === "schema" ? Item : "x" };
			const error = failureOf(
				await run(call(getItem, { params: { id: "1" } }, options as never), client.layer),
			);
			expect(error).toMatchObject({ kind: "rejected", reason: "invalid-option" });
			expect(error.message).toContain(`"${option}"`);
			expect(client.requests).toHaveLength(0);
		},
	);

	it("refuses anything but an endpoint endpoint() made, and an input that is not an object", async () => {
		const client = transport(() => jsonReply({}));
		const lookalike = { ...getItem };
		const forged = failureOf(
			await run(
				call(lookalike as never, { params: { id: "1" } } as never, { baseUrl: BASE }),
				client.layer,
			),
		);
		expect(forged.message).toBe("call() takes an endpoint made by endpoint()");
		const input = failureOf(
			await run(call(getItem, "1" as never, { baseUrl: BASE }), client.layer),
		);
		expect(input.message).toContain("Invalid input");
		expect(client.requests).toHaveLength(0);
	});
});
