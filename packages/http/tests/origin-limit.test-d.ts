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
 * Compile-time checks for `originLimit`: what it takes, what it returns, and
 * where a limit is accepted.
 */

import type { Brand } from "@resq-systems/types";
import { describe, expectTypeOf, it } from "vitest";
import {
	type FetcherErrorReason,
	type FetcherOptions,
	get,
	makeFetcher,
	type OriginLimit,
	type OriginLimitFields,
	type OriginLimitOptions,
	originLimit,
	request,
} from "../src/index.js";

describe("originLimit", () => {
	it("takes a concurrency and an optional maxQueue, and returns a read-only limit", () => {
		expectTypeOf(originLimit).parameters.toEqualTypeOf<[options: OriginLimitOptions]>();
		expectTypeOf(originLimit).returns.toEqualTypeOf<OriginLimit>();
		expectTypeOf<OriginLimitOptions>().toEqualTypeOf<{
			readonly concurrency: number;
			readonly maxQueue?: number;
		}>();
		expectTypeOf<OriginLimitFields>().toEqualTypeOf<{
			readonly concurrency: number;
			readonly maxQueue: number;
		}>();
		expectTypeOf<OriginLimit>().toEqualTypeOf<Brand<OriginLimitFields, "OriginLimit">>();
		// A limit still reads as its fields.
		expectTypeOf<OriginLimit>().toExtend<OriginLimitFields>();
		const limit = originLimit({ concurrency: 4 });
		// @ts-expect-error: a limit's fields are read-only.
		limit.concurrency = 5;
		// @ts-expect-error: concurrency is required.
		originLimit({});
		// @ts-expect-error: options are required.
		originLimit();
		// @ts-expect-error: an unknown field is refused.
		originLimit({ concurrency: 1, queue: 5 });
	});

	it("is accepted as a call option, by request() and as a makeFetcher default", () => {
		expectTypeOf<FetcherOptions["originLimit"]>().toEqualTypeOf<OriginLimit | undefined>();
		const limit = originLimit({ concurrency: 4, maxQueue: 100 });
		get("https://api.test/resource", { originLimit: limit });
		request({ method: "GET", url: "https://api.test/resource", originLimit: limit });
		makeFetcher({ originLimit: limit });
		// @ts-expect-error: a number is not a limit.
		get("https://api.test/resource", { originLimit: 4 });
		const lookAlike = { concurrency: 4, maxQueue: 100 };
		// @ts-expect-error: an object with a limit's fields is not a limit.
		get("https://api.test/resource", { originLimit: lookAlike });
		// A spread copies the brand in the types, so `{ ...limit }` is caught at
		// run time instead: pre-flight refuses it (tests/origin-limit.test.ts).
		expectTypeOf({ ...limit }).toExtend<OriginLimit>();
	});

	it("adds concurrency-limited to the error reasons", () => {
		expectTypeOf<"concurrency-limited">().toExtend<FetcherErrorReason>();
	});
});
