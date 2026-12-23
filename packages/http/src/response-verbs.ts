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
 * @fileoverview The `*Response` verbs: each issues the same request as its plain
 * verb (`getResponse` as `get`, ...) through the same path, and resolves to the
 * {@link FetcherResponse}: the data with the final status and headers, the
 * redacted request and final URLs, whether a redirect was followed, the call's
 * duration, its attempts and its trace ID. `headResponse` resolves to the
 * response with no data, so a `HEAD` can read the headers it exists to fetch.
 *
 * @module @resq-systems/http/response-verbs
 */

import { Effect, type Schema } from "effect";
import type { EncodableBody } from "./request-body.js";
import { BODY_OPTION, type ResponseEffect, runFetch } from "./run-fetch.js";
import type {
	BodyOptions,
	FetcherOptions,
	FetcherResponse,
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

export function getResponse<R extends TypedResponseType, _Mode extends ModeFromOptions>(
	url: string,
	options: FetcherOptions<ResponseData<R>> & {
		readonly responseType: R;
		readonly schema?: undefined;
	},
	params?: QueryParams,
): ResponseEffect<ResponseData<R>>;

export function getResponse<T = unknown>(
	url: string,
	options?: FetcherOptions<T>,
	params?: QueryParams,
): ResponseEffect<T>;

export function getResponse<S extends SyncSchema<Schema.Schema.Type<S>>>(
	url: string,
	options: FetcherOptions<Schema.Schema.Type<S>> & { schema: S },
	params?: QueryParams,
): ResponseEffect<Schema.Schema.Type<S>>;

/**
 * Issue an HTTP GET, as {@link get} does, and resolve to the {@link FetcherResponse}.
 *
 * @example
 * ```ts
 * const { data, headers, status } = yield* getResponse("/api/users", { schema: UserListSchema });
 * const etag = headers.etag;
 * ```
 */
export function getResponse<T = unknown>(
	url: string,
	options: FetcherOptions<T> = {},
	params?: QueryParams,
): ResponseEffect<T> {
	return runFetch(url, "GET", options, params, undefined);
}

export function postResponse<R extends TypedResponseType, _Mode extends ModeFromOptions>(
	url: string,
	body: RequestBody | undefined,
	options: FetcherOptions<ResponseData<R>> & {
		readonly responseType: R;
		readonly schema?: undefined;
	},
	params?: QueryParams,
): ResponseEffect<ResponseData<R>>;

export function postResponse<T = unknown>(
	url: string,
	body?: RequestBody,
	options?: FetcherOptions<T>,
	params?: QueryParams,
): ResponseEffect<T>;

export function postResponse<S extends SyncSchema<Schema.Schema.Type<S>>>(
	url: string,
	body: RequestBody,
	options: FetcherOptions<Schema.Schema.Type<S>> & { schema: S },
	params?: QueryParams,
): ResponseEffect<Schema.Schema.Type<S>>;

export function postResponse<R extends TypedResponseType, _Mode extends ModeFromOptions>(
	url: string,
	body: RawBody,
	options: FetcherOptions<ResponseData<R>> & {
		readonly bodyType: "raw";
		readonly responseType: R;
		readonly schema?: undefined;
	},
	params?: QueryParams,
): ResponseEffect<ResponseData<R>>;

export function postResponse<T = unknown>(
	url: string,
	body: RawBody,
	options: FetcherOptions<T> & { readonly bodyType: "raw" },
	params?: QueryParams,
): ResponseEffect<T>;

export function postResponse<S extends SyncSchema<Schema.Schema.Type<S>>>(
	url: string,
	body: RawBody,
	options: FetcherOptions<Schema.Schema.Type<S>> & { readonly bodyType: "raw"; schema: S },
	params?: QueryParams,
): ResponseEffect<Schema.Schema.Type<S>>;

export function postResponse<R extends TypedResponseType, _Mode extends ModeFromOptions>(
	url: string,
	body: UrlEncodedBody,
	options: FetcherOptions<ResponseData<R>> & {
		readonly bodyType: "urlencoded";
		readonly responseType: R;
		readonly schema?: undefined;
	},
	params?: QueryParams,
): ResponseEffect<ResponseData<R>>;

export function postResponse<T = unknown>(
	url: string,
	body: UrlEncodedBody,
	options: FetcherOptions<T> & { readonly bodyType: "urlencoded" },
	params?: QueryParams,
): ResponseEffect<T>;

export function postResponse<S extends SyncSchema<Schema.Schema.Type<S>>>(
	url: string,
	body: UrlEncodedBody,
	options: FetcherOptions<Schema.Schema.Type<S>> & { readonly bodyType: "urlencoded"; schema: S },
	params?: QueryParams,
): ResponseEffect<Schema.Schema.Type<S>>;

/**
 * Issue an HTTP POST, as {@link post} does, and resolve to the {@link FetcherResponse}.
 *
 * @example
 * ```ts
 * const { data, status } = yield* postResponse<User>("/api/users", { name: "Alice" });
 * // status: 201
 * ```
 */
export function postResponse<T = unknown>(
	url: string,
	body?: EncodableBody,
	options: FetcherOptions<T> = {},
	params?: QueryParams,
): ResponseEffect<T> {
	return runFetch(url, "POST", options, params, body);
}

export function putResponse<R extends TypedResponseType, _Mode extends ModeFromOptions>(
	url: string,
	body: RequestBody | undefined,
	options: FetcherOptions<ResponseData<R>> & {
		readonly responseType: R;
		readonly schema?: undefined;
	},
	params?: QueryParams,
): ResponseEffect<ResponseData<R>>;

export function putResponse<T = unknown>(
	url: string,
	body?: RequestBody,
	options?: FetcherOptions<T>,
	params?: QueryParams,
): ResponseEffect<T>;

export function putResponse<S extends SyncSchema<Schema.Schema.Type<S>>>(
	url: string,
	body: RequestBody,
	options: FetcherOptions<Schema.Schema.Type<S>> & { schema: S },
	params?: QueryParams,
): ResponseEffect<Schema.Schema.Type<S>>;

export function putResponse<R extends TypedResponseType, _Mode extends ModeFromOptions>(
	url: string,
	body: RawBody,
	options: FetcherOptions<ResponseData<R>> & {
		readonly bodyType: "raw";
		readonly responseType: R;
		readonly schema?: undefined;
	},
	params?: QueryParams,
): ResponseEffect<ResponseData<R>>;

export function putResponse<T = unknown>(
	url: string,
	body: RawBody,
	options: FetcherOptions<T> & { readonly bodyType: "raw" },
	params?: QueryParams,
): ResponseEffect<T>;

export function putResponse<S extends SyncSchema<Schema.Schema.Type<S>>>(
	url: string,
	body: RawBody,
	options: FetcherOptions<Schema.Schema.Type<S>> & { readonly bodyType: "raw"; schema: S },
	params?: QueryParams,
): ResponseEffect<Schema.Schema.Type<S>>;

export function putResponse<R extends TypedResponseType, _Mode extends ModeFromOptions>(
	url: string,
	body: UrlEncodedBody,
	options: FetcherOptions<ResponseData<R>> & {
		readonly bodyType: "urlencoded";
		readonly responseType: R;
		readonly schema?: undefined;
	},
	params?: QueryParams,
): ResponseEffect<ResponseData<R>>;

export function putResponse<T = unknown>(
	url: string,
	body: UrlEncodedBody,
	options: FetcherOptions<T> & { readonly bodyType: "urlencoded" },
	params?: QueryParams,
): ResponseEffect<T>;

export function putResponse<S extends SyncSchema<Schema.Schema.Type<S>>>(
	url: string,
	body: UrlEncodedBody,
	options: FetcherOptions<Schema.Schema.Type<S>> & { readonly bodyType: "urlencoded"; schema: S },
	params?: QueryParams,
): ResponseEffect<Schema.Schema.Type<S>>;

/**
 * Issue an HTTP PUT, as {@link put} does, and resolve to the {@link FetcherResponse}.
 */
export function putResponse<T = unknown>(
	url: string,
	body?: EncodableBody,
	options: FetcherOptions<T> = {},
	params?: QueryParams,
): ResponseEffect<T> {
	return runFetch(url, "PUT", options, params, body);
}

export function patchResponse<R extends TypedResponseType, _Mode extends ModeFromOptions>(
	url: string,
	body: RequestBody | undefined,
	options: FetcherOptions<ResponseData<R>> & {
		readonly responseType: R;
		readonly schema?: undefined;
	},
	params?: QueryParams,
): ResponseEffect<ResponseData<R>>;

export function patchResponse<T = unknown>(
	url: string,
	body?: RequestBody,
	options?: FetcherOptions<T>,
	params?: QueryParams,
): ResponseEffect<T>;

export function patchResponse<S extends SyncSchema<Schema.Schema.Type<S>>>(
	url: string,
	body: RequestBody,
	options: FetcherOptions<Schema.Schema.Type<S>> & { schema: S },
	params?: QueryParams,
): ResponseEffect<Schema.Schema.Type<S>>;

export function patchResponse<R extends TypedResponseType, _Mode extends ModeFromOptions>(
	url: string,
	body: RawBody,
	options: FetcherOptions<ResponseData<R>> & {
		readonly bodyType: "raw";
		readonly responseType: R;
		readonly schema?: undefined;
	},
	params?: QueryParams,
): ResponseEffect<ResponseData<R>>;

export function patchResponse<T = unknown>(
	url: string,
	body: RawBody,
	options: FetcherOptions<T> & { readonly bodyType: "raw" },
	params?: QueryParams,
): ResponseEffect<T>;

export function patchResponse<S extends SyncSchema<Schema.Schema.Type<S>>>(
	url: string,
	body: RawBody,
	options: FetcherOptions<Schema.Schema.Type<S>> & { readonly bodyType: "raw"; schema: S },
	params?: QueryParams,
): ResponseEffect<Schema.Schema.Type<S>>;

export function patchResponse<R extends TypedResponseType, _Mode extends ModeFromOptions>(
	url: string,
	body: UrlEncodedBody,
	options: FetcherOptions<ResponseData<R>> & {
		readonly bodyType: "urlencoded";
		readonly responseType: R;
		readonly schema?: undefined;
	},
	params?: QueryParams,
): ResponseEffect<ResponseData<R>>;

export function patchResponse<T = unknown>(
	url: string,
	body: UrlEncodedBody,
	options: FetcherOptions<T> & { readonly bodyType: "urlencoded" },
	params?: QueryParams,
): ResponseEffect<T>;

export function patchResponse<S extends SyncSchema<Schema.Schema.Type<S>>>(
	url: string,
	body: UrlEncodedBody,
	options: FetcherOptions<Schema.Schema.Type<S>> & { readonly bodyType: "urlencoded"; schema: S },
	params?: QueryParams,
): ResponseEffect<Schema.Schema.Type<S>>;

/**
 * Issue an HTTP PATCH, as {@link patch} does, and resolve to the {@link FetcherResponse}.
 */
export function patchResponse<T = unknown>(
	url: string,
	body?: EncodableBody,
	options: FetcherOptions<T> = {},
	params?: QueryParams,
): ResponseEffect<T> {
	return runFetch(url, "PATCH", options, params, body);
}

export function delResponse<R extends TypedResponseType, _Mode extends ModeFromOptions>(
	url: string,
	options: FetcherOptions<ResponseData<R>> &
		BodyOptions & {
			readonly responseType: R;
			readonly schema?: undefined;
		},
	params?: QueryParams,
): ResponseEffect<ResponseData<R>>;

export function delResponse<T = unknown>(
	url: string,
	options?: FetcherOptions<T> & BodyOptions,
	params?: QueryParams,
): ResponseEffect<T>;

export function delResponse<S extends SyncSchema<Schema.Schema.Type<S>>>(
	url: string,
	options: FetcherOptions<Schema.Schema.Type<S>> & BodyOptions & { schema: S },
	params?: QueryParams,
): ResponseEffect<Schema.Schema.Type<S>>;

/**
 * Issue an HTTP DELETE, as {@link del} does (a body goes in `options.body`), and
 * resolve to the {@link FetcherResponse}.
 */
export function delResponse<T = unknown>(
	url: string,
	options: FetcherOptions<T> & BodyOptions = {},
	params?: QueryParams,
): ResponseEffect<T> {
	return runFetch(url, "DELETE", options, params, BODY_OPTION);
}

export function optionsResponse<R extends TypedResponseType, _Mode extends ModeFromOptions>(
	url: string,
	options: FetcherOptions<ResponseData<R>> &
		BodyOptions & {
			readonly responseType: R;
			readonly schema?: undefined;
		},
	params?: QueryParams,
): ResponseEffect<ResponseData<R>>;

export function optionsResponse<T = unknown>(
	url: string,
	options?: FetcherOptions<T> & BodyOptions,
	params?: QueryParams,
): ResponseEffect<T>;

export function optionsResponse<S extends SyncSchema<Schema.Schema.Type<S>>>(
	url: string,
	options: FetcherOptions<Schema.Schema.Type<S>> & BodyOptions & { schema: S },
	params?: QueryParams,
): ResponseEffect<Schema.Schema.Type<S>>;

/**
 * Issue an HTTP OPTIONS, as {@link options} does (a body goes in `options.body`),
 * and resolve to the {@link FetcherResponse}.
 */
export function optionsResponse<T = unknown>(
	url: string,
	options: FetcherOptions<T> & BodyOptions = {},
	params?: QueryParams,
): ResponseEffect<T> {
	return runFetch(url, "OPTIONS", options, params, BODY_OPTION);
}

/**
 * Issue an HTTP HEAD and resolve to the {@link FetcherResponse} with no data: its
 * `status`, `headers` (`Content-Length`, `ETag`, ...), URLs and attempts. A
 * non-2xx status fails with a {@link FetcherError}, as {@link head} does. A `HEAD`
 * has no body, so it takes no `schema`.
 *
 * @example
 * ```ts
 * const { headers } = yield* headResponse("/files/report.pdf");
 * const size = Number(headers["content-length"]);
 * ```
 */
export function headResponse(
	url: string,
	options: Omit<FetcherOptions<unknown>, "schema"> = {},
	params?: QueryParams,
): ResponseEffect<void> {
	return withoutData(runFetch<unknown>(url, "HEAD", options, params, undefined));
}

/**
 * A `HEAD` response as {@link headResponse} resolves to it: with no data.
 *
 * @internal
 */
export const withoutData = (response: ResponseEffect<unknown>): ResponseEffect<void> =>
	Effect.map(response, (resolved): FetcherResponse<void> => ({ ...resolved, data: undefined }));

//#endregion
