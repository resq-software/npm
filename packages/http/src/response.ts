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
import { Headers as HttpHeaders, type HttpClientResponse } from "effect/http";
import { type BodyRead, BodyTooLarge, bodyText, decodeText, readBody } from "./body.js";
import { capText, MESSAGE_SNIPPET_CHARS, messageExcerpt } from "./error-text.js";
import {
	asBodyFree,
	createFetcherError,
	type FetcherErrorHeaders,
	type FetcherFailure,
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
	traceId?: string,
	errors: ValidationMode = "first",
	status?: number,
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
			{ traceId, issues: collected?.issues, issuesTruncated: collected?.truncated, status },
		);
		// Serialises with no body, so whatever logs it logs no body either.
		return yield* Effect.fail(asBodyFree(built));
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
	/** `responseType`: how a `2xx` body is read; a non-2xx body is read as before. */
	readonly responseType: ResponseType;
	/** The call's redacted query names, for the URLs a status failure's headers hold. */
	readonly redactedQueryNames: ReadonlyArray<string | RegExp>;
	/**
	 * Masks, in a URL a status failure's headers hold, what the call keeps out of
	 * every URL it reports beside its query values: an endpoint's redacted path
	 * parameters. Absent for the verbs.
	 */
	readonly maskUrl?: ((text: string) => string) | undefined;
	/**
	 * Redacts, in a failure's message, the request URL it quotes (the body
	 * reader's own error does) and what `maskUrl` masks. Absent, messages are
	 * kept as built.
	 */
	readonly scrub?: ((message: string) => string) | undefined;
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
	maskUrl: (text: string) => string = (text) => text,
): FetcherErrorHeaders => {
	const kept: { [Name in StatusErrorHeaderName]?: string } = {};
	for (const name of STATUS_ERROR_HEADERS) {
		const value = Option.getOrUndefined(HttpHeaders.get(headers, name));
		if (value === undefined) continue;
		kept[name] =
			name === "location"
				? maskUrl(redactUrlWithPatterns(value, redactedNames))
				: name === "link"
					? maskUrl(redactLinkHeader(value, redactedNames))
					: value;
	}
	return kept;
};

/**
 * JSON as Effect's `json` reads it: an empty body is `null`. Throws when it is not JSON.
 * @internal
 */
export const parseJson = (text: string): unknown => (text === "" ? null : JSON.parse(text));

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

/**
 * A `2xx` body over `maxResponseBytes`: `too-large`, with the limit and what
 * was received.
 * @internal
 */
export const tooLargeFailure = (
	body: BodyTooLarge,
	url: string,
	status: number,
	attempt: number,
	traceId: string | undefined,
): FetcherFailure =>
	createFetcherError(tooLargeMessage(body), url, status, undefined, attempt, {
		traceId,
		kind: "too-large",
		limit: body.limit,
		received: body.received,
		source: body.source,
	});

/**
 * A `2xx` body that could not be read: `transport`, with reason `body-read`.
 * @param message - The message, already free of anything the URL redacts.
 * @internal
 */
export const bodyReadFailure = (
	message: string,
	url: string,
	status: number,
	attempt: number,
	traceId: string | undefined,
): FetcherFailure =>
	createFetcherError(message, url, status, undefined, attempt, {
		traceId,
		kind: "transport",
		reason: "body-read",
	});

/**
 * A 2xx body that arrived and is not JSON.
 * @internal
 */
export const parseFailure = (
	response: HttpClientResponse.HttpClientResponse,
	url: string,
	attempt: number,
	traceId: string | undefined,
	text: string,
	maxBodyChars: number,
	options?: {
		/** The message, in place of the one built from the status and content type. */
		readonly message?: string | undefined;
		/**
		 * See {@link ResponseReading.scrub}: applied to the content type, before
		 * the message is built from it (a given message is a fixed phrase).
		 */
		readonly scrub?: ((message: string) => string) | undefined;
	},
): FetcherFailure => {
	const scrub = options?.scrub ?? ((value: string) => value);
	// Scrubbed before it is capped, so the cap cannot cut a masked value in two.
	const rawContentType = Option.map(HttpHeaders.get(response.headers, "content-type"), scrub);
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
	const errorMessage = options?.message ?? parseMessage(response.status, contentTypeField);
	// No `responseData`: the body is on `bodyExcerpt`, cleaned and capped, and
	// the parser's own error is not kept, since engines quote the body in it.
	return createFetcherError(errorMessage, url, response.status, undefined, attempt, {
		traceId,
		kind: "parse",
		contentType: contentTypeField,
		bodyExcerpt: messageExcerpt(text, maxBodyChars),
	});
};

/**
 * The start of a non-2xx body, as a status failure keeps it: within
 * `maxErrorBodyBytes`, cut short past it, or `undefined` when it could not be
 * read at all.
 *
 * @internal
 */
export const readErrorBody = (
	response: HttpClientResponse.HttpClientResponse,
	limits: Pick<ResponseReading, "maxErrorBodyBytes">,
): Effect.Effect<BodyRead | undefined> =>
	Effect.map(
		Effect.option(readBody(response, { maxBytes: limits.maxErrorBodyBytes, overflow: "truncate" })),
		Option.getOrUndefined,
	);

/**
 * The failure a response fails with for its status, from what was read of its
 * body (`read`, `undefined` when nothing could be): the body's data when all of
 * it is JSON, a capped excerpt of it, and its headers, URLs redacted. The
 * response's `Retry-After` delay is recorded on the span. Every status failure
 * is built here, the verbs' and an endpoint's alike.
 *
 * @param message - The failure's message: by default, the status's.
 * @internal
 */
export const statusFailure = (
	response: HttpClientResponse.HttpClientResponse,
	read: BodyRead | undefined,
	url: string,
	attempt: number,
	retryAfterMs: number | undefined,
	traceId: string | undefined,
	limits: Pick<ResponseReading, "maxBodyChars" | "redactedQueryNames" | "maskUrl">,
	message: string = statusMessage(response.status),
): Effect.Effect<FetcherFailure> =>
	Effect.suspend(() => {
		const text = read === undefined ? undefined : bodyText(read);
		const errorData =
			read === undefined || read.truncated || text === undefined
				? undefined
				: parsedOrUndefined(text);
		const bodyExcerpt =
			read === undefined || text === undefined
				? undefined
				: messageExcerpt(text, limits.maxBodyChars, read.truncated);
		const failure = createFetcherError(message, url, response.status, errorData, attempt, {
			traceId,
			retryAfterMs,
			kind: "status",
			bodyExcerpt,
			headers: statusErrorHeaders(response.headers, limits.redactedQueryNames, limits.maskUrl),
		});
		return retryAfterMs === undefined
			? Effect.succeed(failure)
			: Effect.as(
					Effect.annotateCurrentSpan({ "resq.http.retry_after_ms": retryAfterMs }),
					failure,
				);
	});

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
): Effect.fn.Return<unknown, FetcherFailure> {
	const { maxBodyChars, scrub } = limits;
	yield* Effect.annotateCurrentSpan({ "http.response.status_code": response.status });
	const traceId = yield* resolveTraceId(response.headers);

	// Check for HTTP errors (non-2xx status codes)
	if (response.status < 200 || response.status >= 300) {
		const read = yield* readErrorBody(response, limits);
		return yield* Effect.fail(
			yield* statusFailure(response, read, url, attempt, retryAfterMs, traceId, limits),
		);
	}
	// A body cut short is not parsed: the JSON of its start is not the body's.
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
						Effect.fail(tooLargeFailure(error, url, response.status, attempt, traceId)),
					)
				: // The body could not be read at all.
					Effect.fail(
						bodyReadFailure(
							readFailureMessage(error.message, scrub),
							url,
							response.status,
							attempt,
							traceId,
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
		catch: () => parseFailure(response, url, attempt, traceId, text, maxBodyChars, { scrub }),
	});
});

/**
 * The message of a body that could not be read: the body reader's own, which
 * quotes the request URL, scrubbed when `scrub` is given.
 *
 * @internal
 */
export const readFailureMessage = (
	detail: string,
	scrub: ((message: string) => string) | undefined,
): string => {
	const message = `Failed to parse response: ${detail}`;
	return scrub === undefined ? message : scrub(message);
};

//#endregion
