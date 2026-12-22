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
 * @fileoverview Reads a fetcher response: a non-2xx status becomes a
 * {@link FetcherError} with a capped, cleaned excerpt of the body; a 2xx body is
 * parsed as JSON, with a diagnostic when it is not, then decoded against an
 * optional schema.
 *
 * @module @resq-systems/http/response
 */

import { Cause, Effect, Exit, Option, Schema } from "effect";
import { Headers as HttpHeaders, type HttpClientError, type HttpClientResponse } from "effect/http";
import { capText, MESSAGE_SNIPPET_CHARS, messageExcerpt } from "./error-text.js";
import { FetcherError, FetcherValidationError, VALIDATION_FAILED_MESSAGE } from "./errors.js";
import { resolveTraceId } from "./tracing.js";
import type { SyncSchema } from "./types.js";

/**
 * Validates response data using the provided Effect schema.
 *
 * @internal
 */
export const validateResponse = Effect.fnUntraced(function* <T>(
	data: unknown,
	attempt: number,
	url: string,
	schema?: SyncSchema<T>,
	onError?: (error: unknown) => void,
	traceId?: string,
): Effect.fn.Return<T, FetcherValidationError> {
	if (!schema) {
		return data as T;
	}

	const result = Schema.decodeUnknownExit(schema)(data);

	if (Exit.isFailure(result)) {
		const schemaError = Cause.squash(result.cause);
		const problems = schemaError instanceof Error ? schemaError.message : String(schemaError);
		yield* Effect.annotateCurrentSpan({ "resq.http.validation_failed": true });
		const validationError = new FetcherValidationError(
			VALIDATION_FAILED_MESSAGE,
			url,
			problems,
			data,
			attempt,
			{ traceId },
		);

		if (onError) onError(validationError);
		return yield* Effect.fail(validationError);
	}

	return result.value as T;
});

/**
 * Parses the response, handling HTTP errors and JSON parsing.
 *
 * @param retryAfterMs - The response's `Retry-After` delay, already parsed by the
 *   caller (it also needs it for a timeout that fires while the body is read).
 * @param maxBodyChars - Cap for upstream text kept on an error.
 * @internal
 */
export const parseResponse = Effect.fnUntraced(function* (
	response: HttpClientResponse.HttpClientResponse,
	url: string,
	attempt: number,
	retryAfterMs: number | undefined,
	maxBodyChars: number,
): Effect.fn.Return<unknown, FetcherError> {
	yield* Effect.annotateCurrentSpan({ "http.response.status_code": response.status });
	const traceId = yield* resolveTraceId(response.headers);

	// Check for HTTP errors (non-2xx status codes)
	if (response.status < 200 || response.status >= 300) {
		if (retryAfterMs !== undefined) {
			yield* Effect.annotateCurrentSpan({ "resq.http.retry_after_ms": retryAfterMs });
		}
		const errorData = yield* response.json.pipe(
			Effect.catch(() => Effect.succeed(undefined as unknown)),
		);
		// Absent when the body could not be read: there is no text to keep.
		const bodyExcerpt = yield* response.text.pipe(
			Effect.map((text) => messageExcerpt(text, maxBodyChars)),
			Effect.catch(() => Effect.succeed(undefined)),
		);
		const errorMessage =
			response.status === 429
				? `Rate limit exceeded (429). Please slow down requests to ${url}`
				: `HTTP ${response.status}: ${bodyExcerpt ?? messageExcerpt("Request failed", maxBodyChars)}`;
		return yield* Effect.fail(
			new FetcherError(errorMessage, url, response.status, errorData, attempt, {
				traceId,
				retryAfterMs,
				kind: "status",
				bodyExcerpt,
			}),
		);
	}

	// Parse response data as JSON, with fallback to text and detailed error reporting
	return yield* response.json.pipe(
		Effect.catch((error: HttpClientError.HttpClientError) =>
			Effect.gen(function* () {
				const textOption = yield* response.text.pipe(
					Effect.map(Option.some),
					Effect.catch(() => Effect.succeed(Option.none<string>())),
				);
				if (Option.isSome(textOption)) {
					// The body arrived and is not JSON.
					const text = textOption.value;
					const rawContentType = HttpHeaders.get(response.headers, "content-type");
					const contentType = Option.map(rawContentType, (value) =>
						messageExcerpt(value, MESSAGE_SNIPPET_CHARS),
					);
					// A header that is blank once cleaned is no content type. Decide that
					// before capping: the cap appends "...", which is not blank.
					const contentTypeField = Option.getOrUndefined(
						Option.map(
							Option.filter(
								rawContentType,
								(value) => messageExcerpt(value, Number.POSITIVE_INFINITY).trim() !== "",
							),
							(value) => messageExcerpt(value, MESSAGE_SNIPPET_CHARS),
						),
					);
					const snippet = messageExcerpt(text, Math.min(MESSAGE_SNIPPET_CHARS, maxBodyChars));
					const errorMessage = `Failed to parse JSON response. Status: ${response.status}, Content-Type: ${Option.getOrElse(contentType, () => "unknown")}, Body: ${snippet}`;
					return yield* Effect.fail(
						new FetcherError(
							errorMessage,
							url,
							response.status,
							{ originalError: error, responseText: capText(text, maxBodyChars) },
							attempt,
							{
								traceId,
								kind: "parse",
								contentType: contentTypeField,
								bodyExcerpt: messageExcerpt(text, maxBodyChars),
							},
						),
					);
				}
				// The body could not be read at all.
				return yield* Effect.fail(
					new FetcherError(
						`Failed to parse response: ${error.message}`,
						url,
						response.status,
						undefined,
						attempt,
						{ traceId, kind: "transport", reason: "body-read" },
					),
				);
			}),
		),
	);
});
