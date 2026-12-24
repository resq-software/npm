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

import { Duration, Effect, Exit, Option, pipe, Scope } from "effect";
import {
	Headers as HttpHeaders,
	HttpClient,
	HttpClientError,
	HttpClientRequest,
	HttpClientResponse,
	UrlParams,
} from "effect/http";
import { type ClientRejectionReason, clientRejectionOf } from "./client.js";
import {
	asBodyFree,
	bodyFreeCopy,
	type CopyRedaction,
	createFetcherError,
	FetcherError,
	type FetcherErrorReason,
	type FetcherFailure,
} from "./errors.js";
import { type DeclaredBody, type DeclaredStatuses, readDeclared } from "./declared.js";
import type { KeyWitness } from "./idempotency.js";
import { redactLinkHeader, redactUrlWithPatterns } from "./observability.js";
import type { ResponseType, ValidationMode } from "./options.js";
import type { PreflightOptions } from "./preflight.js";
import {
	clientForMode,
	executeWithRedirectMode,
	heldResponseOf,
	honouringRequestInit,
	type PrepareRequest,
	type RedirectMode,
	RedirectRefusal,
	redirectRefusalOf,
	releaseBody,
} from "./redirect.js";
import { makePrepare, unfollowedRedirect, witnessingKeys } from "./redirect-policy.js";
import { parseResponse, validateResponse } from "./response.js";
import {
	type AttemptFailure,
	parseRetryAfterMs,
	type RetryDecider,
	type RetryVerdict,
} from "./retry.js";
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
	/** How a `2xx` body is read: `responseType`, read once in pre-flight. */
	readonly responseType: ResponseType;
	readonly schema: SyncSchema<T> | undefined;
	/** How the schema reports a rejected body: the first issue, or all of them. */
	readonly validationErrors: ValidationMode;
	/**
	 * Whether Effect's own client span is made. With `false` the attempt runs
	 * with `TracerDisabledWhen` set to skip every request, and the package writes
	 * the trace headers from its own span.
	 */
	readonly clientSpan: boolean;
	/** Where the attempt records whether it sent its key, for the `POST`/`PATCH` rule. */
	readonly keyWitness: KeyWitness;
	/** The redacted request URL every error reports. */
	readonly safeUrl: string;
	/** Redacts the request URL wherever a transport message quotes it. */
	readonly scrub: (message: string) => string;
	readonly redactedQueryNames: ReadonlyArray<string | RegExp>;
	readonly redactedHeaderNames: ReadonlyArray<string | RegExp>;
	/**
	 * Set when the call hands its response over (`withResponse`, `getStream`)
	 * rather than reading it: a `2xx` response is not read, and resolves as the
	 * attempt's `data`, still open in a child of this scope until the scope
	 * closes. A non-2xx response still fails as a status failure, read up to
	 * `maxErrorBodyBytes`, and a failed attempt closes its child at once.
	 */
	readonly handover?: Scope.Scope | undefined;
	/**
	 * Set for an endpoint call: the statuses it declared, each read as its result
	 * (see `readDeclared`) and validated by its own schema, `schema` unused.
	 */
	readonly declared?: DeclaredStatuses | undefined;
	/**
	 * Masks, in a URL the attempt reports (a redirect's `Location`, a status
	 * failure's headers, a URL a client's error quotes), what the call keeps out
	 * of every URL it reports beside its query values: an endpoint's redacted
	 * path parameters. Applied after the query values are redacted.
	 */
	readonly maskUrl?: ((text: string) => string) | undefined;
}

/** What had arrived when an attempt timed out. */
interface ReceivedHead {
	readonly status: number | undefined;
	readonly retryAfterMs: number | undefined;
}

/**
 * What a successful attempt resolves to: the decoded body and the response it
 * came from. Execution turns it into the call's `FetcherResponse`.
 *
 * @internal
 */
export interface AttemptSuccess<T> {
	readonly data: T;
	readonly status: number;
	readonly headers: HttpHeaders.Headers;
	/** The URL the data came from (see {@link responseOrigin}), not yet redacted. */
	readonly finalUrl: string;
	readonly redirected: boolean;
	readonly traceId: string | undefined;
	/** This attempt's number, so the call's attempt count. */
	readonly attempt: number;
}

/** The parsed body of an attempt's response, with what the response says about where it came from. */
interface ParsedAttempt {
	readonly raw: unknown;
	/** How an endpoint declared the status: its body is validated by its own schema. */
	readonly declaredBody?: DeclaredBody | undefined;
	readonly status: number;
	readonly headers: HttpHeaders.Headers;
	readonly finalUrl: string;
	readonly redirected: boolean;
}

//#endregion

//#region Internal

/**
 * Runs attempt number `attempt` (1-based) of a call. Its failure serialises as
 * its `toSafeJSON()` before any hook sees it.
 *
 * @internal
 */
export const runAttempt = <T>(
	plan: AttemptPlan<T>,
	attempt: number,
	decide: RetryDecider = unasked,
): Effect.Effect<AttemptSuccess<T>, AttemptFailure> =>
	// Every failure of the attempt serialises as its `toSafeJSON()`.
	Effect.mapError(attemptOnce(plan, attempt, decide), (error) => asBodyFree(error));

/**
 * The {@link RetryDecider} of an attempt run outside a retry loop: nothing
 * follows any failure.
 */
const unasked: RetryDecider = Object.assign(() => Effect.succeed<RetryVerdict>("final"), {
	mayRetry: false,
});

/** {@link runAttempt}'s attempt, before its failures are made body-free. */
const attemptOnce = <T>(
	plan: AttemptPlan<T>,
	attempt: number,
	decide: RetryDecider,
): Effect.Effect<AttemptSuccess<T>, AttemptFailure> =>
	Effect.gen(function* () {
		const { maxRedirects, safeUrl } = plan;
		const { maskUrl } = plan;
		/** A URL the attempt reports, redacted as the call redacts its own. */
		const redactUrl = (url: string): string => {
			const redacted = redactUrlWithPatterns(url, plan.redactedQueryNames);
			return maskUrl === undefined ? redacted : maskUrl(redacted);
		};
		// A `RequestInit` that asks fetch not to follow keeps its meaning (see
		// `honouringRequestInit`).
		const redirectMode = yield* honouringRequestInit(plan.redirectMode);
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
		): Effect.Effect<never, FetcherFailure> =>
			Effect.flatMap(resolveTraceId(responseHeaders), (traceId) =>
				Effect.fail(
					createFetcherError(message, safeUrl, status, undefined, attempt, {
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
		/**
		 * A FetcherError the client raised, as this call hands it on: its URLs
		 * redacted as this call redacts its own, whatever the call that built it
		 * redacted.
		 */
		const redaction: CopyRedaction = {
			url: redactUrl,
			link: (value) => {
				const redacted = redactLinkHeader(value, plan.redactedQueryNames);
				return maskUrl === undefined ? redacted : maskUrl(redacted);
			},
			text: plan.scrub,
		};
		const passOn = (error: FetcherError): FetcherFailure => bodyFreeCopy(error, redaction);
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
			redirectMode === "follow",
		);
		const preparing = witnessingKeys(prepare, plan.keyWitness);
		// Every request the fetcher hands to the client passes this step, after the
		// client's own `preprocess` (a `mapRequest` rewrite) and before its follower:
		// where the fetcher follows, every hop does. What it saw tells whether a
		// redirect was followed (see `responseOrigin`). It returns the request it is
		// given, so with no other step it changes nothing that is sent.
		const seen: SeenRequests = { count: 0, given: undefined, last: undefined };
		const recording: PrepareRequest = (request) => {
			const prepared = preparing === undefined ? request : preparing(request);
			if (!(prepared instanceof RedirectRefusal)) {
				// A client that retries on its own runs this step again with the same
				// request; a hop is always a new one, so only a new request counts.
				if (request !== seen.given) seen.count++;
				seen.given = request;
				seen.last = prepared;
			}
			return prepared;
		};
		const sender = HttpClient.withScope(
			clientForMode(plan.client, redirectMode, maxRedirects, recording, finish),
		);
		const send = executeWithRedirectMode(sender, plan.request, redirectMode).pipe(
			Effect.provideService(UrlParams.CurrentRedactedNames, plan.redactedQueryNames),
			Effect.provideService(HttpHeaders.CurrentRedactedNames, plan.redactedHeaderNames),
		);

		// The per-attempt timeout bounds headers AND body: a server that sends
		// headers and then stalls the body must still fail the attempt.
		let received: ReceivedHead = { status: undefined, retryAfterMs: undefined };
		let receivedHeaders: HttpHeaders.Headers | undefined;
		const parsed: ParsedAttempt = yield* pipe(
			pipe(
				// Every hop of the attempt runs under it, so under `clientSpan: false`
				// Effect makes no client span (whose exit would hold the raw response)
				// for any of them.
				disabledWhen === ambientDisabledWhen
					? send
					: Effect.provideService(send, HttpClient.TracerDisabledWhen, disabledWhen),
				Effect.catch(
					(error): Effect.Effect<HttpClientResponse.HttpClientResponse, FetcherFailure> => {
						const failure = readClientFailure(error, passOn, plan.scrub);
						switch (failure._tag) {
							case "passOn":
								return Effect.fail(failure.error);
							case "held":
								return Effect.succeed(failure.response);
							case "refused":
								return rejectAttempt(failure.message, failure.reason, undefined, undefined);
							case "failed":
								return Effect.flatMap(currentTraceId, (traceId) =>
									Effect.fail(
										createFetcherError(failure.message, safeUrl, undefined, undefined, attempt, {
											traceId,
											kind: failure.kind,
											reason: failure.reason,
										}),
									),
								);
						}
					},
				),
				Effect.flatMap((response) =>
					Effect.gen(function* () {
						const unfollowed = unfollowedRedirect(response, redirectMode, maxRedirects, {
							target: plan.target,
							options: plan.options,
						});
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
								unfollowed.location !== undefined ? redactUrl(unfollowed.location) : undefined,
							);
						}
						receivedHeaders = response.headers;
						const retryAfterMs = yield* parseRetryAfterMs(response);
						const succeeded = response.status >= 200 && response.status < 300;
						if (!succeeded) {
							received = { status: response.status, retryAfterMs };
						}
						if (succeeded && plan.handover !== undefined) {
							// Handed over unread: the caller reads it, within the handover scope.
							yield* Effect.annotateCurrentSpan({ "http.response.status_code": response.status });
							const origin = responseOrigin(response, seen);
							return {
								raw: response,
								status: response.status,
								headers: response.headers,
								...origin,
							};
						}
						const limits = {
							maxBodyChars: plan.maxErrorBodyChars,
							maxResponseBytes: plan.maxResponseBytes,
							maxErrorBodyBytes: plan.maxErrorBodyBytes,
							responseType: plan.responseType,
							redactedQueryNames: plan.redactedQueryNames,
							maskUrl,
							scrub: plan.scrub,
						};
						// An endpoint call reads its declared statuses as its result.
						const declaredRead =
							plan.declared === undefined
								? undefined
								: yield* readDeclared(
										response,
										plan.declared,
										safeUrl,
										attempt,
										retryAfterMs,
										limits,
										decide,
									);
						const raw =
							declaredRead === undefined
								? yield* parseResponse(response, safeUrl, attempt, retryAfterMs, limits)
								: declaredRead.raw;
						// Read once the body is: `toWeb` stops a collected wrapper from
						// aborting its request, which the attempt's scope does anyway.
						const origin = responseOrigin(response, seen);
						return {
							raw,
							declaredBody: declaredRead?.body,
							status: response.status,
							headers: response.headers,
							...origin,
						};
					}),
				),
				// When the attempt ends (parsed, failed or timed out), every response it
				// received, redirect hops included, is released on any HttpClient
				// backend, not only those whose bodies `releaseBody` can cancel. A
				// response handed over is released when the handover scope closes.
				attemptScope(plan.handover),
			),
			(eff) => withTimeout(eff, plan.timeout, safeUrl, attempt, () => received),
		);

		const traceId = yield* resolveTraceId(receivedHeaders);

		const { declaredBody } = parsed;
		const data =
			declaredBody === undefined
				? yield* validateResponse(
						parsed.raw,
						attempt,
						safeUrl,
						plan.schema,
						traceId,
						plan.validationErrors,
					)
				: // A declared status's data is what its own schema decodes (`null`
					// for one declared empty): the endpoint's result type, so `T`.
					((declaredBody._tag === "empty"
						? null
						: // The failure keeps the status whose schema rejected the body.
							yield* validateResponse(
								parsed.raw,
								attempt,
								safeUrl,
								declaredBody.schema,
								traceId,
								plan.validationErrors,
								parsed.status,
							)) as T);
		return {
			data,
			status: parsed.status,
			headers: parsed.headers,
			finalUrl: parsed.finalUrl,
			redirected: parsed.redirected,
			traceId,
			attempt,
		};
	});

//#endregion

//#region Helpers

/**
 * The requests an attempt handed to its client: how many distinct ones, the last
 * one it was given and the last one it handed over (after the prepare step).
 */
interface SeenRequests {
	count: number;
	given: HttpClientRequest.HttpClientRequest | undefined;
	last: HttpClientRequest.HttpClientRequest | undefined;
}

/** A request's full URL (its query parameters included), without the fragment. */
const sentUrl = (request: HttpClientRequest.HttpClientRequest): string | undefined => {
	const url = Option.getOrUndefined(HttpClientRequest.toUrl(request));
	if (url === undefined) return undefined;
	url.hash = "";
	return url.href;
};

/**
 * Where a response came from. Its URL is the transport's final URL (a Web
 * `Response`'s `url`), or else the full URL of the request it answers: the last
 * hop's, whoever followed. A redirect was followed when the fetcher sent more
 * than one distinct request (a client's own retry resends the same one), when
 * fetch says it followed (`Response.redirected`), or when
 * the request the response answers is not the last one the fetcher handed over,
 * as when a client follows on its own. A client's rewrite of the URL happens
 * before the fetcher sees the request, so it is never taken for a redirect.
 */
const responseOrigin = (
	response: HttpClientResponse.HttpClientResponse,
	seen: SeenRequests,
): { readonly finalUrl: string; readonly redirected: boolean } => {
	// Effect's `url` falls back to the request's full URL; it is empty only when
	// that cannot be parsed, and a client provided with a cast may not set it.
	const reported: unknown = response.url;
	const finalUrl =
		typeof reported === "string" && reported !== "" ? reported : response.request.url;
	if (seen.count > 1) return { finalUrl, redirected: true };
	const web = Option.getOrUndefined(HttpClientResponse.toWeb(response));
	if (web?.redirected === true) return { finalUrl, redirected: true };
	const handed = seen.last === undefined ? undefined : sentUrl(seen.last);
	return { finalUrl, redirected: handed !== undefined && sentUrl(response.request) !== handed };
};

/**
 * Runs an attempt's sends in a scope of their own. Without a handover scope it
 * closes when the attempt ends. With one, it is a child of that scope: closed
 * at once when the attempt fails, times out or is interrupted, and otherwise
 * left open, so the response handed over stays readable until the handover
 * scope closes. Taking the child and deciding its fate are uninterruptible, so
 * an interruption cannot leave it open.
 */
const attemptScope =
	(handover: Scope.Scope | undefined) =>
	<A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, Exclude<R, Scope.Scope>> =>
		handover === undefined
			? Effect.scoped(effect)
			: Effect.uninterruptibleMask((restore) =>
					Effect.flatMap(Scope.fork(handover), (child) =>
						Effect.flatMap(Effect.exit(restore(Scope.provide(effect, child))), (exit) =>
							Exit.isSuccess(exit) ? exit : Effect.andThen(Scope.close(child, exit), exit),
						),
					),
				);

/** How an attempt ends once its client failed, as {@link readClientFailure} reads it. */
type ClientFailure =
	| { readonly _tag: "passOn"; readonly error: FetcherFailure }
	| { readonly _tag: "held"; readonly response: HttpClientResponse.HttpClientResponse }
	| { readonly _tag: "refused"; readonly message: string; readonly reason: FetcherErrorReason }
	| {
			readonly _tag: "failed";
			readonly message: string;
			readonly kind: "rejected" | "transport";
			readonly reason: Extract<FetcherErrorReason, "network" | ClientRejectionReason>;
	  };

/** The message of a client failure whose value could not be read. */
const UNREADABLE_CLIENT_FAILURE = "The client failed with a value that could not be read";

/**
 * What the value a client failed with means for the attempt. Every read of it
 * happens here, at once, so a value that throws when read (a `Proxy` whose
 * traps throw, a getter that throws, a `FetcherError` whose fields do) ends the
 * attempt as a final `client-error` rejection with a fixed message, rather than
 * as a defect.
 *
 * @param passOn - Copies a `FetcherError` the client raised, as the call hands it on.
 * @param scrub - Redacts the request URL in a message that quotes it.
 */
const readClientFailure = (
	error: unknown,
	passOn: (error: FetcherError) => FetcherFailure,
	scrub: (message: string) => string,
): ClientFailure => {
	try {
		// A FetcherError the client raised itself (a custom client that calls the
		// fetcher, say) passes on as a body-free copy, and the built-in rule
		// classifies it by its own `kind`: a nested `deadline` or `rejected`
		// failure is final. Through `asHttpClient` it arrives inside the client's
		// rejection. A copy, since the client's own object may quote the body, be
		// frozen, or still be in use. A plain `instanceof`, not `isFetcherError`,
		// which reads a check that throws as "no": a read that throws must reach the
		// `catch`, not let a later read that succeeds classify the value.
		if (error instanceof FetcherError) return { _tag: "passOn", error: passOn(error) };
		const rejection = clientRejectionOf(error);
		if (rejection?.nested !== undefined) return { _tag: "passOn", error: passOn(rejection.nested) };
		// A 3xx that is not a redirect, carried past the follower.
		const held = heldResponseOf(error);
		if (held !== undefined) return { _tag: "held", response: held };
		const refusal = redirectRefusalOf(error);
		if (refusal !== undefined) {
			return { _tag: "refused", message: refusal.message, reason: refusal.reason };
		}
		const reason = transportReason(error);
		// A client provided through `asHttpClient` is described by its marker,
		// as a client provided with a cast is by its own error's message.
		const message = rejection?.message ?? (error instanceof Error ? error.message : String(error));
		return {
			_tag: "failed",
			message: scrub(message),
			// A failure of the client itself, rather than of the network, is a
			// final refusal.
			kind: reason !== "network" ? "rejected" : "transport",
			reason,
		};
	} catch {
		return {
			_tag: "failed",
			message: UNREADABLE_CLIENT_FAILURE,
			kind: "rejected",
			reason: "client-error",
		};
	}
};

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
): Effect.Effect<A, FetcherFailure | E, R> =>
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
							createFetcherError("Request timed out", url, head.status, undefined, attempt, {
								traceId,
								retryAfterMs: head.retryAfterMs,
								kind: "timeout",
								timeoutMs: timeout,
							}),
						);
					}),
			});

//#endregion
