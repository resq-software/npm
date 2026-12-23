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
 */

// `request()` is the options-object form of the positional calls, so for any
// body, method and query parameters it sends what they send: the verb's request
// for a POST, PUT or PATCH, `future.strictBody`'s for a DELETE or OPTIONS. What
// it refuses (a GET or HEAD body, anything but an options object, a method the
// package does not send) it refuses for any value, before anything is sent, and
// a refused method is quoted only when it is a short word.

import { Effect, Exit, Layer } from "effect";
import { HttpClient, type HttpClientRequest, HttpClientResponse } from "effect/http";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
	del,
	FetcherError,
	type FetcherValidationError,
	fetcher,
	get,
	type HttpMethod,
	options,
	type QueryParams,
	request,
} from "../src/index.js";

//#region Helpers

const RUNS = 200;
const URL_ = "https://api.test/resource";
const METHODS: ReadonlyArray<HttpMethod> = [
	"GET",
	"POST",
	"PUT",
	"PATCH",
	"DELETE",
	"OPTIONS",
	"HEAD",
];

type AnyEffect = Effect.Effect<
	unknown,
	FetcherError | FetcherValidationError,
	HttpClient.HttpClient
>;

const looseRequest = request as unknown as (init?: unknown) => AnyEffect;
const looseFetcher = fetcher as unknown as (
	url: string,
	method: HttpMethod,
	options: unknown,
	params: unknown,
	body: unknown,
) => AnyEffect;
const looseDel = del as unknown as (url: string, options: unknown) => AnyEffect;
const looseOptions = options as unknown as (url: string, options: unknown) => AnyEffect;

/** What a request sent, in a form two runs can be compared by. */
const sentOf = (sending: HttpClientRequest.HttpClientRequest) => {
	const body = sending.body;
	return {
		method: sending.method,
		url: sending.url,
		contentType: sending.headers["content-type"],
		body:
			body._tag === "Uint8Array"
				? {
						tag: body._tag,
						contentType: body.contentType,
						text: new TextDecoder().decode(body.body),
					}
				: { tag: body._tag },
	};
};

/** Runs `effect` against a client that records every request, and returns how it ended. */
const runRecorded = async (effect: AnyEffect) => {
	const sent: HttpClientRequest.HttpClientRequest[] = [];
	const client = HttpClient.make((sending) => {
		sent.push(sending);
		return Effect.succeed(
			HttpClientResponse.fromWeb(
				sending,
				new Response("{}", { status: 200, headers: { "content-type": "application/json" } }),
			),
		);
	});
	const exit = await Effect.runPromise(
		Effect.exit(effect.pipe(Effect.provide(Layer.succeed(HttpClient.HttpClient, client)))),
	);
	return { exit, sent: sent.map(sentOf) };
};

const failureOf = (exit: Exit.Exit<unknown, unknown>): FetcherError => {
	if (!Exit.isFailure(exit)) throw new Error("expected the call to fail");
	const reason = exit.cause.reasons.find((candidate) => candidate._tag === "Fail");
	if (reason?._tag !== "Fail" || !(reason.error instanceof FetcherError)) {
		throw new Error(`expected a FetcherError, not ${exit.cause}`);
	}
	return reason.error;
};

/** Any JSON value, `null` included. */
const json = fc.jsonValue({ maxDepth: 3 });

/** Query parameters as the verbs take them. */
const scalar = fc.oneof(fc.string(), fc.integer(), fc.boolean());
const queryParams: fc.Arbitrary<QueryParams> = fc.dictionary(
	fc.string({ minLength: 1, maxLength: 8 }),
	fc.oneof(scalar, fc.constant(null), fc.constant(undefined), fc.array(scalar, { maxLength: 3 })),
	{ maxKeys: 4 },
);

//#endregion

describe("request() sends what the positional calls send", () => {
	it("a POST, PUT or PATCH sends the verb's request for any body but null", async () => {
		await fc.assert(
			fc.property(
				fc.constantFrom<HttpMethod>("POST", "PUT", "PATCH"),
				json.filter((body) => body !== null),
				async (method, body) => {
					const viaRequest = await runRecorded(looseRequest({ url: URL_, method, body }));
					const viaVerb = await runRecorded(looseFetcher(URL_, method, {}, undefined, body));
					expect(Exit.isSuccess(viaRequest.exit)).toBe(true);
					expect(viaRequest.sent).toEqual(viaVerb.sent);
				},
			),
			{ numRuns: RUNS },
		);
	});

	it("a DELETE or OPTIONS sends future.strictBody's request, and so does options.body", async () => {
		await fc.assert(
			fc.property(fc.constantFrom<HttpMethod>("DELETE", "OPTIONS"), json, async (method, body) => {
				const strict = { future: { strictBody: true } };
				const expected = await runRecorded(looseFetcher(URL_, method, strict, undefined, body));
				const viaRequest = await runRecorded(looseRequest({ url: URL_, method, body }));
				const viaOptionsBody = await runRecorded(
					method === "DELETE" ? looseDel(URL_, { body }) : looseOptions(URL_, { body }),
				);
				expect(expected.sent).toHaveLength(1);
				expect(viaRequest.sent).toEqual(expected.sent);
				expect(viaOptionsBody.sent).toEqual(expected.sent);
			}),
			{ numRuns: RUNS },
		);
	});

	it("any query parameters reach the URL as the verbs put them there", async () => {
		await fc.assert(
			fc.property(queryParams, async (params) => {
				const viaRequest = await runRecorded(request({ url: URL_, params }));
				const viaVerb = await runRecorded(get(URL_, {}, params));
				expect(viaRequest.sent).toEqual(viaVerb.sent);
			}),
			{ numRuns: RUNS },
		);
	});
});

describe("request() refuses for any value, before anything is sent", () => {
	it("a GET or HEAD body, whatever it is", async () => {
		await fc.assert(
			fc.property(
				fc.constantFrom<HttpMethod | undefined>("GET", "HEAD", undefined),
				fc.anything().filter((body) => body !== undefined),
				async (method, body) => {
					const { exit, sent } = await runRecorded(looseRequest({ url: URL_, method, body }));
					expect(sent).toHaveLength(0);
					expect(failureOf(exit).reason).toBe("body-not-allowed");
				},
			),
			{ numRuns: RUNS },
		);
	});

	it("anything but an options object", async () => {
		await fc.assert(
			fc.property(
				fc.oneof(
					fc.constant(null),
					fc.constant(undefined),
					fc.string(),
					fc.double(),
					fc.boolean(),
					fc.bigInt(),
					fc.array(fc.anything(), { maxLength: 3 }),
				),
				async (init) => {
					const { exit, sent } = await runRecorded(looseRequest(init));
					expect(sent).toHaveLength(0);
					const error = failureOf(exit);
					expect(error.reason).toBe("invalid-option");
					expect(error.message).toMatch(/^Invalid request: expected an options object, got /);
				},
			),
			{ numRuns: RUNS },
		);
	});

	it("a method it does not send, quoting it only when it is a short word", async () => {
		await fc.assert(
			fc.property(
				fc.string({ maxLength: 40 }).filter((method) => !METHODS.includes(method as HttpMethod)),
				async (method) => {
					const { exit, sent } = await runRecorded(looseRequest({ url: URL_, method }));
					expect(sent).toHaveLength(0);
					const { message, reason } = failureOf(exit);
					expect(reason).toBe("invalid-option");
					const quoted = /^[A-Za-z]{0,16}$/.test(method);
					const ending = quoted ? `, got ${JSON.stringify(method)}` : ", got string";
					expect(message.endsWith(ending)).toBe(true);
				},
			),
			{ numRuns: RUNS },
		);
	});
});
