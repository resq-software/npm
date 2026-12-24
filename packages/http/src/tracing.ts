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
 * @fileoverview Tracing for the fetcher: the trace ID put on errors (the
 * upstream `traceparent`'s, else the active span's), a client span that
 * records a body-free failure while the caller still gets the real error, and
 * `tracing: false`, which turns the tracer off for a call's own work.
 *
 * @module @resq-systems/http/tracing
 */

import { Cause, Context, Effect, Exit, Option, References, Result, Tracer } from "effect";
import {
	HttpClient,
	type Headers as HttpHeaders,
	HttpClientRequest,
	HttpTraceContext,
} from "effect/http";
import { type FetcherFailure, FetcherValidationError } from "./errors.js";

/**
 * How far {@link currentTraceId} walks up past no-op spans before giving up. A
 * real chain is a handful of spans; the bound only keeps a hostile one finite.
 */
const MAX_NOOP_PARENTS = 64;

/**
 * Whether `span` is one of Effect's no-op spans, which a disabled tracer makes
 * in place of a real one. Their IDs are the literal `"noop"`, never a trace ID.
 */
const isNoopSpan = (span: Tracer.AnySpan): span is Tracer.Span =>
	span._tag === "Span" && span.spanId === "noop" && span.traceId === "noop";

/**
 * The active span's trace ID, or `undefined` outside a span. A no-op span (a
 * `tracing: false` call's, or any span made while the tracer is off) is
 * skipped for the nearest real span above it, so an error never carries
 * `"noop"` as its trace ID.
 *
 * @internal
 */
export const currentTraceId: Effect.Effect<string | undefined> = Effect.currentParentSpan.pipe(
	Effect.map((span) => {
		let current: Tracer.AnySpan | undefined = span;
		for (let step = 0; current !== undefined && isNoopSpan(current); step++) {
			if (step === MAX_NOOP_PARENTS) return undefined;
			current = Option.getOrUndefined(current.parent);
		}
		return current?.traceId;
	}),
	Effect.orElseSucceed(() => undefined),
);

/**
 * Whether the tracer was on where the nearest enclosing `tracing: false` call
 * began, or `undefined` outside such a call. That call turns the tracer off for
 * everything it runs, its client's send step included; its hooks, and any
 * fetcher call it runs that is traced, read this to get the caller's setting
 * back.
 */
const CallerTracerEnabled = Context.Reference<boolean | undefined>(
	"@resq-systems/http/CallerTracerEnabled",
	{ defaultValue: () => undefined },
);

/**
 * Runs a call's traced part (its package span and everything inside it) as its
 * `tracing` option says.
 *
 * - `traced: false` turns Effect's tracer off for it (`References.TracerEnabled`),
 *   so the package span is one of Effect's no-op spans and Effect's `HttpClient`
 *   makes no span and writes no trace headers. The no-op span stays the current
 *   span, so the package's annotations and hook-failure events go nowhere,
 *   never onto the caller's span. The caller's setting is kept in
 *   {@link CallerTracerEnabled} for the hooks and for nested calls.
 * - `traced: true` inside a `tracing: false` call (a call a custom client makes
 *   from its send step, say) turns the caller's setting back on, so the nested
 *   call follows its own option. Elsewhere it changes nothing: a caller that
 *   turned the tracer off keeps it off.
 *
 * The setting is provided only to `effect`, so it ends with the call.
 *
 * @param traced - Whether the call is traced (`tracing` other than `false`).
 * @internal
 */
export const withCallTracing =
	(traced: boolean) =>
	<A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
		Effect.gen(function* () {
			const caller = yield* CallerTracerEnabled;
			if (traced) {
				return yield* caller === undefined ? effect : Effect.withTracerEnabled(effect, caller);
			}
			const enabled = caller ?? (yield* References.TracerEnabled);
			return yield* effect.pipe(
				Effect.withTracerEnabled(false),
				Effect.provideService(CallerTracerEnabled, enabled),
			);
		});

/**
 * Runs a hook with the caller's tracer setting: inside a `tracing: false` call
 * the tracer is turned back on for it if the caller had it on, so the spans a
 * hook makes are recorded, under the caller's span (Effect skips the call's
 * no-op span when it picks a parent). Outside such a call it changes nothing.
 *
 * @internal
 */
export const withCallerTracing = <A, E, R>(
	effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
	Effect.gen(function* () {
		const caller = yield* CallerTracerEnabled;
		return yield* caller === undefined ? effect : Effect.withTracerEnabled(effect, caller);
	});

/**
 * The trace ID to put on an error: the upstream `traceparent`'s when the
 * response carried one, otherwise the active span's.
 *
 * @param responseHeaders - Headers of the response, when one arrived.
 * @internal
 */
export const resolveTraceId = (
	responseHeaders?: HttpHeaders.Headers,
): Effect.Effect<string | undefined> =>
	Effect.map(currentTraceId, (spanTraceId) => {
		if (responseHeaders) {
			const remoteSpan = HttpTraceContext.fromHeaders(responseHeaders);
			if (Option.isSome(remoteSpan)) {
				return remoteSpan.value.traceId;
			}
		}
		return spanTraceId;
	});

/** A `HttpClient.TracerDisabledWhen` value: whether Effect skips its client span for a request. */
type DisabledWhen = (request: HttpClientRequest.HttpClientRequest) => boolean;

/**
 * Each `TracerDisabledWhen` override the package has provided, with the caller's
 * predicate it replaced. Held weakly: an override lives as long as its attempt.
 */
const replacedPredicates = new WeakMap<DisabledWhen, DisabledWhen>();

/**
 * The `HttpClient.TracerDisabledWhen` the package provides for an attempt under
 * `clientSpan: false`: it skips every request, so Effect makes no client span
 * for anything sent while the attempt sends, the client's own nested requests
 * included (failing closed: a client that sends through another client gets no
 * span either). Each attempt gets its own, compared by identity to tell it from
 * a predicate a client provides inside its own send step, and remembers the
 * caller's predicate it replaced (see {@link callerTracerDisabledWhen}).
 *
 * @param callerDisabledWhen - The caller's predicate the override replaces.
 * @internal
 */
export const skippingEveryRequest = (callerDisabledWhen: DisabledWhen): DisabledWhen => {
	const skip: DisabledWhen = () => true;
	replacedPredicates.set(skip, callerDisabledWhen);
	return skip;
};

/**
 * The caller's `HttpClient.TracerDisabledWhen`. Inside another call's send step
 * (a fetcher call a client makes to fetch a token, say) the ambient value is
 * that call's override, so the predicate it replaced is returned instead: the
 * nested call is its own call, and follows its own `tracing` option.
 *
 * @internal
 */
export const callerTracerDisabledWhen: Effect.Effect<DisabledWhen> = Effect.map(
	HttpClient.TracerDisabledWhen,
	(ambient) => replacedPredicates.get(ambient) ?? ambient,
);

/**
 * Writes `traceparent` and `b3` onto `request` from the current span (the
 * package's call span), the write Effect's client span would have made, for a
 * call whose client span is off. It runs in the client's send step, where the
 * references are what Effect reads, and is gated as Effect gates its own write,
 * in the same order: nothing is written when the tracer is disabled,
 * `Tracer.DisablePropagation` is set, the caller's `TracerDisabledWhen` skips
 * the request, `TracerPropagationEnabled` is `false` or the current span is a
 * no-op. Like Effect's write, it replaces any `traceparent` or `b3` already set.
 *
 * When `TracerDisabledWhen` is no longer the attempt's own override, a client
 * replaced it inside its own send step: Effect then decides (it makes its span
 * and writes the headers, or skips the request), so nothing is written here.
 *
 * @param override - The attempt's override, from {@link skippingEveryRequest}.
 * @param callerDisabledWhen - The caller's predicate the override replaced.
 * @internal
 */
export const propagateTraceContext =
	(override: DisabledWhen, callerDisabledWhen: DisabledWhen) =>
	(
		request: HttpClientRequest.HttpClientRequest,
	): Effect.Effect<HttpClientRequest.HttpClientRequest> =>
		Effect.gen(function* () {
			if ((yield* HttpClient.TracerDisabledWhen) !== override) return request;
			if (!(yield* References.TracerEnabled) || (yield* Tracer.DisablePropagation)) {
				return request;
			}
			if (callerDisabledWhen(request)) return request;
			if (!(yield* HttpClient.TracerPropagationEnabled)) return request;
			const span = yield* Effect.option(Effect.currentSpan);
			if (Option.isNone(span) || Context.get(span.value.annotations, Tracer.DisablePropagation)) {
				return request;
			}
			return HttpClientRequest.setHeaders(request, HttpTraceContext.toHeaders(span.value));
		});

/**
 * Failure recorded on the tracing span in place of the real {@link FetcherError} /
 * {@link FetcherValidationError}. Those carry the upstream response body in their
 * message and `responseData`; a span (or the exporter reading its exit) must
 * never see it, so the span gets only the status code and a fixed phrase. The
 * caller still receives the real error.
 */
class SpanFailure extends Error {
	constructor(message: string) {
		super(message);
		this.name = "FetcherSpanFailure";
	}
}

const describeSpanFailure = (error: FetcherFailure): string =>
	error instanceof FetcherValidationError
		? "response validation failed"
		: error.status !== undefined
			? `HTTP ${error.status}`
			: "request failed";

/**
 * The phrase for a failed call: the typed failure's, or a fixed one when the
 * cause holds only defects (a throwing `onError` or `retryOn`, whose exception
 * can quote the upstream body).
 */
const describeSpanCause = (cause: Cause.Cause<FetcherFailure>): string => {
	const typed = Cause.findError(cause);
	return Result.isSuccess(typed) ? describeSpanFailure(typed.success) : "request failed";
};

/** `cause` without its typed failures: only its defects and interruptions remain. */
const withoutFailures = <E>(cause: Cause.Cause<E>): Cause.Cause<never> =>
	Cause.fromReasons(
		cause.reasons.filter(
			(reason): reason is Cause.Die | Cause.Interrupt => !Cause.isFailReason(reason),
		),
	);

/**
 * The exit a handed-over call's span ends with (`withResponse`, `getStream`),
 * holding nothing from the response or the callback, as
 * {@link withSanitizedSpan} records a call: no value on success; on a failure
 * the call surfaced, the phrase for it; on an interruption, the interruption;
 * on anything else (the callback's own failure, or a defect), a fixed phrase.
 * @param closed - How the scope the call lived in closed.
 * @param surfaced - The failure the call itself surfaced, if any.
 * @internal
 */
export const sanitizedSpanExit = (
	closed: Exit.Exit<unknown, unknown>,
	surfaced: FetcherFailure | undefined,
): Exit.Exit<void, Error> => {
	if (surfaced !== undefined) return Exit.fail(new SpanFailure(describeSpanFailure(surfaced)));
	if (Exit.isSuccess(closed)) return Exit.void;
	if (Cause.hasInterruptsOnly(closed.cause)) return Exit.failCause(withoutFailures(closed.cause));
	return Exit.fail(new SpanFailure("request failed"));
};

/** Replays a captured outcome as an effect. */
const replay = <A, E>(outcome: Exit.Exit<A, E>): Effect.Effect<A, E> =>
	Exit.isSuccess(outcome) ? Effect.succeed(outcome.value) : Effect.failCause(outcome.cause);

/**
 * Runs `eff` in a span named `name` whose exit holds nothing from the response,
 * while the returned effect still succeeds or fails with the real outcome.
 *
 * The span ends with no value on success, so a decoded body never reaches a
 * tracer. Any failure other than an interruption, defects included, ends it with
 * a body-free {@link SpanFailure}. An interruption is recorded as one. The real
 * outcome is held in a closure for this run only and replayed after the span.
 *
 * @internal
 */
export const withSanitizedSpan =
	(name: string, options: Tracer.SpanOptionsNoTrace) =>
	<A, E extends FetcherFailure, R>(
		eff: Effect.Effect<A, E, R>,
	): Effect.Effect<A, E, Exclude<R, Tracer.ParentSpan>> =>
		Effect.suspend(() => {
			let outcome: Exit.Exit<A, E> | undefined;
			return eff.pipe(
				Effect.exit,
				Effect.flatMap((exit): Effect.Effect<void, SpanFailure> => {
					outcome = exit;
					if (Exit.isSuccess(exit)) return Effect.void;
					if (Cause.hasInterruptsOnly(exit.cause)) {
						return Effect.failCause(withoutFailures(exit.cause));
					}
					return Effect.fail(new SpanFailure(describeSpanCause(exit.cause)));
				}),
				Effect.withSpan(name, options),
				Effect.matchCauseEffect({
					onSuccess: (): Effect.Effect<A, E> =>
						outcome === undefined
							? Effect.die(new Error("The span ended before the call settled"))
							: replay(outcome),
					// Without an outcome the span itself failed (an interruption, or a
					// tracer defect); its cause cannot hold a response.
					onFailure: (spanCause): Effect.Effect<A, E> =>
						outcome === undefined ? Effect.failCause(withoutFailures(spanCause)) : replay(outcome),
				}),
			);
		});
