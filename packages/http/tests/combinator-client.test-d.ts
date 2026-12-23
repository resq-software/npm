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
 * Compile-time checks for `asHttpClient` and `provideHttpClient`: a client built
 * with Effect's combinators becomes the HttpClient service without a cast, only
 * the HttpClient requirement is removed, a client that still needs services is
 * refused, and the new reasons are part of `FetcherErrorReason`.
 * Checked by `vitest run` (typecheck mode); never executed.
 */

import { Effect } from "effect";
import { HttpClient, type HttpClientError } from "effect/http";
import { CircuitBreaker, type RateLimiter } from "effect/persistence";
import { describe, expectTypeOf, it } from "vitest";
import {
	asHttpClient,
	type FetcherError,
	type FetcherErrorReason,
	type FetcherValidationError,
	get,
	provideHttpClient,
} from "../src/index.js";

const URL = "https://api.test/orders";

declare const base: HttpClient.HttpClient;
declare const breaker: CircuitBreaker.CircuitBreaker;
declare const limiter: RateLimiter.RateLimiter;
declare const needsStore: Effect.Effect<
	void,
	never,
	CircuitBreaker.CircuitBreakerStore | HttpClient.HttpClient
>;
declare const strictClient: HttpClient.HttpClient.With<CircuitBreaker.CircuitBreakerError, never>;
declare const needyClient: HttpClient.HttpClient.With<
	HttpClientError.HttpClientError,
	CircuitBreaker.CircuitBreakerStore
>;

const breakerClient = base.pipe(HttpClient.withCircuitBreaker({ breaker }));
const limiterClient = base.pipe(
	HttpClient.withRateLimiter({ limiter, key: "orders", limit: 1, window: "1 second" }),
);

type Success<T> = T extends Effect.Effect<infer A, infer _E, infer _R> ? A : never;
type Failure<T> = T extends Effect.Effect<infer _A, infer E, infer _R> ? E : never;
type Requirements<T> = T extends Effect.Effect<infer _A, infer _E, infer R> ? R : never;

describe("asHttpClient and provideHttpClient types", () => {
	it("turns a combinator client into the HttpClient service, which a plain provideService refuses", () => {
		// @ts-expect-error: the breaker's error is not an HttpClientError.
		const refused: HttpClient.HttpClient = breakerClient;
		expectTypeOf(asHttpClient(breakerClient)).toEqualTypeOf<HttpClient.HttpClient>();
		expectTypeOf(asHttpClient(limiterClient)).toEqualTypeOf<HttpClient.HttpClient>();
		expectTypeOf(asHttpClient(base)).toEqualTypeOf<HttpClient.HttpClient>();
		void refused;
	});

	it("removes only the HttpClient requirement, keeping the value and the error", () => {
		const call = get<{ readonly id: number }>(URL);
		const provided = call.pipe(provideHttpClient(breakerClient));

		expectTypeOf<Requirements<typeof provided>>().toEqualTypeOf<never>();
		expectTypeOf<Success<typeof provided>>().toEqualTypeOf<{ readonly id: number }>();
		expectTypeOf<Failure<typeof provided>>().toEqualTypeOf<Failure<typeof call>>();
		expectTypeOf<Failure<typeof provided>>().toEqualTypeOf<FetcherError | FetcherValidationError>();

		const other = needsStore.pipe(provideHttpClient(limiterClient));
		expectTypeOf<Requirements<typeof other>>().toEqualTypeOf<CircuitBreaker.CircuitBreakerStore>();
	});

	it("refuses a client whose error type does not admit HttpClientError", () => {
		// @ts-expect-error: the package's own refusals pass through the client's send step.
		asHttpClient(strictClient);
		// @ts-expect-error: the package's own refusals pass through the client's send step.
		provideHttpClient(strictClient);
	});

	it("refuses a client whose requests still need a service", () => {
		// @ts-expect-error: provide the store first.
		asHttpClient(needyClient);
		// @ts-expect-error: provide the store first.
		provideHttpClient(needyClient);
	});

	it("compiles the README's example, which then needs only the base HttpClient", () => {
		const program = Effect.gen(function* () {
			const breaker = yield* CircuitBreaker.make({
				tripPolicy: CircuitBreaker.consecutive(5),
				openDuration: "30 seconds",
			});
			const client = (yield* HttpClient.HttpClient).pipe(
				HttpClient.withCircuitBreaker({ breaker }),
			);
			return yield* get<{ readonly id: number }>("/api/users/1").pipe(provideHttpClient(client));
		}).pipe(Effect.scoped, Effect.provide(CircuitBreaker.layerStoreMemory()));

		expectTypeOf<Requirements<typeof program>>().toEqualTypeOf<HttpClient.HttpClient>();
		expectTypeOf<Success<typeof program>>().toEqualTypeOf<{ readonly id: number }>();
	});

	it("adds circuit-open and rate-limited to FetcherErrorReason", () => {
		expectTypeOf<"circuit-open">().toExtend<FetcherErrorReason>();
		expectTypeOf<"rate-limited">().toExtend<FetcherErrorReason>();
		expectTypeOf<"client-error">().toExtend<FetcherErrorReason>();
	});
});
