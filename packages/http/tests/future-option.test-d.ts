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
 * Compile-time checks for the deprecated `future` option: it still takes the
 * 3.x flags on every verb, but only as `true` (which changes nothing), and
 * refuses `false` and anything else. Checked by `vitest run` (typecheck mode);
 * never executed.
 */

import { describe, expectTypeOf, it } from "vitest";
import { type FetcherOptions, type FutureOptions, fetcher, get, post } from "../src/index.js";

const URL = "https://api.test/orders";

describe("future option type", () => {
	it("accepts every flag as true, an empty object or no option, on every verb", () => {
		get(URL, { future: { strictRetry: true } });
		get(URL, { future: {} });
		get(URL, {});
		post(URL, { id: 1 }, { future: { strictRetry: true }, idempotencyKey: true });
		fetcher(URL, "DELETE", { future: { strictBody: true } });
		get(URL, {
			future: {
				strictRetry: true,
				terminalOnError: true,
				bodyFreeMessages: true,
				strictBody: true,
				boundedDefaults: true,
				checkedRedirects: true,
				strictUrls: true,
			},
		});
		const flags: FutureOptions = { strictUrls: true, checkedRedirects: true };
		get(URL, { future: flags });
	});

	it("refuses a flag turned off, as the call does at run time", () => {
		// @ts-expect-error: 4.0 always applies strictRetry.
		get(URL, { future: { strictRetry: false } });
		// @ts-expect-error: 4.0 always applies terminalOnError.
		get(URL, { future: { terminalOnError: false } });
		// @ts-expect-error: 4.0 always applies bodyFreeMessages.
		get(URL, { future: { bodyFreeMessages: false } });
		// @ts-expect-error: 4.0 always applies strictBody.
		get(URL, { future: { strictBody: false } });
		// @ts-expect-error: 4.0 always applies boundedDefaults.
		get(URL, { future: { boundedDefaults: false } });
		// @ts-expect-error: 4.0 always applies checkedRedirects.
		get(URL, { future: { checkedRedirects: false } });
		// @ts-expect-error: 4.0 always applies strictUrls.
		get(URL, { future: { strictUrls: false } });
		const on: boolean = Math.random() > 0.5;
		// @ts-expect-error: a boolean may be false.
		get(URL, { future: { strictRetry: on } });
	});

	it("refuses anything but known flags set to true", () => {
		// @ts-expect-error: strictRetry is true or absent.
		get(URL, { future: { strictRetry: "true" } });
		// @ts-expect-error: terminalOnError is true or absent.
		get(URL, { future: { terminalOnError: 1 } });
		// @ts-expect-error: the option is an object, not a boolean.
		get(URL, { future: true });
		// @ts-expect-error: an unknown flag is refused (and at run time too).
		get(URL, { future: { strictRetries: true } });
	});

	it("exposes FutureOptions as the option's type, read-only and true-only", () => {
		expectTypeOf<FetcherOptions["future"]>().toEqualTypeOf<FutureOptions | undefined>();
		expectTypeOf<FutureOptions>().toEqualTypeOf<{
			readonly strictRetry?: true;
			readonly terminalOnError?: true;
			readonly bodyFreeMessages?: true;
			readonly strictBody?: true;
			readonly boundedDefaults?: true;
			readonly checkedRedirects?: true;
			readonly strictUrls?: true;
		}>();
	});
});
