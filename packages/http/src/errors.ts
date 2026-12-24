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
 * - `rejected`: refused before anything was sent, or at a redirect hop, or,
 *   under `future.strictRetry`, by the client itself; never retried. See
 *   `reason`.
 * - `aborted`: the caller's `signal` fired; never retried. See `abortReason`.
 * - `too-large`: a `2xx` body went over `maxResponseBytes`; never retried. See
 *   `limit`, `received` and `source`.
 *
 * {@link FetcherValidationError} reports `validation`.
 */
export type FetcherErrorKind =
	"status" | "timeout" | "deadline" | "transport" | "parse" | "too-large" | "aborted" | "rejected";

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
 * - `invalid-option`: a numeric option, `retryJitter`, a retry hook (and
 *   `onError` or `retryOn` under `future.terminalOnError`), `idempotencyKey`,
 *   an `originHeaders` key, `redactedQueryParams`, the `signal`, `bodyType`,
 *   `validation`, `tracing` or `future` is invalid; or `request()` was given something other than an
 *   options object, a `method` the package does not send or `params` that are
 *   not an object, or a `body` it cannot read.
 * - `invalid-url`, `invalid-base-url`: the URL (`request()`'s `url` included)
 *   or `baseUrl` cannot be used.
 * - `host-blocked`, `host-not-allowed`: the host lists refused the target.
 * - `scheme-not-allowed`: the target is not http(s) where that matters.
 * - `body-encoding`: the body has no JSON form (a cycle, a `BigInt`), or its
 *   bytes or fields cannot be read (a detached buffer, a getter that throws).
 * - `body-type-mismatch`: the body is not one `bodyType` sends (`"form"`
 *   without a `FormData`; `"raw"` or `"urlencoded"` with anything else; under
 *   4.0's body rules, `null` for those three, or a function, a symbol or an
 *   object that is not a plain object, an array or a `FormData` for `"json"`
 *   and `"text"`).
 * - `body-not-allowed`: under 4.0's body rules, a `GET` or `HEAD` call was
 *   given a body.
 *
 * 4.0's body rules apply under `future.strictBody`, and always to a body
 * `request()` sends or `del()` and `options()` take as `options.body`.
 *
 * Rejected at a redirect:
 * - `redirect-refused`: the hop's scheme or host was refused.
 * - `redirect-unfollowable`: the runtime hid the target, or origin-scoped
 *   headers are set where redirects cannot be checked.
 * - `redirect-invalid-location`: the `Location` header cannot be resolved.
 * - `redirect-limit`: `maxRedirects` was reached.
 *
 * Transport, or rejected by the client under `future.strictRetry` (all but
 * `network` and `body-read`, which stay transport failures):
 * - `network`: the HttpClient's transport failed (Effect's `TransportError`,
 *   which does not say whether DNS, the connection or TLS failed).
 * - `body-read`: a 2xx body could not be read.
 * - `client-error`: the HttpClient failed with anything else, such as the
 *   error of a client built with a circuit breaker or a rate limiter that is not
 *   provided through `asHttpClient`, or a combinator's store failure. Retried
 *   like any transport failure unless `retryOn` refuses it; final under
 *   `future.strictRetry`.
 * - `circuit-open`: a client provided through `asHttpClient` or
 *   `provideHttpClient` refused to send because its circuit breaker is open, or
 *   half open with its probe in flight. Retried like any transport failure
 *   unless `retryOn` refuses it, which against an open circuit only waits;
 *   final under `future.strictRetry`.
 * - `rate-limited`: such a client refused to send because its rate limiter's
 *   limit was exceeded (a limiter consumed with `onExceeded: "fail"`; Effect's
 *   `withRateLimiter` waits instead). Retried the same way, and final under
 *   `future.strictRetry`.
 *
 * Rejected while waiting to send:
 * - `concurrency-limited`: the call's `originLimit` already had `concurrency`
 *   attempts in flight and `maxQueue` calls waiting for its origin. Nothing was
 *   sent for that attempt; never retried.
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
	| "concurrency-limited";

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
	 * `transport` otherwise.
	 */
	readonly kind?: FetcherErrorKind | undefined;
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
	 * Under `future.checkedRedirects`, on a `redirect-limit` failure: where the
	 * redirect not followed pointed, absolute and redacted like the request URL.
	 */
	readonly location?: string | undefined;
	/**
	 * On a `status` failure: the response's headers named in
	 * {@link STATUS_ERROR_HEADERS}. The error keeps a frozen copy of those names
	 * whose value is a string; it does not redact them, so a caller building one
	 * redacts any URL first, as the fetcher does.
	 */
	readonly headers?: FetcherErrorHeaders | undefined;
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
}

/**
 * What {@link FetcherError.toSafeJSON} returns: the failure without any response
 * body text, safe to log. A field the error does not have is left out.
 */
export interface FetcherErrorSafeJSON {
	readonly _tag: "FetcherError";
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
	readonly attempt?: number;
	readonly traceId?: string;
	/**
	 * The structured issues, which carry no part of the body. `toSafeJSON()`
	 * always sets this and {@link issuesTruncated}; both are optional in this type
	 * so 3.x code that builds the object itself keeps compiling.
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
		default:
			return error.message;
	}
};

/**
 * Makes `error` serialise as its `toSafeJSON()`, as every error does in 4.0,
 * for a call made with `future.bodyFreeMessages`. The `toJSON` it adds is an own
 * property that is not enumerable, so it is no field of the error: `Object.keys`
 * and spreads leave it out. Called on an error the fetcher has just built,
 * before anything else can see it. Calling it again changes nothing.
 *
 * @returns `error`, for chaining.
 * @internal
 */
export const asBodyFree = <E extends FetcherError | FetcherValidationError>(error: E): E => {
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
 * client raised, from a nested call made without the flag, say), as a call made
 * with `future.bodyFreeMessages` would have built it: its message is the one
 * `toSafeJSON()` reports, a `FetcherError` in its `cause` chain is copied the same
 * way (a chain that loops back is cut there), and it serialises as its
 * `toSafeJSON()`. Every other field is kept, `responseData` and `bodyExcerpt`
 * included; a `cause` that is not a `FetcherError` is kept as it is.
 *
 * `error` itself is never touched, so a frozen error, or one its owner still
 * holds, stays as it was.
 *
 * @internal
 */
export const bodyFreeCopy = (error: FetcherError): FetcherError => copyBodyFree(error, new Set());

/** `value` when it is a `FetcherError`; a revoked `Proxy`, which throws on `instanceof`, is not. */
const asFetcherError = (value: unknown): FetcherError | undefined => {
	try {
		return value instanceof FetcherError ? value : undefined;
	} catch {
		return undefined;
	}
};

const copyBodyFree = (error: FetcherError, copying: Set<FetcherError>): FetcherError => {
	copying.add(error);
	const { cause } = error;
	const nested = asFetcherError(cause);
	const copiedCause =
		nested === undefined ? cause : copying.has(nested) ? undefined : copyBodyFree(nested, copying);
	return asBodyFree(
		new FetcherError(
			safeMessage(error),
			error.url,
			error.status,
			error.responseData,
			error.attempt,
			{
				traceId: error.traceId,
				retryAfterMs: error.retryAfterMs,
				cause: copiedCause,
				kind: error.kind,
				reason: error.reason,
				timeoutMs: error.timeoutMs,
				deadlineMs: error.deadlineMs,
				abortReason: error.abortReason,
				bodyExcerpt: error.bodyExcerpt,
				contentType: error.contentType,
				limit: error.limit,
				received: error.received,
				source: error.source,
				location: error.location,
				headers: error.headers,
			},
		),
	);
};

//#endregion

//#region Public API

/**
 * Thrown when a response payload fails Effect Schema validation.
 *
 * Contains both the schema's reported `problems` description and the
 * raw `responseData` that was rejected, so callers can log a
 * structured diagnostic without a second decode pass.
 *
 * @property url - The request URL.
 * @property problems - Effect's own text for the failure. It can quote keys from
 *   the body and custom filter messages, so log `issues` instead. Capped at
 *   8 KiB with `validation: { errors: "all" }`.
 * @property responseData - The raw value that failed validation.
 * @property attempt - Retry attempt number (1-indexed) at which the
 *   failure occurred. Useful for distinguishing transient parse
 *   failures from persistent ones.
 * @property kind - Always `validation`, so code that handles both error classes
 *   can switch on `kind` alone.
 */
export class FetcherValidationError extends Error {
	readonly _tag = "FetcherValidationError" as const;
	readonly kind = "validation" as const;
	readonly [Symbol.toStringTag] = "FetcherValidationError";
	public readonly traceId?: string;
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
		public readonly url: string,
		public readonly problems: string,
		public readonly responseData: unknown,
		public readonly attempt?: number,
		metadata?: FetcherValidationErrorMetadata,
	) {
		super(message);
		this.name = "FetcherValidationError";
		if (metadata?.traceId !== undefined) {
			this.traceId = metadata.traceId;
		}
		// Copied, so freezing never touches objects the caller passed in, and capped
		// like the issues the fetcher builds.
		const copied = copyValidationIssues(metadata?.issues, metadata?.issuesTruncated);
		this.issues = copied.issues;
		this.issuesTruncated = copied.truncated;
		Object.setPrototypeOf(this, FetcherValidationError.prototype);
	}

	/**
	 * Render a single-line diagnostic including the URL and, when known, the retry
	 * attempt and trace ID — suited for log lines where a full stack trace is noise.
	 */
	override toString(): string {
		const attemptStr = this.attempt ? `, Attempt: ${this.attempt}` : "";
		const traceStr = this.traceId ? `, Trace: ${this.traceId}` : "";
		return `FetcherValidationError: ${this.message} (URL: ${this.url}${attemptStr}${traceStr})`;
	}

	/**
	 * Return the schema's raw problem description, for callers that want the parse
	 * errors without the surrounding {@link toString} formatting.
	 *
	 * @returns The schema parse-error messages captured at construction.
	 */
	getProblemsString(): string {
		return this.problems;
	}

	/**
	 * The failure as a plain object for logging, without the decoded body
	 * (`responseData`) or the schema's problem text (`problems`), either of which
	 * can quote response data. The message is the fixed phrase the fetcher uses;
	 * {@link issues} and {@link issuesTruncated} say what the schema rejected.
	 * Under `future.bodyFreeMessages`, `JSON.stringify(error)` gives this object.
	 *
	 * @returns A new object on each call; fields the error does not have are left out.
	 */
	toSafeJSON(): FetcherValidationErrorSafeJSON &
		Required<Pick<FetcherValidationErrorSafeJSON, "issues" | "issuesTruncated">> {
		return {
			_tag: this._tag,
			kind: this.kind,
			message: VALIDATION_FAILED_MESSAGE,
			url: this.url,
			...(this.attempt === undefined ? {} : { attempt: this.attempt }),
			...(this.traceId === undefined ? {} : { traceId: this.traceId }),
			issues: this.issues,
			issuesTruncated: this.issuesTruncated,
		};
	}
}

/**
 * Thrown for every fetcher failure other than a schema rejection: non-2xx
 * responses, timeouts, deadlines, transport failures, JSON-parse failures, and
 * requests refused before a send (invalid options or URLs, host lists, request
 * bodies) or at a redirect hop.
 *
 * Distinct from {@link FetcherValidationError}, which is reserved
 * for schema decode failures on otherwise-valid responses.
 *
 * Tagged with `_tag = "FetcherError"` for `Effect.catchTag` / `Effect.catchTags`.
 * Tell the failures apart by {@link FetcherError.kind} and, for `rejected` and
 * `transport` failures, {@link FetcherError.reason}.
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
 *   upstream data**: it is not redacted, so do not log or forward it blindly. For
 *   non-2xx responses the `message` also embeds the upstream body text, unless
 *   the call set `future.bodyFreeMessages`.
 * @property cause - On a deadline error, the last attempt's failure; on a
 *   request-body serialisation failure, the serialisation error.
 * @property attempt - Attempt number (1-indexed) at which the failure
 *   occurred. Pre-flight and body-encoding failures report `1`.
 * @property traceId - Active trace ID or upstream `traceparent` trace ID when available.
 * @property retryAfterMs - Parsed `Retry-After` delay in milliseconds on `429`/`503` responses.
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
 * @property location - Under `future.checkedRedirects`, on a `redirect-limit`
 *   failure: where the redirect the fetcher did not follow pointed, resolved
 *   against the request's URL and redacted like {@link url} (userinfo, sensitive
 *   and `redactedQueryParams` values). With `maxRedirects: 0` it is the redirect
 *   to handle by hand; a value a redaction replaced cannot be followed. Its
 *   target passed the checks a hop gets (http(s), the host lists). **The
 *   server chose it**: a token in its path, or nested inside a parameter's
 *   value, is not redacted, so treat it as sensitive in logs.
 */
export class FetcherError extends Error {
	readonly _tag = "FetcherError" as const;
	readonly [Symbol.toStringTag] = "FetcherError";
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
		if (metadata?.headers !== undefined) {
			this.headers = copyErrorHeaders(metadata.headers);
		}
		Object.setPrototypeOf(this, FetcherError.prototype);
	}

	/**
	 * The failure as a plain object for logging, without any response body text.
	 * `responseData`, `bodyExcerpt`, `cause` (which can be another failure with a
	 * body), `abortReason` (the caller's own value) and `headers` (whose URLs can
	 * carry more than the redacted query names) are left out, and the
	 * message of a `status` or `parse` failure, which quotes the body, is rebuilt
	 * from its status and content type. Every other kind keeps its message: the
	 * fetcher builds those without body text (a `FetcherError` a custom client
	 * constructs keeps whatever message it was given). Under
	 * `future.bodyFreeMessages` the error's own `message` is already this one,
	 * and `JSON.stringify(error)` gives this object.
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
		return `FetcherError: ${this.message} (URL: ${this.url}${statusStr}${attemptStr}${traceStr})`;
	}
}

//#endregion

//#region Internal

/**
 * Type guard: narrows unknown to FetcherError.
 *
 * @internal
 */
export const isFetcherError = (error: unknown): error is FetcherError =>
	error instanceof FetcherError;

/**
 * Type guard: narrows unknown to FetcherValidationError.
 *
 * @internal
 */
export const isFetcherValidationError = (error: unknown): error is FetcherValidationError =>
	error instanceof FetcherValidationError;

//#endregion
