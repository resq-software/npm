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
 * @fileoverview The fetcher's entry points: {@link fetcher} and its verb helpers
 * (`get`, `post`, `put`, `patch`, `del`, `options`, `head`). Each returns a cold
 * Effect that runs the pre-flight checks, then sends the request with retry,
 * timeouts, checked redirects and optional Schema validation, failing with a
 * structured {@link FetcherError} or {@link FetcherValidationError}.
 *
 * @module @resq-systems/http/fetcher
 */

import type { Effect, Schema } from "effect";
import type { HttpClient } from "effect/http";
import type { FetcherError, FetcherValidationError } from "./errors.js";
import type { EncodableBody } from "./request-body.js";
import { BODY_OPTION, dataOf, runFetch } from "./run-fetch.js";
import type {
	BodyOptions,
	FetcherOptions,
	HttpMethod,
	ModeFromOptions,
	QueryParams,
	RawBody,
	RequestBody,
	ResponseData,
	SyncSchema,
	TypedResponseType,
	UrlEncodedBody,
} from "./types.js";

//#region Public API

// --- Overloaded function signatures for type safety with effect/Schema ---

export function fetcher<R extends TypedResponseType, _Mode extends ModeFromOptions>(
	input: string,
	method: "GET" | undefined,
	options: FetcherOptions<ResponseData<R>> & {
		readonly responseType: R;
		readonly schema?: undefined;
	},
	params?: QueryParams,
): Effect.Effect<ResponseData<R>, FetcherError | FetcherValidationError, HttpClient.HttpClient>;

export function fetcher<T = unknown>(
	input: string,
	// `| undefined` is not redundant. Spelled `method?: "GET"`, this overload wins
	// TypeScript's first (subtype) pass over the typed one above, whose `method`
	// includes `undefined`, and a literal `responseType` would type as `unknown`.
	method?: "GET" | undefined,
	options?: FetcherOptions<T>,
	params?: QueryParams,
): Effect.Effect<T, FetcherError | FetcherValidationError, HttpClient.HttpClient>;

export function fetcher<S extends SyncSchema<Schema.Schema.Type<S>>>(
	input: string,
	method: "GET",
	options: FetcherOptions<Schema.Schema.Type<S>> & { schema: S },
	params?: QueryParams,
): Effect.Effect<
	Schema.Schema.Type<S>,
	FetcherError | FetcherValidationError,
	HttpClient.HttpClient
>;

export function fetcher<R extends TypedResponseType, _Mode extends ModeFromOptions>(
	input: string,
	method: "POST" | "PUT" | "PATCH",
	options: FetcherOptions<ResponseData<R>> & {
		readonly responseType: R;
		readonly schema?: undefined;
	},
	params?: QueryParams,
	body?: RequestBody,
): Effect.Effect<ResponseData<R>, FetcherError | FetcherValidationError, HttpClient.HttpClient>;

export function fetcher<T = unknown>(
	input: string,
	method: "POST" | "PUT" | "PATCH",
	options?: FetcherOptions<T>,
	params?: QueryParams,
	body?: RequestBody,
): Effect.Effect<T, FetcherError | FetcherValidationError, HttpClient.HttpClient>;

export function fetcher<S extends SyncSchema<Schema.Schema.Type<S>>>(
	input: string,
	method: "POST" | "PUT" | "PATCH",
	options: FetcherOptions<Schema.Schema.Type<S>> & { schema: S },
	params?: QueryParams,
	body?: RequestBody,
): Effect.Effect<
	Schema.Schema.Type<S>,
	FetcherError | FetcherValidationError,
	HttpClient.HttpClient
>;

export function fetcher<R extends TypedResponseType, _Mode extends ModeFromOptions>(
	input: string,
	method: "POST" | "PUT" | "PATCH",
	options: FetcherOptions<ResponseData<R>> & {
		readonly bodyType: "raw";
		readonly responseType: R;
		readonly schema?: undefined;
	},
	params?: QueryParams,
	body?: RawBody,
): Effect.Effect<ResponseData<R>, FetcherError | FetcherValidationError, HttpClient.HttpClient>;

export function fetcher<T = unknown>(
	input: string,
	method: "POST" | "PUT" | "PATCH",
	options: FetcherOptions<T> & { readonly bodyType: "raw" },
	params?: QueryParams,
	body?: RawBody,
): Effect.Effect<T, FetcherError | FetcherValidationError, HttpClient.HttpClient>;

export function fetcher<S extends SyncSchema<Schema.Schema.Type<S>>>(
	input: string,
	method: "POST" | "PUT" | "PATCH",
	options: FetcherOptions<Schema.Schema.Type<S>> & { readonly bodyType: "raw"; schema: S },
	params?: QueryParams,
	body?: RawBody,
): Effect.Effect<
	Schema.Schema.Type<S>,
	FetcherError | FetcherValidationError,
	HttpClient.HttpClient
>;

export function fetcher<R extends TypedResponseType, _Mode extends ModeFromOptions>(
	input: string,
	method: "POST" | "PUT" | "PATCH",
	options: FetcherOptions<ResponseData<R>> & {
		readonly bodyType: "urlencoded";
		readonly responseType: R;
		readonly schema?: undefined;
	},
	params?: QueryParams,
	body?: UrlEncodedBody,
): Effect.Effect<ResponseData<R>, FetcherError | FetcherValidationError, HttpClient.HttpClient>;

export function fetcher<T = unknown>(
	input: string,
	method: "POST" | "PUT" | "PATCH",
	options: FetcherOptions<T> & { readonly bodyType: "urlencoded" },
	params?: QueryParams,
	body?: UrlEncodedBody,
): Effect.Effect<T, FetcherError | FetcherValidationError, HttpClient.HttpClient>;

export function fetcher<S extends SyncSchema<Schema.Schema.Type<S>>>(
	input: string,
	method: "POST" | "PUT" | "PATCH",
	options: FetcherOptions<Schema.Schema.Type<S>> & { readonly bodyType: "urlencoded"; schema: S },
	params?: QueryParams,
	body?: UrlEncodedBody,
): Effect.Effect<
	Schema.Schema.Type<S>,
	FetcherError | FetcherValidationError,
	HttpClient.HttpClient
>;

export function fetcher<R extends TypedResponseType, _Mode extends ModeFromOptions>(
	input: string,
	method: "DELETE" | "OPTIONS" | "HEAD",
	options: FetcherOptions<ResponseData<R>> & {
		readonly responseType: R;
		readonly schema?: undefined;
	},
	params?: QueryParams,
): Effect.Effect<ResponseData<R>, FetcherError | FetcherValidationError, HttpClient.HttpClient>;

export function fetcher<T = unknown>(
	input: string,
	method: "DELETE" | "OPTIONS" | "HEAD",
	options?: FetcherOptions<T>,
	params?: QueryParams,
): Effect.Effect<T, FetcherError | FetcherValidationError, HttpClient.HttpClient>;

/**
 * Effect-based HTTP client with retry, timeout, schema validation,
 * and structured error handling.
 *
 * Resolves a relative path against {@link FetcherOptions.baseUrl}, or by
 * default against the runtime-detected base URL (`VITE_SITE_URL`, then
 * `SITE_URL`, falling back to `http://localhost:5173` server-side; no
 * prefix in the browser). Appends `params` to the URL's query string
 * (before any fragment, joined with `&` to an existing query), picks the
 * body encoding (`json` / `text` / `form`) per `options.bodyType`, and
 * runs the request through `HttpClient` with exponential-backoff retry on
 * failure.
 *
 * On 4xx/5xx, timeout, transport, or body-parse failure: fails with
 * {@link FetcherError}. When `options.schema` is supplied and the
 * response body decodes against it: returns the typed value;
 * otherwise: fails with {@link FetcherValidationError}.
 *
 * Prefer the verb-specific helpers ({@link get}, {@link post},
 * {@link put}, {@link patch}, {@link del}, {@link options},
 * {@link head}) — they have nicer overloads and avoid you specifying
 * the method string by hand. Reach for `fetcher` directly only when
 * the method is dynamic.
 *
 * Failure is signalled through the `Effect` error channel (a failed
 * effect), never a resolved error-shaped value. The returned effect is
 * a cold description: building it performs no I/O and reads nothing
 * (no environment, globals or `baseUrl` function), and each `runFork`/
 * `runPromise` resolves and executes an independent request, so the
 * same effect value may be run concurrently. Cancel by interrupting the
 * fiber, or with `options.signal`, which fails the call as `aborted` (see
 * {@link FetcherOptions.signal}). The `timeout` applies per attempt, so
 * a retried call can outlive a single `timeout` window. As side
 * effects, a run performs network I/O, reads the runtime environment
 * and base-URL globals (or calls `options.baseUrl`), and invokes
 * `options.onError` — possibly more than once, or exactly once per failed
 * call under `future.terminalOnError` (see {@link FetcherOptions.onError}).
 *
 * @typeParam T - Response shape inferred from `options.schema` when
 *   provided, otherwise `unknown`.
 *
 * @param input - URL or path. Absolute (`http(s)://…`) is used
 *   verbatim; relative paths are joined to the resolved base URL. Under
 *   `future.strictUrls` an input naming another scheme (`file:`, `data:`, ...)
 *   fails pre-flight as `scheme-not-allowed`.
 * @param method - HTTP verb. Defaults to `"GET"`.
 * @param options - {@link FetcherOptions} (retries, timeout, headers,
 *   schema, abort signal, …).
 * @param params - Optional query parameters. Array values are
 *   serialised as repeated keys.
 * @param body - Optional request body for POST/PUT/PATCH. Encoded
 *   per `options.bodyType` (default `"json"`). Under `future.strictBody` it is
 *   also sent with DELETE and OPTIONS, refused with GET and HEAD, and `null` is
 *   sent rather than dropped (see {@link FutureOptions.strictBody}).
 *
 * @returns An `Effect` that yields the parsed (and optionally
 *   schema-validated) response or fails with `FetcherError |
 *   FetcherValidationError`. Requires `HttpClient.HttpClient` in
 *   the Effect environment.
 */
export function fetcher<T = unknown>(
	input: string,
	method: HttpMethod = "GET",
	options: FetcherOptions<T> = {},
	params?: QueryParams,
	body?: EncodableBody,
): Effect.Effect<T, FetcherError | FetcherValidationError, HttpClient.HttpClient> {
	return dataOf(runFetch(input, method, options, params, body));
}

export function get<R extends TypedResponseType, _Mode extends ModeFromOptions>(
	url: string,
	options: FetcherOptions<ResponseData<R>> & {
		readonly responseType: R;
		readonly schema?: undefined;
	},
	params?: QueryParams,
): Effect.Effect<ResponseData<R>, FetcherError | FetcherValidationError, HttpClient.HttpClient>;

export function get<T = unknown>(
	url: string,
	options?: FetcherOptions<T>,
	params?: QueryParams,
): Effect.Effect<T, FetcherError | FetcherValidationError, HttpClient.HttpClient>;

export function get<S extends SyncSchema<Schema.Schema.Type<S>>>(
	url: string,
	options: FetcherOptions<Schema.Schema.Type<S>> & { schema: S },
	params?: QueryParams,
): Effect.Effect<
	Schema.Schema.Type<S>,
	FetcherError | FetcherValidationError,
	HttpClient.HttpClient
>;

/**
 * Issue an HTTP GET. Convenience wrapper around {@link fetcher}.
 *
 * @example Untyped
 * ```ts
 * const data = yield* get<User[]>("/api/users");
 * ```
 *
 * @example Schema-validated
 * ```ts
 * const users = yield* get("/api/users", { schema: UserListSchema });
 * ```
 */
export function get<T = unknown>(url: string, options?: FetcherOptions<T>, params?: QueryParams) {
	return fetcher<T>(url, "GET", options, params);
}

export function post<R extends TypedResponseType, _Mode extends ModeFromOptions>(
	url: string,
	body: RequestBody | undefined,
	options: FetcherOptions<ResponseData<R>> & {
		readonly responseType: R;
		readonly schema?: undefined;
	},
	params?: QueryParams,
): Effect.Effect<ResponseData<R>, FetcherError | FetcherValidationError, HttpClient.HttpClient>;

export function post<T = unknown>(
	url: string,
	body?: RequestBody,
	options?: FetcherOptions<T>,
	params?: QueryParams,
): Effect.Effect<T, FetcherError | FetcherValidationError, HttpClient.HttpClient>;

export function post<S extends SyncSchema<Schema.Schema.Type<S>>>(
	url: string,
	body: RequestBody,
	options: FetcherOptions<Schema.Schema.Type<S>> & { schema: S },
	params?: QueryParams,
): Effect.Effect<
	Schema.Schema.Type<S>,
	FetcherError | FetcherValidationError,
	HttpClient.HttpClient
>;

export function post<R extends TypedResponseType, _Mode extends ModeFromOptions>(
	url: string,
	body: RawBody,
	options: FetcherOptions<ResponseData<R>> & {
		readonly bodyType: "raw";
		readonly responseType: R;
		readonly schema?: undefined;
	},
	params?: QueryParams,
): Effect.Effect<ResponseData<R>, FetcherError | FetcherValidationError, HttpClient.HttpClient>;

export function post<T = unknown>(
	url: string,
	body: RawBody,
	options: FetcherOptions<T> & { readonly bodyType: "raw" },
	params?: QueryParams,
): Effect.Effect<T, FetcherError | FetcherValidationError, HttpClient.HttpClient>;

export function post<S extends SyncSchema<Schema.Schema.Type<S>>>(
	url: string,
	body: RawBody,
	options: FetcherOptions<Schema.Schema.Type<S>> & { readonly bodyType: "raw"; schema: S },
	params?: QueryParams,
): Effect.Effect<
	Schema.Schema.Type<S>,
	FetcherError | FetcherValidationError,
	HttpClient.HttpClient
>;

export function post<R extends TypedResponseType, _Mode extends ModeFromOptions>(
	url: string,
	body: UrlEncodedBody,
	options: FetcherOptions<ResponseData<R>> & {
		readonly bodyType: "urlencoded";
		readonly responseType: R;
		readonly schema?: undefined;
	},
	params?: QueryParams,
): Effect.Effect<ResponseData<R>, FetcherError | FetcherValidationError, HttpClient.HttpClient>;

export function post<T = unknown>(
	url: string,
	body: UrlEncodedBody,
	options: FetcherOptions<T> & { readonly bodyType: "urlencoded" },
	params?: QueryParams,
): Effect.Effect<T, FetcherError | FetcherValidationError, HttpClient.HttpClient>;

export function post<S extends SyncSchema<Schema.Schema.Type<S>>>(
	url: string,
	body: UrlEncodedBody,
	options: FetcherOptions<Schema.Schema.Type<S>> & { readonly bodyType: "urlencoded"; schema: S },
	params?: QueryParams,
): Effect.Effect<
	Schema.Schema.Type<S>,
	FetcherError | FetcherValidationError,
	HttpClient.HttpClient
>;

/**
 * Issue an HTTP POST with a JSON body (or text/form when overridden
 * via `options.bodyType`). Convenience wrapper around {@link fetcher}.
 *
 * @example
 * ```ts
 * const created = yield* post<User>("/api/users", { name: "Alice" });
 * ```
 */
export function post<T = unknown>(
	url: string,
	body?: EncodableBody,
	options: FetcherOptions<T> = {},
	params?: QueryParams,
): Effect.Effect<T, FetcherError | FetcherValidationError, HttpClient.HttpClient> {
	return dataOf(runFetch(url, "POST", options, params, body));
}

export function put<R extends TypedResponseType, _Mode extends ModeFromOptions>(
	url: string,
	body: RequestBody | undefined,
	options: FetcherOptions<ResponseData<R>> & {
		readonly responseType: R;
		readonly schema?: undefined;
	},
	params?: QueryParams,
): Effect.Effect<ResponseData<R>, FetcherError | FetcherValidationError, HttpClient.HttpClient>;

export function put<T = unknown>(
	url: string,
	body?: RequestBody,
	options?: FetcherOptions<T>,
	params?: QueryParams,
): Effect.Effect<T, FetcherError | FetcherValidationError, HttpClient.HttpClient>;

export function put<S extends SyncSchema<Schema.Schema.Type<S>>>(
	url: string,
	body: RequestBody,
	options: FetcherOptions<Schema.Schema.Type<S>> & { schema: S },
	params?: QueryParams,
): Effect.Effect<
	Schema.Schema.Type<S>,
	FetcherError | FetcherValidationError,
	HttpClient.HttpClient
>;

export function put<R extends TypedResponseType, _Mode extends ModeFromOptions>(
	url: string,
	body: RawBody,
	options: FetcherOptions<ResponseData<R>> & {
		readonly bodyType: "raw";
		readonly responseType: R;
		readonly schema?: undefined;
	},
	params?: QueryParams,
): Effect.Effect<ResponseData<R>, FetcherError | FetcherValidationError, HttpClient.HttpClient>;

export function put<T = unknown>(
	url: string,
	body: RawBody,
	options: FetcherOptions<T> & { readonly bodyType: "raw" },
	params?: QueryParams,
): Effect.Effect<T, FetcherError | FetcherValidationError, HttpClient.HttpClient>;

export function put<S extends SyncSchema<Schema.Schema.Type<S>>>(
	url: string,
	body: RawBody,
	options: FetcherOptions<Schema.Schema.Type<S>> & { readonly bodyType: "raw"; schema: S },
	params?: QueryParams,
): Effect.Effect<
	Schema.Schema.Type<S>,
	FetcherError | FetcherValidationError,
	HttpClient.HttpClient
>;

export function put<R extends TypedResponseType, _Mode extends ModeFromOptions>(
	url: string,
	body: UrlEncodedBody,
	options: FetcherOptions<ResponseData<R>> & {
		readonly bodyType: "urlencoded";
		readonly responseType: R;
		readonly schema?: undefined;
	},
	params?: QueryParams,
): Effect.Effect<ResponseData<R>, FetcherError | FetcherValidationError, HttpClient.HttpClient>;

export function put<T = unknown>(
	url: string,
	body: UrlEncodedBody,
	options: FetcherOptions<T> & { readonly bodyType: "urlencoded" },
	params?: QueryParams,
): Effect.Effect<T, FetcherError | FetcherValidationError, HttpClient.HttpClient>;

export function put<S extends SyncSchema<Schema.Schema.Type<S>>>(
	url: string,
	body: UrlEncodedBody,
	options: FetcherOptions<Schema.Schema.Type<S>> & { readonly bodyType: "urlencoded"; schema: S },
	params?: QueryParams,
): Effect.Effect<
	Schema.Schema.Type<S>,
	FetcherError | FetcherValidationError,
	HttpClient.HttpClient
>;

/**
 * Issue an HTTP PUT (full-resource replace). Convenience wrapper
 * around {@link fetcher}.
 */
export function put<T = unknown>(
	url: string,
	body?: EncodableBody,
	options: FetcherOptions<T> = {},
	params?: QueryParams,
): Effect.Effect<T, FetcherError | FetcherValidationError, HttpClient.HttpClient> {
	return dataOf(runFetch(url, "PUT", options, params, body));
}

export function patch<R extends TypedResponseType, _Mode extends ModeFromOptions>(
	url: string,
	body: RequestBody | undefined,
	options: FetcherOptions<ResponseData<R>> & {
		readonly responseType: R;
		readonly schema?: undefined;
	},
	params?: QueryParams,
): Effect.Effect<ResponseData<R>, FetcherError | FetcherValidationError, HttpClient.HttpClient>;

export function patch<T = unknown>(
	url: string,
	body?: RequestBody,
	options?: FetcherOptions<T>,
	params?: QueryParams,
): Effect.Effect<T, FetcherError | FetcherValidationError, HttpClient.HttpClient>;

export function patch<S extends SyncSchema<Schema.Schema.Type<S>>>(
	url: string,
	body: RequestBody,
	options: FetcherOptions<Schema.Schema.Type<S>> & { schema: S },
	params?: QueryParams,
): Effect.Effect<
	Schema.Schema.Type<S>,
	FetcherError | FetcherValidationError,
	HttpClient.HttpClient
>;

export function patch<R extends TypedResponseType, _Mode extends ModeFromOptions>(
	url: string,
	body: RawBody,
	options: FetcherOptions<ResponseData<R>> & {
		readonly bodyType: "raw";
		readonly responseType: R;
		readonly schema?: undefined;
	},
	params?: QueryParams,
): Effect.Effect<ResponseData<R>, FetcherError | FetcherValidationError, HttpClient.HttpClient>;

export function patch<T = unknown>(
	url: string,
	body: RawBody,
	options: FetcherOptions<T> & { readonly bodyType: "raw" },
	params?: QueryParams,
): Effect.Effect<T, FetcherError | FetcherValidationError, HttpClient.HttpClient>;

export function patch<S extends SyncSchema<Schema.Schema.Type<S>>>(
	url: string,
	body: RawBody,
	options: FetcherOptions<Schema.Schema.Type<S>> & { readonly bodyType: "raw"; schema: S },
	params?: QueryParams,
): Effect.Effect<
	Schema.Schema.Type<S>,
	FetcherError | FetcherValidationError,
	HttpClient.HttpClient
>;

export function patch<R extends TypedResponseType, _Mode extends ModeFromOptions>(
	url: string,
	body: UrlEncodedBody,
	options: FetcherOptions<ResponseData<R>> & {
		readonly bodyType: "urlencoded";
		readonly responseType: R;
		readonly schema?: undefined;
	},
	params?: QueryParams,
): Effect.Effect<ResponseData<R>, FetcherError | FetcherValidationError, HttpClient.HttpClient>;

export function patch<T = unknown>(
	url: string,
	body: UrlEncodedBody,
	options: FetcherOptions<T> & { readonly bodyType: "urlencoded" },
	params?: QueryParams,
): Effect.Effect<T, FetcherError | FetcherValidationError, HttpClient.HttpClient>;

export function patch<S extends SyncSchema<Schema.Schema.Type<S>>>(
	url: string,
	body: UrlEncodedBody,
	options: FetcherOptions<Schema.Schema.Type<S>> & { readonly bodyType: "urlencoded"; schema: S },
	params?: QueryParams,
): Effect.Effect<
	Schema.Schema.Type<S>,
	FetcherError | FetcherValidationError,
	HttpClient.HttpClient
>;

/**
 * Issue an HTTP PATCH (partial update). Convenience wrapper around
 * {@link fetcher}.
 */
export function patch<T = unknown>(
	url: string,
	body?: EncodableBody,
	options: FetcherOptions<T> = {},
	params?: QueryParams,
): Effect.Effect<T, FetcherError | FetcherValidationError, HttpClient.HttpClient> {
	return dataOf(runFetch(url, "PATCH", options, params, body));
}

export function del<R extends TypedResponseType, _Mode extends ModeFromOptions>(
	url: string,
	options: FetcherOptions<ResponseData<R>> &
		BodyOptions & {
			readonly responseType: R;
			readonly schema?: undefined;
		},
	params?: QueryParams,
): Effect.Effect<ResponseData<R>, FetcherError | FetcherValidationError, HttpClient.HttpClient>;

export function del<T = unknown>(
	url: string,
	options?: FetcherOptions<T> & BodyOptions,
	params?: QueryParams,
): Effect.Effect<T, FetcherError | FetcherValidationError, HttpClient.HttpClient>;

export function del<S extends SyncSchema<Schema.Schema.Type<S>>>(
	url: string,
	options: FetcherOptions<Schema.Schema.Type<S>> & BodyOptions & { schema: S },
	params?: QueryParams,
): Effect.Effect<
	Schema.Schema.Type<S>,
	FetcherError | FetcherValidationError,
	HttpClient.HttpClient
>;

/**
 * Issue an HTTP DELETE. Named `del` because `delete` is a reserved
 * keyword. Convenience wrapper around {@link fetcher}.
 *
 * A body goes in `options.body`, typed by `options.bodyType` (see
 * {@link BodyOptions}), and is sent under 4.0's rules whatever
 * `future.strictBody` says: only `undefined` means "no body", and `null` is sent
 * as the JSON document `null`.
 *
 * @example
 * ```ts
 * yield* del("/api/sessions", { body: { ids: [1, 2] } });
 * ```
 */
export function del<T = unknown>(
	url: string,
	options: FetcherOptions<T> & BodyOptions = {},
	params?: QueryParams,
): Effect.Effect<T, FetcherError | FetcherValidationError, HttpClient.HttpClient> {
	return dataOf(runFetch(url, "DELETE", options, params, BODY_OPTION));
}

export function options<R extends TypedResponseType, _Mode extends ModeFromOptions>(
	url: string,
	options: FetcherOptions<ResponseData<R>> &
		BodyOptions & {
			readonly responseType: R;
			readonly schema?: undefined;
		},
	params?: QueryParams,
): Effect.Effect<ResponseData<R>, FetcherError | FetcherValidationError, HttpClient.HttpClient>;

export function options<T = unknown>(
	url: string,
	options?: FetcherOptions<T> & BodyOptions,
	params?: QueryParams,
): Effect.Effect<T, FetcherError | FetcherValidationError, HttpClient.HttpClient>;

export function options<S extends SyncSchema<Schema.Schema.Type<S>>>(
	url: string,
	options: FetcherOptions<Schema.Schema.Type<S>> & BodyOptions & { schema: S },
	params?: QueryParams,
): Effect.Effect<
	Schema.Schema.Type<S>,
	FetcherError | FetcherValidationError,
	HttpClient.HttpClient
>;

/**
 * Issue an HTTP OPTIONS. Used for CORS pre-flight discovery and
 * server-supported-method probes. Convenience wrapper around
 * {@link fetcher}.
 *
 * A body goes in `options.body`, typed and sent as {@link del} sends one.
 */
export function options<T = unknown>(
	url: string,
	options: FetcherOptions<T> & BodyOptions = {},
	params?: QueryParams,
): Effect.Effect<T, FetcherError | FetcherValidationError, HttpClient.HttpClient> {
	return dataOf(runFetch(url, "OPTIONS", options, params, BODY_OPTION));
}

export function head<R extends TypedResponseType, _Mode extends ModeFromOptions>(
	url: string,
	options: FetcherOptions<ResponseData<R>> & {
		readonly responseType: R;
		readonly schema?: undefined;
	},
	params?: QueryParams,
): Effect.Effect<ResponseData<R>, FetcherError | FetcherValidationError, HttpClient.HttpClient>;

export function head<T = unknown>(
	url: string,
	options?: FetcherOptions<T>,
	params?: QueryParams,
): Effect.Effect<T, FetcherError | FetcherValidationError, HttpClient.HttpClient>;

export function head<S extends SyncSchema<Schema.Schema.Type<S>>>(
	url: string,
	options: FetcherOptions<Schema.Schema.Type<S>> & { schema: S },
	params?: QueryParams,
): Effect.Effect<
	Schema.Schema.Type<S>,
	FetcherError | FetcherValidationError,
	HttpClient.HttpClient
>;

/**
 * Issue an HTTP HEAD (response headers only, no body). Convenience
 * wrapper around {@link fetcher}.
 *
 * Resolves to `null` on any `2xx`, because a HEAD response has no body; the
 * response headers are not returned. Use it as an existence or reachability
 * check (a non-2xx status fails with a {@link FetcherError} carrying `status`),
 * not to read `Content-Length`, `ETag` or other headers.
 */
export function head<T = unknown>(url: string, options?: FetcherOptions<T>, params?: QueryParams) {
	return fetcher<T>(url, "HEAD", options, params);
}

//#endregion
