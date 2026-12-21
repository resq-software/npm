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
import { DEFAULT_REDACTED_HEADER_NAMES, redactUrlWithPatterns } from "./observability.js";
import { failPreflight, hasHostLists, type Preflight } from "./preflight.js";
import {
	clientForMode,
	DEFAULT_MAX_REDIRECTS,
	executeWithRedirectMode,
	heldResponseOf,
	redirectRefusalOf,
	releaseBody,
} from "./redirect.js";
import {
	makePrepare,
	redirectModeFor,
	unfollowedRedirect,
	withMultipartBoundary,
} from "./redirect-policy.js";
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
 * @param redactedQueryNames - Names redacted wherever the call reports its URL
 *   (see `currentQueryRedactionNames`); the same list pre-flight used.
 * @internal
 */
export const executeFetch = <T>(
	preflight: Extract<Preflight, { _tag: "Ready" }>,
	method: HttpMethod,
	options: FetcherOptions<T>,
	body: RequestBody | undefined,
	redactedQueryNames: ReadonlyArray<string | RegExp>,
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
			const client = yield* HttpClient.HttpClient;
			let attempt = 0;

			const encoded =
				body != null && (method === "POST" || method === "PUT" || method === "PATCH")
					? encodeBody(buildRequest(method, wireUrl), body, bodyType)
					: ({ _tag: "Encoded", request: buildRequest(method, wireUrl) } as const);
			if (encoded._tag === "Refused") {
				// Nothing was sent, but the call still made its one attempt: it reports
				// attempt 1, like any other failure of a first attempt. The error is final
				// (encoding the same body again fails the same way) and never echoes the body.
				const traceId = yield* currentTraceId;
				return yield* failPreflight(
					new FetcherError(encoded.message, safeUrl, undefined, undefined, 1, {
						traceId,
						...(encoded.cause === undefined ? {} : { cause: encoded.cause }),
					}),
					onError,
				);
			}

			// The caller's headers are set after the body, so for FormData any
			// `Content-Type` they set must be dropped again: only the runtime knows the
			// multipart boundary, and it adds it only when no content type is set.
			const req = withMultipartBoundary(HttpClientRequest.setHeaders(headers)(encoded.request));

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

/** A request with its body attached, or why the body could not be encoded. */
type EncodedBody =
	| { readonly _tag: "Encoded"; readonly request: HttpClientRequest.HttpClientRequest }
	| { readonly _tag: "Refused"; readonly message: string; readonly cause?: unknown };

/**
 * `JSON.stringify(value)`, or the reason it has no JSON text: it throws for a
 * cycle or a `BigInt`, and returns `undefined` for a value JSON cannot hold
 * (which `HttpBody.json` would silently send as an empty body).
 */
const serializeJson = (
	value: unknown,
):
	| { readonly ok: true; readonly text: string }
	| { readonly ok: false; readonly cause: unknown } => {
	try {
		const text: unknown = JSON.stringify(value);
		return typeof text === "string"
			? { ok: true, text }
			: { ok: false, cause: new TypeError("The value has no JSON representation") };
	} catch (cause) {
		return { ok: false, cause };
	}
};

/**
 * Attaches `body` to `req` as `bodyType` says. A serialisation failure comes
 * back as a fixed phrase with the original error as `cause`: the error's own
 * message can quote the body (a cycle's path, a `toJSON` that throws), so it
 * never reaches `message`.
 */
const encodeBody = (
	req: HttpClientRequest.HttpClientRequest,
	body: RequestBody,
	bodyType: NonNullable<FetcherOptions["bodyType"]>,
): EncodedBody => {
	// Real FormData: safe to encode as multipart, regardless of bodyType.
	if (body instanceof FormData) {
		return { _tag: "Encoded", request: HttpClientRequest.bodyFormData(body)(req) };
	}
	// `body` is now narrowed to JsonValue. The remaining discriminant is `bodyType`;
	// an exhaustive switch makes adding a future body type a compile error (via
	// assertNever) rather than a silent JSON fallback.
	switch (bodyType) {
		case "form":
			// bodyType 'form' was requested but the body is not FormData. Fail fast
			// rather than send a malformed body.
			return { _tag: "Refused", message: "bodyType 'form' requires a FormData body" };
		case "text": {
			if (typeof body !== "object") {
				return { _tag: "Encoded", request: HttpClientRequest.bodyText(String(body))(req) };
			}
			const serialized = serializeJson(body);
			return serialized.ok
				? { _tag: "Encoded", request: HttpClientRequest.bodyText(serialized.text)(req) }
				: {
						_tag: "Refused",
						message: "Failed to serialize request body as text",
						cause: serialized.cause,
					};
		}
		case "json": {
			// The same bytes and content type as `HttpClientRequest.bodyJson`.
			const serialized = serializeJson(body);
			return serialized.ok
				? {
						_tag: "Encoded",
						request: HttpClientRequest.bodyText(serialized.text, "application/json")(req),
					}
				: {
						_tag: "Refused",
						message: "Failed to serialize request body as JSON",
						cause: serialized.cause,
					};
		}
		default:
			return assertNever(bodyType);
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
