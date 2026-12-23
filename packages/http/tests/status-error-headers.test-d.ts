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
 * Compile-time checks for a status failure's headers: `FetcherError.headers` is
 * an optional, read-only record of the names in `STATUS_ERROR_HEADERS`, and the
 * safe JSON form has no `headers`. Checked by `vitest run` (typecheck mode);
 * never executed.
 */

import { describe, expectTypeOf, it } from "vitest";
import {
	FetcherError,
	type FetcherErrorHeaders,
	type FetcherErrorMetadata,
	type FetcherErrorSafeJSON,
	STATUS_ERROR_HEADERS,
	type StatusErrorHeaderName,
} from "../src/index.js";

describe("STATUS_ERROR_HEADERS", () => {
	it("is a read-only tuple of the lowercase names", () => {
		expectTypeOf(STATUS_ERROR_HEADERS).toEqualTypeOf<
			readonly [
				"cache-control",
				"content-type",
				"etag",
				"last-modified",
				"link",
				"location",
				"retry-after",
			]
		>();
		expectTypeOf<StatusErrorHeaderName>().toEqualTypeOf<
			| "cache-control"
			| "content-type"
			| "etag"
			| "last-modified"
			| "link"
			| "location"
			| "retry-after"
		>();
	});
});

describe("FetcherErrorHeaders", () => {
	it("maps each name to an optional string", () => {
		expectTypeOf<FetcherErrorHeaders>().toEqualTypeOf<{
			readonly "cache-control"?: string;
			readonly "content-type"?: string;
			readonly etag?: string;
			readonly "last-modified"?: string;
			readonly link?: string;
			readonly location?: string;
			readonly "retry-after"?: string;
		}>();
	});

	it("takes no other name", () => {
		// @ts-expect-error: `set-cookie` is not a kept header.
		const headers: FetcherErrorHeaders = { "set-cookie": "a=b" };
		expectTypeOf(headers).toEqualTypeOf<FetcherErrorHeaders>();
	});

	it("is read-only", () => {
		const error = new FetcherError("HTTP 304", "https://api.test", 304);
		if (error.headers !== undefined) {
			// @ts-expect-error: the headers are read-only.
			error.headers.etag = '"v1"';
		}
	});
});

describe("FetcherError", () => {
	it("has optional headers, read from a 304 by name", () => {
		const error = new FetcherError("HTTP 304", "https://api.test", 304);
		expectTypeOf(error.headers).toEqualTypeOf<FetcherErrorHeaders | undefined>();
		expectTypeOf(error.headers?.etag).toEqualTypeOf<string | undefined>();
	});

	it("takes headers in its metadata", () => {
		expectTypeOf<FetcherErrorMetadata["headers"]>().toEqualTypeOf<
			FetcherErrorHeaders | undefined
		>();
	});

	it("leaves headers out of its safe JSON form", () => {
		expectTypeOf<FetcherErrorSafeJSON>().not.toHaveProperty("headers");
	});
});
