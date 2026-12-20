/**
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
 */

import { describe, expect, it } from "vitest";
import { scanForThreats } from "../src/threats/index.js";

describe("scanForThreats event echo", () => {
	const event = { requestId: "r-1" };

	it("echoes the event for empty input", () => {
		expect(scanForThreats("", { contexts: ["html"], event }).event).toBe(event);
	});

	it("echoes the event for non-string input", () => {
		for (const bad of [null, undefined, 5]) {
			const result = scanForThreats(bad as unknown as string, { event });
			expect(result.event).toBe(event);
			expect(result.verdict).toBe("allow");
		}
	});

	it("omits the event key when none was passed", () => {
		expect("event" in scanForThreats("")).toBe(false);
	});
});
