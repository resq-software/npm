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
 * @fileoverview `makeFetcher`: the verbs with a set of defaults merged into every
 * call's options before pre-flight, so host lists, origin headers and redirect
 * checks still apply to every call.
 *
 * @module @resq-systems/http/make-fetcher
 */

import { compileDefaults, type FetcherDefaults } from "./defaults.js";
import type { del, fetcher, get, head, options, patch, post, put } from "./fetcher.js";
import {
	type getStream,
	type ResponseCallback,
	runGetStream,
	runWithResponse,
	type withResponse,
} from "./handover.js";
import type { request, requestResponse } from "./request.js";
import type { EncodableBody } from "./request-body.js";
import type {
	delResponse,
	getResponse,
	headResponse,
	optionsResponse,
	patchResponse,
	postResponse,
	putResponse,
} from "./response-verbs.js";
import { BODY_OPTION, dataOf, runFetch, runHead, runRequest } from "./run-fetch.js";
import type {
	BodyOptions,
	FetcherOptions,
	FetcherRequest,
	HttpMethod,
	QueryParams,
	StreamOptions,
} from "./types.js";

/**
 * The verbs of a {@link makeFetcher} client. Each takes what the package's verb
 * of the same name takes and resolves to what it resolves to, with the client's
 * defaults merged into its options.
 */
export interface Fetcher {
	readonly fetcher: typeof fetcher;
	readonly get: typeof get;
	readonly post: typeof post;
	readonly put: typeof put;
	readonly patch: typeof patch;
	readonly del: typeof del;
	readonly options: typeof options;
	readonly head: typeof head;
	readonly getResponse: typeof getResponse;
	readonly postResponse: typeof postResponse;
	readonly putResponse: typeof putResponse;
	readonly patchResponse: typeof patchResponse;
	readonly delResponse: typeof delResponse;
	readonly optionsResponse: typeof optionsResponse;
	readonly headResponse: typeof headResponse;
	readonly request: typeof request;
	readonly requestResponse: typeof requestResponse;
	readonly withResponse: typeof withResponse;
	readonly getStream: typeof getStream;
}

/**
 * Makes a client: the verbs with `defaults` merged into every call's options,
 * before pre-flight. The merge is per option, and a call cannot take away a
 * default's protection:
 *
 * - `blockedHosts` and `redactedQueryParams` combine, and when both set
 *   `allowedHosts`, a host must be on both lists. An empty list, or one that is
 *   not a list, does not lift the defaults' checks, on the first request or on
 *   any redirect hop.
 * - `headers` merge with names compared ignoring case, and `originHeaders` per
 *   origin; the call wins a clash.
 * - `onAttempt`, `onAttemptError`, `onRetry`, `onSettled` and `onError`
 *   compose: the default's runs first, then the call's, and a failure of one
 *   does not stop the other. A call that passes the default's own function runs
 *   it once.
 * - The deprecated `future` is checked on either side as on a call, and changes
 *   nothing.
 * - `signal`s combine, so either one aborts the call.
 * - `idempotencyKey: true` makes a new key for every call; a key is never shared.
 * - Every other option, `retryOn` included, is replaced by the call's.
 *
 * `schema`, `responseType` and `bodyType` type one call's result or body, and
 * `url`, `method`, `params` and `body` are one call's request, so they are set on
 * the call, not here. The defaults are checked and copied when
 * the client is made: changing the object afterwards changes nothing.
 *
 * Headers in `headers` go to every host a call reaches. Put credentials in
 * `originHeaders`, keyed by the origin that should see them.
 *
 * @example
 * ```ts
 * const api = makeFetcher({
 *   baseUrl: "https://api.example.com",
 *   allowedHosts: ["api.example.com"],
 *   originHeaders: { "https://api.example.com": { authorization: `Bearer ${token}` } },
 *   retries: 2,
 * });
 *
 * const users = yield* api.get<User[]>("/users");
 * ```
 *
 * @throws TypeError - When `defaults` is not an options object, holds an option
 *   a client cannot default or that does not exist, or an invalid value. The
 *   message names the option and never quotes a header value.
 */
export const makeFetcher = (defaults?: FetcherDefaults): Fetcher => {
	const client = compileDefaults(defaults);
	// Each verb takes its arguments as the package's verb of the same name does;
	// the overloads, which tie a body to its `bodyType` and the result to
	// `schema` or `responseType`, are the package verb's.
	const run = <T>(
		url: string,
		method: HttpMethod,
		callOptions: FetcherOptions<T> | undefined,
		params: QueryParams | undefined,
		body: EncodableBody | undefined | typeof BODY_OPTION,
	) => runFetch<T>(url, method, callOptions ?? {}, params, body, client);
	return Object.freeze({
		fetcher: (<T>(
			input: string,
			method: HttpMethod = "GET",
			callOptions?: FetcherOptions<T>,
			params?: QueryParams,
			body?: EncodableBody,
		) => dataOf(run(input, method, callOptions, params, body))) as typeof fetcher,
		get: (<T>(url: string, callOptions?: FetcherOptions<T>, params?: QueryParams) =>
			dataOf(run(url, "GET", callOptions, params, undefined))) as typeof get,
		post: (<T>(
			url: string,
			body?: EncodableBody,
			callOptions?: FetcherOptions<T>,
			params?: QueryParams,
		) => dataOf(run(url, "POST", callOptions, params, body))) as typeof post,
		put: (<T>(
			url: string,
			body?: EncodableBody,
			callOptions?: FetcherOptions<T>,
			params?: QueryParams,
		) => dataOf(run(url, "PUT", callOptions, params, body))) as typeof put,
		patch: (<T>(
			url: string,
			body?: EncodableBody,
			callOptions?: FetcherOptions<T>,
			params?: QueryParams,
		) => dataOf(run(url, "PATCH", callOptions, params, body))) as typeof patch,
		del: (<T>(url: string, callOptions?: FetcherOptions<T> & BodyOptions, params?: QueryParams) =>
			dataOf(run(url, "DELETE", callOptions, params, BODY_OPTION))) as typeof del,
		options: (<T>(
			url: string,
			callOptions?: FetcherOptions<T> & BodyOptions,
			params?: QueryParams,
		) => dataOf(run(url, "OPTIONS", callOptions, params, BODY_OPTION))) as typeof options,
		head: ((
			url: string,
			callOptions?: Omit<FetcherOptions<unknown>, "schema">,
			params?: QueryParams,
		) => runHead(url, callOptions ?? {}, params, client)) as typeof head,
		getResponse: (<T>(url: string, callOptions?: FetcherOptions<T>, params?: QueryParams) =>
			run(url, "GET", callOptions, params, undefined)) as typeof getResponse,
		postResponse: (<T>(
			url: string,
			body?: EncodableBody,
			callOptions?: FetcherOptions<T>,
			params?: QueryParams,
		) => run(url, "POST", callOptions, params, body)) as typeof postResponse,
		putResponse: (<T>(
			url: string,
			body?: EncodableBody,
			callOptions?: FetcherOptions<T>,
			params?: QueryParams,
		) => run(url, "PUT", callOptions, params, body)) as typeof putResponse,
		patchResponse: (<T>(
			url: string,
			body?: EncodableBody,
			callOptions?: FetcherOptions<T>,
			params?: QueryParams,
		) => run(url, "PATCH", callOptions, params, body)) as typeof patchResponse,
		delResponse: (<T>(
			url: string,
			callOptions?: FetcherOptions<T> & BodyOptions,
			params?: QueryParams,
		) => run(url, "DELETE", callOptions, params, BODY_OPTION)) as typeof delResponse,
		optionsResponse: (<T>(
			url: string,
			callOptions?: FetcherOptions<T> & BodyOptions,
			params?: QueryParams,
		) => run(url, "OPTIONS", callOptions, params, BODY_OPTION)) as typeof optionsResponse,
		headResponse: ((
			url: string,
			callOptions?: Omit<FetcherOptions<unknown>, "schema">,
			params?: QueryParams,
		) => runHead(url, callOptions ?? {}, params, client)) as typeof headResponse,
		request: (<T>(init: FetcherRequest<T>) =>
			dataOf(runRequest<T>(init, client, false))) as typeof request,
		requestResponse: (<T>(init: FetcherRequest<T>) =>
			runRequest<T>(init, client, true)) as typeof requestResponse,
		withResponse: (<A, E, R>(
			url: string,
			optionsOrUse: StreamOptions | ResponseCallback<A, E, R> | undefined,
			maybeUse?: ResponseCallback<A, E, R>,
		) => runWithResponse(url, optionsOrUse, maybeUse, client)) as typeof withResponse,
		getStream: ((url: string, callOptions?: StreamOptions) =>
			runGetStream(url, callOptions, client)) as typeof getStream,
	});
};
