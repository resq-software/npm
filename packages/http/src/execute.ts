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
 * @fileoverview Sends a pre-flighted fetcher request: encodes the body, then runs
 * each attempt (redirect checks, per-attempt timeout, response parsing and schema
 * validation) inside the retry loop, the deadline and a sanitised client span.
 *
 * @module @resq-systems/http/execute
 */

import { assertNever } from "@resq-systems/types";
import { Clock, Duration, Effect, Option, pipe } from "effect";
import {
	Headers as HttpHeaders,
	HttpClient,
	HttpClientRequest,
	type HttpClientResponse,
	UrlParams,
} from "effect/http";
import { DEFAULT_MAX_ERROR_BODY_CHARS, scrubUrls } from "./error-text.js";
import { FetcherError, type FetcherValidationError, isFetcherError } from "./errors.js";
import {
	DEFAULT_REDACTED_HEADER_NAMES,
	DEFAULT_REDACTED_QUERY_PARAMS,
	redactUrlWithPatterns,
} from "./observability.js";
import { failPreflight, hasHostLists, type Preflight } from "./preflight.js";
import {
	clientForMode,
	DEFAULT_MAX_REDIRECTS,
	executeWithRedirectMode,
	heldResponseOf,
	redirectRefusalOf,
	releaseBody,
} from "./redirect.js";
import { makePrepare, redirectModeFor, unfollowedRedirect } from "./redirect-policy.js";
import { parseResponse, validateResponse } from "./response.js";
import {
	asFinal,
	DEFAULT_MAX_RETRY_AFTER_MS,
	decideRetry,
	parseRetryAfterMs,
	type RetryPolicy,
} from "./retry.js";
import { currentTraceId, resolveTraceId, withSanitizedSpan } from "./tracing.js";
import type { FetcherOptions, HttpMethod, RequestBody } from "./types.js";
import { isAbsoluteHttpUrl, stripFragment } from "./url.js";

//#region Types

/** What had arrived when an attempt timed out. */
interface ReceivedHead {
	readonly status: number | undefined;
	readonly retryAfterMs: number | undefined;
}

//#endregion

//#region Internal

/**
 * Sends a pre-flighted request: encodes the body, runs the attempts with retry,
 * the deadline and the final `onError`, all inside the sanitised client span.
 *
 * @internal
 */
export const executeFetch = <T>(
	preflight: Extract<Preflight, { _tag: "Ready" }>,
	method: HttpMethod,
	options: FetcherOptions<T>,
	body: RequestBody | undefined,
): Effect.Effect<T, FetcherError | FetcherValidationError, HttpClient.HttpClient> => {
	const {
		retries = 0,
		retryDelay = 1_000,
		onError,
		timeout = 10_000,
		deadline: deadlineOption,
		respectRetryAfter = true,
		maxRetryAfter = DEFAULT_MAX_RETRY_AFTER_MS,
		maxErrorBodyChars = DEFAULT_MAX_ERROR_BODY_CHARS,
		maxRedirects = DEFAULT_MAX_REDIRECTS,
		retryOn,
		redactedQueryParams,
		headers = {},
		schema,
		bodyType = "json",
	} = options;
	const { target, originEntries } = preflight;
	const { url, parsed: parsedUrl } = target;
	// `Infinity` means "no deadline": skip the timer instead of arming an endless one.
	const deadline = deadlineOption === Number.POSITIVE_INFINITY ? undefined : deadlineOption;
	const redirectMode = redirectModeFor(originEntries, hasHostLists(options));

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
		const fiberRedactedNames = yield* UrlParams.CurrentRedactedNames;
		// Everything below that records or reports the URL (errors, our span, and the
		// HttpClient's own client span) goes through these names. The wire URL is
		// never altered.
		const redactedQueryNames: ReadonlyArray<string | RegExp> = [
			...fiberRedactedNames,
			...DEFAULT_REDACTED_QUERY_PARAMS,
			...(redactedQueryParams ?? []),
		];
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
			const client = yield* HttpClient.HttpClient;
			let attempt = 0;

			let req = buildRequest(method, wireUrl);

			if (body != null && (method === "POST" || method === "PUT" || method === "PATCH")) {
				if (body instanceof FormData) {
					// Real FormData: safe to encode as multipart, regardless of bodyType.
					req = HttpClientRequest.bodyFormData(body)(req);
				} else {
					// `body` is now narrowed to JsonValue. The remaining discriminant is
					// `bodyType`; an exhaustive switch makes adding a future body type a
					// compile error (via assertNever) rather than a silent JSON fallback.
					switch (bodyType) {
						case "form": {
							// bodyType 'form' was requested but the body is not FormData — the old
							// `as FormData` cast lied here. Fail fast rather than send a malformed body.
							const traceId = yield* currentTraceId;
							return yield* failPreflight(
								new FetcherError(
									"bodyType 'form' requires a FormData body",
									safeUrl,
									undefined,
									undefined,
									attempt,
									{ traceId },
								),
								onError,
							);
						}
						case "text": {
							const textBody = typeof body === "object" ? JSON.stringify(body) : String(body);
							req = HttpClientRequest.bodyText(textBody)(req);
							break;
						}
						case "json":
							req = yield* pipe(
								HttpClientRequest.bodyJson(body)(req),
								Effect.catch((error: unknown) =>
									Effect.flatMap(currentTraceId, (traceId) =>
										failPreflight(
											new FetcherError(
												`Failed to serialize request body: ${safeStringify(error)}`,
												safeUrl,
												undefined,
												undefined,
												attempt,
												{ traceId },
											),
											onError,
										),
									),
								),
							);
							break;
						default:
							return assertNever(bodyType);
					}
				}
			}

			req = HttpClientRequest.setHeaders(headers)(req);

			const retryPolicy: RetryPolicy = {
				retries,
				retryDelay,
				respectRetryAfter,
				maxRetryAfter,
				retryOn,
				method,
			};
			// The most recent attempt failure, kept so a deadline error can report what
			// the server actually said instead of discarding it.
			let lastFailure: FetcherError | FetcherValidationError | undefined;

			const failAttempt = (
				message: string,
				status: number | undefined,
				responseHeaders: HttpHeaders.Headers | undefined,
			): Effect.Effect<never, FetcherError> =>
				Effect.flatMap(resolveTraceId(responseHeaders), (traceId) =>
					Effect.fail(
						asFinal(new FetcherError(message, safeUrl, status, undefined, attempt, { traceId })),
					),
				);

			const executeRequest: Effect.Effect<T, FetcherError | FetcherValidationError, never> =
				Effect.gen(function* () {
					attempt++;
					if (attempt > 1) {
						yield* Effect.annotateCurrentSpan({ "http.request.resend_count": attempt - 1 });
					}

					// A fresh client per attempt: the hop counter in `prepare` restarts. Its
					// requests belong to the attempt's scope (see `Effect.scoped` below).
					const sender = HttpClient.withScope(
						clientForMode(
							client,
							redirectMode,
							maxRedirects,
							makePrepare(target, originEntries, options),
						),
					);

					// The per-attempt timeout bounds headers AND body: a server that sends
					// headers and then stalls the body must still fail the attempt.
					let received: ReceivedHead = { status: undefined, retryAfterMs: undefined };
					let receivedHeaders: HttpHeaders.Headers | undefined;
					const rawData: unknown = yield* pipe(
						pipe(
							executeWithRedirectMode(sender, req, redirectMode).pipe(
								Effect.provideService(UrlParams.CurrentRedactedNames, redactedQueryNames),
								Effect.provideService(HttpHeaders.CurrentRedactedNames, redactedHeaderNames),
							),
							Effect.catch(
								(error): Effect.Effect<HttpClientResponse.HttpClientResponse, FetcherError> => {
									if (error instanceof FetcherError) return Effect.fail(error);
									// A 3xx that is not a redirect, carried past the follower.
									const held = heldResponseOf(error);
									if (held !== undefined) return Effect.succeed(held);
									const refusal = redirectRefusalOf(error);
									if (refusal !== undefined)
										return failAttempt(refusal.message, undefined, undefined);

									return Effect.flatMap(currentTraceId, (traceId) =>
										Effect.fail(
											new FetcherError(
												scrub(error instanceof Error ? error.message : String(error)),
												safeUrl,
												undefined,
												undefined,
												attempt,
												{ traceId },
											),
										),
									);
								},
							),
							Effect.flatMap((response) =>
								Effect.gen(function* () {
									const unfollowed = unfollowedRedirect(response, redirectMode, maxRedirects);
									if (unfollowed !== undefined) {
										// Its body is never read: release the connection now.
										yield* releaseBody(response);
										return yield* failAttempt(
											unfollowed,
											response.status === 0 ? undefined : response.status,
											response.headers,
										);
									}
									receivedHeaders = response.headers;
									const retryAfterMs = yield* parseRetryAfterMs(response);
									if (response.status < 200 || response.status >= 300) {
										received = { status: response.status, retryAfterMs };
									}
									return yield* parseResponse(
										response,
										safeUrl,
										attempt,
										retryAfterMs,
										maxErrorBodyChars,
									);
								}),
							),
							// When the attempt ends (parsed, failed or timed out), every response it
							// received, redirect hops included, is released on any HttpClient
							// backend, not only those whose bodies `releaseBody` can cancel.
							Effect.scoped,
						),
						(eff) => withTimeout(eff, timeout, safeUrl, attempt, () => received),
					);

					const traceId = yield* resolveTraceId(receivedHeaders);

					const validatedData: T = yield* validateResponse(
						rawData,
						attempt,
						safeUrl,
						schema,
						onError,
						traceId,
					);

					return validatedData;
				});

			const deadlineFailure = Effect.gen(function* () {
				const traceId = yield* currentTraceId;
				yield* Effect.annotateCurrentSpan({
					"resq.http.deadline_exceeded": true,
					"resq.http.deadline_ms": deadline,
				});
				const last =
					lastFailure !== undefined && isFetcherError(lastFailure) ? lastFailure : undefined;
				return yield* Effect.fail(
					new FetcherError(
						"Request exceeded deadline",
						safeUrl,
						last?.status,
						last?.responseData,
						attempt,
						{ traceId, retryAfterMs: last?.retryAfterMs, cause: lastFailure },
					),
				);
			});

			// Manual retry loop rather than `Effect.retry`: the decision to wait needs the
			// failed attempt's `Retry-After`, the remaining deadline and the final delay
			// together, so a wait that cannot fit fails immediately instead of sleeping.
			const attemptWithRetries = (
				retriesDone: number,
				deadlineAt: number | undefined,
			): Effect.Effect<T, FetcherError | FetcherValidationError> =>
				executeRequest.pipe(
					Effect.catch((error) => {
						lastFailure = error;
						return Effect.flatMap(Clock.currentTimeMillis, (now) => {
							const decision = decideRetry(error, retriesDone, retryPolicy, now, deadlineAt);
							switch (decision._tag) {
								case "Stop":
									return Effect.fail(error);
								case "DeadlineExceeded":
									return deadlineFailure;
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
				attemptWithRetries(0, deadline === undefined ? undefined : startedAt + deadline),
			);

			const bounded =
				deadline === undefined
					? retried
					: retried.pipe(
							Effect.timeoutOption(Duration.millis(deadline)),
							Effect.flatMap(
								Option.match({
									onNone: () => deadlineFailure,
									onSome: Effect.succeed,
								}),
							),
						);

			return yield* bounded.pipe(
				Effect.catch(
					(
						error: FetcherError | FetcherValidationError,
					): Effect.Effect<never, FetcherError | FetcherValidationError> => {
						if (onError) onError(error);
						return Effect.fail(error);
					},
				),
				Effect.tapError((error) =>
					Effect.annotateCurrentSpan({
						"error.type":
							isFetcherError(error) && error.status !== undefined
								? String(error.status)
								: error._tag,
					}),
				),
			);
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

//#region Helpers

const safeStringify = (error: unknown): string => {
	if (error instanceof Error) {
		return error.message;
	}
	try {
		return JSON.stringify(error);
	} catch {
		return String(error);
	}
};

/**
 * Builds a type-safe HttpClientRequest for the given method and URL.
 */
const buildRequest = (method: HttpMethod, url: string): HttpClientRequest.HttpClientRequest => {
	switch (method) {
		case "GET":
			return HttpClientRequest.get(url);
		case "POST":
			return HttpClientRequest.post(url);
		case "PUT":
			return HttpClientRequest.put(url);
		case "PATCH":
			return HttpClientRequest.patch(url);
		case "DELETE":
			return HttpClientRequest.delete(url);
		case "OPTIONS":
			return HttpClientRequest.options(url);
		case "HEAD":
			return HttpClientRequest.head(url);
		default:
			return assertNever(method);
	}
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
	received: () => {
		readonly status: number | undefined;
		readonly retryAfterMs: number | undefined;
	},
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
							}),
						);
					}),
			});

//#endregion
