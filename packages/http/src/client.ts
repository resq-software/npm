/**
 * Copyright 2026 ResQ Systems, Inc.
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
 *
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Providing a client built with Effect's combinators as the `HttpClient` service.
 *
 * A client built with `HttpClient.withCircuitBreaker`, or with
 * `HttpClient.withRateLimiter` without `failsWith: "HttpClientError"`, carries the
 * combinator's error in its type, so it does not satisfy the `HttpClient` service.
 * {@link asHttpClient} turns any client into one that does, without a cast: what
 * the client fails with becomes an `HttpClientError` whose `TransportError` cause
 * is a {@link ClientRejection} naming what happened (`circuit-open`,
 * `rate-limited` or `client-error`). The fetcher reads that name before it scrubs
 * the transport message and keeps only the name, as `FetcherError.reason`.
 *
 * @module
 */

import { Context, Effect } from "effect";
import { HttpClient, HttpClientError, HttpClientRequest } from "effect/http";
import { FetcherError, type FetcherErrorReason } from "./errors.js";
import { transportCause } from "./redirect.js";

//#region Classification

/** What a client raised instead of sending, as `FetcherError.reason` names it. */
export type ClientRejectionReason = Extract<
	FetcherErrorReason,
	"circuit-open" | "rate-limited" | "client-error"
>;

/**
 * Marks a failure the client raised instead of sending: the `cause` of the
 * `TransportError` that {@link asHttpClient} reports it with. `reason` names what
 * happened, and `cause` holds the client's original error for code that uses the
 * `HttpClient` service directly; the fetcher reads only `reason`, and `nested`.
 *
 * @internal
 */
export class ClientRejection extends Error {
	readonly reason: ClientRejectionReason;
	/**
	 * The `FetcherError` of a fetcher call the client made itself, which the
	 * fetcher hands on unchanged, as it does without the helper. Decided once
	 * here, so the fetcher never tests the client's raw error (a revoked `Proxy`
	 * throws on `instanceof`).
	 */
	readonly nested: FetcherError | undefined;

	constructor(reason: ClientRejectionReason, description: string, original: unknown) {
		super(description, { cause: original });
		this.name = "ClientRejection";
		this.reason = reason;
		this.nested = nestedFetcherError(original);
	}
}

/** `error` when it is a `FetcherError`, else `undefined`, without throwing. */
const nestedFetcherError = (error: unknown): FetcherError | undefined => {
	try {
		return error instanceof FetcherError ? error : undefined;
	} catch {
		// `instanceof` reads the prototype, which a revoked Proxy refuses.
		return undefined;
	}
};

/**
 * Returns the {@link ClientRejection} behind an HttpClient error, if there is
 * one: only a client provided through {@link asHttpClient} reports one.
 */
export const clientRejectionOf = (error: unknown): ClientRejection | undefined => {
	const cause = transportCause(error);
	return cause instanceof ClientRejection ? cause : undefined;
};

/** What a client's failure is reported as. */
interface Classification {
	readonly reason: ClientRejectionReason;
	/**
	 * Fixed words for a combinator's error, whose own message can name a circuit
	 * or limiter key, or a store's address; `undefined` to keep the error's own
	 * message, which the fetcher scrubs of URLs like any transport message.
	 */
	readonly description: string | undefined;
}

const CIRCUIT_OPEN: Classification = {
	reason: "circuit-open",
	description: "The client's circuit breaker refused the request",
};
const BREAKER_FAILED: Classification = {
	reason: "client-error",
	description: "The client's circuit breaker failed",
};
const RATE_LIMITED: Classification = {
	reason: "rate-limited",
	description: "The client's rate limiter refused the request",
};
const LIMITER_FAILED: Classification = {
	reason: "client-error",
	description: "The client's rate limiter failed",
};
const OTHER: Classification = { reason: "client-error", description: undefined };

/** Said of a client error whose own description cannot be read. */
const UNREADABLE = "The client failed before sending the request";

/** How many prototypes {@link readable} walks before it gives up. */
const MAX_PROTOTYPE_DEPTH = 64;

/** `value[key]` for an object or function, else `undefined`. May throw (a getter, a revoked Proxy). */
const property = (value: unknown, key: string): unknown =>
	(typeof value === "object" && value !== null) || typeof value === "function"
		? Reflect.get(value, key)
		: undefined;

/**
 * Whether `instanceof` can test `value` without throwing: it walks the
 * prototype chain, which a revoked Proxy, or a Proxy whose `getPrototypeOf`
 * trap throws or never ends, refuses.
 */
const readable = (value: unknown): boolean => {
	try {
		let current: unknown = value;
		for (let depth = 0; depth <= MAX_PROTOTYPE_DEPTH; depth++) {
			if ((typeof current !== "object" || current === null) && typeof current !== "function") {
				return true;
			}
			current = Reflect.getPrototypeOf(current);
		}
		return false;
	} catch {
		return false;
	}
};

/**
 * What a combinator's error stands for, read from the `_tag`s of the error and
 * its `reason` (so a second copy of Effect is read the same): `circuit-open` for
 * a `CircuitBreakerError` whose circuit is open or half open (turning away all
 * but its probe), `rate-limited` for a `RateLimiterError` whose limit was
 * exceeded, and `client-error` for either one's store failure (or any reason it
 * may add), each described in fixed words.
 *
 * @returns `undefined` when `error` is neither, or cannot be read.
 */
const classify = (error: unknown): Classification | undefined => {
	try {
		switch (property(error, "_tag")) {
			case "CircuitBreakerError": {
				const reason = property(property(error, "reason"), "_tag");
				return reason === "CircuitOpen" || reason === "CircuitHalfOpen"
					? CIRCUIT_OPEN
					: BREAKER_FAILED;
			}
			case "RateLimiterError":
				return property(property(error, "reason"), "_tag") === "RateLimitExceeded"
					? RATE_LIMITED
					: LIMITER_FAILED;
			default:
				return undefined;
		}
	} catch {
		// A getter that throws, or a revoked Proxy: nothing to recognise.
		return undefined;
	}
};

/** The error's own message, or {@link UNREADABLE} when it cannot be read as text. */
const messageOf = (error: unknown): string => {
	try {
		const text = error instanceof Error ? error.message : String(error);
		return typeof text === "string" ? text : UNREADABLE;
	} catch {
		// A `message` getter or `toString` that throws, or a revoked Proxy.
		return UNREADABLE;
	}
};

const rejection = (
	request: HttpClientRequest.HttpClientRequest,
	error: unknown,
	{ reason, description = messageOf(error) }: Classification,
): HttpClientError.HttpClientError =>
	new HttpClientError.HttpClientError({
		reason: new HttpClientError.TransportError({
			request,
			description,
			cause: new ClientRejection(reason, description, error),
		}),
	});

/**
 * Turns what the client failed with into an `HttpClientError`. Any
 * `HttpClientError` is kept, one already reported by {@link asHttpClient} included,
 * except a `TransportError` around a combinator's error (what
 * `withRateLimiter({ failsWith: "HttpClientError" })` fails with), which is
 * reported again with the combinator's reason, and one around a cause the
 * fetcher's own checks could not test (a revoked Proxy), reported as
 * `client-error`. Anything else is reported as a {@link ClientRejection}, a nested
 * fetcher's `FetcherError` included, which the fetcher hands on unchanged.
 */
const toHttpClientError = (
	error: unknown,
	request: HttpClientRequest.HttpClientRequest,
): HttpClientError.HttpClientError => {
	try {
		if (HttpClientError.isHttpClientError(error)) {
			const { reason } = error;
			// One this helper already reported has a ClientRejection cause, which no
			// combinator reason matches, so it is kept like any other.
			if (reason._tag !== "TransportError") return error;
			const { cause } = reason;
			if (!readable(cause)) return rejection(reason.request, cause, OTHER);
			const combinator = classify(cause);
			return combinator === undefined ? error : rejection(reason.request, cause, combinator);
		}
	} catch {
		// A value that cannot be inspected is reported as the client's own error below.
	}
	return rejection(request, error, classify(error) ?? OTHER);
};

//#endregion

//#region Providing the client

/**
 * What one run of a client provided through {@link asHttpClient} has seen of its
 * request, in the latest run of its request effect (a client may run it again).
 */
interface Run {
	/** The request the client's request step was given, once that step ran. */
	original: HttpClientRequest.HttpClientRequest | undefined;
	/** The request its send step was handed, once every step before it succeeded. */
	outgoing: HttpClientRequest.HttpClientRequest | undefined;
}

/**
 * The runs whose request effect is running, by the client they belong to: a
 * client's request step finds its own run here when it runs inside that
 * client's send step, even inside another provided client's request effect.
 */
const CurrentRuns = Context.Reference<ReadonlyMap<object, Run>>(
	"@resq-systems/http/client/CurrentRuns",
	{ defaultValue: () => new Map<object, Run>() },
);

/**
 * Reported with a failure when the client failed without running its request
 * effect (a send step that fails first, such as a full bulkhead), so neither
 * request is known. The fetcher reports the call's own URL instead.
 */
const UNSEEN_REQUEST = HttpClientRequest.get("");

/**
 * Turns `client` into an `HttpClient` service value, so a client built with
 * `HttpClient.withCircuitBreaker` or `HttpClient.withRateLimiter` can be provided
 * without a cast, in a layer for example:
 * `Layer.succeed(HttpClient.HttpClient, asHttpClient(client))`.
 *
 * The client runs as it would if provided directly: its request step
 * (`mapRequest`, `mapRequestEffect`) runs inside its send step, as Effect
 * composes them, so what it wraps around its requests (`transformResponse`,
 * `retryTransient`, a timeout, a fallback) covers that step too, and the
 * package's own steps run between them as they would.
 *
 * What the client fails with reaches the fetcher's caller as a `FetcherError` of
 * kind `transport` whose `reason` names it: `circuit-open` for an open (or half
 * open) circuit, `rate-limited` for an exceeded limit, including one Effect wraps
 * in a `TransportError` under `failsWith: "HttpClientError"`, and `client-error`
 * for anything else, store failures included. A combinator's error is described
 * in fixed words, since its own message can name a key or a store's address; any
 * other error keeps its message, scrubbed of URLs as any transport message is.
 * The error itself is never kept (`cause` stays unset). Effect's own transport
 * failures stay `network`, the package's own refusals (a redirect it will not
 * follow, say) are untouched, and so are a timeout, an interruption and a defect.
 * A nested fetcher call's `FetcherError` is handed on unchanged, as without the
 * helper. These failures are retried like any transport failure unless
 * `retryOn` refuses them.
 *
 * Code that uses the `HttpClient` service directly sees an `HttpClientError`
 * whose `TransportError` has the client's original error as its cause's `cause`.
 * The client adds no span of its own.
 *
 * @param client - Any client whose requests need no further services (provide
 *   those first, with `HttpClient.transformResponse(Effect.provide(...))` say)
 *   and whose error type admits `HttpClientError`, as one built on Effect's
 *   clients does unless it catches every error: the package's own refusals pass
 *   through the client's send step.
 */
export const asHttpClient = <E = never>(
	client: HttpClient.HttpClient.With<E | HttpClientError.HttpClientError, never>,
): HttpClient.HttpClient => {
	// Identifies this client's runs in CurrentRuns.
	const owner = {};
	return HttpClient.makeWith<
		E | HttpClientError.HttpClientError,
		never,
		HttpClientError.HttpClientError,
		never
	>(
		// The request effect holds the client's request step and anything composed
		// around it, the package's own steps included; it runs inside the client's
		// send step, so the client's wrappers cover it, and what passes through as
		// an HttpClientError (the package's refusals) is kept.
		(request) =>
			Effect.suspend(() => {
				const run: Run = { original: undefined, outgoing: undefined };
				const observed = Effect.updateService(
					Effect.andThen(
						Effect.sync(() => {
							run.original = undefined;
							run.outgoing = undefined;
						}),
						Effect.tap(request, (outgoing) =>
							Effect.sync(() => {
								run.outgoing = outgoing;
							}),
						),
					),
					CurrentRuns,
					(runs) => new Map(runs).set(owner, run),
				);
				return Effect.mapError(client.postprocess(observed), (error) =>
					toHttpClientError(error, run.outgoing ?? run.original ?? UNSEEN_REQUEST),
				);
			}),
		(request) =>
			Effect.gen(function* () {
				const run = (yield* CurrentRuns).get(owner);
				if (run === undefined) {
					// Run outside this client's send step: a combinator applied on top
					// (`HttpClient.transform`, `withCircuitBreaker`) runs the request
					// effect before the send step, so its failure is reported here.
					return yield* Effect.mapError(client.preprocess(request), (error) =>
						toHttpClientError(error, request),
					);
				}
				run.original = request;
				return yield* client.preprocess(request);
			}),
	);
};

/**
 * Provides `client` as the `HttpClient` service to `self`, through
 * {@link asHttpClient}:
 * `get("/api/users/1").pipe(provideHttpClient(client))`.
 *
 * @param client - Any client whose requests need no further services, and whose
 *   error type admits `HttpClientError`, as for {@link asHttpClient}.
 */
export const provideHttpClient =
	<E = never>(client: HttpClient.HttpClient.With<E | HttpClientError.HttpClientError, never>) =>
	<A, E2, R>(
		self: Effect.Effect<A, E2, R>,
	): Effect.Effect<A, E2, Exclude<R, HttpClient.HttpClient>> =>
		Effect.provideService(self, HttpClient.HttpClient, asHttpClient(client));

//#endregion
