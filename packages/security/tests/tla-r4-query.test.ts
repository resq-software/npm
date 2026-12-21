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
import { analyzeGraphQLRequest, analyzeQueryComplexity } from "../src/controls/query.js";

const ops = (query: string, maxOperations = 1) =>
	analyzeGraphQLRequest({ query }, { maxOperations });

describe("GQL-1: adjacent operations", () => {
	it("counts operations with no whitespace between '}' and the next keyword", () => {
		expect(ops("query A{a}query B{b}").operations).toBe(2);
		const many = Array.from({ length: 100 }, (_, i) => `query Q${i}{a}`);
		const result = analyzeGraphQLRequest({ query: many.join("") });
		expect(result.operations).toBe(100);
		expect(result.exceeded).toContain("operations");
		expect(analyzeGraphQLRequest({ query: many.join(" ") }).operations).toBe(100);
	});

	it("counts operations separated only by a string or comment", () => {
		expect(ops('query A{a(x:"s")}query B{b}').operations).toBe(2);
		expect(ops("query A{a}#c\nquery B{b}").operations).toBe(2);
	});
});

describe("GQL-2: CR-terminated comments", () => {
	const deep = "{a{a{a{a{a{a{a{a{a{a{a{a{a}}}}}}}}}}}}}";
	it("analyzeQueryComplexity ends a comment at a bare CR", () => {
		const result = analyzeQueryComplexity(`query { x #\r ${deep} }`);
		expect(result.depth).toBe(14);
		expect(result.exceeded).toContain("depth");
	});

	it("operation counting ends a comment at a bare CR", () => {
		expect(ops("query A{a} #c\rquery B{b}").operations).toBe(2);
	});

	it("still ends comments at LF and CRLF", () => {
		expect(analyzeQueryComplexity(`query { x #\n ${deep} }`).depth).toBe(14);
		expect(analyzeQueryComplexity(`query { x #\r\n ${deep} }`).depth).toBe(14);
	});
});

describe("GQL-3: escaped triple quote in a block string", () => {
	it("agrees with the complexity scanner on where the block string ends", () => {
		const query = `query A{f(x:"""\\""" """)}${" query Q0{a}".repeat(50)}`;
		const result = analyzeGraphQLRequest({ query });
		expect(result.operations).toBe(51);
		expect(result.exceeded).toContain("operations");
	});
});
