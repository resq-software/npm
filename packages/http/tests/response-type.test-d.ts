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
 * Compile-time checks for `responseType`: a literal `"text"`, `"bytes"` or
 * `"void"` types the result as a string, an exact `Uint8Array` or `void` on every
 * verb and entry point, a schema's type still wins, and calls without a literal
 * (no option, `"json"`, a widened `FetcherOptions`, an explicit `T`) type as
 * before. Checked by `vitest run` (typecheck mode); never executed.
 */

import { type Effect, Schema } from "effect";
import type { HttpClient } from "effect/http";
import { describe, expectTypeOf, it } from "vitest";
import {
	del,
	delResponse,
	type FetcherError,
	type FetcherOptions,
	type FetcherResponse,
	type FetcherValidationError,
	fetcher,
	get,
	getResponse,
	head,
	headResponse,
	options,
	optionsResponse,
	patch,
	patchResponse,
	post,
	postResponse,
	put,
	putResponse,
	type ResponseData,
	type ResponseType,
} from "../src/index.js";

const URL = "https://api.test/file";
const bytes = new Uint8Array([1]);
interface User {
	readonly name: string;
}

type Result<A> = Effect.Effect<A, FetcherError | FetcherValidationError, HttpClient.HttpClient>;
type Bytes = Uint8Array<ArrayBuffer>;

describe("responseType on the plain verbs", () => {
	it("types each literal's result", () => {
		expectTypeOf(get(URL, { responseType: "text" })).toEqualTypeOf<Result<string>>();
		expectTypeOf(get(URL, { responseType: "bytes" })).toEqualTypeOf<Result<Bytes>>();
		expectTypeOf(get(URL, { responseType: "void" })).toEqualTypeOf<Result<void>>();
		expectTypeOf(del(URL, { responseType: "text" })).toEqualTypeOf<Result<string>>();
		expectTypeOf(options(URL, { responseType: "bytes" })).toEqualTypeOf<Result<Bytes>>();
		expectTypeOf(head(URL, { responseType: "void" })).toEqualTypeOf<Result<void>>();
	});

	it("types the body verbs with every body type", () => {
		expectTypeOf(post(URL, { a: 1 }, { responseType: "text" })).toEqualTypeOf<Result<string>>();
		expectTypeOf(post(URL, undefined, { responseType: "void" })).toEqualTypeOf<Result<void>>();
		expectTypeOf(put(URL, bytes, { bodyType: "raw", responseType: "bytes" })).toEqualTypeOf<
			Result<Bytes>
		>();
		expectTypeOf(
			patch(URL, new URLSearchParams(), { bodyType: "urlencoded", responseType: "text" }),
		).toEqualTypeOf<Result<string>>();
	});

	it("types fetcher() for every method group", () => {
		expectTypeOf(fetcher(URL, "GET", { responseType: "text" })).toEqualTypeOf<Result<string>>();
		expectTypeOf(fetcher(URL, "POST", { responseType: "bytes" })).toEqualTypeOf<Result<Bytes>>();
		expectTypeOf(
			fetcher(URL, "PUT", { bodyType: "raw", responseType: "void" }, undefined, bytes),
		).toEqualTypeOf<Result<void>>();
		expectTypeOf(fetcher(URL, "DELETE", { responseType: "text" })).toEqualTypeOf<Result<string>>();
	});

	it("types fetcher() with the default method left undefined", () => {
		expectTypeOf(fetcher(URL, undefined, { responseType: "text" })).toEqualTypeOf<Result<string>>();
	});

	it("keeps a schema's literal or branded output type", () => {
		const branded = Schema.String.pipe(Schema.brand("Csv"));
		expectTypeOf(get(URL, { responseType: "text", schema: Schema.Literal("ok") })).toEqualTypeOf<
			Result<"ok">
		>();
		expectTypeOf(get(URL, { responseType: "text", schema: branded })).toEqualTypeOf<
			Result<Schema.Schema.Type<typeof branded>>
		>();
		expectTypeOf(
			getResponse(URL, { responseType: "text", schema: Schema.Literal("ok") }),
		).toEqualTypeOf<Result<FetcherResponse<"ok">>>();
		expectTypeOf(
			post(URL, { a: 1 }, { responseType: "text", schema: Schema.Literal("ok") }),
		).toEqualTypeOf<Result<"ok">>();
	});

	it("keeps an explicit result type, even one named like a response type", () => {
		expectTypeOf(get<"text">(URL, { responseType: "text" })).toEqualTypeOf<Result<"text">>();
		expectTypeOf(getResponse<"bytes">(URL, { responseType: "bytes" })).toEqualTypeOf<
			Result<FetcherResponse<"bytes">>
		>();
		expectTypeOf(post<"void">(URL, undefined, { responseType: "void" })).toEqualTypeOf<
			Result<"void">
		>();
		expectTypeOf(get<User>(URL, { responseType: "text" })).toEqualTypeOf<Result<User>>();
	});

	it("lets a schema's type win", () => {
		expectTypeOf(get(URL, { responseType: "text", schema: Schema.NumberFromString })).toEqualTypeOf<
			Result<number>
		>();
		expectTypeOf(get(URL, { responseType: "text", schema: Schema.String })).toEqualTypeOf<
			Result<string>
		>();
	});

	it("types calls without a literal as before", () => {
		const widened: FetcherOptions<User> = {};
		expectTypeOf(get(URL)).toEqualTypeOf<Result<unknown>>();
		expectTypeOf(get(URL, { responseType: "json" })).toEqualTypeOf<Result<unknown>>();
		expectTypeOf(get<User>(URL)).toEqualTypeOf<Result<User>>();
		expectTypeOf(get(URL, widened)).toEqualTypeOf<Result<User>>();
		expectTypeOf(head(URL)).toEqualTypeOf<Result<unknown>>();
	});

	it("refuses a responseType it does not know", () => {
		// @ts-expect-error not a response type
		get(URL, { responseType: "blob" });
		expectTypeOf<ResponseType>().toEqualTypeOf<"json" | "text" | "bytes" | "void">();
		expectTypeOf<ResponseData<"text">>().toEqualTypeOf<string>();
	});
});

describe("responseType on the *Response verbs", () => {
	it("types the data of each literal", () => {
		expectTypeOf(getResponse(URL, { responseType: "text" })).toEqualTypeOf<
			Result<FetcherResponse<string>>
		>();
		expectTypeOf(postResponse(URL, { a: 1 }, { responseType: "bytes" })).toEqualTypeOf<
			Result<FetcherResponse<Bytes>>
		>();
		expectTypeOf(putResponse(URL, bytes, { bodyType: "raw", responseType: "void" })).toEqualTypeOf<
			Result<FetcherResponse<void>>
		>();
		expectTypeOf(
			patchResponse(URL, new URLSearchParams(), { bodyType: "urlencoded", responseType: "text" }),
		).toEqualTypeOf<Result<FetcherResponse<string>>>();
		expectTypeOf(delResponse(URL, { responseType: "text" })).toEqualTypeOf<
			Result<FetcherResponse<string>>
		>();
		expectTypeOf(optionsResponse(URL, { responseType: "bytes" })).toEqualTypeOf<
			Result<FetcherResponse<Bytes>>
		>();
	});

	it("keeps headResponse without data", () => {
		expectTypeOf(headResponse(URL, { responseType: "text" })).toEqualTypeOf<
			Result<FetcherResponse<void>>
		>();
	});
});
