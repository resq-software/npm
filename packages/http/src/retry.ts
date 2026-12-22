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
 * @fileoverview Retry decisions for the fetcher: the built-in retryable rule,
 * exponential backoff raised to a server's `Retry-After`, the `maxRetryAfter` and
 * deadline limits, and failures that are never retried.
 *
 * @module @resq-systems/http/retry
 */

import { Clock, Duration, Effect, Option, Result } from "effect";
import { Headers as HttpHeaders, type HttpClientResponse } from "effect/http";
import {
	type FetcherError,
	type FetcherValidationError,
	isFetcherError,
	isFetcherValidationError,
} from "./errors.js";
import { isBrowser } from "./runtime.js";
import type { FetcherOptions, HttpMethod, RetryContext } from "./types.js";

//#region Types

/**
 * Retry policy resolved from {@link FetcherOptions}.
 *
 * @internal
 */
export interface RetryPolicy {
	readonly retries: number;
	readonly retryDelay: number;
	readonly respectRetryAfter: boolean;
	readonly maxRetryAfter: number;
	readonly retryOn: ((context: RetryContext) => boolean) | undefined;
	readonly method: HttpMethod;
}

/**
 * What to do after a failed attempt.
 *
 * - `Stop`: give up and fail with the attempt's own error (no retries left, a
 *   non-retryable status, or a `Retry-After` beyond `maxRetryAfter`).
 * - `Wait`: sleep `delayMs`, then try again.
 * - `DeadlineExceeded`: the next wait would end at or after the deadline, so fail
 *   now instead of sleeping until it.
 */
type RetryDecision =
	| { readonly _tag: "Stop" }
	| { readonly _tag: "Wait"; readonly delayMs: number }
	| { readonly _tag: "DeadlineExceeded" };

//#endregion

//#region Constants

/**
 * Default `maxRetryAfter`, in milliseconds: the longest `Retry-After` the
 * fetcher waits out.
 *
 * @internal
 */
export const DEFAULT_MAX_RETRY_AFTER_MS = 60_000;

const STOP: RetryDecision = { _tag: "Stop" };

//#endregion

//#region Internal

/**
 * Extracts a server-requested retry delay in milliseconds from a `Retry-After`
 * header on `429` or `503` responses (supports both delta-seconds and HTTP dates).
 *
 * @internal
 */
export const parseRetryAfterMs = (
	response: HttpClientResponse.HttpClientResponse,
): Effect.Effect<number | undefined> => {
	if (response.status !== 429 && response.status !== 503) {
		return Effect.succeed(undefined);
	}
	const raw = HttpHeaders.get(response.headers, "retry-after");
	if (Option.isNone(raw)) {
		return Effect.succeed(undefined);
	}
	const parsed = HttpHeaders.parseRetryAfter(raw.value);
	if (Result.isFailure(parsed)) {
		return Effect.succeed(undefined);
	}
	return Effect.map(Clock.currentTimeMillis, (now) =>
		Duration.toMillis(HttpHeaders.retryAfterDelay(parsed.success, now)),
	);
};

/**
 * Failures that are final by nature and never retried, whatever
 * {@link FetcherOptions.retryOn} says: refused or unfollowable redirects.
 */
const finalFailures = new WeakSet<FetcherError>();

/**
 * Marks `error` as final (see {@link finalFailures}) and returns it.
 *
 * @internal
 */
export const asFinal = (error: FetcherError): FetcherError => {
	finalFailures.add(error);
	return error;
};

/**
 * The built-in retry rule: network errors, timeouts, `429`, `5xx` and
 * unparseable `2xx` bodies are retryable; `3xx`, other `4xx` and schema
 * failures are not.
 *
 * A `3xx` reaches the error path only when it was not followed (a `304`, a
 * redirect without a usable `Location`, or a custom client that does not
 * follow): asking again returns the same answer.
 */
const isRetryableByDefault = (error: FetcherError | FetcherValidationError): boolean => {
	if (isFetcherValidationError(error)) return false;
	const { status } = error;
	if (status === undefined) return true;
	if (status >= 300 && status < 400) return false;
	return !(status !== 429 && status >= 400 && status < 500);
};

/**
 * Decides whether to retry after a failure. Exponential backoff doubles from
 * `retryDelay` per retry; a server `Retry-After` raises the wait to at least that
 * long. Following the `got` model, a `Retry-After` above `maxRetryAfter` is not
 * waited out: retrying stops and the real HTTP error is surfaced.
 *
 * @param error - The failure of the attempt that just ended.
 * @param retriesDone - Retries already performed (0 after the first attempt).
 * @param now - Current clock time in milliseconds.
 * @param deadlineAt - Absolute deadline in clock milliseconds, when one is set.
 * @throws Whatever {@link FetcherOptions.retryOn} throws.
 * @internal
 */
export const decideRetry = (
	error: FetcherError | FetcherValidationError,
	retriesDone: number,
	policy: RetryPolicy,
	now: number,
	deadlineAt: number | undefined,
): RetryDecision => {
	if (retriesDone >= policy.retries) return STOP;
	if (isFetcherError(error) && finalFailures.has(error)) return STOP;
	const retryableByDefault = isRetryableByDefault(error);
	const retry =
		policy.retryOn === undefined
			? retryableByDefault
			: policy.retryOn({
					error,
					status: isFetcherError(error) ? error.status : undefined,
					method: policy.method,
					attempt: retriesDone + 1,
					retryableByDefault,
					isBrowser: isBrowser(),
				});
	if (!retry) return STOP;
	const backoffMs = policy.retryDelay * 2 ** retriesDone;
	const retryAfterMs =
		policy.respectRetryAfter &&
		isFetcherError(error) &&
		error.retryAfterMs !== undefined &&
		error.retryAfterMs > 0
			? error.retryAfterMs
			: 0;
	if (retryAfterMs > policy.maxRetryAfter) return STOP;
	const delayMs = Math.max(backoffMs, retryAfterMs);
	if (deadlineAt !== undefined && now + delayMs >= deadlineAt) {
		return { _tag: "DeadlineExceeded" };
	}
	return { _tag: "Wait", delayMs };
};

//#endregion
