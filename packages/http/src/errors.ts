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
 * @fileoverview The errors a fetcher call fails with: {@link FetcherError} for
 * transport, HTTP and parsing failures and {@link FetcherValidationError} for
 * schema decode failures, with their metadata and the guards that tell them apart.
 *
 * @module @resq-systems/http/errors
 */

import { copyValidationIssues, type ValidationIssue } from "./validation-issues.js";

//#region Types

/**
 * What kind of failure a {@link FetcherError} is.
 *
 * - `status`: a non-2xx response.
 * - `timeout`: an attempt's `timeout` elapsed (headers, or a body that stalled).
 * - `deadline`: the call's `deadline` elapsed.
 * - `transport`: the request or its body did not complete; see `reason`.
 * - `parse`: a 2xx body arrived and is not valid JSON.
 * - `rejected`: refused before anything was sent, at a redirect hop, or by the
 *   client itself; never retried. See `reason`.
 * - `aborted`: the caller's `signal` fired; never retried. See `abortReason`.
 * - `too-large`: a `2xx` body went over `maxResponseBytes`; never retried. See
 *   `limit`, `received` and `source`.
 * - `validation`: the schema rejected a `2xx` body; reported by
 *   {@link FetcherValidationError}.
 *
 * Each kind has a class of its own; see {@link FetcherError}.
 */
export type FetcherErrorKind =
	| "status"
	| "timeout"
	| "deadline"
	| "transport"
	| "parse"
	| "too-large"
	| "aborted"
	| "rejected"
	| "validation";

/** Every kind but `validation`: the kinds {@link FetcherErrorMetadata.kind} accepts. */
type RequestFailureKind = Exclude<FetcherErrorKind, "validation">;

/**
 * The `_tag` of a {@link FetcherError}: its subclass's name, or
 * `"FetcherError"` for an error built with the base class itself.
 */
export type FetcherErrorTag =
	| "FetcherError"
	| "FetcherStatusError"
	| "FetcherTimeoutError"
	| "FetcherDeadlineError"
	| "FetcherTransportError"
	| "FetcherParseError"
	| "FetcherTooLargeError"
	| "FetcherAbortedError"
	| "FetcherRejectedError"
	| "FetcherValidationError";

/**
 * Every failure the fetcher reports, other than a schema rejection: one
 * subclass of {@link FetcherError} per kind.
 */
export type FetcherRequestFailure =
	| FetcherStatusError
	| FetcherTimeoutError
	| FetcherDeadlineError
	| FetcherTransportError
	| FetcherParseError
	| FetcherTooLargeError
	| FetcherAbortedError
	| FetcherRejectedError;

/**
 * Every failure a fetcher call reports: the error type of its Effect. Narrow
 * it with `Effect.catchTag` / `Effect.catchTags` on `_tag`, or by `kind`.
 */
export type FetcherFailure = FetcherRequestFailure | FetcherValidationError;

/**
 * Where a `too-large` failure learned the body's size: its declared
 * `Content-Length` (the body was not read), or the bytes read when reading
 * stopped.
 */
export type FetcherErrorSizeSource = "content-length" | "stream";

/**
 * Why a `rejected` or `transport` failure happened. More reasons may be added in
 * minor releases, so treat an unknown one like its kind.
 *
 * Rejected before a send:
 * - `invalid-option`: a numeric option, `retryJitter`, a hook (`onError` and
 *   `retryOn` included), `idempotencyKey`,
 *   an `originHeaders` key, `redactedQueryParams`, the `signal`, `bodyType`,
 *   `validation`, `tracing` or the deprecated `future` is invalid; or `request()` was given something other than an
 *   options object, a `method` the package does not send or `params` that are
 *   not an object, or a `body` it cannot read.
 * - `invalid-url`, `invalid-base-url`: the URL (`request()`'s `url` included)
 *   or `baseUrl` cannot be used.
 * - `host-blocked`, `host-not-allowed`: the host lists refused the target.
 * - `scheme-not-allowed`: the target is not http(s) where that matters.
 * - `body-encoding`: the body has no JSON form (a cycle, a `BigInt`), or its
 *   bytes or fields cannot be read (a detached buffer, a getter that throws).
 * - `body-type-mismatch`: the body is not one `bodyType` sends (`"form"`
 *   without a `FormData`; `"raw"` or `"urlencoded"` with anything else; `null`
 *   for those three; or a function, a symbol or an object that is not a plain
 *   object, an array or a `FormData` for `"json"` and `"text"`).
 * - `body-not-allowed`: a `GET` or `HEAD` call was given a body.
 *
 * Rejected at a redirect:
 * - `redirect-refused`: the hop's scheme or host was refused.
 * - `redirect-unfollowable`: the runtime hid the target, or origin-scoped
 *   headers are set where redirects cannot be checked.
 * - `redirect-invalid-location`: the `Location` header cannot be resolved.
 * - `redirect-limit`: `maxRedirects` was reached.
 *
 * Transport (`network` and `body-read`), or rejected by the client itself (the
 * other three):
 * - `network`: the HttpClient's transport failed (Effect's `TransportError`,
 *   which does not say whether DNS, the connection or TLS failed).
 * - `body-read`: a 2xx body could not be read.
 * - `client-error`: the HttpClient failed with anything else, such as the
 *   error of a client built with a circuit breaker or a rate limiter that is not
 *   provided through `asHttpClient`, or a combinator's store failure. Final:
 *   `retryOn` is not asked.
 * - `circuit-open`: a client provided through `asHttpClient` or
 *   `provideHttpClient` refused to send because its circuit breaker is open, or
 *   half open with its probe in flight. Final: `retryOn` is not asked, since
 *   against an open circuit a retry only waits.
 * - `rate-limited`: such a client refused to send because its rate limiter's
 *   limit was exceeded (a limiter consumed with `onExceeded: "fail"`; Effect's
 *   `withRateLimiter` waits instead). Final: `retryOn` is not asked.
 *
 * Rejected while waiting to send:
 * - `concurrency-limited`: the call's `originLimit` already had `concurrency`
 *   attempts in flight and `maxQueue` calls waiting for its origin. Nothing was
 *   sent for that attempt; never retried.
 *
 * Rejected by a handed-over response (`withResponse`, `getStream`), final:
 * - `body-consumed`: the body was read once already in a way that cannot be
 *   mixed: `stream` after another reader, any reader after `stream`, or
 *   `stream` run a second time.
 * - `response-closed`: the body was read after the callback ended, or after
 *   the scope `getStream` ran in closed.
 */
export type FetcherErrorReason =
	| "invalid-option"
	| "invalid-url"
	| "invalid-base-url"
	| "host-blocked"
	| "host-not-allowed"
	| "scheme-not-allowed"
	| "body-encoding"
	| "body-type-mismatch"
	| "body-not-allowed"
	| "redirect-refused"
	| "redirect-unfollowable"
	| "redirect-invalid-location"
	| "redirect-limit"
	| "network"
	| "body-read"
	| "client-error"
	| "circuit-open"
	| "rate-limited"
	| "concurrency-limited"
	| "body-consumed"
	| "response-closed";

/**
 * The response headers a `status` failure keeps, by lowercase name: the
 * validators a conditional request needs, where the resource is, when to come
 * back, and how the body was typed. Any other header is dropped, so nothing such
 * as `set-cookie` or `www-authenticate` reaches an error.
 */
export const STATUS_ERROR_HEADERS = Object.freeze([
	"cache-control",
	"content-type",
	"etag",
	"last-modified",
	"link",
	"location",
	"retry-after",
] as const);

/** A name in {@link STATUS_ERROR_HEADERS}. */
export type StatusErrorHeaderName = (typeof STATUS_ERROR_HEADERS)[number];

/**
 * The headers on {@link FetcherError.headers}: each name in
 * {@link STATUS_ERROR_HEADERS} the response carried, with its value as the
 * `HttpClient` gave it (`location` and `link` redacted).
 */
export type FetcherErrorHeaders = { readonly [Name in StatusErrorHeaderName]?: string };

/**
 * Optional diagnostic metadata attached to a {@link FetcherError}.
 */
export interface FetcherErrorMetadata {
	/** Active Effect span trace ID, or upstream `traceparent` trace ID when present. */
	readonly traceId?: string | undefined;
	/** Server-requested wait duration in milliseconds parsed from a `Retry-After` header. */
	readonly retryAfterMs?: number | undefined;
	/** The failure that led to this one, exposed as the standard `Error.cause`. */
	readonly cause?: unknown;
	/**
	 * The kind of failure. Defaults to `status` when a status is given and to
	 * `transport` otherwise. `validation` has a constructor of its own,
	 * {@link FetcherValidationError}.
	 */
	readonly kind?: RequestFailureKind | undefined;
	/** Why a `rejected` or `transport` failure happened. */
	readonly reason?: FetcherErrorReason | undefined;
	/** On a `timeout` failure, the `timeout` that elapsed, in milliseconds. */
	readonly timeoutMs?: number | undefined;
	/** On a `deadline` failure, the `deadline` that elapsed, in milliseconds. */
	readonly deadlineMs?: number | undefined;
	/** On an `aborted` failure, the signal's `reason`, of any type. */
	readonly abortReason?: unknown;
	/**
	 * On a `status` or `parse` failure, the body text as read, cleaned of control
	 * characters and capped at `maxErrorBodyChars`. A body cut at
	 * `maxErrorBodyBytes` ends in `...`.
	 */
	readonly bodyExcerpt?: string | undefined;
	/** On a `parse` failure, the response's `Content-Type`, cleaned and capped. */
	readonly contentType?: string | undefined;
	/** On a `too-large` failure, the `maxResponseBytes` the body went over. */
	readonly limit?: number | undefined;
	/**
	 * On a `too-large` failure, the declared `Content-Length` (when `source` is
	 * `content-length`) or the bytes read when reading stopped (`stream`).
	 */
	readonly received?: number | undefined;
	/** On a `too-large` failure, where `received` came from. */
	readonly source?: FetcherErrorSizeSource | undefined;
	/**
	 * On a `redirect-limit` failure the fetcher reached following redirects
	 * itself: where the redirect not followed pointed, absolute and redacted like the request URL.
	 */
	readonly location?: string | undefined;
	/**
	 * On a `status` failure: the response's headers named in
	 * {@link STATUS_ERROR_HEADERS}. The error keeps a frozen copy of those names
	 * whose value is a string; it does not redact them, so a caller building one
	 * redacts any URL first, as the fetcher does.
	 */
	readonly headers?: FetcherErrorHeaders | undefined;
	/** On a `deadline` failure, the last attempt's failure; see {@link FetcherError.lastFailure}. */
	readonly lastFailure?: FetcherFailure | undefined;
}

/**
 * Optional diagnostic metadata attached to a {@link FetcherValidationError}.
 */
export interface FetcherValidationErrorMetadata {
	/** Active Effect span trace ID, or upstream `traceparent` trace ID when present. */
	readonly traceId?: string | undefined;
	/** The structured issues; see {@link FetcherValidationError.issues}. Defaults to none. */
	readonly issues?: ReadonlyArray<ValidationIssue> | undefined;
	/** Whether `issues` was cut at a limit; see {@link FetcherValidationError.issuesTruncated}. */
	readonly issuesTruncated?: boolean | undefined;
	/**
	 * The status of the response whose body the schema rejected, when the
	 * failure keeps it: an endpoint call's does (see `@resq-systems/http/endpoint`),
	 * a verb's does not. Defaults to none.
	 */
	readonly status?: number | undefined;
}

/**
 * What {@link FetcherError.toSafeJSON} returns: the failure without any response
 * body text, safe to log. A field the error does not have is left out.
 */
export interface FetcherErrorSafeJSON {
	readonly _tag: FetcherErrorTag;
	readonly kind: FetcherErrorKind;
	/**
	 * A message without body text: `HTTP <status>` for a `status` failure,
	 * `Response is not valid JSON (status <status>[, content-type <type>])` for a
	 * `parse` failure, and the error's own message for every other kind, none of
	 * which carries body text.
	 */
	readonly message: string;
	/** The redacted request URL. */
	readonly url: string;
	readonly status?: number;
	readonly attempt?: number;
	readonly traceId?: string;
	readonly retryAfterMs?: number;
	readonly reason?: FetcherErrorReason;
	readonly timeoutMs?: number;
	readonly deadlineMs?: number;
	readonly contentType?: string;
	readonly limit?: number;
	readonly received?: number;
	readonly source?: FetcherErrorSizeSource;
	readonly location?: string;
}

/**
 * What {@link FetcherValidationError.toSafeJSON} returns: the failure without the
 * decoded body or the schema's problem text, safe to log.
 */
export interface FetcherValidationErrorSafeJSON {
	readonly _tag: "FetcherValidationError";
	readonly kind: "validation";
	readonly message: string;
	/** The redacted request URL. */
	readonly url: string;
	/** The status whose body the schema rejected, when the error keeps it. */
	readonly status?: number;
	readonly attempt?: number;
	readonly traceId?: string;
	/**
	 * The structured issues, which carry no part of the body. `toSafeJSON()`
	 * always sets this and {@link issuesTruncated}; both are optional in this type
	 * so code that builds the object itself keeps compiling.
	 */
	readonly issues?: ReadonlyArray<ValidationIssue>;
	/** Whether {@link issues} was cut at a limit. Always set by `toSafeJSON()`. */
	readonly issuesTruncated?: boolean;
}

//#endregion

//#region Headers

/**
 * A frozen copy of the names in {@link STATUS_ERROR_HEADERS} whose value is a
 * string. Each is read once, in a guard: a getter that throws drops that header.
 */
const copyErrorHeaders = (given: FetcherErrorHeaders): FetcherErrorHeaders => {
	const copy: { [Name in StatusErrorHeaderName]?: string } = {};
	for (const name of STATUS_ERROR_HEADERS) {
		let value: unknown;
		try {
			value = given[name];
		} catch {
			continue;
		}
		if (typeof value === "string") copy[name] = value;
	}
	return Object.freeze(copy);
};

//#endregion

//#region Messages

/**
 * The message of a {@link FetcherValidationError}, which never quotes the body.
 *
 * @internal
 */
export const VALIDATION_FAILED_MESSAGE = "Response validation failed";

/**
 * The message of a `status` failure that quotes no body: `HTTP 503`.
 *
 * @internal
 */
export const statusMessage = (status: number | undefined): string =>
	status === undefined ? "HTTP error" : `HTTP ${status}`;

/**
 * The message of a `parse` failure that quotes no body: `Response is not valid
 * JSON (status 200, content-type text/html)`, naming what it knows.
 *
 * @internal
 */
export const parseMessage = (
	status: number | undefined,
	contentType: string | undefined,
): string => {
	const details = [
		status === undefined ? undefined : `status ${status}`,
		contentType === undefined ? undefined : `content-type ${contentType}`,
	].filter((detail): detail is string => detail !== undefined);
	return details.length === 0
		? "Response is not valid JSON"
		: `Response is not valid JSON (${details.join(", ")})`;
};

/**
 * A message for `error` without body text. Only `status` and `parse` messages
 * quote the body, so only those are rebuilt, from the status and content type.
 */
const safeMessage = (error: FetcherError): string => {
	switch (error.kind) {
		case "status":
			return statusMessage(error.status);
		case "parse":
			return parseMessage(error.status, error.contentType);
		case "validation":
			return VALIDATION_FAILED_MESSAGE;
		default:
			return error.message;
	}
};

/**
 * Makes `error` serialise as its `toSafeJSON()`, as every error the fetcher
 * reports does. The `toJSON` it adds is an own
 * property that is not enumerable, so it is no field of the error: `Object.keys`
 * and spreads leave it out. Called on an error the fetcher has just built,
 * before anything else can see it. Calling it again changes nothing.
 *
 * @returns `error`, for chaining.
 * @internal
 */
export const asBodyFree = <E extends FetcherError>(error: E): E => {
	if (!Object.hasOwn(error, "toJSON")) {
		Object.defineProperty(error, "toJSON", {
			value: () => error.toSafeJSON(),
			enumerable: false,
			writable: true,
			configurable: true,
		});
	}
	return error;
};

/**
 * A copy of `error`, a `FetcherError` the fetcher did not build (one a custom
 * client raised, or built by hand, say), as the fetcher would have built it:
 * the subclass for its `kind` (a {@link FetcherValidationError} stays one),
 * its message the one `toSafeJSON()` reports, a `FetcherError` in its `cause`
 * or `lastFailure` copied the same way (one reached twice is copied once; a
 * chain that loops back is cut there), and serialising as its `toSafeJSON()`.
 * With `redaction`, the call handing the copy on redacts each copy's `url`,
 * `location`, message and the `location` and `link` in its `headers` as it
 * redacts its own, so a nested call that redacts less cannot carry a value that
 * call hides. Every other field is kept,
 * `responseData` and `bodyExcerpt` included; a `cause` that is not a
 * `FetcherError` is kept as it is.
 *
 * `error` itself is never touched, so a frozen error, or one its owner still
 * holds, stays as it was.
 *
 * @internal
 */
export const bodyFreeCopy = (error: FetcherError, redaction?: CopyRedaction): FetcherFailure =>
	copyBodyFree(error, { active: new Set(), done: new Map(), redaction });

/**
 * How the call handing a {@link bodyFreeCopy} on redacts it: `url` redacts a
 * URL (`url`, `location` and a `location` header), `link` a `link` header's
 * value, `text` the URLs a message quotes.
 *
 * @internal
 */
export interface CopyRedaction {
	readonly url: (url: string) => string;
	readonly link: (value: string) => string;
	readonly text: (message: string) => string;
}

/**
 * What one {@link bodyFreeCopy} has seen so far: `active` holds the errors whose
 * copy is still being built (the path from the outermost error down to this
 * one), `done` the copy of each error already finished. `redaction` is the one
 * it was given.
 */
interface CopyState {
	readonly active: Set<FetcherError>;
	readonly done: Map<FetcherError, FetcherFailure>;
	readonly redaction: CopyRedaction | undefined;
}

/** `url` as the copy reports it: redacted by `state.redaction`, when there is one. */
const copiedUrl = (url: string, state: CopyState): string =>
	state.redaction === undefined ? url : state.redaction.url(url);

/**
 * `headers` as the copy carries them: with a redaction, each name in
 * {@link STATUS_ERROR_HEADERS} that is a string, read once in a guard as
 * {@link copyErrorHeaders} reads it, with `location` and `link` redacted.
 */
const copiedHeaders = (
	headers: FetcherErrorHeaders | undefined,
	state: CopyState,
): FetcherErrorHeaders | undefined => {
	const { redaction } = state;
	if (headers === undefined || redaction === undefined) return headers;
	const copy: { [Name in StatusErrorHeaderName]?: string } = {};
	for (const name of STATUS_ERROR_HEADERS) {
		let value: unknown;
		try {
			value = headers[name];
		} catch {
			continue;
		}
		if (typeof value !== "string") continue;
		copy[name] =
			name === "location" ? redaction.url(value) : name === "link" ? redaction.link(value) : value;
	}
	return copy;
};

/** `value` when it is a `FetcherError`; a revoked `Proxy`, which throws on `instanceof`, is not. */
const asFetcherError = (value: unknown): FetcherError | undefined =>
	isFetcherError(value) ? value : undefined;

/**
 * `nested` copied by {@link copyBodyFree}: the copy already made when the chain
 * reaches it a second time (a failure that is both `cause` and `lastFailure`,
 * say, or the `cause` of one and the `lastFailure` of another), so every copy
 * points at one copy of it; `undefined` when it is absent or when the chain
 * loops back to an error whose copy is still being built.
 */
const copyNested = (
	nested: FetcherError | undefined,
	state: CopyState,
): FetcherFailure | undefined => {
	if (nested === undefined || state.active.has(nested)) return undefined;
	return state.done.get(nested) ?? copyBodyFree(nested, state);
};

const copyBodyFree = (error: FetcherError, state: CopyState): FetcherFailure => {
	state.active.add(error);
	try {
		const copy = buildBodyFreeCopy(error, state);
		state.done.set(error, copy);
		return copy;
	} finally {
		state.active.delete(error);
	}
};

const buildBodyFreeCopy = (error: FetcherError, state: CopyState): FetcherFailure => {
	const url = copiedUrl(error.url, state);
	if (error instanceof FetcherValidationError) {
		return asBodyFree(
			new FetcherValidationError(
				VALIDATION_FAILED_MESSAGE,
				url,
				error.problems,
				error.responseData,
				error.attempt,
				{
					traceId: error.traceId,
					issues: error.issues,
					issuesTruncated: error.issuesTruncated,
					status: error.status,
				},
			),
		);
	}
	const nestedCause = asFetcherError(error.cause);
	const causeCopy = copyNested(nestedCause, state);
	// Usually the same object as `cause`: `state.done` hands back that copy.
	const lastCopy = copyNested(asFetcherError(error.lastFailure), state);
	const message = safeMessage(error);
	const { location } = error;
	return asBodyFree(
		createFetcherError(
			state.redaction === undefined ? message : state.redaction.text(message),
			url,
			error.status,
			error.responseData,
			error.attempt,
			{
				traceId: error.traceId,
				retryAfterMs: error.retryAfterMs,
				cause: nestedCause === undefined ? error.cause : causeCopy,
				lastFailure: lastCopy,
				kind: error.kind === "validation" ? undefined : error.kind,
				reason: error.reason,
				timeoutMs: error.timeoutMs,
				deadlineMs: error.deadlineMs,
				abortReason: error.abortReason,
				bodyExcerpt: error.bodyExcerpt,
				contentType: error.contentType,
				limit: error.limit,
				received: error.received,
				source: error.source,
				location: location === undefined ? undefined : copiedUrl(location, state),
				headers: copiedHeaders(error.headers, state),
			},
		),
	);
};

//#endregion

//#region Public API

/**
 * The base class of every fetcher failure. The fetcher reports one subclass per
 * kind of failure, each with its own `_tag` for `Effect.catchTag` /
 * `Effect.catchTags`: {@link FetcherStatusError}, {@link FetcherTimeoutError},
 * {@link FetcherDeadlineError}, {@link FetcherTransportError},
 * {@link FetcherParseError}, {@link FetcherTooLargeError},
 * {@link FetcherAbortedError}, {@link FetcherRejectedError} and
 * {@link FetcherValidationError} (a schema rejection). `instanceof FetcherError`
 * and {@link isFetcherError} match all of them; {@link FetcherError.kind} names
 * the kind too, and {@link FetcherError.reason} says why a `rejected` or
 * `transport` failure happened.
 *
 * Built directly (by a custom client, say), it keeps `_tag: "FetcherError"`; the
 * fetcher passes such an error on as the subclass for its `kind`.
 *
 * @property url - The (redacted) request URL: userinfo, sensitive query values and
 *   sensitive fragment values are replaced with `REDACTED`.
 * @property status - HTTP status code, when one was received: on a `status`
 *   failure, on a `parse`, `body-read` or `too-large` failure (the `2xx` whose
 *   body failed), on a `timeout` whose non-2xx response arrived but whose body stalled, and on
 *   a `rejected` redirect that was not followed (its `3xx`). A deadline error
 *   carries the status of the last failed attempt. Absent when no response
 *   arrived: pre-flight rejections, refused hops, transport failures, and
 *   timeouts before the headers or of a `2xx` body. Absent on an `aborted`
 *   failure.
 * @property responseData - Best-effort capture of the response body
 *   (parsed when possible, otherwise the raw text). **May contain sensitive
 *   upstream data**: it is not redacted, so do not log or forward it blindly.
 *   The fetcher's `message` never quotes it (`HTTP 503`, say).
 * @property cause - On a deadline error, the last attempt's failure; on a
 *   request-body serialisation failure, the serialisation error.
 * @property attempt - Attempt number (1-indexed) at which the failure
 *   occurred. Pre-flight and body-encoding failures report `1`.
 * @property traceId - Active trace ID or upstream `traceparent` trace ID when available.
 * @property retryAfterMs - Parsed `Retry-After` delay in milliseconds, on a response whose
 *   status is in `DEFAULT_RETRY_STATUSES`.
 * @property kind - What kind of failure this is (see {@link FetcherErrorKind}).
 * @property reason - Why a `rejected` or `transport` failure happened (see
 *   {@link FetcherErrorReason}); absent for the other kinds.
 * @property timeoutMs - On a `timeout` failure, the `timeout` that elapsed.
 * @property deadlineMs - On a `deadline` failure, the `deadline` that elapsed.
 * @property abortReason - On an `aborted` failure, the signal's `reason` (by
 *   default the runtime's `AbortError`), of any type. It is the caller's own
 *   value, so it is kept as given.
 * @property contentType - On a `parse` failure, the response's `Content-Type`
 *   (cleaned of control characters and capped), when it had one.
 * @property bodyExcerpt - On a `status` or `parse` failure, the response body as
 *   text, cleaned of control characters and capped at `maxErrorBodyChars`, for
 *   JSON and non-JSON bodies alike (a `429` included, whose message leaves the
 *   body out). A non-2xx body cut at `maxErrorBodyBytes` ends in `...`. Absent
 *   when the body could not be read and on every other kind, except a deadline
 *   error, which carries the last failure's. **Upstream content**: it can hold
 *   personal data or tokens, so log {@link FetcherError.toSafeJSON} instead.
 * @property limit - On a `too-large` failure, the `maxResponseBytes` the body
 *   went over.
 * @property received - On a `too-large` failure, the declared `Content-Length`
 *   when `source` is `content-length` (no byte was read), or the bytes read when
 *   reading stopped, `stream` (the limit plus at most the chunk that crossed it).
 * @property source - On a `too-large` failure, where `received` came from.
 * @property location - On a `redirect-limit` failure the fetcher reached
 *   following redirects itself: where the redirect the fetcher did not follow pointed, resolved
 *   against the request's URL and redacted like {@link url} (userinfo, sensitive
 *   and `redactedQueryParams` values). With `maxRedirects: 0` it is the redirect
 *   to handle by hand; a value a redaction replaced cannot be followed. Its
 *   target passed the checks a hop gets (http(s), the host lists). **The
 *   server chose it**: a token in its path, or nested inside a parameter's
 *   value, is not redacted, so treat it as sensitive in logs.
 */
export class FetcherError extends Error {
	/**
	 * `"FetcherError"` only on an error built with this class itself: every error
	 * the fetcher reports is one of its subclasses, with a tag of its own.
	 */
	readonly _tag: FetcherErrorTag = "FetcherError";
	readonly [Symbol.toStringTag]: string = "FetcherError";
	public readonly kind: FetcherErrorKind;
	public readonly reason?: FetcherErrorReason;
	public readonly traceId?: string;
	public readonly retryAfterMs?: number;
	public readonly timeoutMs?: number;
	public readonly deadlineMs?: number;
	public readonly abortReason?: unknown;
	public readonly contentType?: string;
	public readonly bodyExcerpt?: string;
	public readonly limit?: number;
	public readonly received?: number;
	public readonly source?: FetcherErrorSizeSource;
	public readonly location?: string;
	/**
	 * On a `deadline` failure, the last attempt's failure (also its `cause`):
	 * absent when the deadline ended the first attempt. {@link toSafeJSON} leaves
	 * it out.
	 */
	public readonly lastFailure?: FetcherFailure;
	/**
	 * On a `status` failure the fetcher builds: the response's headers named in
	 * {@link STATUS_ERROR_HEADERS}, frozen, and an empty object when it carried
	 * none of them. A `304` answering a conditional request keeps its `etag` and
	 * `last-modified` here. `location` and every URL in `link` are redacted as
	 * {@link url} is. {@link toSafeJSON} leaves them out.
	 */
	public readonly headers?: FetcherErrorHeaders;

	constructor(
		message: string,
		public readonly url: string,
		public readonly status?: number,
		public readonly responseData?: unknown,
		public readonly attempt?: number,
		metadata?: FetcherErrorMetadata,
	) {
		super(message, metadata?.cause === undefined ? undefined : { cause: metadata.cause });
		this.name = "FetcherError";
		this.kind = metadata?.kind ?? (status === undefined ? "transport" : "status");
		if (metadata?.reason !== undefined) {
			this.reason = metadata.reason;
		}
		if (metadata?.traceId !== undefined) {
			this.traceId = metadata.traceId;
		}
		if (metadata?.retryAfterMs !== undefined) {
			this.retryAfterMs = metadata.retryAfterMs;
		}
		if (metadata?.timeoutMs !== undefined) {
			this.timeoutMs = metadata.timeoutMs;
		}
		if (metadata?.deadlineMs !== undefined) {
			this.deadlineMs = metadata.deadlineMs;
		}
		if (metadata?.abortReason !== undefined) {
			this.abortReason = metadata.abortReason;
		}
		if (metadata?.contentType !== undefined) {
			this.contentType = metadata.contentType;
		}
		if (metadata?.bodyExcerpt !== undefined) {
			this.bodyExcerpt = metadata.bodyExcerpt;
		}
		if (metadata?.limit !== undefined) {
			this.limit = metadata.limit;
		}
		if (metadata?.received !== undefined) {
			this.received = metadata.received;
		}
		if (metadata?.source !== undefined) {
			this.source = metadata.source;
		}
		if (metadata?.location !== undefined) {
			this.location = metadata.location;
		}
		if (metadata?.lastFailure !== undefined) {
			this.lastFailure = metadata.lastFailure;
		}
		if (metadata?.headers !== undefined) {
			this.headers = copyErrorHeaders(metadata.headers);
		}
	}

	/**
	 * The failure as a plain object for logging, without any response body text.
	 * `responseData`, `bodyExcerpt`, `cause` and `lastFailure` (which can be
	 * another failure with a body), `abortReason` (the caller's own value) and
	 * `headers` (whose URLs can
	 * carry more than the redacted query names) are left out, and the
	 * message of a `status` or `parse` failure is rebuilt from its status and
	 * content type, in case code other than the fetcher built it with body text.
	 * Every other kind keeps its message: the fetcher builds those without body
	 * text (a `FetcherError` a custom client constructs keeps whatever message it
	 * was given). For an error the fetcher reports, its own `message` is already
	 * this one and `JSON.stringify(error)` gives this object.
	 *
	 * @returns A new object on each call; fields the error does not have are left out.
	 */
	toSafeJSON(): FetcherErrorSafeJSON {
		return {
			_tag: this._tag,
			kind: this.kind,
			message: safeMessage(this),
			url: this.url,
			...(this.status === undefined ? {} : { status: this.status }),
			...(this.attempt === undefined ? {} : { attempt: this.attempt }),
			...(this.traceId === undefined ? {} : { traceId: this.traceId }),
			...(this.retryAfterMs === undefined ? {} : { retryAfterMs: this.retryAfterMs }),
			...(this.reason === undefined ? {} : { reason: this.reason }),
			...(this.timeoutMs === undefined ? {} : { timeoutMs: this.timeoutMs }),
			...(this.deadlineMs === undefined ? {} : { deadlineMs: this.deadlineMs }),
			...(this.contentType === undefined ? {} : { contentType: this.contentType }),
			...(this.limit === undefined ? {} : { limit: this.limit }),
			...(this.received === undefined ? {} : { received: this.received }),
			...(this.source === undefined ? {} : { source: this.source }),
			...(this.location === undefined ? {} : { location: this.location }),
		};
	}

	/**
	 * Render a single-line diagnostic including the URL and, when known, the HTTP
	 * status, retry attempt, and trace ID — suited for log lines where a full stack
	 * trace is noise.
	 */
	override toString(): string {
		const statusStr = this.status ? `, Status: ${this.status}` : "";
		const attemptStr = this.attempt ? `, Attempt: ${this.attempt}` : "";
		const traceStr = this.traceId ? `, Trace: ${this.traceId}` : "";
		return `${this.name}: ${this.message} (URL: ${this.url}${statusStr}${attemptStr}${traceStr})`;
	}
}

/**
 * A non-2xx response. `status` is set; `retryAfterMs`, `headers`,
 * `bodyExcerpt` and `responseData` are set when the response had them.
 * Retried by the built-in rule when `status` is in `DEFAULT_RETRY_STATUSES`.
 */
export class FetcherStatusError extends FetcherError {
	override readonly _tag = "FetcherStatusError" as const;
	override readonly kind = "status" as const;
	override readonly [Symbol.toStringTag] = "FetcherStatusError";
	override name = "FetcherStatusError";
}

/**
 * An attempt's `timeout` elapsed: before the headers, or while the body
 * arrived. `timeoutMs` is set; `status` and `retryAfterMs` too when a non-2xx
 * response arrived and its body stalled. Retried by the built-in rule when it
 * carries no status or one in `DEFAULT_RETRY_STATUSES`.
 */
export class FetcherTimeoutError extends FetcherError {
	override readonly _tag = "FetcherTimeoutError" as const;
	override readonly kind = "timeout" as const;
	override readonly [Symbol.toStringTag] = "FetcherTimeoutError";
	override name = "FetcherTimeoutError";
}

/**
 * The call's `deadline` elapsed. `deadlineMs` is set; `lastFailure` (also
 * `cause`) is the last attempt's failure, absent when the deadline ended the
 * first attempt, and `status`, `responseData`, `bodyExcerpt`, `retryAfterMs`
 * and `headers` are copied from it unless it was a schema rejection. Final:
 * never retried.
 */
export class FetcherDeadlineError extends FetcherError {
	override readonly _tag = "FetcherDeadlineError" as const;
	override readonly kind = "deadline" as const;
	override readonly [Symbol.toStringTag] = "FetcherDeadlineError";
	override name = "FetcherDeadlineError";
}

/**
 * The request or its body did not complete. `reason` is `network` (Effect's
 * `TransportError`, which does not say whether DNS, the connection or TLS
 * failed) or `body-read` (a `2xx` body could not be read: a reset, a truncated
 * body, a decompression failure). The message is scrubbed of the request URL,
 * and the raw Effect error is never kept, since its message embeds that URL.
 * Retried by the built-in rule.
 */
export class FetcherTransportError extends FetcherError {
	override readonly _tag = "FetcherTransportError" as const;
	override readonly kind = "transport" as const;
	override readonly [Symbol.toStringTag] = "FetcherTransportError";
	override name = "FetcherTransportError";
}

/**
 * A `2xx` body arrived and is not valid JSON. `status` is set, `contentType`
 * when the response had one, and `bodyExcerpt` holds the body as text. An
 * empty body is no failure (it resolves to `null`), and a body that could not
 * be read is a {@link FetcherTransportError}. Not retried by the built-in rule:
 * the same body fails the same way.
 */
export class FetcherParseError extends FetcherError {
	override readonly _tag = "FetcherParseError" as const;
	override readonly kind = "parse" as const;
	override readonly [Symbol.toStringTag] = "FetcherParseError";
	override name = "FetcherParseError";
}

/**
 * A `2xx` body went over `maxResponseBytes` (`maxErrorBodyBytes` only
 * truncates). `limit`, `received` and `source` say by how much and how the
 * fetcher learned it. Final: never retried, and `retryOn` is not asked.
 */
export class FetcherTooLargeError extends FetcherError {
	override readonly _tag = "FetcherTooLargeError" as const;
	override readonly kind = "too-large" as const;
	override readonly [Symbol.toStringTag] = "FetcherTooLargeError";
	override name = "FetcherTooLargeError";
}

/**
 * The call's `signal` fired. `abortReason` is the signal's `reason`, of any
 * type, kept as given. Final: never retried, and `retryOn` is not asked.
 */
export class FetcherAbortedError extends FetcherError {
	override readonly _tag = "FetcherAbortedError" as const;
	override readonly kind = "aborted" as const;
	override readonly [Symbol.toStringTag] = "FetcherAbortedError";
	override name = "FetcherAbortedError";
}

/**
 * Refused before a send, while waiting to send, at a redirect hop, or by the
 * client itself. `reason` says why (see {@link FetcherErrorReason}); a redirect
 * left unfollowed at `maxRedirects` keeps its `location`. Final: never retried,
 * and `retryOn` is not asked.
 */
export class FetcherRejectedError extends FetcherError {
	override readonly _tag = "FetcherRejectedError" as const;
	override readonly kind = "rejected" as const;
	override readonly [Symbol.toStringTag] = "FetcherRejectedError";
	override name = "FetcherRejectedError";
}

/**
 * A response body the schema rejected (kind `validation`). A
 * {@link FetcherError} like every other failure, with its own name and tag.
 *
 * @property url - The redacted request URL.
 * @property responseData - The decoded value that failed validation. **Upstream
 *   data**, not redacted.
 * @property attempt - Retry attempt number (1-indexed) at which the
 *   failure occurred.
 * @property kind - Always `validation`.
 */
export class FetcherValidationError extends FetcherError {
	override readonly _tag = "FetcherValidationError" as const;
	override readonly kind = "validation" as const;
	override readonly [Symbol.toStringTag] = "FetcherValidationError";
	override name = "FetcherValidationError";
	/**
	 * Effect's own text for the failure.
	 *
	 * @deprecated It can quote keys from the body and custom filter messages: log
	 * {@link issues} instead. Kept for code written for 3.x; capped at 8 KiB with
	 * `validation: { errors: "all" }`.
	 */
	public readonly problems: string;
	/**
	 * What the schema rejected, as a list that is safe to log: each issue's
	 * `path`, `code` (a closed set), `expected` (from the schema) and a fixed
	 * `summary`, with no input value, no custom filter message and `"[key]"` for
	 * any key the schema does not declare. At most 64 issues, in the schema's
	 * order. With the default `validation: { errors: "first" }` it holds what
	 * Effect reports for the first problem: usually one issue, one per member when
	 * no member of a union accepts the value. With `"all"`, every issue up to the
	 * limits. Empty when the schema threw instead of reporting (then `problems`
	 * holds what it threw) and on an error built without issues. Issues passed to
	 * the constructor are held to the same bounds: copied with only these four
	 * fields, an unknown `code` dropped, `summary` replaced by the code's fixed
	 * sentence, `expected` capped at 200 characters, at most 64 path segments and
	 * 64 issues. Frozen.
	 */
	public readonly issues: ReadonlyArray<ValidationIssue>;
	/**
	 * Whether {@link issues} stopped at a limit (64 issues, 32 issue-tree nodes
	 * deep, 8,192 nodes, 64 path segments) and left part of the schema's report
	 * out. Also `true` for an error built with issues the constructor had to cut
	 * or drop (more than 64, a longer path, an entry that is not an issue).
	 */
	public readonly issuesTruncated: boolean;

	constructor(
		message: string,
		url: string,
		problems: string,
		responseData: unknown,
		attempt?: number,
		metadata?: FetcherValidationErrorMetadata,
	) {
		super(
			message,
			url,
			metadata?.status,
			responseData,
			attempt,
			metadata?.traceId === undefined ? undefined : { traceId: metadata.traceId },
		);
		this.problems = problems;
		// Copied, so freezing never touches objects the caller passed in, and capped
		// like the issues the fetcher builds.
		const copied = copyValidationIssues(metadata?.issues, metadata?.issuesTruncated);
		this.issues = copied.issues;
		this.issuesTruncated = copied.truncated;
	}

	/**
	 * Return the schema's raw problem description, for callers that want the parse
	 * errors without the surrounding {@link toString} formatting.
	 *
	 * @returns The schema parse-error messages captured at construction.
	 * @deprecated As {@link problems}: log {@link issues} instead.
	 */
	getProblemsString(): string {
		return this.problems;
	}

	/**
	 * The failure as a plain object for logging, without the decoded body
	 * (`responseData`) or the schema's problem text (`problems`), either of which
	 * can quote response data. The message is the fixed phrase the fetcher uses;
	 * {@link issues} and {@link issuesTruncated} say what the schema rejected.
	 * `JSON.stringify(error)` gives this object for an error the fetcher reports.
	 *
	 * @returns A new object on each call; fields the error does not have are left out.
	 */
	override toSafeJSON(): FetcherValidationErrorSafeJSON &
		Required<Pick<FetcherValidationErrorSafeJSON, "issues" | "issuesTruncated">> {
		return {
			_tag: this._tag,
			kind: this.kind,
			message: VALIDATION_FAILED_MESSAGE,
			url: this.url,
			...(this.status === undefined ? {} : { status: this.status }),
			...(this.attempt === undefined ? {} : { attempt: this.attempt }),
			...(this.traceId === undefined ? {} : { traceId: this.traceId }),
			issues: this.issues,
			issuesTruncated: this.issuesTruncated,
		};
	}
}

//#endregion

//#region Construction

/** The class the fetcher builds for each kind of failure but `validation`. */
const CLASS_BY_KIND = {
	status: FetcherStatusError,
	timeout: FetcherTimeoutError,
	deadline: FetcherDeadlineError,
	transport: FetcherTransportError,
	parse: FetcherParseError,
	"too-large": FetcherTooLargeError,
	aborted: FetcherAbortedError,
	rejected: FetcherRejectedError,
} as const satisfies Record<RequestFailureKind, typeof FetcherError>;

const isRequestFailureKind = (kind: unknown): kind is RequestFailureKind =>
	typeof kind === "string" && Object.hasOwn(CLASS_BY_KIND, kind);

/**
 * Builds the {@link FetcherError} subclass for `metadata.kind`, which defaults
 * to `status` when a status is given and to `transport` otherwise, as the base
 * class does. A kind that is not one of the eight (from a caller that is not
 * type-checked) takes that default too.
 *
 * @internal
 */
export const createFetcherError = (
	message: string,
	url: string,
	status?: number,
	responseData?: unknown,
	attempt?: number,
	metadata?: FetcherErrorMetadata,
): FetcherRequestFailure => {
	const given: unknown = metadata?.kind;
	const kind = isRequestFailureKind(given) ? given : status === undefined ? "transport" : "status";
	return new CLASS_BY_KIND[kind](message, url, status, responseData, attempt, metadata);
};

//#endregion

//#region Guards

/**
 * Whether `error` is a fetcher failure: a {@link FetcherError} or any of its
 * subclasses, {@link FetcherValidationError} included. Never throws, even for a
 * revoked `Proxy`, whose prototype cannot be read.
 */
export const isFetcherError = (error: unknown): error is FetcherError => {
	try {
		return error instanceof FetcherError;
	} catch {
		return false;
	}
};

/**
 * Type guard: narrows unknown to FetcherValidationError.
 *
 * @internal
 */
export const isFetcherValidationError = (error: unknown): error is FetcherValidationError =>
	isFetcherError(error) && error instanceof FetcherValidationError;

//#endregion
