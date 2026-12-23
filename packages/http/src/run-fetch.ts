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
 * @fileoverview The one path every public call runs: pre-flight, then execution,
 * resolving to the call's {@link FetcherResponse}. The plain verbs map it to its
 * `data` and the `*Response` verbs return it, so the two cannot diverge.
 *
 * @module @resq-systems/http/run-fetch
 */

import { Effect } from "effect";
import type { HttpClient } from "effect/http";
import { type ClientDefaults, mergeDefaults } from "./defaults.js";
import type { FetcherError, FetcherValidationError } from "./errors.js";
import { executeFetch } from "./execute.js";
import { readOnce } from "./options.js";
import { currentQueryRedactionNames, failPreflight, runPreflight } from "./preflight.js";
import type { EncodableBody } from "./request-body.js";
import type { FetcherOptions, FetcherResponse, HttpMethod, QueryParams } from "./types.js";

/** What every call resolves to before a plain verb maps it to its data. */
export type ResponseEffect<T> = Effect.Effect<
	FetcherResponse<T>,
	FetcherError | FetcherValidationError,
	HttpClient.HttpClient
>;

/**
 * The call every public function makes. The overloads of the verbs decide which
 * body goes with which `bodyType` for a typed caller; this takes any body, and
 * the encoder checks it when the call runs.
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
	body: EncodableBody | undefined,
	client?: ClientDefaults,
): ResponseEffect<T> =>
	// Everything happens when the effect runs, never when it is built: the base URL
	// (environment, globals, a `baseUrl` function) is read on every run, and nothing
	// here can throw synchronously, even in runtimes without `process`.
	Effect.suspend(() => {
		// Each run reads every option once, and the whole run (pre-flight, every
		// attempt and redirect hop, the rejection path) uses the values it read.
		const { options: own, readAll } = readOnce(options);
		if (client === undefined) return run(input, method, own, params, body, readAll, undefined);
		const merged = mergeDefaults(own, client);
		return Effect.ensuring(
			run(input, method, merged.options, params, body, readAll, client),
			Effect.sync(merged.release),
		);
	});

/** One run, once its options are read, and merged with a client's defaults when it has some. */
const run = <T>(
	input: string,
	method: HttpMethod,
	once: FetcherOptions<T>,
	params: QueryParams | undefined,
	body: EncodableBody | undefined,
	readAll: () => void,
	client: ClientDefaults | undefined,
): ResponseEffect<T> =>
	Effect.flatMap(
		currentQueryRedactionNames(once.redactedQueryParams, client?.policy),
		(redactedQueryNames) => {
			const preflight = runPreflight(input, once, params, redactedQueryNames, readAll);
			// A pre-flight rejection has no package span: under
			// `future.terminalOnError` a failure of `onError` there is not recorded
			// on whatever span the caller is in.
			if (preflight._tag === "Rejected") {
				return failPreflight(
					preflight.error,
					once.onError,
					preflight.terminalOnError ? { record: false } : undefined,
				);
			}
			return executeFetch(preflight, method, once, body, redactedQueryNames);
		},
	);

/**
 * The data of a call's response: what `fetcher()` and the plain verbs resolve to.
 *
 * @internal
 */
export const dataOf = <T>(
	response: ResponseEffect<T>,
): Effect.Effect<T, FetcherError | FetcherValidationError, HttpClient.HttpClient> =>
	Effect.map(response, (resolved) => resolved.data);
