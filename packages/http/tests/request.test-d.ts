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

/**
 * Compile-time checks for `request()`, `requestResponse()` and `options.body` on
 * `del()` and `options()`: the result is typed as the verbs type it (a type
 * argument, a schema or a `responseType`), a body is tied to its method and its
 * `bodyType`, and a `GET` or `HEAD` request cannot carry one. Checked by
 * `vitest run` (typecheck mode); never executed.
 */

import { type Effect, Schema } from "effect";
import type { HttpClient } from "effect/http";
import { describe, expectTypeOf, it } from "vitest";
import {
	type BodyOptions,
	del,
	delResponse,
	type FetcherError,
	type FetcherRequest,
	type FetcherResponse,
	type FetcherValidationError,
	get,
	makeFetcher,
	options,
	optionsResponse,
	request,
	requestResponse,
} from "../src/index.js";

const URL = "https://api.test/items";
const Item = Schema.Struct({ id: Schema.Number });
interface User {
	readonly name: string;
}

type Result<A> = Effect.Effect<A, FetcherError | FetcherValidationError, HttpClient.HttpClient>;

describe("request(): the result", () => {
	it("is unknown by default and the type argument when one is given", () => {
		expectTypeOf(request({ url: URL })).toEqualTypeOf<Result<unknown>>();
		expectTypeOf(request<User>({ url: URL })).toEqualTypeOf<Result<User>>();
		expectTypeOf(request<User>({ url: URL, method: "POST", body: { name: "a" } })).toEqualTypeOf<
			Result<User>
		>();
	});

	it("is the schema's type with a schema", () => {
		expectTypeOf(request({ url: URL, schema: Item })).toEqualTypeOf<
			Result<{ readonly id: number }>
		>();
		expectTypeOf(request({ url: URL, method: "PUT", body: { id: 1 }, schema: Item })).toEqualTypeOf<
			Result<{ readonly id: number }>
		>();
	});

	it("follows responseType", () => {
		expectTypeOf(request({ url: URL, responseType: "text" })).toEqualTypeOf<Result<string>>();
		expectTypeOf(request({ url: URL, responseType: "bytes" })).toEqualTypeOf<
			Result<Uint8Array<ArrayBuffer>>
		>();
		expectTypeOf(request({ url: URL, method: "DELETE", responseType: "void" })).toEqualTypeOf<
			Result<void>
		>();
	});

	it("requestResponse() resolves to the FetcherResponse", () => {
		expectTypeOf(requestResponse({ url: URL })).toEqualTypeOf<Result<FetcherResponse<unknown>>>();
		expectTypeOf(requestResponse<User>({ url: URL })).toEqualTypeOf<
			Result<FetcherResponse<User>>
		>();
		expectTypeOf(requestResponse({ url: URL, schema: Item })).toEqualTypeOf<
			Result<FetcherResponse<{ readonly id: number }>>
		>();
		expectTypeOf(requestResponse({ url: URL, responseType: "text" })).toEqualTypeOf<
			Result<FetcherResponse<string>>
		>();
	});

	it("requestResponse() resolves a HEAD call with no data, as headResponse() does", () => {
		expectTypeOf(requestResponse({ url: URL, method: "HEAD" })).toEqualTypeOf<
			Result<FetcherResponse<void>>
		>();
		expectTypeOf(requestResponse({ url: URL, method: "HEAD", responseType: "text" })).toEqualTypeOf<
			Result<FetcherResponse<void>>
		>();
		const client = makeFetcher();
		expectTypeOf(client.requestResponse({ url: URL, method: "HEAD" })).toEqualTypeOf<
			Result<FetcherResponse<void>>
		>();
	});
});

describe("request(): the request", () => {
	it("takes every method, params and the options", () => {
		request({ url: URL, method: "GET", params: { page: 1, tags: ["a", "b"], skip: null } });
		request({ url: URL, method: "HEAD", retries: 2 });
		request({ url: URL, method: "OPTIONS", headers: { accept: "*/*" } });
		request({ url: URL, method: "PATCH", body: [1, 2], timeout: 1000 });
	});

	it("needs a URL and an upper-case method", () => {
		// @ts-expect-error the URL is required
		request({ method: "GET" });
		// @ts-expect-error methods are upper case
		request({ url: URL, method: "get" });
		// @ts-expect-error not a method the package sends
		request({ url: URL, method: "TRACE" });
	});

	it("refuses a GET or HEAD body, and a schema on a HEAD", () => {
		// @ts-expect-error a GET request cannot carry a body
		request({ url: URL, body: { a: 1 } });
		// @ts-expect-error a GET request cannot carry a body
		request({ url: URL, method: "GET", body: null });
		// @ts-expect-error a HEAD request cannot carry a body
		request({ url: URL, method: "HEAD", body: "x" });
		// @ts-expect-error a HEAD response has no body to decode
		request({ url: URL, method: "HEAD", schema: Item });
	});

	it("ties a body to its bodyType", () => {
		const bytes = new Uint8Array([1]);
		request({ url: URL, method: "POST", body: { a: 1 } });
		request({ url: URL, method: "POST", body: null });
		request({ url: URL, method: "POST", bodyType: "text", body: "plain" });
		request({ url: URL, method: "POST", bodyType: "form", body: new FormData() });
		request({ url: URL, method: "PUT", bodyType: "raw", body: bytes });
		request({ url: URL, method: "DELETE", bodyType: "raw", body: new Blob([]) });
		request({ url: URL, method: "OPTIONS", bodyType: "urlencoded", body: { a: "1" } });
		request({ url: URL, method: "DELETE", bodyType: "urlencoded", body: new URLSearchParams() });
		// @ts-expect-error bytes would be sent as JSON
		request({ url: URL, method: "POST", body: bytes });
		// @ts-expect-error a Blob would be sent as text
		request({ url: URL, method: "POST", bodyType: "text", body: new Blob([]) });
		// @ts-expect-error a raw body is bytes, a string or a Blob
		request({ url: URL, method: "POST", bodyType: "raw", body: { a: 1 } });
		// @ts-expect-error URLSearchParams needs bodyType: "urlencoded"
		request({ url: URL, method: "PATCH", body: new URLSearchParams() });
	});

	it("exports the request and body types", () => {
		expectTypeOf<{ readonly url: string }>().toExtend<FetcherRequest>();
		expectTypeOf<{
			readonly url: string;
			readonly method: "POST";
			readonly body: string;
		}>().toExtend<FetcherRequest<User>>();
		expectTypeOf<{ readonly bodyType: "raw"; readonly body: Blob }>().toExtend<BodyOptions>();
		expectTypeOf<{ readonly url: string; readonly body: string }>().not.toExtend<FetcherRequest>();
	});
});

describe("del() and options(): options.body", () => {
	it("take a body typed by bodyType", () => {
		del(URL, { body: { id: 1 } });
		del(URL, { body: null, retries: 1 });
		del(URL, { bodyType: "raw", body: new Blob([]) });
		options(URL, { body: ["a"] });
		options(URL, { bodyType: "urlencoded", body: new URLSearchParams() });
		delResponse(URL, { body: { id: 1 } });
		optionsResponse(URL, { bodyType: "raw", body: "x" });
		// @ts-expect-error a Blob would be sent as JSON
		del(URL, { body: new Blob([]) });
		// @ts-expect-error bytes would be sent as JSON
		options(URL, { body: new Uint8Array([1]) });
	});

	it("keep their result types", () => {
		expectTypeOf(del<User>(URL, { body: { id: 1 } })).toEqualTypeOf<Result<User>>();
		expectTypeOf(del(URL, { body: { id: 1 }, schema: Item })).toEqualTypeOf<
			Result<{ readonly id: number }>
		>();
		expectTypeOf(options(URL, { body: 1, responseType: "text" })).toEqualTypeOf<Result<string>>();
		expectTypeOf(delResponse(URL, { body: 1 })).toEqualTypeOf<Result<FetcherResponse<unknown>>>();
	});

	it("are the only verbs that take options.body", () => {
		// @ts-expect-error get() takes no body
		get(URL, { body: { a: 1 } });
	});
});

describe("makeFetcher(): request() and requestResponse()", () => {
	it("are the package's", () => {
		const client = makeFetcher({ baseUrl: "https://api.test" });
		expectTypeOf(client.request).toEqualTypeOf<typeof request>();
		expectTypeOf(client.requestResponse).toEqualTypeOf<typeof requestResponse>();
		expectTypeOf(client.request<User>({ url: "/u" })).toEqualTypeOf<Result<User>>();
	});

	it("refuse the call's own fields as defaults", () => {
		// @ts-expect-error a body belongs to one call
		makeFetcher({ body: { a: 1 } });
		// @ts-expect-error a URL belongs to one call
		makeFetcher({ url: URL });
		// @ts-expect-error a method belongs to one call
		makeFetcher({ method: "GET" });
	});
});
