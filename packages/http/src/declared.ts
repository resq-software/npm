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
 * @fileoverview How an endpoint call reads a response: a status it declared
 * is its result, read in full within `maxResponseBytes`; any other status
 * fails as the verbs' status failure does. A declared status the retry policy
 * would retry is still retried: the call asks the retry loop before it reads
 * the body, so a retried response keeps only what a status failure keeps.
 *
 * @module @resq-systems/http/declared
 */

import { Effect, type Scope } from "effect";
import type { HttpClientError, HttpClientResponse } from "effect/http";
import { BodyTooLarge, bodyText, readBody, readBodySplit } from "./body.js";
import type { FetcherFailure } from "./errors.js";
import {
	bodyReadFailure,
	parseFailure,
	parseJson,
	type ResponseReading,
	readErrorBody,
	readFailureMessage,
	statusFailure,
	tooLargeFailure,
} from "./response.js";
import type { RetryDecider } from "./retry.js";
import { resolveTraceId } from "./tracing.js";
import type { SyncSchema } from "./types.js";

//#region Types

/**
 * How the body of a declared status is read: as JSON validated by `schema`,
 * or as empty, its data `null`.
 *
 * @internal
 */
export type DeclaredBody =
	{ readonly _tag: "json"; readonly schema: SyncSchema<unknown> } | { readonly _tag: "empty" };

/**
 * The statuses an endpoint declared, each with how its body is read.
 *
 * @internal
 */
export type DeclaredStatuses = ReadonlyMap<number, DeclaredBody>;

/**
 * A declared response read: its parsed body, not yet validated, and how it was
 * declared (validation runs after the attempt's timeout, as for the verbs).
 *
 * @internal
 */
export interface DeclaredRead {
	readonly raw: unknown;
	readonly body: DeclaredBody;
}

//#endregion

//#region Internal

/** The message of a failure for a `2xx` status the endpoint did not declare. */
const undeclaredMessage = (status: number): string =>
	`Response status ${status} is not declared by the endpoint`;

/** The message of a failure for a body sent with a status declared empty. */
const notEmptyMessage = (status: number): string => `Expected an empty body for status ${status}`;

//#endregion

//#region Public API

/**
 * Reads `response` for an endpoint call.
 *
 * - A status not in `declared` fails as a status failure, built as the verbs
 *   build it (a `2xx` one too, its message saying it was not declared), so it
 *   is retried, or not, as theirs is.
 * - A declared `2xx` status is read in full within `maxResponseBytes`, as is
 *   any declared status once `decide` can no longer retry.
 * - A declared status of any other class is first read as a status failure
 *   reads it, within `maxErrorBodyBytes`, and the failure that would be built
 *   from it is put to `decide`. A retry follows, or the deadline leaves a
 *   retry no room: the attempt fails with that failure, its body discarded,
 *   and the loop retries or fails with the deadline. None does: the rest of
 *   the body is read, in full within `maxResponseBytes`, and the response is
 *   the result.
 *
 * A body declared `empty()` must be empty (data `null`), or it fails as
 * `parse`; a `json()` body is parsed as the verbs parse one (an empty body is
 * `null`), or it fails as `parse`. A body past `maxResponseBytes` fails as
 * `too-large`, one that breaks off as `body-read`. Every message is passed
 * through `limits.scrub`, so a URL or masked value the body reader or the
 * content type quotes is redacted.
 *
 * @param decide - Asks the retry loop whether a retry follows a failure.
 * @internal
 */
export const readDeclared = (
	response: HttpClientResponse.HttpClientResponse,
	declared: DeclaredStatuses,
	url: string,
	attempt: number,
	retryAfterMs: number | undefined,
	limits: ResponseReading,
	decide: RetryDecider,
): Effect.Effect<DeclaredRead, FetcherFailure, Scope.Scope> =>
	Effect.gen(function* () {
		const { status } = response;
		yield* Effect.annotateCurrentSpan({ "http.response.status_code": status });
		const traceId = yield* resolveTraceId(response.headers);
		const succeeded = status >= 200 && status < 300;
		const body = declared.get(status);

		if (body === undefined) {
			const read = yield* readErrorBody(response, limits);
			return yield* Effect.fail(
				yield* statusFailure(
					response,
					read,
					url,
					attempt,
					retryAfterMs,
					traceId,
					limits,
					succeeded ? undeclaredMessage(status) : undefined,
				),
			);
		}

		const readFailure = (
			error: HttpClientError.HttpClientError | BodyTooLarge,
		): Effect.Effect<never, FetcherFailure> =>
			error instanceof BodyTooLarge
				? Effect.andThen(
						Effect.annotateCurrentSpan({ "resq.http.too_large": true }),
						Effect.fail(tooLargeFailure(error, url, status, attempt, traceId)),
					)
				: Effect.fail(
						bodyReadFailure(
							readFailureMessage(error.message, limits.scrub),
							url,
							status,
							attempt,
							traceId,
						),
					);

		const decode = (bytes: Uint8Array): Effect.Effect<unknown, FetcherFailure> => {
			const text = bodyText({ bytes, truncated: false });
			if (body._tag === "empty") {
				return bytes.byteLength === 0
					? Effect.succeed(null)
					: Effect.fail(
							parseFailure(response, url, attempt, traceId, text, limits.maxBodyChars, {
								message: notEmptyMessage(status),
								scrub: limits.scrub,
							}),
						);
			}
			return Effect.try({
				try: () => parseJson(text),
				catch: () =>
					parseFailure(response, url, attempt, traceId, text, limits.maxBodyChars, {
						scrub: limits.scrub,
					}),
			});
		};

		// A 2xx is never retried, and nor is anything once the retries are spent:
		// the body is read in full at once, so a `Content-Length` past
		// `maxResponseBytes` fails before a byte of it is read.
		if (succeeded || !decide.mayRetry) {
			const read = yield* readBody(response, {
				maxBytes: limits.maxResponseBytes,
				overflow: "fail",
			}).pipe(Effect.catch(readFailure));
			return { raw: yield* decode(read.bytes), body };
		}

		const split = yield* readBodySplit(response, limits.maxErrorBodyBytes);
		const failure = yield* statusFailure(
			response,
			split.prefix,
			url,
			attempt,
			retryAfterMs,
			traceId,
			limits,
		);
		// A retry, or the deadline failure a retry's wait cannot fit before: the
		// attempt fails with the status failure, unread, and the loop acts on the
		// decision. Only a final answer reads the rest.
		if ((yield* decide(failure)) !== "final") return yield* Effect.fail(failure);
		const bytes = yield* split.rest(limits.maxResponseBytes).pipe(Effect.catch(readFailure));
		return { raw: yield* decode(bytes), body };
	});

//#endregion
