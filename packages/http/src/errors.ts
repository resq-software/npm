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

//#region Types

/**
 * What kind of failure a {@link FetcherError} is.
 *
 * - `status`: a non-2xx response.
 * - `timeout`: an attempt's `timeout` elapsed (headers, or a body that stalled).
 * - `deadline`: the call's `deadline` elapsed.
 * - `transport`: the request or its body did not complete; see `reason`.
 * - `parse`: a 2xx body arrived and is not valid JSON.
 * - `rejected`: refused before anything was sent, or at a redirect hop; never
 *   retried. See `reason`.
 * - `aborted`: the caller's `signal` fired; never retried. See `abortReason`.
 * - `too-large`: reserved for the response-size limits of an upcoming release;
 *   nothing reports it yet.
 *
 * {@link FetcherValidationError} reports `validation`.
 */
export type FetcherErrorKind =
	"status" | "timeout" | "deadline" | "transport" | "parse" | "too-large" | "aborted" | "rejected";

/**
 * Why a `rejected` or `transport` failure happened. More reasons may be added in
 * minor releases, so treat an unknown one like its kind.
 *
 * Rejected before a send:
 * - `invalid-option`: a numeric option, an `originHeaders` key or the
 *   `signal` is invalid.
 * - `invalid-url`, `invalid-base-url`: the URL or `baseUrl` cannot be used.
 * - `host-blocked`, `host-not-allowed`: the host lists refused the target.
 * - `scheme-not-allowed`: the target is not http(s) where that matters.
 * - `body-encoding`: the body has no JSON form (a cycle, a `BigInt`).
 * - `body-type-mismatch`: `bodyType: "form"` without a `FormData` body.
 *
 * Rejected at a redirect:
 * - `redirect-refused`: the hop's scheme or host was refused.
 * - `redirect-unfollowable`: the runtime hid the target, or origin-scoped
 *   headers are set where redirects cannot be checked.
 * - `redirect-invalid-location`: the `Location` header cannot be resolved.
 * - `redirect-limit`: `maxRedirects` was reached.
 *
 * Transport:
 * - `network`: the HttpClient's transport failed (Effect's `TransportError`,
 *   which does not say whether DNS, the connection or TLS failed).
 * - `body-read`: a 2xx body could not be read.
 * - `client-error`: the HttpClient failed with anything else, such as the
 *   error of a client built with a circuit breaker or a rate limiter. Retried
 *   like any transport failure unless `retryOn` refuses it.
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
	| "redirect-refused"
	| "redirect-unfollowable"
	| "redirect-invalid-location"
	| "redirect-limit"
	| "network"
	| "body-read"
	| "client-error";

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
	/** On a `parse` failure, the response's `Content-Type`, cleaned and capped. */
	readonly contentType?: string | undefined;
}

/**
 * Optional diagnostic metadata attached to a {@link FetcherValidationError}.
 */
export interface FetcherValidationErrorMetadata {
	/** Active Effect span trace ID, or upstream `traceparent` trace ID when present. */
	readonly traceId?: string | undefined;
}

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
 * @property problems - The schema parse error messages.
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
 *   failure, on a `parse` or `body-read` failure (the `2xx` whose body failed),
 *   on a `timeout` whose non-2xx response arrived but whose body stalled, and on
 *   a `rejected` redirect that was not followed (its `3xx`). A deadline error
 *   carries the status of the last failed attempt. Absent when no response
 *   arrived: pre-flight rejections, refused hops, transport failures, and
 *   timeouts before the headers or of a `2xx` body. Absent on an `aborted`
 *   failure.
 * @property responseData - Best-effort capture of the response body
 *   (parsed when possible, otherwise the raw text). **May contain sensitive
 *   upstream data**: it is not redacted, so do not log or forward it blindly. For
 *   non-2xx responses the `message` also embeds the upstream body text.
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
		Object.setPrototypeOf(this, FetcherError.prototype);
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
