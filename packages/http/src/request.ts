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
 * @fileoverview {@link request} and {@link requestResponse}: a call given as one
 * options object (`{ method, url, body, params, ...options }`) rather than as
 * positional arguments. Each runs the verbs' path, so it resolves and fails as
 * the verb for its method does.
 *
 * @module @resq-systems/http/request
 */

import type { Effect, Schema } from "effect";
import type { HttpClient } from "effect/http";
import type { FetcherError, FetcherValidationError } from "./errors.js";
import { dataOf, type ResponseEffect, runRequest } from "./run-fetch.js";
import type {
	FetcherRequest,
	ModeFromOptions,
	ResponseData,
	SyncSchema,
	TypedResponseType,
} from "./types.js";

//#region Public API

export function request<R extends TypedResponseType, _Mode extends ModeFromOptions>(
	init: FetcherRequest<ResponseData<R>> & {
		readonly responseType: R;
		readonly schema?: undefined;
	},
): Effect.Effect<ResponseData<R>, FetcherError | FetcherValidationError, HttpClient.HttpClient>;

export function request<T = unknown>(
	init: FetcherRequest<T>,
): Effect.Effect<T, FetcherError | FetcherValidationError, HttpClient.HttpClient>;

export function request<S extends SyncSchema<Schema.Schema.Type<S>>>(
	init: FetcherRequest<Schema.Schema.Type<S>> & { schema: S },
): Effect.Effect<
	Schema.Schema.Type<S>,
	FetcherError | FetcherValidationError,
	HttpClient.HttpClient
>;

/**
 * Issue a request described by one options object: `url`, `method` (default
 * `"GET"`), `params` and `body`, beside every {@link FetcherOptions option}. It
 * runs the verbs' path, so it resolves and fails as the verb for its method
 * does, with the same checks, retries, redirects and hooks.
 *
 * Its body follows 4.0's rules whatever `future.strictBody` says, as a new entry
 * point can: only `undefined` means "no body" (`null` is sent as the JSON
 * document `null`), a `GET` or `HEAD` body fails before anything is sent
 * (`body-not-allowed`), a `DELETE` or `OPTIONS` body is sent, and `"json"` and
 * `"text"` refuse a body they would not send as written (`body-type-mismatch`).
 *
 * The object is read when the effect runs, each field once per run, so the same
 * effect can run again. Anything but an object, a `url` that is not a string, a
 * `method` the package does not send (methods are upper case) or `params` that
 * are not an object fail as `rejected`, before the options are checked.
 *
 * @example
 * ```ts
 * const user = yield* request<User>({
 *   method: "PATCH",
 *   url: "/api/users/7",
 *   body: { name: "Alice" },
 *   retries: 2,
 * });
 * ```
 *
 * @example A DELETE with a body
 * ```ts
 * yield* request({ method: "DELETE", url: "/api/sessions", body: { ids: [1, 2] } });
 * ```
 */
export function request<T = unknown>(
	init: FetcherRequest<T>,
): Effect.Effect<T, FetcherError | FetcherValidationError, HttpClient.HttpClient> {
	return dataOf(runRequest<T>(init, undefined, false));
}

export function requestResponse(
	init: FetcherRequest<unknown> & { readonly method: "HEAD" },
): ResponseEffect<void>;

export function requestResponse<R extends TypedResponseType, _Mode extends ModeFromOptions>(
	init: FetcherRequest<ResponseData<R>> & {
		readonly responseType: R;
		readonly schema?: undefined;
	},
): ResponseEffect<ResponseData<R>>;

export function requestResponse<T = unknown>(init: FetcherRequest<T>): ResponseEffect<T>;

export function requestResponse<S extends SyncSchema<Schema.Schema.Type<S>>>(
	init: FetcherRequest<Schema.Schema.Type<S>> & { schema: S },
): ResponseEffect<Schema.Schema.Type<S>>;

/**
 * Issue a request as {@link request} does, and resolve to the
 * {@link FetcherResponse}: its `data`, `status`, `headers`, URLs, `attempts` and
 * duration. A `HEAD` call resolves with no data (`undefined`), as
 * `headResponse()` does; `request()` resolves it to `null`, as `head()` does.
 *
 * @example
 * ```ts
 * const { data, headers } = yield* requestResponse<Page>({ url: "/api/items", params: { page: 2 } });
 * ```
 */
export function requestResponse<T = unknown>(init: FetcherRequest<T>): ResponseEffect<T> {
	return runRequest<T>(init, undefined, true);
}

//#endregion
