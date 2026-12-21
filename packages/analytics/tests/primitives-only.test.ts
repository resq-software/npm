/**
 *
 * Copyright 2026 ResQ Systems, Inc.
 * SPDX-License-Identifier: Apache-2.0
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

/**
 * @fileoverview GA4 param flattening keeps every primitive-valued key,
 * including `__proto__`, which a plain `out[k] = v` assignment silently drops.
 */

import { unsafeBrand } from "@resq-systems/types";
import { afterEach, describe, expect, it } from "vitest";
import { Analytics, type ConsentStore, type Ga4MeasurementId } from "../src/index";

const GA4_ID = unsafeBrand<"Ga4MeasurementId", string>("G-TEST1234") as Ga4MeasurementId;

const memoryStore = (): ConsentStore => {
	let state: "granted" | "denied" | null = null;
	return {
		read: () => state ?? "unset",
		write: (decision) => {
			state = decision;
		},
	};
};

afterEach(() => {
	delete (globalThis as { window?: unknown }).window;
	delete (globalThis as { document?: unknown }).document;
});

describe("primitivesOnly (via track)", () => {
	it("keeps a primitive-valued own '__proto__' key and does not touch the prototype", async () => {
		const calls: unknown[][] = [];
		(globalThis as { window?: unknown }).window = {
			gtag: (...args: unknown[]) => {
				calls.push(args);
			},
		};
		(globalThis as { document?: unknown }).document = {
			head: { appendChild: () => undefined },
			querySelector: () => null,
			createElement: () => ({ dataset: {}, src: "" }),
			cookie: "",
		};
		const a = new Analytics({ consentStore: memoryStore() });
		await a.init({ ga4: { measurementId: GA4_ID } });
		await a.grantConsent();

		const props = JSON.parse('{"__proto__":"x","a":1,"nested":{"b":2}}') as Record<string, unknown>;
		a.track("evt", props);

		const call = calls.find((c) => c[0] === "event" && c[1] === "evt");
		const params = call?.[2] as Record<string, unknown>;
		expect(Object.getOwnPropertyDescriptor(params, "__proto__")?.value).toBe("x");
		expect(params.a).toBe(1);
		expect(Object.keys(params).sort()).toEqual(["__proto__", "a"]);
		expect(Object.getPrototypeOf(params)).toBe(Object.prototype);
	});
});
