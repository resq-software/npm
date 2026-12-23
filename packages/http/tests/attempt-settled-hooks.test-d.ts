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
 */

/**
 * Compile-time checks for `onAttempt` and `onSettled`: their events, and the
 * results a hook may return.
 */

import { Effect } from "effect";
import { describe, expectTypeOf, it } from "vitest";
import {
	type AttemptEvent,
	type FetcherError,
	type FetcherHookResult,
	type FetcherOptions,
	type FetcherValidationError,
	get,
	type HttpMethod,
	makeFetcher,
	type SettledEvent,
	type SettledOutcome,
} from "../src/index.js";

/** An Effect that still needs a service, which no hook may return. */
const needsService = Effect.void as Effect.Effect<void, never, "Service">;

describe("onAttempt and onSettled", () => {
	it("receive their events", () => {
		expectTypeOf<Parameters<NonNullable<FetcherOptions["onAttempt"]>>>().toEqualTypeOf<
			[event: AttemptEvent]
		>();
		expectTypeOf<Parameters<NonNullable<FetcherOptions["onSettled"]>>>().toEqualTypeOf<
			[event: SettledEvent]
		>();
		expectTypeOf<AttemptEvent>().toEqualTypeOf<{
			readonly attempt: number;
			readonly method: HttpMethod;
			readonly url: string;
		}>();
		expectTypeOf<SettledOutcome>().toEqualTypeOf<"success" | "failure" | "interrupted">();
		expectTypeOf<SettledEvent["error"]>().toEqualTypeOf<
			FetcherError | FetcherValidationError | undefined
		>();
		expectTypeOf<SettledEvent["status"]>().toEqualTypeOf<number | undefined>();
		expectTypeOf<
			ReturnType<NonNullable<FetcherOptions["onSettled"]>>
		>().toEqualTypeOf<FetcherHookResult>();
	});

	it("may return nothing, a promise or an Effect that needs no services", () => {
		get("https://api.test", {
			onAttempt: () => {},
			onSettled: async () => {},
		});
		get("https://api.test", {
			onAttempt: ({ attempt }) => Effect.log(attempt),
			onSettled: ({ outcome }) => Effect.log(outcome),
		});
		makeFetcher({ onAttempt: () => {}, onSettled: () => Promise.resolve(1) });
		// @ts-expect-error a hook returns nothing, a promise or an Effect
		get("https://api.test", { onSettled: () => 1 });
		// @ts-expect-error an Effect that needs a service is refused
		get("https://api.test", { onAttempt: () => needsService });
	});
});
