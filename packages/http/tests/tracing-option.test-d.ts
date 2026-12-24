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
 * Compile-time checks for the `tracing` option: it takes a boolean or
 * `{ clientSpan?: boolean }` on every verb, refuses anything else, and
 * `TracingOptions` is exported.
 * Checked by `vitest run` (typecheck mode); never executed.
 */

import { describe, expectTypeOf, it } from "vitest";
import { type FetcherOptions, fetcher, get, post, type TracingOptions } from "../src/index.js";

const URL = "https://api.test/orders";

describe("tracing option type", () => {
	it("accepts clientSpan as a boolean, or left out, on every verb", () => {
		get(URL, { tracing: { clientSpan: false } });
		get(URL, { tracing: { clientSpan: true } });
		get(URL, { tracing: {} });
		post(URL, { id: 1 }, { tracing: { clientSpan: false } });
		fetcher(URL, "DELETE", { tracing: { clientSpan: false } });
		const settings: TracingOptions = { clientSpan: false };
		get(URL, { tracing: settings });
	});

	it("accepts false and true on every verb", () => {
		get(URL, { tracing: false });
		get(URL, { tracing: true });
		post(URL, { id: 1 }, { tracing: false });
		fetcher(URL, "DELETE", { tracing: false });
		const traced: boolean = Math.random() > 0.5;
		get(URL, { tracing: traced });
	});

	it("refuses anything but a boolean or { clientSpan?: boolean }", () => {
		// @ts-expect-error: clientSpan is a boolean.
		get(URL, { tracing: { clientSpan: "false" } });
		// @ts-expect-error: a string is refused (and at run time too).
		get(URL, { tracing: "off" });
		// @ts-expect-error: null is refused (and at run time too).
		get(URL, { tracing: null });
		// @ts-expect-error: an unknown key is refused (and at run time too).
		get(URL, { tracing: { clientspan: false } });
	});

	it("exposes TracingOptions as the option's type, read-only", () => {
		expectTypeOf<FetcherOptions["tracing"]>().toEqualTypeOf<boolean | TracingOptions | undefined>();
		expectTypeOf<TracingOptions>().toEqualTypeOf<{ readonly clientSpan?: boolean }>();
	});
});
