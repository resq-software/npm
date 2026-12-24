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

// `asHttpClient` and `provideHttpClient`: a client whose error type carries a
// combinator's error (a circuit breaker, a rate limiter) is provided as the
// HttpClient service without a cast, and what it refuses reaches the caller as a
// recognisable `reason` (`circuit-open`, `rate-limited` or `client-error`): the
// error itself is never kept, and a combinator's is described in fixed words.
// The client runs as it would if provided directly.

import {
	Cause,
	Context,
	Deferred,
	Duration,
	Effect,
	Exit,
	Fiber,
	Layer,
	Option,
	Tracer,
} from "effect";
import { HttpClient, HttpClientError, HttpClientRequest, HttpClientResponse } from "effect/http";
import { CircuitBreaker, RateLimiter } from "effect/persistence";
import { TestClock } from "effect/testing";
import { describe, expect, it } from "vitest";
import {
	asHttpClient,
	FetcherError,
	type FetcherErrorReason,
	type FetcherOptions,
	get,
	provideHttpClient,
} from "../src/index.js";

//#region Helpers

const BASE = "https://api.test";
const SECRET = "s3cr3t-key-7f3c";
const URL_WITH_SECRET = `${BASE}/orders?api_key=${SECRET}&page=2`;
const fast = { retries: 0 } as const satisfies FetcherOptions;

type Handler = (
	request: HttpClientRequest.HttpClientRequest,
) => Effect.Effect<HttpClientResponse.HttpClientResponse>;

const respond = (
	request: HttpClientRequest.HttpClientRequest,
	body: BodyInit | null,
	init: ResponseInit = {},
): Effect.Effect<HttpClientResponse.HttpClientResponse> =>
	Effect.succeed(HttpClientResponse.fromWeb(request, new Response(body, init)));

const okJson = (request: HttpClientRequest.HttpClientRequest) =>
	respond(request, JSON.stringify({ ok: true }), {
		status: 200,
		headers: { "content-type": "application/json" },
	});

/**
 * A client built with `HttpClient.make`, so Effect's own span and header write
 * run as they do for any real client. It records each request the transport
 * receives.
 */
const recordingClient = (handler: Handler = okJson) => {
	const requests: HttpClientRequest.HttpClientRequest[] = [];
	const client = HttpClient.make((request) => {
		requests.push(request);
		return handler(request);
	});
	return { requests, client };
};

/**
 * A client whose send step fails with `error(request)` before the transport sees
 * the request, as a combinator that refuses does. Its type carries `E`, like a
 * client built with `withCircuitBreaker`.
 */
const refusingClient = <E>(error: (request: HttpClientRequest.HttpClientRequest) => E) => {
	const transport = recordingClient();
	let calls = 0;
	const client = HttpClient.transform(transport.client, (_send, request) => {
		calls++;
		return Effect.fail(error(request));
	});
	return { requests: transport.requests, client, calls: () => calls };
};

const circuitOpen = () =>
	new CircuitBreaker.CircuitBreakerError({
		reason: new CircuitBreaker.CircuitOpen({
			key: URL_WITH_SECRET,
			retryAfter: Duration.seconds(30),
		}),
	});

const circuitHalfOpen = () =>
	new CircuitBreaker.CircuitBreakerError({
		reason: new CircuitBreaker.CircuitHalfOpen({ key: URL_WITH_SECRET }),
	});

const breakerStoreFailure = () =>
	new CircuitBreaker.CircuitBreakerError({
		reason: new CircuitBreaker.CircuitBreakerStoreError({
			message: `store for ${URL_WITH_SECRET} is down`,
		}),
	});

const rateLimitExceeded = () =>
	new RateLimiter.RateLimiterError({
		reason: new RateLimiter.RateLimitExceeded({
			key: URL_WITH_SECRET,
			retryAfter: Duration.seconds(1),
			limit: 1,
			remaining: 0,
		}),
	});

const limiterStoreFailure = () =>
	new RateLimiter.RateLimiterError({
		reason: new RateLimiter.RateLimitStoreError({
			message: `store for ${URL_WITH_SECRET} is down`,
		}),
	});

class TokenError extends Error {
	constructor() {
		super(`token refresh for ${URL_WITH_SECRET} failed`);
		this.name = "TokenError";
	}
}

/** What `withRateLimiter({ failsWith: "HttpClientError" })` fails with. */
const inTransportError = (request: HttpClientRequest.HttpClientRequest, cause: unknown) =>
	new HttpClientError.HttpClientError({
		reason: new HttpClientError.TransportError({ request, cause }),
	});

const run = <A, E>(
	effect: Effect.Effect<A, E>,
	// `Tracer.Tracer` is a reference, so a layer providing it provides `never`.
	tracer?: Layer.Layer<never>,
): Promise<Exit.Exit<A, E>> =>
	Effect.runPromiseExit(tracer === undefined ? effect : Effect.provide(effect, tracer));

/** Runs `effect` on a `TestClock`, advanced by `by` once the effect has started. */
const runOnTestClock = <A, E>(
	effect: Effect.Effect<A, E>,
	by: Duration.Input,
): Promise<Exit.Exit<A, E>> =>
	Effect.runPromise(
		Effect.gen(function* () {
			const fiber = yield* Effect.forkChild(Effect.exit(effect));
			yield* TestClock.adjust(by);
			return yield* Fiber.join(fiber);
		}).pipe(Effect.provide(TestClock.layer())),
	);

const failureOf = <A, E>(exit: Exit.Exit<A, E>): FetcherError => {
	if (Exit.isSuccess(exit)) throw new Error("expected a failure");
	const error = Cause.findErrorOption(exit.cause);
	if (Option.isNone(error) || !(error.value instanceof FetcherError)) {
		throw new Error(`expected a FetcherError, got ${Cause.pretty(exit.cause)}`);
	}
	return error.value;
};

const isDefect = <A, E>(exit: Exit.Exit<A, E>): boolean =>
	Exit.isFailure(exit) && Cause.hasDies(exit.cause);

/** Whether `value`, searched through objects, arrays, maps and errors, holds `needle`. */
const holds = (value: unknown, needle: string, seen = new Set<unknown>()): boolean => {
	if (typeof value === "string") return value.includes(needle);
	if (typeof value !== "object" || value === null || seen.has(value)) return false;
	seen.add(value);
	if (value instanceof URL) return value.href.includes(needle);
	if (value instanceof Map) {
		return [...value.entries()].some(
			([key, entry]) => holds(key, needle, seen) || holds(entry, needle, seen),
		);
	}
	if (value instanceof Error && holds(value.message, needle, seen)) return true;
	return Reflect.ownKeys(value).some((key) => {
		try {
			return holds((value as Record<PropertyKey, unknown>)[key], needle, seen);
		} catch {
			return false;
		}
	});
};

/** A tracer that makes native spans (real hex ids) and keeps every one it made. */
const recordingTracer = () => {
	const spans: Tracer.Span[] = [];
	const tracer = Tracer.make({
		span(options) {
			const span = Tracer.nativeTracer.span(options);
			spans.push(span);
			return span;
		},
	});
	return { spans, layer: Layer.succeed(Tracer.Tracer, tracer) };
};

const isChildOf = (span: Tracer.Span, parent: Tracer.Span): boolean =>
	Option.isSome(span.parent) && span.parent.value.spanId === parent.spanId;

/** The package's call span: the client span with no client span above it. */
const packageSpanOf = (spans: ReadonlyArray<Tracer.Span>): Tracer.Span => {
	const span = spans.find(
		(candidate) =>
			candidate.kind === "client" &&
			!spans.some((other) => other.kind === "client" && isChildOf(candidate, other)),
	);
	if (span === undefined) throw new Error("no package span recorded");
	return span;
};

/** Effect's own client spans: client spans under the package's span. */
const effectClientSpansOf = (spans: ReadonlyArray<Tracer.Span>): ReadonlyArray<Tracer.Span> => {
	const pkg = packageSpanOf(spans);
	return spans.filter((span) => span.kind === "client" && isChildOf(span, pkg));
};

/** The `traceparent` Effect's own write would produce for `span`. */
const traceparentFor = (span: Tracer.Span): string =>
	`00-${span.traceId.padStart(32, "0")}-${span.spanId}-${span.sampled ? "01" : "00"}`;

/** Keeps only network and body-read failures among transport failures. */
const onlyNetworkFailures: FetcherOptions["retryOn"] = ({ error, retryableByDefault }) =>
	retryableByDefault &&
	(error.kind !== "transport" || error.reason === "network" || error.reason === "body-read");

//#endregion

//#region Classification

describe("provideHttpClient: what the client refuses", () => {
	const cases: ReadonlyArray<readonly [string, () => unknown, FetcherErrorReason]> = [
		["an open circuit", circuitOpen, "circuit-open"],
		["a half-open circuit turning away all but its probe", circuitHalfOpen, "circuit-open"],
		["a circuit breaker store failure", breakerStoreFailure, "client-error"],
		["an exceeded rate limit", rateLimitExceeded, "rate-limited"],
		["a rate limiter store failure", limiterStoreFailure, "client-error"],
		["any other error", () => new TokenError(), "client-error"],
	];

	it.each(cases)(
		"reports %s as a rejected failure with reason %s",
		async (_name, error, reason) => {
			const refusing = refusingClient(error);

			const failure = failureOf(
				await run(get(URL_WITH_SECRET, fast).pipe(provideHttpClient(refusing.client))),
			);

			expect(failure.kind).toBe("rejected");
			expect(failure.reason).toBe(reason);
			expect(failure.status).toBeUndefined();
			expect(failure.cause).toBeUndefined();
			expect(failure.toSafeJSON()).toMatchObject({ kind: "rejected", reason });
			expect(holds(failure, SECRET)).toBe(false);
			expect(refusing.requests).toEqual([]);
		},
	);

	// A TransportError around anything else is how Effect reports a real network
	// failure (fetch's TypeError, say), so it stays `network`.
	const wrappedCases = cases.map(
		([name, error, reason]) =>
			[name, error, name === "any other error" ? "network" : reason] as const,
	);

	it.each(wrappedCases)(
		"reports %s the client wraps in a TransportError, as withRateLimiter's failsWith does, with reason %s",
		async (_name, error, reason) => {
			const refusing = refusingClient((request) => inTransportError(request, error()));

			const failure = failureOf(
				await run(get(URL_WITH_SECRET, fast).pipe(provideHttpClient(refusing.client))),
			);

			expect(failure).toMatchObject({
				kind: reason === "network" ? "transport" : "rejected",
				reason,
				status: undefined,
			});
			expect(failure.cause).toBeUndefined();
			expect(holds(failure, SECRET)).toBe(false);
		},
	);

	it("hands on a nested fetcher call's FetcherError as a body-free copy, and final, as without the helper", async () => {
		const transport = recordingClient();
		let nested: unknown;
		const client = HttpClient.transform(transport.client, (send) =>
			Effect.flatMap(
				get("https://blocked.test/token", { ...fast, blockedHosts: ["blocked.test"] }).pipe(
					Effect.tapError((error) => Effect.sync(() => (nested = error))),
					Effect.provideService(HttpClient.HttpClient, transport.client),
				),
				() => send,
			),
		);

		const failure = failureOf(
			await run(
				get(`${BASE}/orders`, { retries: 2, retryDelay: 0 }).pipe(provideHttpClient(client)),
			),
		);

		// A copy, so the nested call's own error is never touched.
		expect(failure).not.toBe(nested);
		expect(failure).toMatchObject({
			kind: "rejected",
			reason: "host-blocked",
			message: (nested as FetcherError).message,
			url: (nested as FetcherError).url,
		});
		expect(transport.requests).toEqual([]);
	});

	it("keeps an informative message for another error, with the URL redacted", async () => {
		const failure = failureOf(
			await run(
				get(URL_WITH_SECRET, fast).pipe(
					provideHttpClient(refusingClient(() => new TokenError()).client),
				),
			),
		);

		expect(failure.message).toContain("token refresh for");
		expect(failure.message).not.toContain(SECRET);
	});

	it("names the refusal in the message of an open circuit and an exceeded limit", async () => {
		const circuit = failureOf(
			await run(
				get(URL_WITH_SECRET, fast).pipe(provideHttpClient(refusingClient(circuitOpen).client)),
			),
		);
		const limit = failureOf(
			await run(
				get(URL_WITH_SECRET, fast).pipe(
					provideHttpClient(refusingClient(rateLimitExceeded).client),
				),
			),
		);

		expect(circuit.message).toContain("circuit breaker");
		expect(limit.message).toContain("rate limiter");
	});

	it("reports a failure in the client's request step (mapRequestEffect) as client-error, without sending", async () => {
		const transport = recordingClient();
		const client = HttpClient.mapRequestEffect(transport.client, () =>
			Effect.fail(new TokenError()),
		);

		const failure = failureOf(
			await run(get(URL_WITH_SECRET, fast).pipe(provideHttpClient(client))),
		);

		expect(failure).toMatchObject({ kind: "rejected", reason: "client-error" });
		expect(failure.message).not.toContain(SECRET);
		expect(transport.requests).toEqual([]);
	});

	it("classifies the same through a client converted twice", async () => {
		const twice = (error: () => unknown) =>
			get(URL_WITH_SECRET, fast).pipe(
				provideHttpClient(asHttpClient(asHttpClient(refusingClient(error).client))),
			);

		expect(failureOf(await run(twice(circuitOpen))).reason).toBe("circuit-open");
		expect(failureOf(await run(twice(rateLimitExceeded))).reason).toBe("rate-limited");
		expect(failureOf(await run(twice(() => new TokenError()))).reason).toBe("client-error");
	});

	it("keeps the same reasons for a client provided with a cast instead", async () => {
		const cast = refusingClient(circuitOpen).client as unknown as HttpClient.HttpClient;
		const wrapped = refusingClient((request) => inTransportError(request, rateLimitExceeded()));

		const direct = failureOf(
			await run(Effect.provideService(get(URL_WITH_SECRET, fast), HttpClient.HttpClient, cast)),
		);
		const transport = failureOf(
			await run(
				Effect.provideService(get(URL_WITH_SECRET, fast), HttpClient.HttpClient, wrapped.client),
			),
		);

		expect(direct).toMatchObject({ kind: "rejected", reason: "client-error" });
		expect(transport).toMatchObject({ kind: "transport", reason: "network" });
	});
});

describe("provideHttpClient: errors it cannot read", () => {
	const hostile: ReadonlyArray<readonly [string, () => unknown]> = [
		[
			"a revoked proxy",
			() => {
				const { proxy, revoke } = Proxy.revocable({}, {});
				revoke();
				return proxy;
			},
		],
		[
			"an object whose _tag getter throws",
			() => ({
				get _tag(): string {
					throw new Error(SECRET);
				},
			}),
		],
		[
			"a look-alike whose reason getter throws",
			() => ({
				_tag: "CircuitBreakerError",
				get reason(): unknown {
					throw new Error(SECRET);
				},
			}),
		],
		["a look-alike whose reason has no tag", () => ({ _tag: "RateLimiterError", reason: null })],
		[
			"an object whose toString throws",
			() => ({
				toString(): string {
					throw new Error(SECRET);
				},
			}),
		],
		[
			"an Error whose message is not a string",
			() => Object.defineProperty(new Error("x"), "message", { value: 42 }),
		],
		[
			"an Error whose message is an object that cannot be turned into text",
			() =>
				Object.defineProperty(new Error("x"), "message", {
					value: {
						toString(): string {
							throw new Error(SECRET);
						},
					},
				}),
		],
		["null", () => null],
		["a string holding the URL", () => `failed: ${URL_WITH_SECRET}`],
	];

	it.each(hostile)("reports %s as client-error without throwing", async (_name, error) => {
		const exit = await run(
			get(URL_WITH_SECRET, fast).pipe(provideHttpClient(refusingClient(error).client)),
		);

		expect(isDefect(exit)).toBe(false);
		const failure = failureOf(exit);
		expect(failure).toMatchObject({ kind: "rejected", reason: "client-error" });
		expect(holds(failure, SECRET)).toBe(false);
	});
});

//#endregion

//#region Real combinators

describe("provideHttpClient: Effect's own combinators", () => {
	it("reports an open circuit from HttpClient.withCircuitBreaker, without sending", async () => {
		const transport = recordingClient((request) => respond(request, "down", { status: 503 }));
		const program = Effect.gen(function* () {
			const breaker = yield* CircuitBreaker.make({
				tripPolicy: CircuitBreaker.consecutive(1),
				openDuration: "1 minute",
			});
			const client = transport.client.pipe(HttpClient.withCircuitBreaker({ breaker }));
			const first = yield* Effect.exit(get(URL_WITH_SECRET, fast).pipe(provideHttpClient(client)));
			const second = yield* Effect.exit(get(URL_WITH_SECRET, fast).pipe(provideHttpClient(client)));
			return { first, second };
		}).pipe(Effect.scoped, Effect.provide(CircuitBreaker.layerStoreMemory()));

		const { first, second } = await Effect.runPromise(program);

		expect(failureOf(first)).toMatchObject({ kind: "status", status: 503 });
		expect(failureOf(second)).toMatchObject({ kind: "rejected", reason: "circuit-open" });
		expect(holds(failureOf(second), SECRET)).toBe(false);
		expect(transport.requests).toHaveLength(1);
	});

	it("reports an exceeded limit from a fail-fast RateLimiter, without sending", async () => {
		const transport = recordingClient();
		const program = Effect.gen(function* () {
			const limiter = yield* RateLimiter.make;
			const client = HttpClient.transform(transport.client, (send) =>
				Effect.andThen(
					limiter.consume({ onExceeded: "fail", key: "orders", limit: 1, window: "1 minute" }),
					send,
				),
			);
			const first = yield* Effect.exit(get(URL_WITH_SECRET, fast).pipe(provideHttpClient(client)));
			const second = yield* Effect.exit(get(URL_WITH_SECRET, fast).pipe(provideHttpClient(client)));
			return { first, second };
		}).pipe(Effect.provide(RateLimiter.layerStoreMemory));

		const { first, second } = await Effect.runPromise(program);

		expect(Exit.isSuccess(first)).toBe(true);
		expect(failureOf(second)).toMatchObject({ kind: "rejected", reason: "rate-limited" });
		expect(transport.requests).toHaveLength(1);
	});

	it.each(["RateLimiterError", "HttpClientError"] as const)(
		"reports a withRateLimiter store failure (failsWith %s) as client-error, not network",
		async (failsWith) => {
			const transport = recordingClient();
			const failingStore = Layer.succeed(RateLimiter.RateLimiterStore, {
				fixedWindow: () => Effect.fail(limiterStoreFailure()),
				tokenBucket: () => Effect.fail(limiterStoreFailure()),
				adaptiveConsume: () => Effect.fail(limiterStoreFailure()),
				adaptiveFeedback: () => Effect.fail(limiterStoreFailure()),
			});
			const program = Effect.gen(function* () {
				const limiter = yield* RateLimiter.make;
				const client = transport.client.pipe(
					HttpClient.withRateLimiter({
						limiter,
						key: "orders",
						limit: 10,
						window: "1 minute",
						times: 0,
						failsWith,
					}),
				);
				return yield* Effect.exit(get(URL_WITH_SECRET, fast).pipe(provideHttpClient(client)));
			}).pipe(Effect.provide(failingStore));

			const failure = failureOf(await Effect.runPromise(program));

			expect(failure).toMatchObject({ kind: "rejected", reason: "client-error" });
			expect(holds(failure, SECRET)).toBe(false);
			expect(transport.requests).toEqual([]);
		},
	);
});

//#endregion

//#region What passes through unchanged

describe("provideHttpClient: what it leaves alone", () => {
	it("returns the response of a request the client sends", async () => {
		const transport = recordingClient();

		const exit = await run(
			get<{ ok: boolean }>(`${BASE}/orders`, fast).pipe(provideHttpClient(transport.client)),
		);

		expect(exit).toEqual(Exit.succeed({ ok: true }));
		expect(transport.requests).toHaveLength(1);
	});

	it("reports a TransportError around a cause it cannot read as network", async () => {
		const unreadable = {
			get _tag(): string {
				throw new Error(SECRET);
			},
		};
		const refusing = refusingClient((request) => inTransportError(request, unreadable));

		const exit = await run(get(URL_WITH_SECRET, fast).pipe(provideHttpClient(refusing.client)));

		expect(isDefect(exit)).toBe(false);
		expect(failureOf(exit)).toMatchObject({ kind: "transport", reason: "network" });
	});

	it("reports Effect's own transport failure as network", async () => {
		const refusing = refusingClient((request) =>
			inTransportError(request, new Error(`connect ECONNREFUSED ${URL_WITH_SECRET}`)),
		);

		const failure = failureOf(
			await run(get(URL_WITH_SECRET, fast).pipe(provideHttpClient(refusing.client))),
		);

		expect(failure).toMatchObject({ kind: "transport", reason: "network" });
		expect(failure.message).not.toContain(SECRET);
	});

	it("reports another HttpClientError reason as client-error, as without the helper", async () => {
		const client = recordingClient((request) =>
			respond(request, "boom", { status: 500 }),
		).client.pipe(HttpClient.filterStatusOk);

		const viaHelper = failureOf(
			await run(get(URL_WITH_SECRET, fast).pipe(provideHttpClient(client))),
		);
		const direct = failureOf(
			await run(Effect.provideService(get(URL_WITH_SECRET, fast), HttpClient.HttpClient, client)),
		);

		expect(viaHelper).toMatchObject({ kind: "rejected", reason: "client-error" });
		expect(direct).toMatchObject({ kind: "rejected", reason: "client-error" });
	});

	it("leaves a redirect the package refuses to the package", async () => {
		const transport = recordingClient((request) =>
			request.url === `${BASE}/orders`
				? respond(request, null, { status: 302, headers: { location: "https://evil.test/x" } })
				: okJson(request),
		);

		const failure = failureOf(
			await run(
				get(`${BASE}/orders`, { ...fast, blockedHosts: ["evil.test"] }).pipe(
					provideHttpClient(transport.client),
				),
			),
		);

		expect(failure).toMatchObject({ kind: "rejected", reason: "redirect-refused" });
		expect(transport.requests).toHaveLength(1);
	});

	it("leaves a 3xx that is not a redirect a status failure", async () => {
		const transport = recordingClient((request) => respond(request, null, { status: 304 }));

		const failure = failureOf(
			await run(
				get(`${BASE}/orders`, { ...fast, blockedHosts: ["evil.test"] }).pipe(
					provideHttpClient(transport.client),
				),
			),
		);

		expect(failure).toMatchObject({ kind: "status", status: 304 });
	});

	it("leaves a timeout to the package", async () => {
		const stalled = HttpClient.transform(recordingClient().client, () => Effect.never);

		const exit = await runOnTestClock(
			get(`${BASE}/orders`, { ...fast, timeout: 30_000 }).pipe(provideHttpClient(stalled)),
			Duration.minutes(1),
		);

		expect(failureOf(exit).kind).toBe("timeout");
	});

	it("leaves an abort to the package", async () => {
		const controller = new AbortController();
		const program = Effect.gen(function* () {
			const reached = yield* Deferred.make<void>();
			const stalled = HttpClient.transform(recordingClient().client, () =>
				Effect.andThen(Deferred.succeed(reached, undefined), Effect.never),
			);
			const fiber = yield* Effect.forkChild(
				Effect.exit(
					get(`${BASE}/orders`, { ...fast, signal: controller.signal }).pipe(
						provideHttpClient(stalled),
					),
				),
			);
			yield* Deferred.await(reached);
			controller.abort();
			return yield* Fiber.join(fiber);
		});

		const exit = await Effect.runPromise(program);

		expect(failureOf(exit).kind).toBe("aborted");
	});

	it("lets a defect through as it would without the helper", async () => {
		const dying = HttpClient.transform(recordingClient().client, () =>
			Effect.die(new Error("boom")),
		);

		const viaHelper = await run(get(`${BASE}/orders`, fast).pipe(provideHttpClient(dying)));
		const direct = await run(
			Effect.provideService(get(`${BASE}/orders`, fast), HttpClient.HttpClient, dying),
		);

		expect(isDefect(viaHelper)).toBe(isDefect(direct));
		expect(Exit.isFailure(viaHelper)).toBe(true);
	});

	it("is final by default, where a network failure the client wraps is retried", async () => {
		const byDefault = refusingClient(circuitOpen);
		const refused = refusingClient(circuitOpen);
		const network = refusingClient((request) => inTransportError(request, new Error("reset")));

		await run(
			get(`${BASE}/orders`, { retries: 2, retryDelay: 0 }).pipe(
				provideHttpClient(byDefault.client),
			),
		);
		await run(
			get(`${BASE}/orders`, { retries: 2, retryDelay: 0, retryOn: () => true }).pipe(
				provideHttpClient(refused.client),
			),
		);
		await run(
			get(`${BASE}/orders`, { retries: 2, retryDelay: 0, retryOn: onlyNetworkFailures }).pipe(
				provideHttpClient(network.client),
			),
		);

		// A refusal is final: not even a retryOn that accepts everything is asked.
		expect(byDefault.calls()).toBe(1);
		expect(refused.calls()).toBe(1);
		expect(network.calls()).toBe(3);
	});
});

//#endregion

//#region Scope, layers and direct use

describe("provideHttpClient and asHttpClient: where the client applies", () => {
	it("provides the client only to the effect it wraps", async () => {
		const outer = recordingClient();
		const inner = recordingClient();
		const program = Effect.gen(function* () {
			yield* get(`${BASE}/inner`, fast).pipe(provideHttpClient(inner.client));
			yield* get(`${BASE}/outer`, fast);
		});

		await run(Effect.provideService(program, HttpClient.HttpClient, outer.client));

		expect(inner.requests.map((request) => request.url)).toEqual([`${BASE}/inner`]);
		expect(outer.requests.map((request) => request.url)).toEqual([`${BASE}/outer`]);
	});

	it("serves as a layer's HttpClient", async () => {
		const refusing = refusingClient(circuitOpen);
		const layer = Layer.succeed(HttpClient.HttpClient, asHttpClient(refusing.client));

		const failure = failureOf(await run(Effect.provide(get(URL_WITH_SECRET, fast), layer)));

		expect(failure.reason).toBe("circuit-open");
	});

	it("hands code using the service directly another HttpClientError reason unchanged", async () => {
		const client = recordingClient((request) =>
			respond(request, "boom", { status: 500 }),
		).client.pipe(HttpClient.filterStatusOk);
		const direct = Effect.flatMap(HttpClient.HttpClient, (service) =>
			service.get(`${BASE}/orders`),
		);

		const exit = await run(direct.pipe(provideHttpClient(client)));

		if (Exit.isSuccess(exit)) throw new Error("expected a failure");
		const error = Cause.findErrorOption(exit.cause);
		if (Option.isNone(error)) throw new Error("expected an error");
		expect(error.value.reason._tag).toBe("StatusCodeError");
	});

	it("hands code using the service directly an HttpClientError for a failure in the client's request step too", async () => {
		const original = new TokenError();
		const client = HttpClient.mapRequestEffect(recordingClient().client, () =>
			Effect.fail(original),
		);
		const direct = Effect.flatMap(HttpClient.HttpClient, (service) =>
			service.get(`${BASE}/orders`),
		);

		const exit = await run(direct.pipe(provideHttpClient(client)));

		if (Exit.isSuccess(exit)) throw new Error("expected a failure");
		const error = Cause.findErrorOption(exit.cause);
		if (Option.isNone(error)) throw new Error("expected an error");
		expect(HttpClientError.isHttpClientError(error.value)).toBe(true);
		const cause =
			error.value.reason._tag === "TransportError" ? error.value.reason.cause : undefined;
		expect(cause instanceof Error ? cause.cause : undefined).toBe(original);
		expect(error.value.reason._tag === "TransportError" ? error.value.reason.request.url : "").toBe(
			`${BASE}/orders`,
		);
	});

	it("hands code using the service directly an HttpClientError, with the original error kept as its cause's cause", async () => {
		const original = circuitOpen();
		const refusing = refusingClient(() => original);
		const direct = Effect.flatMap(HttpClient.HttpClient, (client) => client.get(`${BASE}/orders`));

		const exit = await run(direct.pipe(provideHttpClient(refusing.client)));

		if (Exit.isSuccess(exit)) throw new Error("expected a failure");
		const error = Cause.findErrorOption(exit.cause);
		if (Option.isNone(error)) throw new Error("expected an error");
		expect(HttpClientError.isHttpClientError(error.value)).toBe(true);
		expect(error.value.reason._tag).toBe("TransportError");
		const cause =
			error.value.reason._tag === "TransportError" ? error.value.reason.cause : undefined;
		expect(cause instanceof Error ? cause.cause : undefined).toBe(original);
	});
});

//#endregion

//#region Tracing

describe("provideHttpClient: the client runs as it would directly", () => {
	// What the client wraps around its requests covers its request step, as
	// Effect composes them: the request step runs inside the send step.
	const Token = Context.Reference<string>("test/combinator-client/Token", {
		defaultValue: () => "none",
	});
	const withTokenHeader = (client: HttpClient.HttpClient) =>
		HttpClient.mapRequestEffect(client, (request) =>
			Effect.gen(function* () {
				return HttpClientRequest.setHeader(request, "x-token", yield* Token);
			}),
		);

	it("provides its request step with what it provides around its requests", async () => {
		const transport = recordingClient();
		const client = withTokenHeader(transport.client).pipe(
			HttpClient.transformResponse(Effect.provideService(Token, "t-1")),
		);

		const exit = await run(get(`${BASE}/orders`, fast).pipe(provideHttpClient(client)));

		expect(Exit.isSuccess(exit)).toBe(true);
		expect(transport.requests.map((request) => request.headers["x-token"])).toEqual(["t-1"]);
	});

	it("retries its request step with the retry it wraps around its requests", async () => {
		const transport = recordingClient();
		let steps = 0;
		const client = HttpClient.mapRequestEffect(transport.client, (request) =>
			steps++ === 0 ? Effect.fail(new TokenError()) : Effect.succeed(request),
		).pipe(HttpClient.transformResponse(Effect.retry({ times: 1 })));

		const exit = await run(get(`${BASE}/orders`, fast).pipe(provideHttpClient(client)));

		expect(Exit.isSuccess(exit)).toBe(true);
		expect(steps).toBe(2);
		expect(transport.requests).toHaveLength(1);
	});

	it("falls back from a failed request step with the fallback it wraps around its requests", async () => {
		const transport = recordingClient();
		const client = HttpClient.mapRequestEffect(transport.client, () =>
			Effect.fail(new TokenError()),
		).pipe(
			HttpClient.transformResponse(
				Effect.catch((error) =>
					error instanceof TokenError
						? Effect.succeed(
								HttpClientResponse.fromWeb(
									HttpClientRequest.get(`${BASE}/cached`),
									Response.json({ id: 2 }),
								),
							)
						: Effect.fail(error),
				),
			),
		);

		const exit = await run(get(`${BASE}/orders`, fast).pipe(provideHttpClient(client)));

		expect(exit).toStrictEqual(Exit.succeed({ id: 2 }));
		expect(transport.requests).toEqual([]);
	});

	it("times out a slow request step with the timeout it wraps around its requests", async () => {
		const transport = recordingClient();
		const client = HttpClient.mapRequestEffect(transport.client, (request) =>
			Effect.as(Effect.sleep("2 seconds"), request),
		).pipe(HttpClient.transformResponse(Effect.timeout("20 millis")));

		const failure = failureOf(
			await runOnTestClock(
				get(`${BASE}/orders`, fast).pipe(provideHttpClient(client)),
				Duration.seconds(1),
			),
		);

		expect(failure).toMatchObject({ kind: "rejected", reason: "client-error" });
		expect(transport.requests).toEqual([]);
	});

	it("hands on a FetcherError its request step raised from a nested fetcher call, as a body-free copy and final", async () => {
		const transport = recordingClient();
		let nested: unknown;
		let steps = 0;
		const client = HttpClient.mapRequestEffect(transport.client, (request) => {
			steps++;
			return get("https://blocked.test/token", { ...fast, blockedHosts: ["blocked.test"] }).pipe(
				Effect.tapError((error) =>
					Effect.sync(() => {
						nested = error;
					}),
				),
				Effect.provideService(HttpClient.HttpClient, transport.client),
				Effect.as(request),
			);
		});

		const failure = failureOf(
			await run(
				get(`${BASE}/orders`, { retries: 2, retryDelay: 0 }).pipe(provideHttpClient(client)),
			),
		);

		// A copy, so the nested call's own error is never touched.
		expect(failure).not.toBe(nested);
		expect(failure).toMatchObject({
			kind: "rejected",
			reason: "host-blocked",
			message: (nested as FetcherError).message,
			url: (nested as FetcherError).url,
		});
		expect(steps).toBe(1);
		expect(transport.requests).toEqual([]);
	});

	it("reports what the client refuses on a redirect hop", async () => {
		const transport = recordingClient((request) =>
			request.url.endsWith("/orders")
				? respond(request, null, { status: 302, headers: { location: `${BASE}/moved` } })
				: okJson(request),
		);
		const client = HttpClient.transform(
			transport.client,
			(
				send,
				request,
			): Effect.Effect<
				HttpClientResponse.HttpClientResponse,
				HttpClientError.HttpClientError | CircuitBreaker.CircuitBreakerError
			> => (request.url.endsWith("/moved") ? Effect.fail(circuitOpen()) : send),
		);

		const failure = failureOf(
			await run(
				get(`${BASE}/orders`, { ...fast, blockedHosts: ["evil.test"] }).pipe(
					provideHttpClient(client),
				),
			),
		);

		expect(failure).toMatchObject({ kind: "rejected", reason: "circuit-open" });
		expect(transport.requests.map((request) => request.url)).toEqual([`${BASE}/orders`]);
	});

	it("reports a send step's failure with the request the request step made", async () => {
		const refusing = refusingClient(() => new TokenError());
		const client = HttpClient.mapRequest(refusing.client, HttpClientRequest.prependUrl(BASE));
		const direct = Effect.flatMap(HttpClient.HttpClient, (service) => service.get("/orders"));

		const exit = await run(direct.pipe(provideHttpClient(client)));

		if (Exit.isSuccess(exit)) throw new Error("expected a failure");
		const error = Cause.findErrorOption(exit.cause);
		if (Option.isNone(error)) throw new Error("expected an error");
		expect(error.value.reason._tag === "TransportError" ? error.value.reason.request.url : "").toBe(
			`${BASE}/orders`,
		);
	});

	it("reports the request step's failure with the latest run's request when the client runs it again", async () => {
		let sends = 0;
		let steps = 0;
		const sending = HttpClient.transform(recordingClient().client, (send) =>
			sends++ === 0 ? Effect.fail(new TokenError()) : send,
		);
		const client = HttpClient.mapRequestEffect(sending, (request) =>
			steps++ === 0
				? Effect.succeed(HttpClientRequest.appendUrl(request, "/first"))
				: Effect.fail(new TokenError()),
		).pipe(HttpClient.transformResponse(Effect.retry({ times: 1 })));
		const direct = Effect.flatMap(HttpClient.HttpClient, (service) =>
			service.get(`${BASE}/orders`),
		);

		const exit = await run(direct.pipe(provideHttpClient(client)));

		expect(steps).toBe(2);
		if (Exit.isSuccess(exit)) throw new Error("expected a failure");
		const error = Cause.findErrorOption(exit.cause);
		if (Option.isNone(error)) throw new Error("expected an error");
		expect(error.value.reason._tag === "TransportError" ? error.value.reason.request.url : "").toBe(
			`${BASE}/orders`,
		);
	});

	it("reports a client that never reads its request without a defect", async () => {
		const client = HttpClient.makeWith<
			never,
			never,
			TokenError | HttpClientError.HttpClientError,
			never
		>(() => Effect.fail(new TokenError()), Effect.succeed);
		const direct = Effect.flatMap(HttpClient.HttpClient, (service) =>
			service.get(`${BASE}/orders`),
		);

		const fetched = await run(get(URL_WITH_SECRET, fast).pipe(provideHttpClient(client)));
		const used = await run(direct.pipe(provideHttpClient(client)));

		expect(failureOf(fetched)).toMatchObject({ kind: "rejected", reason: "client-error" });
		expect(failureOf(fetched).message).toContain("token refresh for");
		expect(failureOf(fetched).message).not.toContain("(GET");
		expect(holds(failureOf(fetched), SECRET)).toBe(false);
		if (Exit.isSuccess(used)) throw new Error("expected a failure");
		const error = Cause.findErrorOption(used.cause);
		if (Option.isNone(error)) throw new Error("expected an error");
		expect(HttpClientError.isHttpClientError(error.value)).toBe(true);
	});
});

describe("asHttpClient under a combinator applied on top", () => {
	// `HttpClient.transform` (and so `withCircuitBreaker`, `withRateLimiter`) runs
	// the request effect before the wrapped client's send step.
	const failingStep = (error: () => unknown) =>
		HttpClient.mapRequestEffect(recordingClient().client, () => Effect.fail(error()));

	it("reports the request step's failure as an HttpClientError, as the service type says", async () => {
		const original = new TokenError();
		const client = HttpClient.transform(asHttpClient(failingStep(() => original)), (send) => send);
		const direct = Effect.flatMap(HttpClient.HttpClient, (service) =>
			service.get(`${BASE}/orders`),
		);

		const exit = await run(Effect.provideService(direct, HttpClient.HttpClient, client));

		if (Exit.isSuccess(exit)) throw new Error("expected a failure");
		const error = Cause.findErrorOption(exit.cause);
		if (Option.isNone(error)) throw new Error("expected an error");
		expect(HttpClientError.isHttpClientError(error.value)).toBe(true);
		if (!HttpClientError.isHttpClientError(error.value)) return;
		const { reason } = error.value;
		expect(reason._tag).toBe("TransportError");
		expect(reason._tag === "TransportError" ? reason.request.url : "").toBe(`${BASE}/orders`);
		const cause = reason._tag === "TransportError" ? reason.cause : undefined;
		expect(cause instanceof Error ? cause.cause : undefined).toBe(original);
	});

	it("hands the fetcher the request step's failure as client-error, without a defect for an unreadable one", async () => {
		const { proxy, revoke } = Proxy.revocable({}, {});
		revoke();

		for (const error of [() => new TokenError(), () => proxy]) {
			const client = HttpClient.transform(asHttpClient(failingStep(error)), (send) => send);

			const exit = await run(
				Effect.provideService(get(URL_WITH_SECRET, fast), HttpClient.HttpClient, client),
			);

			expect(isDefect(exit)).toBe(false);
			expect(failureOf(exit)).toMatchObject({ kind: "rejected", reason: "client-error" });
			expect(holds(failureOf(exit), SECRET)).toBe(false);
		}
	});

	it("leaves a provided client's request step failure to its own wrappers when it is provided inside another", async () => {
		const transport = recordingClient();
		const inner = HttpClient.mapRequestEffect(transport.client, () =>
			Effect.fail(new TokenError()),
		).pipe(
			HttpClient.transformResponse(
				Effect.catch((error) =>
					error instanceof TokenError
						? Effect.succeed(
								HttpClientResponse.fromWeb(
									HttpClientRequest.get(`${BASE}/cached`),
									Response.json({ id: 3 }),
								),
							)
						: Effect.fail(error),
				),
			),
		);
		const outer = asHttpClient(inner).pipe(
			HttpClient.transformResponse(Effect.map((response) => response)),
		);

		const exit = await run(get(`${BASE}/orders`, fast).pipe(provideHttpClient(outer)));

		expect(exit).toStrictEqual(Exit.succeed({ id: 3 }));
		expect(transport.requests).toEqual([]);
	});

	it("names a circuit the client opens under a breaker applied on top and provided again", async () => {
		const transport = recordingClient((request) => respond(request, "down", { status: 503 }));
		const program = Effect.gen(function* () {
			const breaker = yield* CircuitBreaker.make({
				tripPolicy: CircuitBreaker.consecutive(1),
				openDuration: "1 minute",
			});
			const client = asHttpClient(transport.client).pipe(
				HttpClient.withCircuitBreaker({ breaker }),
			);
			const first = yield* Effect.exit(get(`${BASE}/orders`, fast).pipe(provideHttpClient(client)));
			const second = yield* Effect.exit(
				get(`${BASE}/orders`, fast).pipe(provideHttpClient(client)),
			);
			return { first, second };
		}).pipe(Effect.scoped, Effect.provide(CircuitBreaker.layerStoreMemory()));

		const exit = await run(program);

		if (Exit.isFailure(exit)) throw new Error(Cause.pretty(exit.cause));
		expect(failureOf(exit.value.first)).toMatchObject({ kind: "status", status: 503 });
		expect(failureOf(exit.value.second)).toMatchObject({
			kind: "rejected",
			reason: "circuit-open",
		});
		expect(transport.requests).toHaveLength(1);
	});
});

describe("provideHttpClient: what it keeps of a combinator's error", () => {
	// A store's own message can hold its address and credentials. The address is
	// synthetic, and built from parts so the source holds no connection string for
	// the secret scan to flag.
	const STORE_SECRET = "hunter2";
	const storeAddress = [
		"redis",
		"://",
		"default",
		":",
		STORE_SECRET,
		"@",
		"cache.internal:6379",
	].join("");
	const storeMessage = `connect ${storeAddress} refused (password=${STORE_SECRET})`;
	const cases: ReadonlyArray<readonly [string, () => unknown, string]> = [
		[
			"a circuit breaker store failure",
			() =>
				new CircuitBreaker.CircuitBreakerError({
					reason: new CircuitBreaker.CircuitBreakerStoreError({ message: storeMessage }),
				}),
			"The client's circuit breaker failed",
		],
		[
			"a rate limiter store failure",
			() =>
				new RateLimiter.RateLimiterError({
					reason: new RateLimiter.RateLimitStoreError({ message: storeMessage }),
				}),
			"The client's rate limiter failed",
		],
	];

	it.each(cases)("describes %s in fixed words", async (_name, error, words) => {
		const check = async <E>(
			client: HttpClient.HttpClient.With<E | HttpClientError.HttpClientError, never>,
		) => {
			const failure = failureOf(
				await run(get(`${BASE}/orders`, fast).pipe(provideHttpClient(client))),
			);

			expect(failure).toMatchObject({ kind: "rejected", reason: "client-error" });
			expect(failure.message).toContain(words);
			expect(holds(failure, STORE_SECRET)).toBe(false);
			expect(JSON.stringify(failure.toSafeJSON())).not.toContain(STORE_SECRET);
		};

		await check(refusingClient(error).client);
		await check(refusingClient((request) => inTransportError(request, error())).client);
	});

	it("reports a TransportError around a cause the fetcher could not test as client-error, without a defect", async () => {
		const { proxy, revoke } = Proxy.revocable({}, {});
		revoke();
		const endless: object = new Proxy({}, { getPrototypeOf: () => endless });

		for (const cause of [proxy, endless]) {
			const refusing = refusingClient((request) => inTransportError(request, cause));

			const exit = await run(get(`${BASE}/orders`, fast).pipe(provideHttpClient(refusing.client)));

			expect(isDefect(exit)).toBe(false);
			expect(failureOf(exit)).toMatchObject({ kind: "rejected", reason: "client-error" });
		}
	});
});

describe("provideHttpClient: tracing", () => {
	it("adds no span of its own: Effect's client span stays the package span's child", async () => {
		const tracer = recordingTracer();
		const transport = recordingClient();

		await run(get(`${BASE}/orders`, fast).pipe(provideHttpClient(transport.client)), tracer.layer);

		expect(effectClientSpansOf(tracer.spans)).toHaveLength(1);
		expect(tracer.spans.filter((span) => span.kind === "client")).toHaveLength(2);
	});

	it("keeps tracing: { clientSpan: false } working: no Effect span, headers from the package span", async () => {
		const tracer = recordingTracer();
		const transport = recordingClient();

		await run(
			get(`${BASE}/orders`, { ...fast, tracing: { clientSpan: false } }).pipe(
				provideHttpClient(transport.client),
			),
			tracer.layer,
		);

		expect(effectClientSpansOf(tracer.spans)).toEqual([]);
		expect(transport.requests[0]?.headers.traceparent).toBe(
			traceparentFor(packageSpanOf(tracer.spans)),
		);
	});
});

//#endregion
