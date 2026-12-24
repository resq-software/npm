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
 * Compile-time checks for `retryBudget`: what it takes, what it returns, and
 * where a budget is accepted.
 */

import type { Brand } from "@resq-systems/types";
import { describe, expectTypeOf, it } from "vitest";
import {
	type FetcherOptions,
	get,
	makeFetcher,
	type RetryBudget,
	type RetryBudgetFields,
	type RetryBudgetOptions,
	retryBudget,
} from "../src/index.js";

describe("retryBudget", () => {
	it("takes optional numbers and returns a read-only budget", () => {
		expectTypeOf(retryBudget).parameters.toEqualTypeOf<[options?: RetryBudgetOptions]>();
		expectTypeOf(retryBudget).returns.toEqualTypeOf<RetryBudget>();
		expectTypeOf<RetryBudgetOptions>().toEqualTypeOf<{
			readonly ratio?: number;
			readonly initial?: number;
			readonly max?: number;
		}>();
		expectTypeOf<RetryBudgetFields>().toEqualTypeOf<{
			readonly ratio: number;
			readonly initial: number;
			readonly max: number;
			readonly tokens: number;
		}>();
		expectTypeOf<RetryBudget>().toEqualTypeOf<Brand<RetryBudgetFields, "RetryBudget">>();
		// A budget still reads as its fields.
		expectTypeOf<RetryBudget>().toExtend<RetryBudgetFields>();
		const budget = retryBudget();
		// @ts-expect-error: a budget's tokens are read-only.
		budget.tokens = 5;
		// @ts-expect-error: an unknown field is refused.
		retryBudget({ maximum: 5 });
	});

	it("is accepted as a call option and as a makeFetcher default", () => {
		expectTypeOf<FetcherOptions["retryBudget"]>().toEqualTypeOf<RetryBudget | undefined>();
		const budget = retryBudget({ initial: 5, max: 10 });
		get("https://api.test/resource", { retries: 3, retryBudget: budget });
		makeFetcher({ retries: 3, retryBudget: budget });
		// @ts-expect-error: a number is not a budget.
		get("https://api.test/resource", { retryBudget: 5 });
		const lookAlike = { ratio: 0.1, initial: 10, max: 100, tokens: 10 };
		// @ts-expect-error: an object with a budget's fields is not a budget.
		get("https://api.test/resource", { retryBudget: lookAlike });
		// A spread copies the brand in the types, so `{ ...budget }` is caught at
		// run time instead: pre-flight refuses it (tests/retry-budget.test.ts).
		expectTypeOf({ ...budget }).toExtend<RetryBudget>();
	});
});
