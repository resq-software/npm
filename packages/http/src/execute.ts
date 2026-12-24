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
 * @fileoverview Runs a pre-flighted fetcher call: builds the request with its
 * body, runs the attempts with retries within the deadline and until the
 * caller's signal fires (see `attempt.ts` and `retry.ts`), and finishes the call
 * (`onError`, the span's error type), all inside the sanitised client span.
 *
 * @module @resq-systems/http/execute
 */

import { Clock, Effect } from "effect";
import { Headers as HttpHeaders, HttpClient, HttpClientRequest } from "effect/http";
import { type AttemptPlan, runAttempt } from "./attempt.js";
import { DEFAULT_MAX_ERROR_BODY_CHARS, scrubUrls } from "./error-text.js";
import { asBodyFree, FetcherError, type FetcherValidationError, isFetcherError } from "./errors.js";
import { IDEMPOTENCY_KEY_HEADER, type KeyWitness } from "./idempotency.js";
import { DEFAULT_REDACTED_HEADER_NAMES, redactUrlWithPatterns } from "./observability.js";
import { BOUNDED_DEFAULTS } from "./options.js";
import { withOriginPermit } from "./origin-limit.js";
import { failPreflight, hasHostLists, type Preflight } from "./preflight.js";
import { DEFAULT_MAX_REDIRECTS } from "./redirect.js";
import { redirectModeFor, withMultipartBoundary } from "./redirect-policy.js";
import { type CallBody, encodeRequest } from "./request-body.js";
import {
	type AbortWatch,
	type AttemptFailure,
	type CallProgress,
	DEFAULT_MAX_RETRY_AFTER_MS,
	OriginRefusal,
	type RetryPolicy,
	type RunState,
	runWithRetries,
} from "./retry.js";
import { currentTraceId, withSanitizedSpan } from "./tracing.js";
import type { FetcherOptions, FetcherResponse, HttpMethod } from "./types.js";
import { isAbsoluteHttpUrl, stripFragment } from "./url.js";

//#region Internal

/**
 * The reason of a fired signal, or `undefined` when reading it throws (a signal
 * behind a hostile getter or `Proxy`), so the call still fails as `aborted`
 * rather than with a defect.
 */
const readAbortReason = (signal: AbortSignal): unknown => {
	try {
		return signal.reason;
	} catch {
		return undefined;
	}
};

/**
 * Sends a pre-flighted request: encodes the body, runs the attempts with retry,
 * the deadline and the final `onError`, all inside the sanitised client span.
 * Resolves to the call's {@link FetcherResponse}, which every verb maps over: the
 * plain verbs to its `data`.
 *
 * @param redactedQueryNames - Names redacted wherever the call reports its URL
 *   (see `currentQueryRedactionNames`); the same list pre-flight used.
 * @param progress - Where the retry loop records its attempts and deadline,
 *   for the run's `onSettled`.
 * @internal
 */
export const executeFetch = <T>(
	preflight: Extract<Preflight, { _tag: "Ready" }>,
	method: HttpMethod,
	options: FetcherOptions<T>,
	body: CallBody,
	redactedQueryNames: ReadonlyArray<string | RegExp>,
	progress?: CallProgress,
): Effect.Effect<
	FetcherResponse<T>,
	FetcherError | FetcherValidationError,
	HttpClient.HttpClient
> => {
	// Under `future.boundedDefaults`, the defaults of the options it bounds; a value
	// the caller set, `Infinity` included, is used as it is.
	const bounded = preflight.future.boundedDefaults;
	// The numeric options come from pre-flight's snapshot, read once and validated
	// there, never from `options` again.
	const {
		retries = 0,
		retryDelay = 1_000,
		maxRetryDelay = bounded ? BOUNDED_DEFAULTS.maxRetryDelay : Number.POSITIVE_INFINITY,
		timeout = 10_000,
		deadline: deadlineOption,
		maxRetryAfter = DEFAULT_MAX_RETRY_AFTER_MS,
		maxErrorBodyChars = DEFAULT_MAX_ERROR_BODY_CHARS,
		maxResponseBytes = bounded ? BOUNDED_DEFAULTS.maxResponseBytes : Number.POSITIVE_INFINITY,
		maxErrorBodyBytes = bounded ? BOUNDED_DEFAULTS.maxErrorBodyBytes : Number.POSITIVE_INFINITY,
		maxRedirects = DEFAULT_MAX_REDIRECTS,
	} = preflight.numbers;
	// Like the numbers, `retryJitter` comes from pre-flight, which validated it.
	const retryJitter = preflight.retryJitter ?? (bounded ? BOUNDED_DEFAULTS.retryJitter : "none");
	const {
		onError,
		onAttempt,
		onAttemptError,
		onRetry,
		respectRetryAfter = true,
		retryOn,
		headers = {},
		schema,
		signal,
		// Pre-flight accepted it: a budget made by `retryBudget`, or unset.
		retryBudget,
		// Pre-flight accepted it: a limit made by `originLimit`, or unset.
		originLimit,
	} = options;
	const {
		target,
		originEntries,
		idempotencyKey,
		validationErrors,
		bodyType,
		responseType,
		clientSpan,
		future,
	} = preflight;
	const { url, parsed: parsedUrl } = target;
	// `Infinity` means "no deadline": skip the timer instead of arming an endless one.
	const deadline = deadlineOption === Number.POSITIVE_INFINITY ? undefined : deadlineOption;
	// An error this run builds outside an attempt (deadline, abort, body encoding),
	// as `future.bodyFreeMessages` would have it: serialising as its `toSafeJSON()`.
	const finish = <E extends AttemptFailure>(error: E): E =>
		future.bodyFreeMessages ? asBodyFree(error) : error;
	const redirectMode = redirectModeFor(
		originEntries,
		hasHostLists(options),
		idempotencyKey !== undefined,
		future.checkedRedirects,
	);
	// What each attempt sent, for the `POST`/`PATCH` rule of `future.strictRetry`;
	// written only under the flag.
	const keyWitness: KeyWitness = { keyed: undefined };

	// OpenTelemetry server.* / url.scheme attributes only when the URL is absolute: a
	// relative URL is resolved by the transport, not here.
	const serverAttributes: Record<string, string | number> = isAbsoluteHttpUrl(url)
		? {
				"url.scheme": parsedUrl.protocol.replace(/:$/, ""),
				"server.address": parsedUrl.hostname.replace(/^\[|\]$/g, ""),
				"server.port": parsedUrl.port
					? Number(parsedUrl.port)
					: parsedUrl.protocol === "https:"
						? 443
						: 80,
			}
		: {};

	return Effect.gen(function* () {
		// Everything below that records or reports the URL (errors, our span, and the
		// HttpClient's own client span) goes through `redactedQueryNames`, the list
		// pre-flight used. The wire URL is never altered.
		const redactedHeaderNames: ReadonlyArray<string | RegExp> = [
			...(yield* HttpHeaders.CurrentRedactedNames),
			...DEFAULT_REDACTED_HEADER_NAMES,
		];
		const safeUrl = redactUrlWithPatterns(url, redactedQueryNames);
		// A fragment is never sent on the wire (the request target excludes it and
		// fetch drops it), so the request carries the URL without it. That also keeps
		// it out of the HttpClient's own span and error messages, whose redaction
		// covers only the query string.
		const wireUrl = stripFragment(url);
		const safeWireUrl = redactUrlWithPatterns(wireUrl, redactedQueryNames);
		const scrub = (message: string): string =>
			scrubUrls(
				message,
				[
					[url, safeUrl],
					[wireUrl, safeWireUrl],
				],
				redactedQueryNames,
			);

		return yield* Effect.gen(function* () {
			// `durationMs` covers the whole call from here, backoff included.
			const startedAt = yield* Clock.currentTimeMillis;
			const client = yield* HttpClient.HttpClient;

			const encoded = encodeRequest(
				method,
				wireUrl,
				body.value,
				bodyType,
				future.strictBody || body.strict,
			);
			if (encoded._tag === "Refused") {
				// Nothing was sent, but the call still made its one attempt: it reports
				// attempt 1, like any other failure of a first attempt. The error is
				// `rejected`, so final (encoding the same body again fails the same way),
				// and never echoes the body.
				const traceId = yield* currentTraceId;
				return yield* failPreflight(
					finish(
						new FetcherError(encoded.message, safeUrl, undefined, undefined, 1, {
							traceId,
							kind: "rejected",
							reason: encoded.reason,
							...(encoded.cause === undefined ? {} : { cause: encoded.cause }),
						}),
					),
					onError,
					// Inside the package span, so a failure of `onError` is recorded there.
					future.terminalOnError ? { record: true } : undefined,
				);
			}

			const plan: AttemptPlan<T> = {
				client,
				// The caller's headers are set after the body, so for FormData any
				// `Content-Type` they set must be dropped again: only the runtime knows the
				// multipart boundary, and it adds it only when no content type is set.
				// With `idempotencyKey` set, a matching key in `headers` (pre-flight refused a
				// different one) is removed here and sent by the per-request hook instead, scoped
				// to the first request's origin: a header kept on the request would follow every
				// redirect hop, cross-origin ones included.
				request: withMultipartBoundary(
					idempotencyKey === undefined
						? HttpClientRequest.setHeaders(headers)(encoded.request)
						: HttpClientRequest.removeHeader(
								HttpClientRequest.setHeaders(headers)(encoded.request),
								IDEMPOTENCY_KEY_HEADER,
							),
				),
				target,
				originEntries,
				idempotencyKey,
				options,
				redirectMode,
				maxRedirects,
				timeout,
				maxErrorBodyChars,
				maxResponseBytes,
				maxErrorBodyBytes,
				responseType,
				schema,
				validationErrors,
				clientSpan,
				strictRetry: future.strictRetry,
				keyWitness,
				bodyFreeMessages: future.bodyFreeMessages,
				checkedRedirects: future.checkedRedirects,
				// Under `future.terminalOnError` a schema failure inside the retry cycle
				// is not reported: `onError` fires once, for the failure the call ends with.
				onError: future.terminalOnError ? undefined : onError,
				safeUrl,
				scrub,
				redactedQueryNames,
				redactedHeaderNames,
			};

			const retryPolicy: RetryPolicy = {
				retries,
				retryDelay,
				respectRetryAfter,
				maxRetryAfter,
				retryOn,
				method,
				retryJitter,
				maxRetryDelay,
				strictRetry: future.strictRetry,
				terminalOnError: future.terminalOnError,
				// Read when an attempt has failed, from what that attempt sent.
				get keyedSend() {
					return keyWitness.keyed;
				},
			};

			// The deadline error reports what the server last said (status, body,
			// `Retry-After`) instead of discarding it, and keeps that failure as `cause`.
			const deadlineFailure = ({
				attempt,
				lastFailure,
			}: RunState): Effect.Effect<never, AttemptFailure> =>
				Effect.gen(function* () {
					const traceId = yield* currentTraceId;
					yield* Effect.annotateCurrentSpan({
						"resq.http.deadline_exceeded": true,
						"resq.http.deadline_ms": deadline,
					});
					const last =
						lastFailure !== undefined && isFetcherError(lastFailure) ? lastFailure : undefined;
					return yield* Effect.fail(
						finish(
							new FetcherError(
								"Request exceeded deadline",
								safeUrl,
								last?.status,
								last?.responseData,
								attempt,
								{
									traceId,
									retryAfterMs: last?.retryAfterMs,
									bodyExcerpt: last?.bodyExcerpt,
									headers: last?.headers,
									cause: lastFailure,
									kind: "deadline",
									deadlineMs: deadline,
								},
							),
						),
					);
				});

			// The caller's signal ends the call wherever it is. The failure is final
			// and keeps the signal's reason as it was given.
			const abortWatch: AbortWatch | undefined =
				signal === undefined
					? undefined
					: {
							signal,
							failure: ({ attempt }: RunState): Effect.Effect<never, AttemptFailure> =>
								Effect.gen(function* () {
									const traceId = yield* currentTraceId;
									yield* Effect.annotateCurrentSpan({ "resq.http.aborted": true });
									return yield* Effect.fail(
										finish(
											new FetcherError(
												"Request aborted",
												safeUrl,
												undefined,
												undefined,
												// Before the first attempt, report 1, like any failure before a send.
												Math.max(attempt, 1),
												{ traceId, kind: "aborted", abortReason: readAbortReason(signal) },
											),
										),
									);
								}),
						};

			const success = yield* runWithRetries(
				(attempt) => runAttempt(plan, attempt),
				retryPolicy,
				deadline,
				deadlineFailure,
				abortWatch,
				{
					onAttemptError,
					onRetry,
					...(onAttempt === undefined
						? {}
						: { onAttempt: (attempt: number) => onAttempt({ attempt, method, url: safeUrl }) }),
					...(progress === undefined ? {} : { progress }),
					...(retryBudget === undefined ? {} : { budget: retryBudget }),
					...(originLimit === undefined
						? {}
						: {
								// Keyed by the first request's origin, the one every attempt
								// starts from; hops elsewhere hold this permit, not their own.
								originPermit: <A>(attempt: number, run: Effect.Effect<A, AttemptFailure>) =>
									withOriginPermit(
										originLimit,
										parsedUrl.origin,
										Effect.flatMap(currentTraceId, (traceId) =>
											Effect.fail(
												new OriginRefusal(
													finish(
														new FetcherError(
															`Too many calls for this origin: originLimit allows ${originLimit.concurrency} at a time and ${originLimit.maxQueue} waiting`,
															safeUrl,
															undefined,
															undefined,
															attempt,
															{ traceId, kind: "rejected", reason: "concurrency-limited" },
														),
													),
												),
											),
										),
										run,
									),
							}),
					// Under `future.terminalOnError` the run calls `onError` itself, as a
					// hook bounded by the deadline and the signal.
					...(future.terminalOnError && onError !== undefined ? { onError } : {}),
				},
			).pipe(
				Effect.catch((error: AttemptFailure): Effect.Effect<never, AttemptFailure> => {
					if (!future.terminalOnError && onError) onError(error);
					return Effect.fail(error);
				}),
				Effect.tapError((error) =>
					Effect.annotateCurrentSpan({
						"error.type":
							isFetcherError(error) && error.status !== undefined
								? String(error.status)
								: error._tag,
					}),
				),
			);
			const endedAt = yield* Clock.currentTimeMillis;
			const response: FetcherResponse<T> = {
				data: success.data,
				status: success.status,
				headers: success.headers,
				url: safeUrl,
				finalUrl: redactUrlWithPatterns(success.finalUrl, redactedQueryNames),
				redirected: success.redirected,
				durationMs: endedAt - startedAt,
				attempts: success.attempt,
				traceId: success.traceId,
			};
			return response;
		}).pipe(
			withSanitizedSpan(method, {
				kind: "client",
				attributes: {
					"http.request.method": method,
					"url.full": safeUrl,
					...serverAttributes,
				},
			}),
		);
	});
};

//#endregion
