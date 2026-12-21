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
 * upstream `traceparent`'s, else the active span's) and a client span that
 * records a body-free failure while the caller still gets the real error.
 *
 * @module @resq-systems/http/tracing
 */

import { Effect, Option, type Tracer } from "effect";
import { type Headers as HttpHeaders, HttpTraceContext } from "effect/http";
import { type FetcherError, type FetcherValidationError, isFetcherError } from "./errors.js";

/**
 * The active span's trace ID, or `undefined` outside a span.
 *
 * @internal
 */
export const currentTraceId: Effect.Effect<string | undefined> = Effect.currentParentSpan.pipe(
	Effect.map((span) => span.traceId),
	Effect.orElseSucceed(() => undefined),
);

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

const describeSpanFailure = (error: FetcherError | FetcherValidationError): string =>
	isFetcherError(error)
		? error.status !== undefined
			? `HTTP ${error.status}`
			: "request failed"
		: "response validation failed";

/**
 * Runs `eff` in a span named `name`, ending the span with a body-free failure
 * ({@link SpanFailure}) while the returned effect still fails with the real error.
 *
 * @internal
 */
export const withSanitizedSpan =
	(name: string, options: Tracer.SpanOptionsNoTrace) =>
	<A, E extends FetcherError | FetcherValidationError, R>(
		eff: Effect.Effect<A, E, R>,
	): Effect.Effect<A, E, Exclude<R, Tracer.ParentSpan>> =>
		Effect.suspend(() => {
			let original: E | undefined;
			return eff.pipe(
				Effect.mapError((error) => {
					original = error;
					return new SpanFailure(describeSpanFailure(error));
				}),
				Effect.withSpan(name, options),
				Effect.catch((spanFailure) =>
					original === undefined ? Effect.die(spanFailure) : Effect.fail(original),
				),
			);
		});
