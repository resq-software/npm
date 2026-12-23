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
 * Compile-time checks for the `future` option: it takes the 4.0 opt-ins as
 * booleans on every verb, refuses anything else, and `FutureOptions` is
 * exported. Checked by `vitest run` (typecheck mode); never executed.
 */

import { describe, expectTypeOf, it } from "vitest";
import { type FetcherOptions, type FutureOptions, fetcher, get, post } from "../src/index.js";

const URL = "https://api.test/orders";

describe("future option type", () => {
	it("accepts strictRetry as a boolean, or left out, on every verb", () => {
		get(URL, { future: { strictRetry: true } });
		get(URL, { future: { strictRetry: false } });
		get(URL, { future: {} });
		post(URL, { id: 1 }, { future: { strictRetry: true }, idempotencyKey: true });
		fetcher(URL, "DELETE", { future: { strictRetry: true } });
		const flags: FutureOptions = { strictRetry: true };
		get(URL, { future: flags });
	});

	it("accepts strictUrls as a boolean, alone or with the other flags", () => {
		get(URL, { future: { strictUrls: true } });
		get(URL, { future: { strictUrls: false } });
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
		const flags: FutureOptions = { strictUrls: true };
		get(URL, { future: flags });
	});

	it("accepts checkedRedirects as a boolean, alone or with the other flags", () => {
		get(URL, { future: { checkedRedirects: true } });
		get(URL, { future: { checkedRedirects: false } });
		get(URL, {
			future: {
				strictRetry: true,
				terminalOnError: true,
				bodyFreeMessages: true,
				strictBody: true,
				boundedDefaults: true,
				checkedRedirects: true,
			},
		});
		const flags: FutureOptions = { checkedRedirects: true };
		get(URL, { future: flags });
	});

	it("accepts boundedDefaults as a boolean, alone or with the other flags", () => {
		get(URL, { future: { boundedDefaults: true } });
		get(URL, { future: { boundedDefaults: false } });
		get(URL, {
			future: {
				strictRetry: true,
				terminalOnError: true,
				bodyFreeMessages: true,
				strictBody: true,
				boundedDefaults: true,
			},
		});
		const flags: FutureOptions = { boundedDefaults: true };
		get(URL, { future: flags });
	});

	it("accepts strictBody as a boolean, alone or with the other flags", () => {
		get(URL, { future: { strictBody: true } });
		get(URL, { future: { strictBody: false } });
		get(URL, {
			future: {
				strictRetry: true,
				terminalOnError: true,
				bodyFreeMessages: true,
				strictBody: true,
			},
		});
		const flags: FutureOptions = { strictBody: true };
		get(URL, { future: flags });
	});

	it("accepts bodyFreeMessages as a boolean, alone or with the other flags", () => {
		get(URL, { future: { bodyFreeMessages: true } });
		get(URL, { future: { bodyFreeMessages: false } });
		get(URL, { future: { strictRetry: true, terminalOnError: true, bodyFreeMessages: true } });
		const flags: FutureOptions = { bodyFreeMessages: true };
		get(URL, { future: flags });
	});

	it("accepts terminalOnError as a boolean, alone or with strictRetry", () => {
		get(URL, { future: { terminalOnError: true } });
		get(URL, { future: { terminalOnError: false } });
		post(URL, { id: 1 }, { future: { strictRetry: true, terminalOnError: true } });
		const flags: FutureOptions = { terminalOnError: true };
		get(URL, { future: flags });
	});

	it("refuses anything but known boolean flags", () => {
		// @ts-expect-error: strictRetry is a boolean.
		get(URL, { future: { strictRetry: "true" } });
		// @ts-expect-error: terminalOnError is a boolean.
		get(URL, { future: { terminalOnError: 1 } });
		// @ts-expect-error: bodyFreeMessages is a boolean.
		get(URL, { future: { bodyFreeMessages: "yes" } });
		// @ts-expect-error: strictBody is a boolean.
		get(URL, { future: { strictBody: 1 } });
		// @ts-expect-error: boundedDefaults is a boolean.
		get(URL, { future: { boundedDefaults: "on" } });
		// @ts-expect-error: checkedRedirects is a boolean.
		get(URL, { future: { checkedRedirects: 1 } });
		// @ts-expect-error: strictUrls is a boolean.
		get(URL, { future: { strictUrls: "on" } });
		// @ts-expect-error: the option is an object, not a boolean.
		get(URL, { future: true });
		// @ts-expect-error: an unknown flag is refused (and at run time too).
		get(URL, { future: { strictRetries: true } });
	});

	it("exposes FutureOptions as the option's type, read-only", () => {
		expectTypeOf<FetcherOptions["future"]>().toEqualTypeOf<FutureOptions | undefined>();
		expectTypeOf<FutureOptions>().toEqualTypeOf<{
			readonly strictRetry?: boolean;
			readonly terminalOnError?: boolean;
			readonly bodyFreeMessages?: boolean;
			readonly strictBody?: boolean;
			readonly boundedDefaults?: boolean;
			readonly checkedRedirects?: boolean;
			readonly strictUrls?: boolean;
		}>();
	});
});
