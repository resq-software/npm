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

import { Clock, Effect, type Scope, type Tracer } from "effect";
import { Headers as HttpHeaders, HttpClient, HttpClientRequest } from "effect/http";
import { type AttemptPlan, runAttempt } from "./attempt.js";
import type { DeclaredStatuses } from "./declared.js";
import { DEFAULT_MAX_ERROR_BODY_CHARS, scrubUrls } from "./error-text.js";
import {
	asBodyFree,
	createFetcherError,
	type FetcherFailure,
	FetcherValidationError,
	isFetcherError,
} from "./errors.js";
import { IDEMPOTENCY_KEY_HEADER, type KeyWitness } from "./idempotency.js";
import { DEFAULT_REDACTED_HEADER_NAMES, redactUrlWithPatterns } from "./observability.js";
import { BOUNDED_DEFAULTS, type ValidationMode } from "./options.js";
import { withOriginPermit } from "./origin-limit.js";
import { failPreflight, type Preflight } from "./preflight.js";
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
import { currentTraceId, withCallTracing, withSanitizedSpan } from "./tracing.js";
import type { FetcherOptions, FetcherResponse, HttpMethod, SyncSchema } from "./types.js";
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
 * How a call ends once its headers arrive: the schema a `2xx` body is decoded
 * with, and, for a call that hands its response over (`withResponse`,
 * `getStream`), the scope the response stays open in.
 * @internal
 */
export interface CallMode<D> {
	readonly schema: SyncSchema<D> | undefined;
	readonly handover: CallHandover | undefined;
	/**
	 * Set for an endpoint call: the statuses it declared, each read as its
	 * result and validated by its own schema (`schema` unused).
	 */
	readonly declared?: DeclaredStatuses | undefined;
	/** Set for an endpoint call: its path template, recorded as `http.route`. */
	readonly route?: string | undefined;
	/**
	 * Set for an endpoint call with redacted path parameters: masks them in any
	 * text the call reports, after its query values are redacted. Effect's own
	 * client span, which records the path as sent, is then skipped.
	 */
	readonly maskUrl?: ((text: string) => string) | undefined;
}

/**
 * Where a handed-over response lives.
 * @internal
 */
export interface CallHandover {
	/** The scope the response stays open in; closing it releases the connection. */
	readonly scope: Scope.Scope;
	/** Whether the `originLimit` permit is held until `scope` closes (`withResponse`). */
	readonly holdPermit: boolean;
}

/**
 * What a call that resolved knows: its response, and what a handed-over body
 * needs to stay within the call (the deadline, the signal, `onError`, the
 * limits).
 * @internal
 */
export interface CallRun<D> {
	readonly response: FetcherResponse<D>;
	/** When the deadline ends, in clock milliseconds; `undefined` for none. */
	readonly deadlineAt: number | undefined;
	/** Fails as the call's `deadline` failure, for attempt `attempt`. */
	readonly failDeadline: (attempt: number) => Effect.Effect<never, FetcherFailure>;
	/** Fails as the call's `aborted` failure, when it has a signal. */
	readonly failAborted: ((attempt: number) => Effect.Effect<never, FetcherFailure>) | undefined;
	readonly signal: AbortSignal | undefined;
	readonly onError: ((error: FetcherFailure) => unknown) | undefined;
	readonly validationErrors: ValidationMode;
	readonly maxResponseBytes: number;
	readonly maxErrorBodyChars: number;
	readonly scrub: (message: string) => string;
	readonly redactedQueryNames: ReadonlyArray<string | RegExp>;
}

/**
 * A call ready to run: its span's name and options, whether it is traced, and
 * the run itself, which the caller wraps in the span.
 * @internal
 */
export interface PreparedCall<D> {
	readonly spanOptions: Tracer.SpanOptionsNoTrace;
	readonly traced: boolean;
	readonly run: Effect.Effect<CallRun<D>, FetcherFailure, HttpClient.HttpClient>;
}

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
 * @param endpoint - Set for an endpoint call: its declared statuses, route
 *   and path mask (see {@link CallMode}).
 * @internal
 */
export const executeFetch = <T>(
	preflight: Extract<Preflight, { _tag: "Ready" }>,
	method: HttpMethod,
	options: FetcherOptions<T>,
	body: CallBody,
	redactedQueryNames: ReadonlyArray<string | RegExp>,
	progress?: CallProgress,
	endpoint?: Pick<CallMode<T>, "declared" | "route" | "maskUrl">,
): Effect.Effect<FetcherResponse<T>, FetcherFailure, HttpClient.HttpClient> => {
	const call = prepareCall(preflight, method, options, body, redactedQueryNames, progress, {
		// An endpoint's statuses carry their own schemas: the options hold none.
		schema: endpoint?.declared === undefined ? options.schema : undefined,
		handover: undefined,
		...endpoint,
	});
	return call.run.pipe(
		Effect.map((run) => run.response),
		withSanitizedSpan(method, call.spanOptions),
		// Outside the span, so that under `tracing: false` the span itself is a
		// no-op one, and inside the call's other wrappers, so `onSettled` (which
		// runs after it) keeps the caller's setting.
		withCallTracing(call.traced),
	);
};

/**
 * Prepares a pre-flighted call: everything {@link executeFetch} does but the
 * span, which the caller adds (a handed-over call keeps its span open past the
 * run). The options' `schema` is never read here: `mode` carries it.
 * @internal
 */
export const prepareCall = <D>(
	preflight: Extract<Preflight, { _tag: "Ready" }>,
	method: HttpMethod,
	options: Omit<FetcherOptions<unknown>, "schema">,
	body: CallBody,
	redactedQueryNames: ReadonlyArray<string | RegExp>,
	progress: CallProgress | undefined,
	mode: CallMode<D>,
): PreparedCall<D> => {
	// The numeric options come from pre-flight's snapshot, read once and validated
	// there, never from `options` again.
	const {
		retries = 0,
		retryDelay = 1_000,
		// The bounding defaults; a value the caller set, `Infinity` included, is used
		// as it is.
		maxRetryDelay = BOUNDED_DEFAULTS.maxRetryDelay,
		timeout = 10_000,
		deadline: deadlineOption,
		maxRetryAfter = DEFAULT_MAX_RETRY_AFTER_MS,
		maxErrorBodyChars = DEFAULT_MAX_ERROR_BODY_CHARS,
		maxResponseBytes = BOUNDED_DEFAULTS.maxResponseBytes,
		maxErrorBodyBytes = BOUNDED_DEFAULTS.maxErrorBodyBytes,
		maxRedirects = DEFAULT_MAX_REDIRECTS,
	} = preflight.numbers;
	// Like the numbers, `retryJitter` comes from pre-flight, which validated it.
	const retryJitter = preflight.retryJitter ?? BOUNDED_DEFAULTS.retryJitter;
	const {
		onError,
		onAttempt,
		onAttemptError,
		onRetry,
		respectRetryAfter = true,
		retryOn,
		headers = {},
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
		traced,
		clientSpan,
	} = preflight;
	const { url, parsed: parsedUrl } = target;
	// `Infinity` means "no deadline": skip the timer instead of arming an endless one.
	const deadline = deadlineOption === Number.POSITIVE_INFINITY ? undefined : deadlineOption;
	// An error this run builds outside an attempt (deadline, abort, body encoding)
	// serialises as its `toSafeJSON()`.
	const finish = <E extends AttemptFailure>(error: E): E => asBodyFree(error);
	const redirectMode = redirectModeFor(originEntries);
	// What each attempt sent, for the `POST`/`PATCH` retry rule.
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

	// Everything below that records or reports the URL (errors, our span, and the
	// HttpClient's own client span) goes through `redactedQueryNames`, the list
	// pre-flight used. The wire URL is never altered.
	// An endpoint's redacted path parameters are masked after the query values.
	const { maskUrl } = mode;
	const masked = (text: string): string => (maskUrl === undefined ? text : maskUrl(text));
	const safeUrl = masked(redactUrlWithPatterns(url, redactedQueryNames));
	// A fragment is never sent on the wire (the request target excludes it and
	// fetch drops it), so the request carries the URL without it. That also keeps
	// it out of the HttpClient's own span and error messages, whose redaction
	// covers only the query string.
	const wireUrl = stripFragment(url);
	const safeWireUrl = masked(redactUrlWithPatterns(wireUrl, redactedQueryNames));
	const scrub = (message: string): string =>
		masked(
			scrubUrls(
				message,
				[
					[url, safeUrl],
					[wireUrl, safeWireUrl],
				],
				redactedQueryNames,
			),
		);
	const { handover } = mode;

	const run = Effect.gen(function* () {
		const redactedHeaderNames: ReadonlyArray<string | RegExp> = [
			...(yield* HttpHeaders.CurrentRedactedNames),
			...DEFAULT_REDACTED_HEADER_NAMES,
		];
		// `durationMs` covers the whole call from here, backoff included.
		const startedAt = yield* Clock.currentTimeMillis;
		const client = yield* HttpClient.HttpClient;

		const encoded: ReturnType<typeof encodeRequest> =
			body.refused === undefined
				? encodeRequest(method, wireUrl, body.value, bodyType)
				: { _tag: "Refused", reason: "body-encoding", message: body.refused.message };
		if (encoded._tag === "Refused") {
			// Nothing was sent, but the call still made its one attempt: it reports
			// attempt 1, like any other failure of a first attempt. The error is
			// `rejected`, so final (encoding the same body again fails the same way),
			// and never echoes the body.
			const traceId = yield* currentTraceId;
			return yield* failPreflight(
				finish(
					createFetcherError(encoded.message, safeUrl, undefined, undefined, 1, {
						traceId,
						kind: "rejected",
						reason: encoded.reason,
						...(encoded.cause === undefined ? {} : { cause: encoded.cause }),
					}),
				),
				onError,
				// Inside the package span, so a failure of `onError` is recorded there.
				{ record: true },
			);
		}

		const plan: AttemptPlan<D> = {
			client,
			// The caller's headers are set after the body, so for FormData any
			// `Content-Type` they set must be dropped again: only the runtime knows the
			// multipart boundary, and it adds it only when no content type is set.
			// With a call key (the option's, which pre-flight checked against `headers`, or
			// else the one set in `headers`), the key in `headers` is removed here and sent
			// by the per-request hook instead, scoped to the first request's origin: a header
			// kept on the request would follow every redirect hop, cross-origin ones included.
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
			schema: mode.schema,
			declared: mode.declared,
			maskUrl,
			validationErrors,
			// Effect's own client span records the path as sent, unmasked.
			clientSpan: maskUrl === undefined ? clientSpan : false,
			keyWitness,
			safeUrl,
			scrub,
			redactedQueryNames,
			redactedHeaderNames,
			handover: handover?.scope,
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
				// A schema rejection lends the deadline error nothing but `lastFailure`:
				// its `responseData` is the decoded body, not a response's.
				const last =
					lastFailure === undefined || lastFailure instanceof FetcherValidationError
						? undefined
						: lastFailure;
				return yield* Effect.fail(
					finish(
						createFetcherError(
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
								lastFailure,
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
										createFetcherError(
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
			(attempt, decide) => runAttempt(plan, attempt, decide),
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
													createFetcherError(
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
									handover?.holdPermit === true ? handover.scope : undefined,
								),
						}),
				// The run calls `onError` itself, once, as a hook bounded by the
				// deadline and the signal.
				...(onError === undefined ? {} : { onError }),
			},
		).pipe(
			Effect.tapError((error) =>
				Effect.annotateCurrentSpan({
					"error.type":
						isFetcherError(error) && error.status !== undefined ? String(error.status) : error._tag,
				}),
			),
		);
		const endedAt = yield* Clock.currentTimeMillis;
		const response: FetcherResponse<D> = {
			data: success.data,
			status: success.status,
			headers: success.headers,
			url: safeUrl,
			finalUrl: masked(redactUrlWithPatterns(success.finalUrl, redactedQueryNames)),
			redirected: success.redirected,
			durationMs: endedAt - startedAt,
			attempts: success.attempt,
			traceId: success.traceId,
		};
		const resolved: CallRun<D> = {
			response,
			deadlineAt: progress?.deadlineAt,
			failDeadline: (attempt) => deadlineFailure({ attempt, lastFailure: undefined }),
			failAborted:
				abortWatch === undefined
					? undefined
					: (attempt) => abortWatch.failure({ attempt, lastFailure: undefined }),
			signal,
			onError,
			validationErrors,
			maxResponseBytes,
			maxErrorBodyChars,
			scrub,
			redactedQueryNames,
		};
		return resolved;
	});

	return {
		spanOptions: {
			kind: "client",
			attributes: {
				"http.request.method": method,
				"url.full": safeUrl,
				...(mode.route === undefined ? {} : { "http.route": mode.route }),
				...serverAttributes,
			},
		},
		traced,
		run,
	};
};

//#endregion
