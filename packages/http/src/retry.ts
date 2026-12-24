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
import { Clock, Duration, Effect, Option, Random, Result } from "effect";
import { Headers as HttpHeaders, type HttpClientResponse } from "effect/http";
import { type FetcherFailure, isFetcherError } from "./errors.js";
import { recordHookFailure, runObserver } from "./hooks.js";
import { isIdempotentMethod } from "./idempotency.js";
import {
	earnRetryTokens,
	type RetryBudget,
	returnRetryToken,
	takeRetryToken,
} from "./retry-budget.js";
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
	/** `full` waits a random share of the capped backoff; `none` waits all of it. */
	readonly retryJitter: "none" | "full";
	/** Most milliseconds of computed backoff; never applied to `Retry-After`. */
	readonly maxRetryDelay: number;
	/**
	 * What the failed attempt sent, for the `POST`/`PATCH` rule (see `KeyWitness`): `true`
	 * when every request it sent with a method that is not idempotent carried a
	 * usable idempotency key, `false` when one went without, whatever method the
	 * call was made with, and `undefined` when it prepared no request, in which
	 * case {@link method} decides.
	 */
	readonly keyedSend: boolean | undefined;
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
export type AttemptFailure = FetcherFailure;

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

/**
 * What one run has done so far, kept for `onSettled`, which the run reports
 * once it has ended, outside the retry loop. The loop writes it; nothing else
 * does.
 *
 * @internal
 */
export interface CallProgress {
	/** The attempts started so far. */
	attempts: number;
	/** When the deadline ends, set once the first attempt starts. */
	deadlineAt: number | undefined;
}

/**
 * The budget token a retry took: spent once the retry's attempt starts its
 * send, given back if the retry ends before that.
 */
interface RetryTokenClaim {
	spent: boolean;
}

/**
 * What follows a failure, as {@link RetryDecider} answers: a retry, nothing
 * (the call ends with what the attempt has), or the deadline failure, since
 * the retry's wait cannot end before the deadline.
 *
 * @internal
 */
export type RetryVerdict = "retry" | "final" | "deadline";

/**
 * Asks the retry loop, from inside an attempt, what it will do once the attempt
 * fails with `failure`: retry, end the call with it, or fail with the deadline.
 * An endpoint call asks before it reads the body of a status it declared, so
 * the body of a response that is retried is discarded unread, and one that is
 * not becomes the result.
 *
 * The answer is the decision itself, made once per attempt: `retryOn` runs,
 * the jitter is drawn and a retry budget's token is taken here, and the loop
 * acts on it when the attempt fails, without deciding again. An attempt told
 * `"final"` does not fail with `failure`; one told `"retry"` or `"deadline"`
 * fails with it.
 *
 * @internal
 */
export interface RetryDecider {
	(failure: AttemptFailure): Effect.Effect<RetryVerdict>;
	/**
	 * `false` when no failure of this attempt can be retried (its retries are
	 * spent): the answer is `"final"` whatever it fails with, so the attempt need
	 * not ask.
	 */
	readonly mayRetry: boolean;
}

/**
 * A decision an attempt's {@link RetryDecider} made, kept until the attempt
 * fails. `Final` holds whatever the attempt then fails with; `Retry` and
 * `Deadline` hold only for the failure they were made for.
 */
type Decided =
	| { readonly _tag: "Final" }
	| { readonly _tag: "Deadline"; readonly failure: AttemptFailure }
	| {
			readonly _tag: "Retry";
			readonly decision: Extract<RetryDecision, { readonly _tag: "Wait" }>;
			/** The failure the decision was made for. */
			readonly failure: AttemptFailure;
			/** The budget's token, taken for the retry (with a budget only). */
			readonly claim: RetryTokenClaim | undefined;
	  };

/** The answer a decision gives when its attempt asks again. */
const verdictOf = (decided: Decided): RetryVerdict => {
	switch (decided._tag) {
		case "Final":
			return "final";
		case "Deadline":
			return "deadline";
		case "Retry":
			return "retry";
		default:
			return assertNever(decided);
	}
};

/**
 * What a call `originLimit` refused fails with inside the retry loop: the
 * loop unwraps it and fails with `error` as it is, without the attempt hooks or
 * a retry decision, since nothing was sent.
 *
 * @internal
 */
export class OriginRefusal {
	readonly error: AttemptFailure;
	constructor(error: AttemptFailure) {
		this.error = error;
	}
}

/**
 * The hooks that observe the retry loop, taken from {@link FetcherOptions}.
 *
 * @internal
 */
export interface RetryHooks {
	/**
	 * The call's `onAttempt`, given the attempt that is about to start: run as a
	 * hook before each attempt, inside the deadline and the signal race.
	 */
	readonly onAttempt?: (attempt: number) => unknown;
	readonly onAttemptError?: FetcherOptions["onAttemptError"];
	readonly onRetry?: FetcherOptions["onRetry"];
	/** Where the loop records its attempts and its deadline for `onSettled`. */
	readonly progress?: CallProgress;
	/**
	 * The call's `retryBudget`, as pre-flight accepted it. Not a hook: asked
	 * once a retry is decided, before `onAttemptError` (see {@link RetryBudget}).
	 */
	readonly budget?: RetryBudget;
	/**
	 * Runs one attempt (its `onAttempt` and its send) under the call's
	 * `originLimit` permit. Not a hook: it fails with an {@link OriginRefusal}
	 * when the limit refuses the call, which the loop unwraps.
	 */
	readonly originPermit?: <A>(
		attempt: number,
		effect: Effect.Effect<A, AttemptFailure>,
	) => Effect.Effect<A, AttemptFailure | OriginRefusal>;
	/**
	 * The call's `onError`, when it has one: run once, as a hook, with the failure the run ends with. Its wait counts against the
	 * deadline and ends with the signal, like the hooks between attempts.
	 */
	readonly onError?: (error: AttemptFailure) => unknown;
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

/**
 * The statuses that the built-in rule retries: `408`, `429`, `500`, `502`,
 * `503` and `504`. Any other error status fails on its first attempt unless
 * {@link FetcherOptions.retryOn} says otherwise; failures with no status and a
 * `2xx` body that could not be read stay retryable.
 *
 * Use it in `retryOn` to extend the list without copying it, as for a CDN that
 * answers `521`. Checking `status < 400` keeps the built-in verdict for failures
 * that are not error statuses (no status, or an unreadable `2xx` body):
 *
 * ```ts
 * const statuses: ReadonlyArray<number> = [...DEFAULT_RETRY_STATUSES, 521];
 * retryOn: ({ status, retryableByDefault }) =>
 *   status === undefined || status < 400
 *     ? retryableByDefault
 *     : statuses.includes(status),
 * ```
 *
 * Frozen, so a caller cannot change it for everyone else. Typed as
 * `ReadonlyArray<number>` rather than a tuple so `includes(status)` accepts
 * any status.
 */
export const DEFAULT_RETRY_STATUSES: ReadonlyArray<number> = Object.freeze([
	408, 429, 500, 502, 503, 504,
]);

const STOP: RetryDecision = { _tag: "Stop" };

/**
 * The reasons of a failure of the client itself rather than of the network,
 * which the built-in rule holds to be final.
 */
const CLIENT_FAILURE_REASONS: ReadonlySet<string> = new Set([
	"client-error",
	"circuit-open",
	"rate-limited",
]);

//#endregion

//#region Internal

/**
 * Extracts a server-requested retry delay in milliseconds from a `Retry-After`
 * header (delta-seconds or an HTTP date) on every status the built-in rule
 * retries ({@link DEFAULT_RETRY_STATUSES}).
 *
 * @internal
 */
export const parseRetryAfterMs = (
	response: HttpClientResponse.HttpClientResponse,
): Effect.Effect<number | undefined> => {
	if (!DEFAULT_RETRY_STATUSES.includes(response.status)) {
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

/** Whether the built-in rule retries a failure that carries `status`. */
const isRetryStatus = (status: number | undefined): boolean =>
	status === undefined || DEFAULT_RETRY_STATUSES.includes(status);

/**
 * The built-in rule, by kind of failure, before the method is considered.
 *
 * - `rejected` (refused before a send or at a redirect hop), `deadline`,
 *   `too-large` and `aborted` failures are final: the same request fails the
 *   same way, or the caller asked for it to end. So is a failure of the client
 *   itself (`client-error`, `circuit-open`, `rate-limited`), which asking again
 *   at once does not change. The fetcher reports these as `rejected`; a
 *   `transport` one can still arrive from a nested call of an older fetcher.
 * - Statuses and timeouts are retried when they carry no status or one in
 *   {@link DEFAULT_RETRY_STATUSES}.
 * - Transport failures are retried, a `2xx` body that could not be read
 *   included; one carrying any other status is held to the list.
 * - A `2xx` body that is not JSON and a schema failure are not retried by
 *   default: the same body fails the same way.
 */
const kindVerdict = (error: AttemptFailure): DefaultVerdict => {
	switch (error.kind) {
		case "validation":
		case "parse":
			return "stop";
		case "rejected":
		case "deadline":
		case "too-large":
		case "aborted":
			return "final";
		case "status":
		case "timeout":
			return isRetryStatus(error.status) ? "retry" : "stop";
		case "transport": {
			if (error.reason !== undefined && CLIENT_FAILURE_REASONS.has(error.reason)) return "final";
			const readingA2xx = error.status !== undefined && error.status >= 200 && error.status < 300;
			return readingA2xx || isRetryStatus(error.status) ? "retry" : "stop";
		}
		default:
			return assertNever(error);
	}
};

/**
 * The built-in rule: {@link kindVerdict}, except that a failure that would be
 * retried is left to `retryOn` when the attempt sent a request with a method
 * that is not idempotent (`POST`, `PATCH`) without an idempotency key: not
 * even a connection failure says whether it arrived. The
 * method judged is the one each request was sent with, which a client may
 * have changed; when the attempt prepared no request, the call's own method
 * stands in for it.
 */
const defaultVerdict = (error: AttemptFailure, policy: RetryPolicy): DefaultVerdict => {
	const verdict = kindVerdict(error);
	const sentSafely = policy.keyedSend ?? isIdempotentMethod(policy.method);
	return verdict === "retry" && !sentSafely ? "stop" : verdict;
};

/**
 * Whether a call that ended with `status` earns retry-budget tokens: the
 * built-in rule does not retry that status. It retries the statuses in
 * {@link DEFAULT_RETRY_STATUSES}, which are what a struggling service answers,
 * so they earn nothing.
 *
 * @internal
 */
export const statusEarns = (status: number): boolean => !DEFAULT_RETRY_STATUSES.includes(status);

/**
 * Whether a call that failed with `error` earns retry-budget tokens: the
 * service answered, and properly. A status failure earns when
 * {@link statusEarns} says so; a `2xx` body that was not JSON or did not match
 * the schema earns too, since the service did answer. Every other failure
 * (no answer, a timeout, the deadline, the signal, a refusal before any send
 * or at a redirect hop, a body over the limits) earns nothing.
 *
 * @internal
 */
export const failureEarns = (error: AttemptFailure): boolean => {
	switch (error.kind) {
		// A body the schema rejected: the service answered. An endpoint call's
		// carries the status whose schema rejected it, and a status the built-in
		// rule retries earns nothing, as it would have as a status failure.
		case "validation":
			return error.status === undefined || statusEarns(error.status);
		case "status":
		case "parse":
			return error.status !== undefined && statusEarns(error.status);
		case "timeout":
		case "transport":
		case "rejected":
		case "deadline":
		case "too-large":
		case "aborted":
			return false;
		default:
			return assertNever(error);
	}
};

/**
 * The computed backoff before the next retry: `retryDelay` doubled per retry
 * done, capped at `maxRetryDelay`, then, under full jitter, a random share of
 * that. Capping first is what keeps late retries spread out: jittering first
 * would put almost every late wait exactly on the cap.
 *
 * @param sample - Draws a number in `[0, 1)`; called only under full jitter.
 */
const computedBackoff = (
	policy: RetryPolicy,
	retriesDone: number,
	sample: () => number,
): number => {
	// 2ⁿ overflows to Infinity once n passes 1023, and 0 × Infinity is NaN.
	const doubled = policy.retryDelay === 0 ? 0 : policy.retryDelay * 2 ** retriesDone;
	const capped = Math.min(policy.maxRetryDelay, doubled);
	if (policy.retryJitter === "none" || capped === 0) return capped;
	const share = jitterShare(sample());
	// An uncapped, overflowed backoff stays Infinity, unless the share is 0.
	return share === 0 ? 0 : capped * share;
};

/**
 * The share of the capped backoff to wait. Effect's `Random` always gives a
 * number in `[0, 1)`, but a `Random` the caller provides might not: a share
 * outside `[0, 1]` is clamped into it, so the wait never passes the cap, and a
 * share that is not a finite number counts as `1` (no jitter), so a `NaN` can
 * neither skip the wait nor slip past the deadline check.
 */
const jitterShare = (sample: number): number =>
	Number.isFinite(sample) ? Math.min(1, Math.max(0, sample)) : 1;

/**
 * Carries a throw from {@link FetcherOptions.retryOn} out of {@link decideRetry},
 * so the run can tell it apart from a throw of its own or of the jitter
 * sampler. The run unwraps it, so it never reaches a caller.
 *
 * @internal
 */
export class RetryOnThrew {
	constructor(readonly thrown: unknown) {}
}

/**
 * Decides whether to retry after a failure. Exponential backoff doubles from
 * `retryDelay` per retry, capped at `maxRetryDelay` and, under `retryJitter:
 * "full"`, scaled by a random share; a server `Retry-After` raises the wait to
 * at least that long and is never capped or jittered. Following the `got`
 * model, a `Retry-After` above `maxRetryAfter` is not waited out: retrying
 * stops and the real HTTP error is surfaced.
 *
 * @param error - The failure of the attempt that just ended.
 * @param retriesDone - Retries already performed (0 after the first attempt).
 * @param now - Current clock time in milliseconds.
 * @param deadlineAt - Absolute deadline in clock milliseconds, when one is set.
 * @param sample - Draws the jitter share in `[0, 1)`. Called at most once, and
 *   only when a wait is computed under full jitter.
 * @throws A {@link RetryOnThrew} holding whatever {@link FetcherOptions.retryOn}
 *   throws, so the run can tell it from a throw of its own or of `sample`.
 * @internal
 */
export const decideRetry = (
	error: FetcherFailure,
	retriesDone: number,
	policy: RetryPolicy,
	now: number,
	deadlineAt: number | undefined,
	sample: () => number = () => 1,
): RetryDecision => {
	if (retriesDone >= policy.retries) return STOP;
	const verdict = defaultVerdict(error, policy);
	if (verdict === "final") return STOP;
	const retryableByDefault = verdict === "retry";
	const { retryOn } = policy;
	let retry = retryableByDefault;
	if (retryOn !== undefined) {
		const context = {
			error,
			status: isFetcherError(error) ? error.status : undefined,
			method: policy.method,
			attempt: retriesDone + 1,
			retryableByDefault,
			isBrowser: isBrowser(),
		};
		try {
			// Called on the policy, as it always was, so a `retryOn` that reads `this`
			// sees what it did before.
			retry = retryOn.call(policy, context);
		} catch (thrown) {
			throw new RetryOnThrew(thrown);
		}
	}
	if (!retry) return STOP;
	const retryAfterMs =
		policy.respectRetryAfter &&
		isFetcherError(error) &&
		error.retryAfterMs !== undefined &&
		error.retryAfterMs > 0
			? error.retryAfterMs
			: 0;
	if (retryAfterMs > policy.maxRetryAfter) return STOP;
	const delayMs = Math.max(computedBackoff(policy, retriesDone, sample), retryAfterMs);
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
 * After an attempt fails, the order is fixed: the retry decision
 * ({@link FetcherOptions.retryOn} and the deadline check included), then
 * `onAttemptError`, then `onRetry` and the wait when the fetcher retries. The
 * hooks run through {@link runObserver}, so they cannot change the outcome;
 * their time counts against the deadline, which (like the signal) still ends
 * them, and a wait that no longer fits once they finish fails at once with the
 * deadline error. An attempt cut off by the deadline or the signal did not fail
 * on its own, so it reaches no hook.
 *
 * A retry budget, when the call has one, is asked after the decision and
 * before `onAttemptError`: an empty budget turns the decision into a stop (see
 * {@link RetryBudget}). A token taken for a retry that then never sends goes
 * back, and the run's outcome decides what the call earns.
 *
 * State (the attempt in progress and the last failure) is created per run, so
 * the returned effect can be run more than once.
 *
 * @param runAttempt - Runs attempt `n` (1-based).
 * @param deadlineMs - The call's deadline, or `undefined` for none.
 * @param deadlineFailure - The failure to end with once the deadline passes.
 * @param abort - The caller's signal and the failure to end with once it fires,
 *   or `undefined` for none.
 * @param hooks - The hooks that observe the run (`onAttempt`, `onAttemptError`,
 *   `onRetry`, the terminal `onError`), where it records its progress, and the
 *   call's retry budget, if any.
 * @throws Whatever {@link FetcherOptions.retryOn} throws, as a defect, after
 *   `onAttemptError` has seen the attempt's failure (with `willRetry: false`).
 * @internal
 */
export const runWithRetries = <T extends { readonly status: number }>(
	runAttempt: (attempt: number, decide: RetryDecider) => Effect.Effect<T, AttemptFailure>,
	policy: RetryPolicy,
	deadlineMs: number | undefined,
	deadlineFailure: (state: RunState) => Effect.Effect<never, AttemptFailure>,
	abort?: AbortWatch,
	hooks: RetryHooks = {},
): Effect.Effect<T, AttemptFailure> =>
	Effect.suspend(() => {
		let attempt = 0;
		let lastFailure: AttemptFailure | undefined;
		const exceeded = Effect.suspend(() => deadlineFailure({ attempt, lastFailure }));
		// Tokens a `RetryDecider` took: any not spent on a retry go back when the run
		// ends, however it ends (an interruption between the decision and the wait
		// included).
		const held = new Set<RetryTokenClaim>();
		const settleClaim = (claim: RetryTokenClaim, budget: RetryBudget): Effect.Effect<void> =>
			Effect.suspend(() => {
				held.delete(claim);
				if (claim.spent) return Effect.void;
				claim.spent = true;
				return returnRetryToken(budget);
			});
		const settleHeld = Effect.suspend(() => {
			const { budget } = hooks;
			if (budget === undefined || held.size === 0) return Effect.void;
			return Effect.forEach([...held], (claim) => settleClaim(claim, budget), { discard: true });
		});

		const attemptWithRetries = (
			retriesDone: number,
			deadlineAt: number | undefined,
			claim?: RetryTokenClaim,
		): Effect.Effect<T, AttemptFailure> => {
			// What this attempt's `RetryDecider` decided, when it was asked.
			let asked: Decided | undefined;
			return Effect.suspend(() => {
				asked = undefined;
				attempt = retriesDone + 1;
				const starting = attempt;
				if (hooks.progress !== undefined) hooks.progress.attempts = starting;
				// The decision the loop would make once this attempt failed, made now
				// for an attempt that asks (see `RetryDecider`).
				const ask = (failure: AttemptFailure): Effect.Effect<RetryVerdict> =>
					Effect.withFiber((fiber) => {
						// Asked again, the attempt gets the answer it already has.
						if (asked !== undefined) return Effect.succeed(verdictOf(asked));
						const now = fiber.getRef(Clock.Clock).currentTimeMillisUnsafe();
						const random = fiber.getRef(Random.Random);
						const final = (): Effect.Effect<RetryVerdict> => {
							asked = { _tag: "Final" };
							return Effect.succeed("final");
						};
						let decision: RetryDecision;
						try {
							decision = decideRetry(failure, retriesDone, policy, now, deadlineAt, () =>
								random.nextDoubleUnsafe(),
							);
						} catch (defect) {
							if (defect instanceof RetryOnThrew) {
								return Effect.andThen(recordHookFailure("retryOn"), final());
							}
							return Effect.die(defect);
						}
						// A wait the deadline leaves no room for: the attempt fails with the
						// failure, and the loop with the deadline failure carrying it, as it
						// would have decided once the attempt failed.
						if (decision._tag === "DeadlineExceeded") {
							asked = { _tag: "Deadline", failure };
							return Effect.succeed("deadline");
						}
						// A stop: nothing follows.
						if (decision._tag !== "Wait") return final();
						const { budget } = hooks;
						if (budget === undefined) {
							asked = { _tag: "Retry", decision, failure, claim: undefined };
							return Effect.succeed("retry");
						}
						// Taken and recorded in one step, so `settleHeld` covers it from here.
						return Effect.uninterruptible(
							Effect.flatMap(takeRetryToken(budget), (granted) => {
								if (!granted) {
									return Effect.andThen(
										Effect.annotateCurrentSpan({ "resq.http.retry_budget_exhausted": true }),
										final(),
									);
								}
								const taken: RetryTokenClaim = { spent: false };
								held.add(taken);
								asked = { _tag: "Retry", decision, failure, claim: taken };
								return Effect.succeed<RetryVerdict>("retry");
							}),
						);
					});
				// `decideRetry` stops at once when the retries are spent, whatever the failure.
				const decide: RetryDecider = Object.assign(ask, {
					mayRetry: retriesDone < policy.retries,
				});
				// The retry this attempt is starts its send: its budget token is spent.
				const send = Effect.suspend(() => {
					if (claim !== undefined) claim.spent = true;
					return runAttempt(starting, decide);
				});
				const { onAttempt, originPermit } = hooks;
				if (onAttempt === undefined && originPermit === undefined) return send;
				// A hook that fires the signal and returns, or a signal that fires as a
				// permit frees up, could otherwise reach the send before the race's
				// abort branch runs, though its listener has already fired. Waiting here
				// leaves the outcome to that branch, which ends the run as aborted, with
				// nothing sent.
				const guardedSend = Effect.suspend(() =>
					abort?.signal.aborted === true ? Effect.never : send,
				);
				const announced =
					onAttempt === undefined
						? guardedSend
						: Effect.andThen(
								runObserver("onAttempt", () => onAttempt(starting)),
								guardedSend,
							);
				// The permit comes first, then `onAttempt`, then the send; it is held
				// until the attempt ends, so it is released before the backoff sleep.
				return originPermit === undefined ? announced : originPermit(starting, announced);
			}).pipe(
				Effect.catch((error) => {
					// A call `originLimit` refused never sent: it fires no attempt hook,
					// takes no retry decision, and fails with the refusal as it is.
					if (error instanceof OriginRefusal) return Effect.fail(error.error);
					lastFailure = error;
					return Effect.withFiber((fiber) => {
						const failedAttempt = retriesDone + 1;
						const now = fiber.getRef(Clock.Clock).currentTimeMillisUnsafe();
						const random = fiber.getRef(Random.Random);
						const reportFailure = (willRetry: boolean): Effect.Effect<void> => {
							const { onAttemptError } = hooks;
							if (onAttemptError === undefined) return Effect.void;
							return runObserver("onAttemptError", () =>
								onAttemptError(error, {
									attempt: failedAttempt,
									retriesLeft: Math.max(0, policy.retries - retriesDone),
									willRetry,
								}),
							);
						};
						// A decision the attempt asked for is acted on as it was made.
						const made = asked;
						asked = undefined;
						// Told nothing follows, the attempt ends with whatever it failed with
						// (the rest of a declared body failing to read, say), and `retryOn`
						// is not asked again.
						if (made?._tag === "Final") {
							return Effect.andThen(reportFailure(false), Effect.fail(error));
						}
						const act = (
							mine: Extract<Decided, { readonly _tag: "Retry" }> | undefined,
						): Effect.Effect<T, AttemptFailure> => {
							let decision: RetryDecision;
							try {
								decision =
									mine !== undefined
										? mine.decision
										: decideRetry(error, retriesDone, policy, now, deadlineAt, () =>
												random.nextDoubleUnsafe(),
											);
							} catch (defect) {
								// A throw from `retryOn` is isolated like a hook's: recorded by name,
								// the attempt not retried, the call failing with its own error. Any
								// other throw (a caller's `Random`, say) still ends the call as that
								// defect. Either way `onAttemptError` sees the attempt's failure first.
								if (defect instanceof RetryOnThrew) {
									return recordHookFailure("retryOn").pipe(
										Effect.andThen(reportFailure(false)),
										Effect.andThen(Effect.fail(error)),
									);
								}
								return Effect.andThen(reportFailure(false), Effect.die(defect));
							}
							switch (decision._tag) {
								case "Stop":
									return Effect.andThen(reportFailure(false), Effect.fail(error));
								case "DeadlineExceeded":
									return Effect.andThen(reportFailure(false), exceeded);
								case "Wait": {
									const { delayMs } = decision;
									const { onRetry, budget } = hooks;
									const announceRetry =
										onRetry === undefined
											? Effect.void
											: runObserver("onRetry", () =>
													onRetry({
														attempt: failedAttempt,
														nextAttempt: failedAttempt + 1,
														delayMs,
														error,
													}),
												);
									// The hooks' time counts toward the deadline: once they are done,
									// a wait that no longer fits fails now, as the decision would have,
									// instead of sleeping until the deadline cuts it off. The chosen
									// delay is kept; `retryOn` and the jitter do not run again. `true`
									// once the wait is over, `false` when it no longer fits.
									const hooksThenWait: Effect.Effect<boolean> = reportFailure(true).pipe(
										Effect.andThen(announceRetry),
										Effect.andThen(Clock.currentTimeMillis),
										Effect.flatMap((afterHooks) =>
											deadlineAt !== undefined && afterHooks + delayMs >= deadlineAt
												? Effect.succeed(false)
												: Effect.as(Effect.sleep(Duration.millis(delayMs)), true),
										),
									);
									if (budget === undefined) {
										return Effect.flatMap(hooksThenWait, (fits) =>
											fits ? attemptWithRetries(retriesDone + 1, deadlineAt) : exceeded,
										);
									}
									// The token the attempt's decision took: its give-back is armed
									// already (`settleHeld`), and again here for the retry.
									const taken = mine?.claim;
									if (taken !== undefined) {
										return Effect.uninterruptibleMask((restore) =>
											restore(
												Effect.flatMap(hooksThenWait, (fits) =>
													fits ? attemptWithRetries(retriesDone + 1, deadlineAt, taken) : exceeded,
												),
											).pipe(Effect.onExit(() => settleClaim(taken, budget))),
										);
									}
									// The budget is asked after the decision and before `onAttemptError`,
									// so `willRetry` is exact.
									const vetoed = Effect.annotateCurrentSpan({
										"resq.http.retry_budget_exhausted": true,
									}).pipe(Effect.andThen(reportFailure(false)), Effect.andThen(Effect.fail(error)));
									// Spent once the retry's attempt starts its send; until then, the
									// token goes back however the retry ends (the deadline, the signal
									// or an interruption during the hooks, the wait or the next
									// attempt's `onAttempt`, or a wait that no longer fits).
									const claim: RetryTokenClaim = { spent: false };
									const settle = Effect.suspend(() => {
										if (claim.spent) return Effect.void;
										claim.spent = true;
										return returnRetryToken(budget);
									});
									// Taken, and its give-back armed, in one uninterruptible step.
									return Effect.uninterruptibleMask((restore) =>
										Effect.flatMap(takeRetryToken(budget), (granted) =>
											granted
												? restore(
														Effect.flatMap(hooksThenWait, (fits) =>
															fits
																? attemptWithRetries(retriesDone + 1, deadlineAt, claim)
																: exceeded,
														),
													).pipe(Effect.onExit(() => settle))
												: restore(vetoed),
										),
									);
								}
								default:
									return assertNever(decision);
							}
						};
						// The deadline left the retry no room: the loop fails with the
						// deadline failure, as for a wait decided now.
						if (made?._tag === "Deadline" && made.failure === error) {
							return Effect.andThen(reportFailure(false), exceeded);
						}
						if (made === undefined || (made._tag === "Retry" && made.failure === error)) {
							return act(made);
						}
						// A retry decided for a failure the attempt then did not fail with:
						// its token goes back, and the failure is decided as any other.
						const { budget } = hooks;
						const decideAgain = Effect.suspend(() => act(undefined));
						return made._tag !== "Retry" || made.claim === undefined || budget === undefined
							? decideAgain
							: Effect.andThen(settleClaim(made.claim, budget), decideAgain);
					});
				}),
			);
		};

		// When the deadline ends: set once the first attempt starts.
		let deadlineAt: number | undefined;
		const retried = Effect.flatMap(Clock.currentTimeMillis, (startedAt) => {
			deadlineAt = deadlineMs === undefined ? undefined : startedAt + deadlineMs;
			if (hooks.progress !== undefined) hooks.progress.deadlineAt = deadlineAt;
			return attemptWithRetries(0, deadlineAt);
		});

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

		const ended = ((): Effect.Effect<T, AttemptFailure> => {
			if (abort === undefined) return bounded;
			const aborted = Effect.suspend(() => abort.failure({ attempt, lastFailure }));
			// Checked before the race starts: a first attempt forked by the race could
			// send before the listener reports a signal that has already fired.
			if (abort.signal.aborted) return aborted;
			return Effect.raceFirst(bounded, Effect.andThen(whenAborted(abort.signal), aborted));
		})().pipe(Effect.ensuring(settleHeld));

		const { onError } = hooks;
		const reported =
			onError === undefined
				? ended
				: Effect.catch(ended, (error) =>
						Effect.andThen(
							runObserver("onError", () => onError(error), {
								limitWait: withinCall(deadlineAt, abort?.signal),
							}),
							Effect.fail(error),
						),
					);

		// The call's earnings, once it has its outcome and its `onError` has run:
		// an interruption, even
		// one while that hook runs, earns nothing.
		const { budget } = hooks;
		if (budget === undefined) return reported;
		return reported.pipe(
			Effect.tap((success) =>
				statusEarns(success.status) ? earnRetryTokens(budget) : Effect.void,
			),
			Effect.tapError((error) => (failureEarns(error) ? earnRetryTokens(budget) : Effect.void)),
		);
	});

/**
 * Bounds the wait for a hook that runs once the call has its outcome (the
 * terminal `onError`, `onSettled`): within what is left of the deadline and
 * until the signal fires, so the call never outlives its deadline for the hook.
 * Once the deadline has passed or the signal has fired, the wait is cut off at
 * once, after the hook has started. A `deadline` failure decided early (the
 * next wait would not fit) leaves the hook the time up to the deadline.
 *
 * @param deadlineAt - When the deadline ends; `undefined` for none (no
 *   `deadline`, or a call that ended before its first attempt).
 * @param signal - The call's signal, if it has one.
 * @internal
 */
export const withinCall =
	(deadlineAt: number | undefined, signal: AbortSignal | undefined) =>
	(wait: Effect.Effect<void>): Effect.Effect<void> =>
		Effect.flatMap(Clock.currentTimeMillis, (now) => {
			const timed =
				deadlineAt === undefined
					? wait
					: deadlineAt - now <= 0
						? Effect.raceFirst(wait, Effect.void)
						: Effect.asVoid(Effect.timeoutOption(wait, Duration.millis(deadlineAt - now)));
			return signal === undefined ? timed : Effect.raceFirst(timed, whenAborted(signal));
		});

/**
 * Completes once `signal` fires. The listener is removed when the waiting fiber
 * is interrupted, and removes itself when it fires.
 * @internal
 */
export const whenAborted = (signal: AbortSignal): Effect.Effect<void> =>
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
