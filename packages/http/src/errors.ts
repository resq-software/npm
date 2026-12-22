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
 * Optional diagnostic metadata attached to a {@link FetcherError}.
 */
export interface FetcherErrorMetadata {
	/** Active Effect span trace ID, or upstream `traceparent` trace ID when present. */
	readonly traceId?: string | undefined;
	/** Server-requested wait duration in milliseconds parsed from a `Retry-After` header. */
	readonly retryAfterMs?: number | undefined;
	/** The failure that led to this one, exposed as the standard `Error.cause`. */
	readonly cause?: unknown;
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
 */
export class FetcherValidationError extends Error {
	readonly _tag = "FetcherValidationError" as const;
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
 * Thrown for transport-level fetcher failures: timeouts, deadlines, network
 * errors, non-2xx responses, JSON-parse failures, and request-body
 * serialisation errors.
 *
 * Distinct from {@link FetcherValidationError}, which is reserved
 * for schema decode failures on otherwise-valid responses.
 *
 * Tagged with `_tag = "FetcherError"` for `Effect.catchTag` / `Effect.catchTags`.
 *
 * @property url - The (redacted) request URL: userinfo, sensitive query values and
 *   sensitive fragment values are replaced with `REDACTED`.
 * @property status - HTTP status code, when one was received.
 *   Absent for timeouts and pre-flight errors; a deadline error carries the
 *   status of the last failed attempt.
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
 */
export class FetcherError extends Error {
	readonly _tag = "FetcherError" as const;
	readonly [Symbol.toStringTag] = "FetcherError";
	public readonly traceId?: string;
	public readonly retryAfterMs?: number;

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
		if (metadata?.traceId !== undefined) {
			this.traceId = metadata.traceId;
		}
		if (metadata?.retryAfterMs !== undefined) {
			this.retryAfterMs = metadata.retryAfterMs;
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
