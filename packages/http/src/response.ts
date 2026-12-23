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
 * {@link FetcherError} with a capped, cleaned excerpt of the body (read up to
 * `maxErrorBodyBytes`); a 2xx body (read up to `maxResponseBytes`, or failing as
 * `too-large`) is parsed as JSON, with a diagnostic when it is not, then decoded
 * against an optional schema.
 *
 * @module @resq-systems/http/response
 */

import { Cause, Effect, Exit, Option, Schema } from "effect";
import { Headers as HttpHeaders, HttpClientError, type HttpClientResponse } from "effect/http";
import { BodyTooLarge, bodyText, decodeText, readBody } from "./body.js";
import { capText, MESSAGE_SNIPPET_CHARS, messageExcerpt } from "./error-text.js";
import {
	asBodyFree,
	FetcherError,
	type FetcherErrorHeaders,
	FetcherValidationError,
	parseMessage,
	statusMessage,
	VALIDATION_FAILED_MESSAGE,
	STATUS_ERROR_HEADERS,
	type StatusErrorHeaderName,
} from "./errors.js";
import { redactLinkHeader, redactUrlWithPatterns } from "./observability.js";
import type { ResponseType, ValidationMode } from "./options.js";
import { releaseBody } from "./redirect.js";
import { resolveTraceId } from "./tracing.js";
import type { SyncSchema } from "./types.js";
import { collectValidationIssues } from "./validation-issues.js";

/**
 * Most characters of `problems` kept with `validation: { errors: "all" }`,
 * where Effect's text would otherwise list every issue (megabytes for a large
 * failing body). The `...` that marks a cut counts toward it.
 */
const MAX_ALL_PROBLEMS_CHARS = 8_192;

/**
 * Validates response data using the provided Effect schema.
 *
 * A rejected body fails with a {@link FetcherValidationError} whose `issues`
 * are built from the schema's issue tree (see {@link collectValidationIssues}).
 *
 * @param errors - `"first"` stops decoding at the first issue; `"all"` collects
 *   every issue and caps `problems` at {@link MAX_ALL_PROBLEMS_CHARS}.
 * @internal
 */
export const validateResponse = Effect.fnUntraced(function* <T>(
	data: unknown,
	attempt: number,
	url: string,
	schema?: SyncSchema<T>,
	onError?: (error: unknown) => void,
	traceId?: string,
	errors: ValidationMode = "first",
	bodyFree = false,
): Effect.fn.Return<T, FetcherValidationError> {
	if (!schema) {
		return data as T;
	}

	const result = Schema.decodeUnknownExit(schema)(
		data,
		errors === "all" ? { errors: "all" } : undefined,
	);

	if (Exit.isFailure(result)) {
		const schemaError = Cause.squash(result.cause);
		const text = schemaError instanceof Error ? schemaError.message : String(schemaError);
		const problems = errors === "all" ? capText(text, MAX_ALL_PROBLEMS_CHARS - "...".length) : text;
		// A schema that throws fails with the thrown value rather than an issue tree,
		// so it has no issues to report.
		const collected = Schema.isSchemaError(schemaError)
			? collectValidationIssues(schemaError.issue)
			: undefined;
		yield* Effect.annotateCurrentSpan({ "resq.http.validation_failed": true });
		const built = new FetcherValidationError(
			VALIDATION_FAILED_MESSAGE,
			url,
			problems,
			data,
			attempt,
			{ traceId, issues: collected?.issues, issuesTruncated: collected?.truncated },
		);
		// Before `onError` sees it, so what it logs has no body either.
		const validationError = bodyFree ? asBodyFree(built) : built;

		if (onError) onError(validationError);
		return yield* Effect.fail(validationError);
	}

	return result.value as T;
});

//#region Body parsing

/**
 * How much of a body to read, from the call's options.
 *
 * @internal
 */
export interface ResponseReading {
	/** `maxErrorBodyChars`: cap for upstream text kept on an error. */
	readonly maxBodyChars: number;
	/** `maxResponseBytes`: a larger `2xx` body fails as `too-large`. */
	readonly maxResponseBytes: number;
	/** `maxErrorBodyBytes`: a non-2xx body is read up to this many bytes. */
	readonly maxErrorBodyBytes: number;
	/**
	 * `future.bodyFreeMessages`: a status or parse failure's message names what
	 * happened instead of quoting the body.
	 */
	readonly bodyFreeMessages: boolean;
	/** `responseType`: how a `2xx` body is read; a non-2xx body is read as before. */
	readonly responseType: ResponseType;
	/** The call's redacted query names, for the URLs a status failure's headers hold. */
	readonly redactedQueryNames: ReadonlyArray<string | RegExp>;
}

/**
 * A status failure's headers: each name in {@link STATUS_ERROR_HEADERS} the
 * response carried (Effect's headers are lowercase-keyed, so names match
 * ignoring case), with `location` and the URLs in `link` redacted as the
 * request URL is.
 */
const statusErrorHeaders = (
	headers: HttpHeaders.Headers,
	redactedNames: ReadonlyArray<string | RegExp>,
): FetcherErrorHeaders => {
	const kept: { [Name in StatusErrorHeaderName]?: string } = {};
	for (const name of STATUS_ERROR_HEADERS) {
		const value = Option.getOrUndefined(HttpHeaders.get(headers, name));
		if (value === undefined) continue;
		kept[name] =
			name === "location"
				? redactUrlWithPatterns(value, redactedNames)
				: name === "link"
					? redactLinkHeader(value, redactedNames)
					: value;
	}
	return kept;
};

/** JSON as Effect's `json` reads it: an empty body is `null`. Throws when it is not JSON. */
const parseJson = (text: string): unknown => (text === "" ? null : JSON.parse(text));

const parsedOrUndefined = (text: string): unknown => {
	try {
		return parseJson(text);
	} catch {
		return undefined;
	}
};

const tooLargeMessage = (body: BodyTooLarge): string =>
	body.source === "content-length"
		? `Response body exceeded maxResponseBytes (limit ${body.limit} bytes, Content-Length ${body.received})`
		: `Response body exceeded maxResponseBytes (limit ${body.limit} bytes)`;

/** A 2xx body that arrived and is not JSON. */
const parseFailure = (
	response: HttpClientResponse.HttpClientResponse,
	url: string,
	attempt: number,
	traceId: string | undefined,
	text: string,
	cause: unknown,
	maxBodyChars: number,
	bodyFree: boolean,
): FetcherError => {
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
	const errorMessage = bodyFree
		? parseMessage(response.status, contentTypeField)
		: `Failed to parse JSON response. Status: ${response.status}, Content-Type: ${Option.getOrElse(contentType, () => "unknown")}, Body: ${snippet}`;
	// The same error Effect's own `json` reader reports for a body that is not JSON.
	const originalError = new HttpClientError.HttpClientError({
		reason: new HttpClientError.DecodeError({ request: response.request, response, cause }),
	});
	return new FetcherError(
		errorMessage,
		url,
		response.status,
		{ originalError, responseText: capText(text, maxBodyChars) },
		attempt,
		{
			traceId,
			kind: "parse",
			contentType: contentTypeField,
			bodyExcerpt: messageExcerpt(text, maxBodyChars),
		},
	);
};

/**
 * Parses the response, handling HTTP errors and JSON parsing. The body is read
 * once, by the counting reader, within `limits`.
 *
 * @param retryAfterMs - The response's `Retry-After` delay, already parsed by the
 *   caller (it also needs it for a timeout that fires while the body is read).
 * @param limits - The call's body limits.
 * @internal
 */
export const parseResponse = Effect.fnUntraced(function* (
	response: HttpClientResponse.HttpClientResponse,
	url: string,
	attempt: number,
	retryAfterMs: number | undefined,
	limits: ResponseReading,
): Effect.fn.Return<unknown, FetcherError> {
	const { maxBodyChars } = limits;
	yield* Effect.annotateCurrentSpan({ "http.response.status_code": response.status });
	const traceId = yield* resolveTraceId(response.headers);

	// Check for HTTP errors (non-2xx status codes)
	if (response.status < 200 || response.status >= 300) {
		if (retryAfterMs !== undefined) {
			yield* Effect.annotateCurrentSpan({ "resq.http.retry_after_ms": retryAfterMs });
		}
		// Absent when the body could not be read: there is no text to keep.
		const read = Option.getOrUndefined(
			yield* Effect.option(
				readBody(response, { maxBytes: limits.maxErrorBodyBytes, overflow: "truncate" }),
			),
		);
		const text = read === undefined ? undefined : bodyText(read);
		// A body cut short is not parsed: the JSON of its start is not the body's.
		const errorData =
			read === undefined || read.truncated || text === undefined
				? undefined
				: parsedOrUndefined(text);
		const bodyExcerpt =
			read === undefined || text === undefined
				? undefined
				: messageExcerpt(text, maxBodyChars, read.truncated);
		const errorMessage = limits.bodyFreeMessages
			? statusMessage(response.status)
			: response.status === 429
				? `Rate limit exceeded (429). Please slow down requests to ${url}`
				: `HTTP ${response.status}: ${bodyExcerpt ?? messageExcerpt("Request failed", maxBodyChars)}`;
		return yield* Effect.fail(
			new FetcherError(errorMessage, url, response.status, errorData, attempt, {
				traceId,
				retryAfterMs,
				kind: "status",
				bodyExcerpt,
				headers: statusErrorHeaders(response.headers, limits.redactedQueryNames),
			}),
		);
	}

	const { responseType } = limits;
	// Not read at all. A fetch body is cancelled now; any other backend's goes when
	// the attempt's scope closes, as every response does.
	if (responseType === "void") {
		yield* releaseBody(response);
		return undefined;
	}

	const read = yield* readBody(response, {
		maxBytes: limits.maxResponseBytes,
		overflow: "fail",
		owned: responseType === "bytes",
	}).pipe(
		Effect.catch((error) =>
			error instanceof BodyTooLarge
				? Effect.andThen(
						Effect.annotateCurrentSpan({ "resq.http.too_large": true }),
						Effect.fail(
							new FetcherError(tooLargeMessage(error), url, response.status, undefined, attempt, {
								traceId,
								kind: "too-large",
								limit: error.limit,
								received: error.received,
								source: error.source,
							}),
						),
					)
				: // The body could not be read at all.
					Effect.fail(
						new FetcherError(
							`Failed to parse response: ${error.message}`,
							url,
							response.status,
							undefined,
							attempt,
							{ traceId, kind: "transport", reason: "body-read" },
						),
					),
		),
	);

	if (responseType === "bytes") return read.bytes;
	if (responseType === "text") {
		return decodeText(
			read.bytes,
			Option.getOrUndefined(HttpHeaders.get(response.headers, "content-type")),
		);
	}

	const text = bodyText(read);
	return yield* Effect.try({
		try: () => parseJson(text),
		catch: (cause) =>
			parseFailure(
				response,
				url,
				attempt,
				traceId,
				text,
				cause,
				maxBodyChars,
				limits.bodyFreeMessages,
			),
	});
});

//#endregion
