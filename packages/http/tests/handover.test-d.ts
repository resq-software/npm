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

/**
 * Compile-time checks for `withResponse` and `getStream`: what they resolve to
 * and need, the response's readers, the options they refuse, and a client's
 * methods. Checked by `vitest run` (typecheck mode); never executed.
 */

import { Effect, Schema, type Scope, type Stream } from "effect";
import type { HttpClient } from "effect/http";
import { describe, expectTypeOf, it } from "vitest";
import {
	type FetcherFailure,
	type FetcherErrorReason,
	type getStream,
	makeFetcher,
	type StreamedResponse,
	type StreamOptions,
	type withResponse,
} from "../src/index.js";
import * as http from "../src/index.js";

const URL = "https://api.test/items";

class Missing {
	readonly _tag = "Missing";
}

describe("withResponse", () => {
	it("resolves to what the callback resolves to, failing with its failures or the call's", () => {
		const read = http.withResponse(URL, (res) => res.text());
		expectTypeOf(read).toEqualTypeOf<
			Effect.Effect<string, FetcherFailure, HttpClient.HttpClient>
		>();

		const own = http.withResponse(URL, { retries: 1 }, () => Effect.fail(new Missing()));
		expectTypeOf(own).toEqualTypeOf<
			Effect.Effect<never, Missing | FetcherFailure, HttpClient.HttpClient>
		>();
	});

	it("keeps what the callback needs, a Scope included", () => {
		const scoped = http.withResponse(URL, () =>
			Effect.asVoid(Effect.acquireRelease(Effect.void, () => Effect.void)),
		);
		expectTypeOf(scoped).toEqualTypeOf<
			Effect.Effect<void, FetcherFailure, HttpClient.HttpClient | Scope.Scope>
		>();
	});

	it("types the response's readers", () => {
		http.withResponse(URL, (res) => {
			expectTypeOf(res).toEqualTypeOf<StreamedResponse>();
			expectTypeOf(res.status).toEqualTypeOf<number>();
			expectTypeOf(res.header("etag")).toEqualTypeOf<string | undefined>();
			expectTypeOf(res.bytes()).toEqualTypeOf<Effect.Effect<Uint8Array, FetcherFailure>>();
			expectTypeOf(res.text()).toEqualTypeOf<Effect.Effect<string, FetcherFailure>>();
			expectTypeOf(res.json()).toEqualTypeOf<Effect.Effect<unknown, FetcherFailure>>();
			expectTypeOf(res.valid(Schema.Struct({ id: Schema.Number }))).toEqualTypeOf<
				Effect.Effect<{ readonly id: number }, FetcherFailure>
			>();
			expectTypeOf(res.stream).toEqualTypeOf<Stream.Stream<Uint8Array, FetcherFailure>>();
			return Effect.void;
		});
	});

	it("refuses schema, responseType and a body on GET", () => {
		// @ts-expect-error -- the body is read through the response, not decoded by the call
		http.withResponse(URL, { schema: Schema.String }, (res) => res.text());
		// @ts-expect-error -- as above
		http.withResponse(URL, { responseType: "text" }, (res) => res.text());
		// @ts-expect-error -- a GET takes no body
		http.withResponse(URL, { body: { a: 1 } }, (res) => res.text());
		http.withResponse(URL, { method: "POST", body: { a: 1 } }, (res) => res.text());
		http.withResponse(URL, { method: "PUT", bodyType: "raw", body: new Uint8Array(1) }, (res) =>
			res.text(),
		);
	});

	it("refuses schema and responseType on an options object built elsewhere, too", () => {
		// A non-literal object skips excess-property checks: the fields are typed
		// `undefined` so a set one is still refused.
		const decoded = { retries: 1, responseType: "text" as const };
		const validated = { retries: 1, schema: Schema.String };
		// @ts-expect-error -- responseType is not taken
		http.withResponse(URL, decoded, (res) => res.text());
		// @ts-expect-error -- schema is not taken
		http.withResponse(URL, validated, (res) => res.text());
		// @ts-expect-error -- as above, for getStream
		http.getStream(URL, decoded);
		// @ts-expect-error -- as above
		http.getStream(URL, validated);
		const unset = { retries: 1, schema: undefined, responseType: undefined };
		http.withResponse(URL, unset, (res) => res.text());
		http.getStream(URL, unset);
	});
});

describe("getStream", () => {
	it("resolves to the body as a stream and needs a Scope", () => {
		expectTypeOf(http.getStream(URL)).toEqualTypeOf<
			Effect.Effect<
				Stream.Stream<Uint8Array, FetcherFailure>,
				FetcherFailure,
				HttpClient.HttpClient | Scope.Scope
			>
		>();
		expectTypeOf<Parameters<typeof getStream>[1]>().toEqualTypeOf<StreamOptions | undefined>();
	});
});

describe("a client's", () => {
	it("has withResponse and getStream typed as the package's", () => {
		const client = makeFetcher({ retries: 1 });
		expectTypeOf(client.withResponse).toEqualTypeOf<typeof withResponse>();
		expectTypeOf(client.getStream).toEqualTypeOf<typeof getStream>();
	});
});

describe("the new reasons", () => {
	it("are FetcherErrorReasons", () => {
		expectTypeOf<"body-consumed">().toExtend<FetcherErrorReason>();
		expectTypeOf<"response-closed">().toExtend<FetcherErrorReason>();
	});
});
