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
 * @fileoverview Runs one attempt of a fetcher call: sends the request through
 * the redirect policy within the per-attempt timeout, turns what comes back (a
 * response, a refused or unfollowed redirect, a transport failure) into the
 * parsed body or a {@link FetcherError}, then validates the body.
 *
 * @module @resq-systems/http/attempt
 */

import { Duration, Effect, pipe } from "effect";
import {
	Headers as HttpHeaders,
	HttpClient,
	HttpClientError,
	type HttpClientRequest,
	type HttpClientResponse,
	UrlParams,
} from "effect/http";
import { type ClientRejectionReason, clientRejectionOf } from "./client.js";
import { asBodyFree, bodyFreeCopy, FetcherError, type FetcherErrorReason } from "./errors.js";
import type { KeyWitness } from "./idempotency.js";
import { redactUrlWithPatterns } from "./observability.js";
import type { ValidationMode } from "./options.js";
import type { PreflightOptions } from "./preflight.js";
import {
	clientForMode,
	executeWithRedirectMode,
	heldResponseOf,
	honouringRequestInit,
	type RedirectMode,
	redirectRefusalOf,
	releaseBody,
} from "./redirect.js";
import { makePrepare, unfollowedRedirect, witnessingKeys } from "./redirect-policy.js";
import { parseResponse, validateResponse } from "./response.js";
import { type AttemptFailure, parseRetryAfterMs } from "./retry.js";
import {
	callerTracerDisabledWhen,
	currentTraceId,
	propagateTraceContext,
	resolveTraceId,
	skippingEveryRequest,
} from "./tracing.js";
import type { SyncSchema } from "./types.js";
import type { CompiledOriginHeaders, RequestTarget } from "./url.js";

//#region Types

/**
 * Everything an attempt needs, fixed for the whole call.
 *
 * @internal
 */
export interface AttemptPlan<T> {
	/** The HttpClient from the context. */
	readonly client: HttpClient.HttpClient;
	/** The request to send, body and caller headers attached. */
	readonly request: HttpClientRequest.HttpClientRequest;
	readonly target: RequestTarget;
	readonly originEntries: CompiledOriginHeaders;
	/** The call's `Idempotency-Key`, sent on each request to the first request's origin. */
	readonly idempotencyKey: string | undefined;
	/** The call's options, for the per-hop host and origin-header checks. */
	readonly options: PreflightOptions;
	readonly redirectMode: RedirectMode;
	readonly maxRedirects: number;
	readonly timeout: number;
	readonly maxErrorBodyChars: number;
	/** Most bytes of a `2xx` body to read; past it the call fails as `too-large`. */
	readonly maxResponseBytes: number;
	/** Most bytes of a non-2xx body to read for the error; the rest is cancelled. */
	readonly maxErrorBodyBytes: number;
	readonly schema: SyncSchema<T> | undefined;
	/** How the schema reports a rejected body: the first issue, or all of them. */
	readonly validationErrors: ValidationMode;
	/**
	 * Whether Effect's own client span is made. With `false` the attempt runs
	 * with `TracerDisabledWhen` set to skip every request, and the package writes
	 * the trace headers from its own span.
	 */
	readonly clientSpan: boolean;
	/**
	 * `future.strictRetry`: a failure of the client itself is reported as
	 * `rejected`, and `Retry-After` is read on every status 4.0's rule retries.
	 */
	readonly strictRetry: boolean;
	/** Where, under {@link strictRetry}, the attempt records whether it sent its key. */
	readonly keyWitness: KeyWitness;
	/**
	 * `future.bodyFreeMessages`: status and parse messages quote no body, and
	 * every failure of the attempt serialises as its `toSafeJSON()`.
	 */
	readonly bodyFreeMessages: boolean;
	/**
	 * `future.checkedRedirects`: every hop the fetcher follows is checked, and a
	 * `redirect-limit` failure carries the redacted `location`.
	 */
	readonly checkedRedirects: boolean;
	readonly onError: ((error: unknown) => void) | undefined;
	/** The redacted request URL every error reports. */
	readonly safeUrl: string;
	/** Redacts the request URL wherever a transport message quotes it. */
	readonly scrub: (message: string) => string;
	readonly redactedQueryNames: ReadonlyArray<string | RegExp>;
	readonly redactedHeaderNames: ReadonlyArray<string | RegExp>;
}

/** What had arrived when an attempt timed out. */
interface ReceivedHead {
	readonly status: number | undefined;
	readonly retryAfterMs: number | undefined;
}

//#endregion

//#region Internal

/**
 * Runs attempt number `attempt` (1-based) of a call. Under
 * `future.bodyFreeMessages` its failure serialises as its `toSafeJSON()`, before
 * any hook sees it.
 *
 * @internal
 */
export const runAttempt = <T>(
	plan: AttemptPlan<T>,
	attempt: number,
): Effect.Effect<T, AttemptFailure> =>
	plan.bodyFreeMessages
		? Effect.mapError(attemptOnce(plan, attempt), (error) => asBodyFree(error))
		: attemptOnce(plan, attempt);

/** {@link runAttempt}'s attempt, as it fails today. */
const attemptOnce = <T>(plan: AttemptPlan<T>, attempt: number): Effect.Effect<T, AttemptFailure> =>
	Effect.gen(function* () {
		const { maxRedirects, safeUrl } = plan;
		// Under `future.checkedRedirects`, a `RequestInit` that asks fetch not to follow
		// keeps its meaning (see `honouringRequestInit`).
		const redirectMode = plan.checkedRedirects
			? yield* honouringRequestInit(plan.redirectMode)
			: plan.redirectMode;
		if (attempt > 1) {
			yield* Effect.annotateCurrentSpan({ "http.request.resend_count": attempt - 1 });
		}

		/** A refused or unfollowed redirect: `rejected`, so never retried. */
		const rejectAttempt = (
			message: string,
			reason: FetcherErrorReason,
			status: number | undefined,
			responseHeaders: HttpHeaders.Headers | undefined,
			location?: string,
		): Effect.Effect<never, FetcherError> =>
			Effect.flatMap(resolveTraceId(responseHeaders), (traceId) =>
				Effect.fail(
					new FetcherError(message, safeUrl, status, undefined, attempt, {
						traceId,
						kind: "rejected",
						reason,
						...(location === undefined ? {} : { location }),
					}),
				),
			);

		// The caller's own `TracerDisabledWhen`, read before the package replaces
		// it: requests it skips get no trace headers, as Effect would send them
		// none. Inside another call's send step it is the predicate that call's
		// override replaced, so this call follows its own `tracing` option.
		const ambientDisabledWhen = yield* HttpClient.TracerDisabledWhen;
		/** A FetcherError the client raised, as this call hands it on. */
		const passOn = (error: FetcherError): FetcherError =>
			plan.bodyFreeMessages ? bodyFreeCopy(error) : error;
		const callerDisabledWhen = yield* callerTracerDisabledWhen;
		const override = plan.clientSpan ? undefined : skippingEveryRequest(callerDisabledWhen);
		const finish =
			override === undefined ? undefined : propagateTraceContext(override, callerDisabledWhen);
		// What Effect reads while the attempt sends: the override under
		// `clientSpan: false`, otherwise the caller's predicate (the ambient one,
		// unless an outer call's override has to be undone for this call).
		const disabledWhen = override ?? callerDisabledWhen;

		// A fresh client per attempt: the hop counter in `prepare` restarts. Its
		// requests belong to the attempt's scope (see `Effect.scoped` below).
		const prepare = makePrepare(
			plan.target,
			plan.originEntries,
			plan.options,
			plan.idempotencyKey,
			// Only where the fetcher follows: a page keeps its handling.
			plan.checkedRedirects && redirectMode === "follow",
		);
		const sender = HttpClient.withScope(
			clientForMode(
				plan.client,
				redirectMode,
				maxRedirects,
				// Only under the flag, so a call without it sends exactly as before.
				plan.strictRetry ? witnessingKeys(prepare, plan.keyWitness) : prepare,
				finish,
			),
		);
		const send = executeWithRedirectMode(sender, plan.request, redirectMode).pipe(
			Effect.provideService(UrlParams.CurrentRedactedNames, plan.redactedQueryNames),
			Effect.provideService(HttpHeaders.CurrentRedactedNames, plan.redactedHeaderNames),
		);

		// The per-attempt timeout bounds headers AND body: a server that sends
		// headers and then stalls the body must still fail the attempt.
		let received: ReceivedHead = { status: undefined, retryAfterMs: undefined };
		let receivedHeaders: HttpHeaders.Headers | undefined;
		const rawData: unknown = yield* pipe(
			pipe(
				// Every hop of the attempt runs under it, so under `clientSpan: false`
				// Effect makes no client span (whose exit would hold the raw response)
				// for any of them.
				disabledWhen === ambientDisabledWhen
					? send
					: Effect.provideService(send, HttpClient.TracerDisabledWhen, disabledWhen),
				Effect.catch(
					(error): Effect.Effect<HttpClientResponse.HttpClientResponse, FetcherError> => {
						// A FetcherError the client raised itself (a custom client that calls the
						// fetcher, say) passes through unchanged, and the built-in rule classifies
						// it by its own `kind`: a nested `deadline` or `rejected` failure is final.
						// Through `asHttpClient` it arrives inside the client's rejection. Under
						// `future.bodyFreeMessages` it passes on as a body-free copy instead: the
						// client's own object may quote the body, be frozen, or still be in use.
						if (error instanceof FetcherError) return Effect.fail(passOn(error));
						const nested = clientRejectionOf(error)?.nested;
						if (nested !== undefined) return Effect.fail(passOn(nested));
						// A 3xx that is not a redirect, carried past the follower.
						const held = heldResponseOf(error);
						if (held !== undefined) return Effect.succeed(held);
						const refusal = redirectRefusalOf(error);
						if (refusal !== undefined) {
							return rejectAttempt(refusal.message, refusal.reason, undefined, undefined);
						}

						// A client provided through `asHttpClient` is described by its marker,
						// as a client provided with a cast is by its own error's message.
						const described = clientRejectionOf(error)?.message;
						const reason = transportReason(error);
						// Under `future.strictRetry` a failure of the client itself, rather
						// than of the network, is a final refusal, as in 4.0.
						const kind = plan.strictRetry && reason !== "network" ? "rejected" : "transport";
						return Effect.flatMap(currentTraceId, (traceId) =>
							Effect.fail(
								new FetcherError(
									plan.scrub(described ?? (error instanceof Error ? error.message : String(error))),
									safeUrl,
									undefined,
									undefined,
									attempt,
									{ traceId, kind, reason },
								),
							),
						);
					},
				),
				Effect.flatMap((response) =>
					Effect.gen(function* () {
						const unfollowed = unfollowedRedirect(
							response,
							redirectMode,
							maxRedirects,
							plan.checkedRedirects ? { target: plan.target, options: plan.options } : undefined,
						);
						if (unfollowed !== undefined) {
							// Its body is never read: release the connection now.
							yield* releaseBody(response);
							return yield* rejectAttempt(
								unfollowed.message,
								unfollowed.reason,
								// A refused hop reports no status, as one refused before it is sent.
								response.status === 0 || unfollowed.reason === "redirect-refused"
									? undefined
									: response.status,
								response.headers,
								plan.checkedRedirects && unfollowed.location !== undefined
									? redactUrlWithPatterns(unfollowed.location, plan.redactedQueryNames)
									: undefined,
							);
						}
						receivedHeaders = response.headers;
						const retryAfterMs = yield* parseRetryAfterMs(response, plan.strictRetry);
						if (response.status < 200 || response.status >= 300) {
							received = { status: response.status, retryAfterMs };
						}
						return yield* parseResponse(response, safeUrl, attempt, retryAfterMs, {
							maxBodyChars: plan.maxErrorBodyChars,
							maxResponseBytes: plan.maxResponseBytes,
							maxErrorBodyBytes: plan.maxErrorBodyBytes,
							bodyFreeMessages: plan.bodyFreeMessages,
						});
					}),
				),
				// When the attempt ends (parsed, failed or timed out), every response it
				// received, redirect hops included, is released on any HttpClient
				// backend, not only those whose bodies `releaseBody` can cancel.
				Effect.scoped,
			),
			(eff) => withTimeout(eff, plan.timeout, safeUrl, attempt, () => received),
		);

		const traceId = yield* resolveTraceId(receivedHeaders);

		return yield* validateResponse(
			rawData,
			attempt,
			safeUrl,
			plan.schema,
			plan.onError,
			traceId,
			plan.validationErrors,
			plan.bodyFreeMessages,
		);
	});

//#endregion

//#region Helpers

/**
 * Why the HttpClient failed: what a client provided through `asHttpClient`
 * refused (`circuit-open`, `rate-limited` or `client-error`), `network` for
 * Effect's transport failure, and `client-error` for anything else, such as
 * another `HttpClientError` reason a custom client raises or the error of a
 * client combinator provided with a cast.
 */
const transportReason = (
	error: unknown,
): Extract<FetcherErrorReason, "network" | ClientRejectionReason> => {
	const rejection = clientRejectionOf(error);
	if (rejection !== undefined) return rejection.reason;
	return HttpClientError.isHttpClientError(error) && error.reason._tag === "TransportError"
		? "network"
		: "client-error";
};

/**
 * Wraps an Effect with a per-attempt timeout, converting timeout errors to
 * FetcherError. An infinite `timeout` leaves the effect unbounded.
 *
 * @param received - What had arrived by the time the timeout fired: the status
 *   of a non-2xx response whose body stalled, and its `Retry-After`.
 */
const withTimeout = <A, E, R>(
	eff: Effect.Effect<A, E, R>,
	timeout: number,
	url: string,
	attempt: number,
	received: () => ReceivedHead,
): Effect.Effect<A, FetcherError | E, R> =>
	timeout === Number.POSITIVE_INFINITY
		? eff
		: Effect.timeoutOrElse(eff, {
				duration: Duration.millis(timeout),
				// Once headers arrived with a non-2xx status, keep it on the timeout error so the
				// retry predicate still treats a stalled non-429 4xx body as non-retryable, and
				// keep its Retry-After so a stalled 429/503 body still waits as asked.
				// Header timeouts (no status) and 2xx stalls stay status-less and retryable.
				orElse: () =>
					Effect.gen(function* () {
						const traceId = yield* currentTraceId;
						const head = received();
						yield* Effect.annotateCurrentSpan({ "resq.http.timeout": true });
						return yield* Effect.fail(
							new FetcherError("Request timed out", url, head.status, undefined, attempt, {
								traceId,
								retryAfterMs: head.retryAfterMs,
								kind: "timeout",
								timeoutMs: timeout,
							}),
						);
					}),
			});

//#endregion
