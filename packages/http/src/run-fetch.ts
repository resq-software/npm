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
 * @fileoverview The one path every public call runs: what it sends, read from
 * its arguments or (for `request()`) its options, then pre-flight, then
 * execution, resolving to the call's {@link FetcherResponse}. The plain verbs
 * and `request()` map it to its `data`, and the `*Response` verbs and
 * `requestResponse()` return it, so the two cannot diverge.
 *
 * @module @resq-systems/http/run-fetch
 */

import { Effect } from "effect";
import type { HttpClient } from "effect/http";
import { type ClientDefaults, mergeDefaults } from "./defaults.js";
import type { FetcherError, FetcherValidationError } from "./errors.js";
import { executeFetch } from "./execute.js";
import { redactUrlWithPatterns } from "./observability.js";
import { readOnce, readRedactedQueryParams } from "./options.js";
import {
	currentQueryRedactionNames,
	failPreflight,
	type Preflight,
	rejectCall,
	runPreflight,
} from "./preflight.js";
import type { EncodableBody } from "./request-body.js";
import {
	isRequestInit,
	type RequestCall,
	readBodyOption,
	readRequestCall,
	rejectRequestInit,
} from "./request-call.js";
import type { FetcherOptions, FetcherResponse, HttpMethod, QueryParams } from "./types.js";

/** What every call resolves to before a plain verb maps it to its data. */
export type ResponseEffect<T> = Effect.Effect<
	FetcherResponse<T>,
	FetcherError | FetcherValidationError,
	HttpClient.HttpClient
>;

/**
 * Marks a call whose body is `options.body` (`del()` and `options()`): read once
 * when the call runs, and sent under 4.0's rules.
 *
 * @internal
 */
export const BODY_OPTION: unique symbol = Symbol("@resq-systems/http/body-option");

/** Finds what one run sends from its options, or why it cannot be sent. */
type FindCall<T> = (
	once: FetcherOptions<T>,
	redactedQueryNames: ReadonlyArray<string | RegExp>,
) => RequestCall | Rejected;

/** A rejection before anything is sent. */
type Rejected = Extract<Preflight, { readonly _tag: "Rejected" }>;

/**
 * The call every public function with positional arguments makes. The
 * overloads of the verbs decide which body goes with which `bodyType` for a
 * typed caller; this takes any body, and the encoder checks it when the call
 * runs: under today's rules unless `future.strictBody` is on, and under 4.0's
 * for {@link BODY_OPTION}.
 *
 * @param client - A `makeFetcher` client's defaults, merged into `options`
 *   before pre-flight (see `mergeDefaults`).
 * @internal
 */
export const runFetch = <T>(
	input: string,
	method: HttpMethod,
	options: FetcherOptions<T>,
	params: QueryParams | undefined,
	body: EncodableBody | undefined | typeof BODY_OPTION,
	client?: ClientDefaults,
): ResponseEffect<T> =>
	// Everything happens when the effect runs, never when it is built: the base URL
	// (environment, globals, a `baseUrl` function) is read on every run, and nothing
	// here can throw synchronously, even in runtimes without `process`.
	Effect.suspend(() =>
		start(options, client, (once, redactedQueryNames) => {
			if (body !== BODY_OPTION) {
				return { _tag: "Call", input, method, params, body: { value: body, strict: false } };
			}
			const read = readBodyOption(once, input, redactedQueryNames);
			return "_tag" in read ? read : { _tag: "Call", input, method, params, body: read };
		}),
	);

/**
 * The call `request()` and `requestResponse()` make: `init` is the options, and
 * holds the `url`, `method`, `params` and `body` too, read once each when the
 * call runs and checked before the options are. Its body is sent under 4.0's
 * rules. Anything but an options object it can read is refused, with the
 * client's defaults (its `onError` included) as the run's options.
 *
 * @param headWithoutData - Resolve a `HEAD` call with no data, as
 *   `headResponse()` does (`requestResponse()`); otherwise its data is `null`,
 *   as `head()`'s is (`request()`).
 * @internal
 */
export const runRequest = <T>(
	init: unknown,
	client: ClientDefaults | undefined,
	headWithoutData: boolean,
): ResponseEffect<T> =>
	Effect.suspend(() =>
		isRequestInit(init)
			? start(init as FetcherOptions<T>, client, readRequestCall, headWithoutData)
			: start<T>({}, client, (once) => rejectRequestInit(init, once)),
	);

/**
 * Starts one run: reads each option once and merges a client's defaults, so
 * the whole run (pre-flight, every attempt and redirect hop, the rejection
 * path) uses the values it read.
 */
const start = <T>(
	options: FetcherOptions<T>,
	client: ClientDefaults | undefined,
	findCall: FindCall<T>,
	headWithoutData = false,
): ResponseEffect<T> => {
	const { options: own, readAll } = readOnce(options);
	if (client === undefined) return run(own, readAll, undefined, findCall, headWithoutData);
	const merged = mergeDefaults(own, client);
	return Effect.ensuring(
		run(merged.options, readAll, client, findCall, headWithoutData),
		Effect.sync(merged.release),
	);
};

/**
 * One run, once its options are read, and merged with a client's defaults when
 * it has some. What the call sends is checked first, then
 * `redactedQueryParams` (the names every later message is redacted with), then
 * the other options in pre-flight.
 */
const run = <T>(
	once: FetcherOptions<T>,
	readAll: () => void,
	client: ClientDefaults | undefined,
	findCall: FindCall<T>,
	headWithoutData: boolean,
): ResponseEffect<T> => {
	const perCall = readRedactedQueryParams(once);
	return Effect.flatMap(
		// A list that is refused is left out, so the refusal is still redacted
		// with every other name.
		currentQueryRedactionNames(perCall.ok ? perCall.names : undefined, client?.policy),
		(redactedQueryNames) => {
			// A rejection before execution has no package span: under
			// `future.terminalOnError` a failure of `onError` there is not recorded
			// on whatever span the caller is in.
			const reject = (rejected: Rejected) =>
				failPreflight(
					rejected.error,
					rejectionHook(once, client),
					rejected.terminalOnError ? { record: false } : undefined,
				);
			const call = findCall(once, redactedQueryNames);
			if (call._tag === "Rejected") return reject(call);
			if (!perCall.ok) {
				// A JavaScript caller's URL may not be a string: report none then.
				const url =
					typeof call.input === "string"
						? redactUrlWithPatterns(call.input, redactedQueryNames)
						: "";
				return reject(rejectCall(once, perCall.message, url, "invalid-option"));
			}
			const preflight = runPreflight(call.input, once, call.params, redactedQueryNames, readAll);
			if (preflight._tag === "Rejected") return reject(preflight);
			const response = executeFetch(preflight, call.method, once, call.body, redactedQueryNames);
			return headWithoutData && call.method === "HEAD"
				? (withoutData(response) as ResponseEffect<T>)
				: response;
		},
	);
};

/**
 * The `onError` a rejection runs: the run's, or the client's default when the
 * run's cannot be read (a getter that throws), so a rejection is always the
 * call's failure, never a defect.
 */
const rejectionHook = <T>(
	once: FetcherOptions<T>,
	client: ClientDefaults | undefined,
): FetcherOptions<T>["onError"] => {
	try {
		return once.onError;
	} catch {
		return client?.values.get("onError") as FetcherOptions<T>["onError"];
	}
};

/**
 * A `HEAD` response as `headResponse()` resolves to it: with no data.
 *
 * @internal
 */
export const withoutData = (response: ResponseEffect<unknown>): ResponseEffect<void> =>
	Effect.map(response, (resolved): FetcherResponse<void> => ({ ...resolved, data: undefined }));

/**
 * The data of a call's response: what `fetcher()` and the plain verbs resolve to.
 *
 * @internal
 */
export const dataOf = <T>(
	response: ResponseEffect<T>,
): Effect.Effect<T, FetcherError | FetcherValidationError, HttpClient.HttpClient> =>
	Effect.map(response, (resolved) => resolved.data);
