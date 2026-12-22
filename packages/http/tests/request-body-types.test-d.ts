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
 * Compile-time checks for the `bodyType: "raw"` and `"urlencoded"` overloads:
 * bytes, `Blob`s and `URLSearchParams` are accepted only with the `bodyType`
 * that sends them, results keep their types, and 3.x calls still compile.
 * Checked by `vitest run` (typecheck mode); never executed.
 */

import { type Effect, Schema } from "effect";
import type { HttpClient } from "effect/http";
import { describe, expectTypeOf, it } from "vitest";
import {
	type FetcherError,
	type FetcherOptions,
	type FetcherValidationError,
	fetcher,
	patch,
	post,
	put,
	type RawBody,
	type UrlEncodedBody,
} from "../src/index.js";

const URL = "https://api.test/upload";
const bytes = new Uint8Array([1, 2]);
const User = Schema.Struct({ id: Schema.Number });

type Result<A> = Effect.Effect<A, FetcherError | FetcherValidationError, HttpClient.HttpClient>;

describe("raw and URL-encoded body overloads", () => {
	it("accept every raw body with bodyType: 'raw'", () => {
		post(URL, "<a/>", { bodyType: "raw" });
		post(URL, bytes, { bodyType: "raw" });
		post(URL, bytes.buffer, { bodyType: "raw" });
		post(URL, new DataView(bytes.buffer), { bodyType: "raw" });
		post(URL, new Blob(["x"]), { bodyType: "raw" });
		post(URL, new File(["x"], "x.txt"), { bodyType: "raw" });
		put(URL, new Float64Array(1), { bodyType: "raw" });
		patch(URL, bytes, { bodyType: "raw" });
		fetcher(URL, "POST", { bodyType: "raw" }, undefined, bytes);
		fetcher(URL, "PUT", { bodyType: "raw" }, { v: 1 }, new Blob([]));
		expectTypeOf<Uint16Array>().toExtend<RawBody>();
	});

	it("accept every URL-encoded body with bodyType: 'urlencoded'", () => {
		post(URL, new URLSearchParams("a=1"), { bodyType: "urlencoded" });
		post(
			URL,
			{ a: "1", n: 2, ok: true, list: [1, "x", false], skip: null, none: undefined },
			{ bodyType: "urlencoded" },
		);
		put(URL, new URLSearchParams(), { bodyType: "urlencoded" });
		patch(URL, { a: "1" }, { bodyType: "urlencoded" });
		fetcher(URL, "PATCH", { bodyType: "urlencoded" }, undefined, new URLSearchParams());
		expectTypeOf<URLSearchParams>().toExtend<UrlEncodedBody>();
	});

	it("refuse bytes, Blobs and forms without the bodyType that sends them", () => {
		// @ts-expect-error bytes would be sent as JSON
		post(URL, bytes);
		// @ts-expect-error bytes would be sent as JSON
		post(URL, bytes, { bodyType: "json" });
		// @ts-expect-error a Blob would be sent as text
		put(URL, new Blob([]), { bodyType: "text" });
		// @ts-expect-error a URLSearchParams is not a raw body
		post(URL, new URLSearchParams(), { bodyType: "raw" });
		// @ts-expect-error bytes are not a form
		patch(URL, bytes, { bodyType: "urlencoded" });
		// @ts-expect-error a nested record is not a form, and not JSON with a Date in it
		post(URL, { at: new Date() }, { bodyType: "urlencoded" });
		// @ts-expect-error fetcher() checks its body argument too
		fetcher(URL, "POST", { bodyType: "json" }, undefined, bytes);
		// @ts-expect-error a GET call takes no body
		fetcher(URL, "GET", { bodyType: "raw" }, undefined, bytes);
	});

	it("leave JSON-shaped bodies to the run-time check, so options typed FetcherOptions keep compiling", () => {
		// Narrowing the JSON overloads to exclude "raw" and "urlencoded" would break
		// 3.x wrappers that forward a `FetcherOptions<T>` value. These compile, and
		// fail before sending with `body-type-mismatch`.
		post(URL, { a: { b: 1 } }, { bodyType: "urlencoded" });
		post(URL, { a: 1 }, { bodyType: "raw" });
		post(URL, "a=1", { bodyType: "urlencoded" });
	});

	it("keep the result type, with or without a schema", () => {
		expectTypeOf(post<{ id: number }>(URL, bytes, { bodyType: "raw" })).toEqualTypeOf<
			Result<{ id: number }>
		>();
		expectTypeOf(post(URL, bytes, { bodyType: "raw", schema: User })).toEqualTypeOf<
			Result<{ readonly id: number }>
		>();
		expectTypeOf(
			put(URL, new URLSearchParams(), { bodyType: "urlencoded", schema: User }),
		).toEqualTypeOf<Result<{ readonly id: number }>>();
		expectTypeOf(
			fetcher(URL, "POST", { bodyType: "raw", schema: User }, undefined, bytes),
		).toEqualTypeOf<Result<{ readonly id: number }>>();
		expectTypeOf(post(URL, bytes, { bodyType: "raw" })).toEqualTypeOf<Result<unknown>>();
	});

	it("keep 3.x calls compiling", () => {
		const forward = <T>(options: FetcherOptions<T>) => post(URL, { a: 1 }, options);
		expectTypeOf(forward<string>({})).toEqualTypeOf<Result<string>>();
		post(URL, { a: 1 });
		post(URL, "text", { bodyType: "text" });
		post(URL, new FormData(), { bodyType: "form" });
		expectTypeOf(post(URL, { a: 1 }, { schema: User })).toEqualTypeOf<
			Result<{ readonly id: number }>
		>();
	});
});
