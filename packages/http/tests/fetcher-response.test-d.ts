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
 * Compile-time checks for the `*Response` verbs: each resolves to a
 * `FetcherResponse` of the type its plain verb resolves to, a schema types the
 * data, the body overloads match the plain verbs', `headResponse` has no data
 * and takes no schema, and the plain verbs keep resolving to the data alone.
 * Checked by `vitest run` (typecheck mode); never executed.
 */

import { type Effect, Schema } from "effect";
import type { Headers as HttpHeaders, HttpClient } from "effect/http";
import { describe, expectTypeOf, it } from "vitest";
import {
	delResponse,
	type FetcherResponse,
	get,
	getResponse,
	head,
	headResponse,
	optionsResponse,
	patchResponse,
	postResponse,
	putResponse,
	type FetcherFailure,
} from "../src/index.js";

const URL = "https://api.test/items";
const Item = Schema.Struct({ id: Schema.Number });
interface User {
	readonly name: string;
}

type Result<A> = Effect.Effect<A, FetcherFailure, HttpClient.HttpClient>;

describe("the *Response verbs", () => {
	it("resolve to a FetcherResponse of the plain verb's type", () => {
		expectTypeOf(getResponse(URL)).toEqualTypeOf<Result<FetcherResponse<unknown>>>();
		expectTypeOf(getResponse<User>(URL)).toEqualTypeOf<Result<FetcherResponse<User>>>();
		expectTypeOf(postResponse<User>(URL, { name: "a" })).toEqualTypeOf<
			Result<FetcherResponse<User>>
		>();
		expectTypeOf(putResponse<User>(URL, { name: "a" })).toEqualTypeOf<
			Result<FetcherResponse<User>>
		>();
		expectTypeOf(patchResponse<User>(URL, { name: "a" })).toEqualTypeOf<
			Result<FetcherResponse<User>>
		>();
		expectTypeOf(delResponse<User>(URL)).toEqualTypeOf<Result<FetcherResponse<User>>>();
		expectTypeOf(optionsResponse<User>(URL)).toEqualTypeOf<Result<FetcherResponse<User>>>();
	});

	it("type the data with the schema", () => {
		const shaped = { id: 1 } as const;
		expectTypeOf(getResponse(URL, { schema: Item })).toEqualTypeOf<
			Result<FetcherResponse<{ readonly id: number }>>
		>();
		expectTypeOf(postResponse(URL, shaped, { schema: Item })).toEqualTypeOf<
			Result<FetcherResponse<{ readonly id: number }>>
		>();
		expectTypeOf(delResponse(URL, { schema: Item })).toEqualTypeOf<
			Result<FetcherResponse<{ readonly id: number }>>
		>();
	});

	it("take the plain verbs' body overloads", () => {
		postResponse(URL, new Uint8Array([1]), { bodyType: "raw" });
		putResponse(URL, new Blob(["x"]), { bodyType: "raw", schema: Item });
		patchResponse(URL, new URLSearchParams("a=1"), { bodyType: "urlencoded" });
		// @ts-expect-error bytes would be sent as JSON
		postResponse(URL, new Uint8Array([1]));
		// @ts-expect-error a Blob would be sent as text
		putResponse(URL, new Blob([]), { bodyType: "text" });
	});

	it("give headResponse no data and no schema", () => {
		expectTypeOf(headResponse(URL)).toEqualTypeOf<Result<FetcherResponse<void>>>();
		// @ts-expect-error a HEAD response has no body to validate
		headResponse(URL, { schema: Item });
	});

	it("describe the response", () => {
		expectTypeOf<FetcherResponse<User>>().toEqualTypeOf<{
			readonly data: User;
			readonly status: number;
			readonly headers: HttpHeaders.Headers;
			readonly url: string;
			readonly finalUrl: string;
			readonly redirected: boolean;
			readonly durationMs: number;
			readonly attempts: number;
			readonly traceId?: string | undefined;
		}>();
		expectTypeOf<FetcherResponse<User, 200>["status"]>().toEqualTypeOf<200>();
	});
});

describe("the plain verbs", () => {
	it("keep resolving to the data alone", () => {
		expectTypeOf(get<User>(URL)).toEqualTypeOf<Result<User>>();
		expectTypeOf(get(URL, { schema: Item })).toEqualTypeOf<Result<{ readonly id: number }>>();
	});

	it("give head() the response with no data, as headResponse() has, and no schema", () => {
		expectTypeOf(head(URL)).toEqualTypeOf<Result<FetcherResponse<void>>>();
		expectTypeOf(head).toEqualTypeOf(headResponse);
		// @ts-expect-error a HEAD response has no body to validate
		head(URL, { schema: Item });
	});
});
