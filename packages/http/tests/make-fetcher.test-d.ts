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
 * Compile-time checks for `makeFetcher`: each verb of a client has the type of
 * the package's verb of the same name, so a schema, a `responseType` or a
 * `bodyType` types a client's call as it types a plain one, and the defaults
 * refuse the options that type one call. Checked by `vitest run` (typecheck
 * mode); never executed.
 */

import { type Effect, Schema } from "effect";
import type { HttpClient } from "effect/http";
import { describe, expectTypeOf, it } from "vitest";
import {
	type del,
	type delResponse,
	type Fetcher,
	type FetcherDefaults,
	type FetcherError,
	type FetcherResponse,
	type FetcherValidationError,
	type fetcher,
	type get,
	type getResponse,
	type head,
	type headResponse,
	makeFetcher,
	type options,
	type optionsResponse,
	type patch,
	type patchResponse,
	type post,
	type postResponse,
	type put,
	type putResponse,
} from "../src/index.js";

const URL = "https://api.test/items";
const Item = Schema.Struct({ id: Schema.Number });
interface User {
	readonly name: string;
}

type Result<A> = Effect.Effect<A, FetcherError | FetcherValidationError, HttpClient.HttpClient>;

const client = makeFetcher({ baseUrl: "https://api.test", retries: 1 });

describe("makeFetcher", () => {
	it("returns a Fetcher whose verbs are the package's", () => {
		expectTypeOf(client).toEqualTypeOf<Fetcher>();
		expectTypeOf(client.fetcher).toEqualTypeOf<typeof fetcher>();
		expectTypeOf(client.get).toEqualTypeOf<typeof get>();
		expectTypeOf(client.post).toEqualTypeOf<typeof post>();
		expectTypeOf(client.put).toEqualTypeOf<typeof put>();
		expectTypeOf(client.patch).toEqualTypeOf<typeof patch>();
		expectTypeOf(client.del).toEqualTypeOf<typeof del>();
		expectTypeOf(client.options).toEqualTypeOf<typeof options>();
		expectTypeOf(client.head).toEqualTypeOf<typeof head>();
		expectTypeOf(client.getResponse).toEqualTypeOf<typeof getResponse>();
		expectTypeOf(client.postResponse).toEqualTypeOf<typeof postResponse>();
		expectTypeOf(client.putResponse).toEqualTypeOf<typeof putResponse>();
		expectTypeOf(client.patchResponse).toEqualTypeOf<typeof patchResponse>();
		expectTypeOf(client.delResponse).toEqualTypeOf<typeof delResponse>();
		expectTypeOf(client.optionsResponse).toEqualTypeOf<typeof optionsResponse>();
		expectTypeOf(client.headResponse).toEqualTypeOf<typeof headResponse>();
	});

	it("types a call by its schema, responseType or type argument", () => {
		expectTypeOf(client.get(URL, { schema: Item })).toEqualTypeOf<
			Result<{ readonly id: number }>
		>();
		expectTypeOf(client.get(URL, { responseType: "text" })).toEqualTypeOf<Result<string>>();
		expectTypeOf(client.get<User>(URL)).toEqualTypeOf<Result<User>>();
		expectTypeOf(client.getResponse<User>(URL)).toEqualTypeOf<Result<FetcherResponse<User>>>();
		expectTypeOf(client.headResponse(URL)).toEqualTypeOf<Result<FetcherResponse<void>>>();
	});

	it("ties a body to its bodyType, as the plain verbs do", () => {
		client.put(URL, new Blob(["x"]), { bodyType: "raw" });
		// @ts-expect-error: a Blob is a raw body, not JSON.
		client.put(URL, new Blob(["x"]), { bodyType: "json" });
	});

	it("is read-only", () => {
		// @ts-expect-error: a client's verbs cannot be replaced.
		client.get = client.post as never;
	});
});

describe("FetcherDefaults", () => {
	it("takes the options a client can default", () => {
		makeFetcher({
			allowedHosts: ["api.test"],
			future: { terminalOnError: true },
			headers: { "x-team": "core" },
			idempotencyKey: true,
			onError: (error) => {
				expectTypeOf(error).toEqualTypeOf<unknown>();
			},
			originHeaders: { "https://api.test": { authorization: "Bearer x" } },
			signal: new AbortController().signal,
		});
	});

	it("refuses the options that type one call, and a shared idempotency key", () => {
		// @ts-expect-error: a schema types one call's result.
		makeFetcher({ schema: Item });
		// @ts-expect-error: a responseType types one call's result.
		makeFetcher({ responseType: "text" });
		// @ts-expect-error: a bodyType types one call's body.
		makeFetcher({ bodyType: "raw" });
		// @ts-expect-error: a fixed key would be shared by every call.
		makeFetcher({ idempotencyKey: "order-1" });
		expectTypeOf<FetcherDefaults["idempotencyKey"]>().toEqualTypeOf<true | undefined>();
	});
});
