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
 * @fileoverview Retries for the fetcher: the loop that runs attempts within the
 * deadline, and the decision after each failure (the built-in rule by kind of
 * failure, `retryOn`, exponential backoff raised to a server's `Retry-After`,
 * and the `maxRetryAfter` and deadline limits).
 *
 * @module @resq-systems/http/retry
 */

import { assertNever } from "@resq-systems/types";
import { Clock, Duration, Effect, Option, Result } from "effect";
import { Headers as HttpHeaders, type HttpClientResponse } from "effect/http";
import { type FetcherError, type FetcherValidationError, isFetcherError } from "./errors.js";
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

/**
 * How the built-in rule treats a failure before `retryOn` is consulted.
 *
 * - `retry`: retried by default; `retryOn` may refuse it.
 * - `stop`: not retried by default; `retryOn` may still retry it.
 * - `final`: never retried, and `retryOn` is not asked.
 */
type DefaultVerdict = "retry" | "stop" | "final";

/**
 * A failure an attempt can end with.
 *
 * @internal
 */
export type AttemptFailure = FetcherError | FetcherValidationError;

/**
 * Where a call stands when its deadline passes or its signal fires.
 *
 * @internal
 */
export interface RunState {
	/**
	 * The attempt in progress, or the last one when a wait was cut short; `0`
	 * before the first attempt starts.
	 */
	readonly attempt: number;
	/** The failure of the most recent attempt that failed, if any did. */
	readonly lastFailure: AttemptFailure | undefined;
}

/**
 * The caller's `signal` and the failure to end with once it fires.
 *
 * @internal
 */
export interface AbortWatch {
	readonly signal: AbortSignal;
	readonly failure: (state: RunState) => Effect.Effect<never, AttemptFailure>;
}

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
 * Whether a status is worth asking again for: not a `3xx` and not a `4xx` other
 * than `429`.
 *
 * A `3xx` reaches the error path only when it was not followed (a `304`, a
 * redirect without a usable `Location`, or a custom client that does not
 * follow): asking again returns the same answer.
 */
const isRetryableStatus = (status: number): boolean =>
	!(status >= 300 && status < 400) && !(status !== 429 && status >= 400 && status < 500);

/**
 * The built-in rule, by kind of failure.
 *
 * - `rejected` (refused before a send or at a redirect hop), `deadline`,
 *   `too-large` and `aborted` failures are final: the same request fails the
 *   same way, or the caller asked for it to end.
 * - Schema failures are not retried by default.
 * - Everything else (statuses, timeouts, transport and parse failures) is
 *   retried unless it carries a status that is not worth asking again for: a
 *   `3xx`, or a `4xx` other than `429`. A timeout carries the status of a
 *   non-2xx response whose body stalled, and a transport failure reading a `2xx`
 *   body carries that `2xx`.
 */
const defaultVerdict = (error: AttemptFailure): DefaultVerdict => {
	switch (error.kind) {
		case "validation":
			return "stop";
		case "rejected":
		case "deadline":
		case "too-large":
		case "aborted":
			return "final";
		case "status":
		case "timeout":
		case "transport":
		case "parse":
			return error.status === undefined || isRetryableStatus(error.status) ? "retry" : "stop";
		default:
			return assertNever(error);
	}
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
	const verdict = defaultVerdict(error);
	if (verdict === "final") return STOP;
	const retryableByDefault = verdict === "retry";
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

/**
 * Runs attempts until one succeeds, the policy stops, or the deadline passes.
 *
 * A manual loop rather than `Effect.retry`: the decision to wait needs the
 * failed attempt's `Retry-After`, the remaining deadline and the final delay
 * together, so a wait that cannot fit fails immediately instead of sleeping. The
 * deadline also bounds the whole run, so an attempt still in flight when it
 * passes is interrupted.
 *
 * The caller's signal, when given, ends the run wherever it is: before the first
 * attempt (nothing is sent once it has fired), with an attempt in flight, or
 * during a wait. The run races a listener on the signal, so the loser is
 * interrupted (the transport request, the body read or the sleep) and the
 * listener is removed whichever way the run ends.
 *
 * State (the attempt in progress and the last failure) is created per run, so
 * the returned effect can be run more than once.
 *
 * @param runAttempt - Runs attempt `n` (1-based).
 * @param deadlineMs - The call's deadline, or `undefined` for none.
 * @param deadlineFailure - The failure to end with once the deadline passes.
 * @param abort - The caller's signal and the failure to end with once it fires,
 *   or `undefined` for none.
 * @throws Whatever {@link FetcherOptions.retryOn} throws, as a defect.
 * @internal
 */
export const runWithRetries = <T>(
	runAttempt: (attempt: number) => Effect.Effect<T, AttemptFailure>,
	policy: RetryPolicy,
	deadlineMs: number | undefined,
	deadlineFailure: (state: RunState) => Effect.Effect<never, AttemptFailure>,
	abort?: AbortWatch,
): Effect.Effect<T, AttemptFailure> =>
	Effect.suspend(() => {
		let attempt = 0;
		let lastFailure: AttemptFailure | undefined;
		const exceeded = Effect.suspend(() => deadlineFailure({ attempt, lastFailure }));

		const attemptWithRetries = (
			retriesDone: number,
			deadlineAt: number | undefined,
		): Effect.Effect<T, AttemptFailure> =>
			Effect.suspend(() => {
				attempt = retriesDone + 1;
				return runAttempt(attempt);
			}).pipe(
				Effect.catch((error) => {
					lastFailure = error;
					return Effect.flatMap(Clock.currentTimeMillis, (now) => {
						const decision = decideRetry(error, retriesDone, policy, now, deadlineAt);
						switch (decision._tag) {
							case "Stop":
								return Effect.fail(error);
							case "DeadlineExceeded":
								return exceeded;
							case "Wait":
								return Effect.sleep(Duration.millis(decision.delayMs)).pipe(
									Effect.flatMap(() => attemptWithRetries(retriesDone + 1, deadlineAt)),
								);
							default:
								return assertNever(decision);
						}
					});
				}),
			);

		const retried = Effect.flatMap(Clock.currentTimeMillis, (startedAt) =>
			attemptWithRetries(0, deadlineMs === undefined ? undefined : startedAt + deadlineMs),
		);

		const bounded =
			deadlineMs === undefined
				? retried
				: retried.pipe(
						Effect.timeoutOption(Duration.millis(deadlineMs)),
						Effect.flatMap(
							Option.match({
								onNone: () => exceeded,
								onSome: Effect.succeed,
							}),
						),
					);
		if (abort === undefined) return bounded;

		const aborted = Effect.suspend(() => abort.failure({ attempt, lastFailure }));
		// Checked before the race starts: a first attempt forked by the race could
		// send before the listener reports a signal that has already fired.
		if (abort.signal.aborted) return aborted;
		return Effect.raceFirst(bounded, Effect.andThen(whenAborted(abort.signal), aborted));
	});

/**
 * Completes once `signal` fires. The listener is removed when the waiting fiber
 * is interrupted, and removes itself when it fires.
 */
const whenAborted = (signal: AbortSignal): Effect.Effect<void> =>
	Effect.callback<void>((resume) => {
		if (signal.aborted) {
			resume(Effect.void);
			return;
		}
		const onAbort = (): void => resume(Effect.void);
		signal.addEventListener("abort", onAbort, { once: true });
		return Effect.sync(() => signal.removeEventListener("abort", onAbort));
	});

//#endregion
