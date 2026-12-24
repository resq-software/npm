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

// Type-level checks for the 4.0 error classes: what a call's error channel
// holds, how Effect.catchTag narrows it, and what each tag names.

import { Effect } from "effect";
import { describe, expectTypeOf, it } from "vitest";
import {
	type FetcherAbortedError,
	type FetcherDeadlineError,
	type FetcherError,
	type FetcherErrorTag,
	type FetcherFailure,
	type FetcherParseError,
	type FetcherRejectedError,
	type FetcherRequestFailure,
	type FetcherStatusError,
	type FetcherTimeoutError,
	type FetcherTooLargeError,
	type FetcherTransportError,
	type FetcherValidationError,
	get,
	isFetcherError,
} from "../src/index.js";

type ErrorOf<T> = T extends Effect.Effect<unknown, infer E, unknown> ? E : never;

describe("a call's error channel", () => {
	it("is FetcherFailure: the per-kind classes and FetcherValidationError", () => {
		expectTypeOf<ErrorOf<ReturnType<typeof get>>>().toEqualTypeOf<FetcherFailure>();
		expectTypeOf<FetcherFailure>().toEqualTypeOf<
			| FetcherStatusError
			| FetcherTimeoutError
			| FetcherDeadlineError
			| FetcherTransportError
			| FetcherParseError
			| FetcherTooLargeError
			| FetcherAbortedError
			| FetcherRejectedError
			| FetcherValidationError
		>();
		expectTypeOf<FetcherRequestFailure>().toEqualTypeOf<
			Exclude<FetcherFailure, FetcherValidationError>
		>();
	});

	it("names every tag but the base class's", () => {
		expectTypeOf<FetcherFailure["_tag"]>().toEqualTypeOf<
			Exclude<FetcherErrorTag, "FetcherError">
		>();
		expectTypeOf<FetcherStatusError["_tag"]>().toEqualTypeOf<"FetcherStatusError">();
		expectTypeOf<FetcherValidationError["kind"]>().toEqualTypeOf<"validation">();
		expectTypeOf<FetcherTimeoutError["kind"]>().toEqualTypeOf<"timeout">();
	});

	it("narrows by tag with Effect.catchTag, leaving the other classes", () => {
		const call = get("https://api.test/items");
		const handled = Effect.catchTag(call, "FetcherStatusError", (error) => {
			expectTypeOf(error).toEqualTypeOf<FetcherStatusError>();
			return Effect.succeed(error.status);
		});

		expectTypeOf<ErrorOf<typeof handled>>().toEqualTypeOf<
			Exclude<FetcherFailure, FetcherStatusError>
		>();
	});

	it("is emptied by Effect.catchTags over every tag", () => {
		const call = get("https://api.test/items");
		const handled = Effect.catchTags(call, {
			FetcherStatusError: () => Effect.succeed(1),
			FetcherTimeoutError: () => Effect.succeed(2),
			FetcherDeadlineError: (error) => {
				expectTypeOf(error.lastFailure).toEqualTypeOf<FetcherFailure | undefined>();
				return Effect.succeed(3);
			},
			FetcherTransportError: () => Effect.succeed(4),
			FetcherParseError: () => Effect.succeed(5),
			FetcherTooLargeError: () => Effect.succeed(6),
			FetcherAbortedError: () => Effect.succeed(7),
			FetcherRejectedError: () => Effect.succeed(8),
			FetcherValidationError: (error) => Effect.succeed(error.issues.length),
		});

		expectTypeOf<ErrorOf<typeof handled>>().toEqualTypeOf<never>();
	});
});

describe("the classes and the guard", () => {
	it("are all FetcherErrors", () => {
		expectTypeOf<FetcherFailure>().toExtend<FetcherError>();
		expectTypeOf<FetcherValidationError>().toExtend<FetcherError>();
	});

	it("narrows unknown to FetcherError with isFetcherError", () => {
		const value: unknown = undefined;
		if (isFetcherError(value)) expectTypeOf(value).toEqualTypeOf<FetcherError>();
	});
});
