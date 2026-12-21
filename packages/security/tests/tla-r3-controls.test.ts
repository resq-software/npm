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
import {
	analyzeGraphQLRequest,
	analyzeQueryComplexity,
	assertOutboundUrl,
	assertUploadType,
	checkJsonPayloadLimits,
	classifyAddress,
	resolveRedirectTarget,
} from "../src/controls/index.js";

const TQ = '"""';
const deep = (n: number): string => `${"{a".repeat(n)}${"}".repeat(n)}`;

describe("GraphQL block strings", () => {
	it("still counts depth after a block string with an odd number of quotes", () => {
		const query = `{ f(x: ${TQ}a"b${TQ}) ${deep(13)} }`;
		expect(analyzeQueryComplexity(query).exceeded).toContain("depth");
		expect(analyzeGraphQLRequest({ query }).exceeded).toContain("depth");
	});

	it("does not count braces inside a block string that opens with a quote", () => {
		const query = `{ f(x: ${TQ}"{${TQ}) }`;
		expect(analyzeQueryComplexity(query).depth).toBe(1);
	});

	it("treats a backslash-escaped triple quote as part of the block string", () => {
		const query = `{ f(x: ${TQ}a\\${TQ}{{{{${TQ}) }`;
		expect(analyzeQueryComplexity(query).depth).toBe(1);
	});

	it("keeps ordinary string escapes working", () => {
		expect(analyzeQueryComplexity('{ f(x: "a\\"{{{") }').depth).toBe(1);
	});
});

describe("GraphQL alias counting", () => {
	it("counts aliases written with whitespace before the colon", () => {
		const body = Array.from({ length: 200 }, (_, i) => `a${i} : u`).join(" ");
		const result = analyzeQueryComplexity(`{ ${body} }`);
		expect(result.aliases).toBe(200);
		expect(result.exceeded).toContain("aliases");
	});

	it("counts aliases separated from the colon by a comma or comment", () => {
		expect(analyzeQueryComplexity("{ a # note\n : u }").aliases).toBe(1);
	});
});

describe("IPv6 special-purpose ranges", () => {
	it.each(["64:ff9b:1::7f00:1", "2001:2::1", "2001:10::1", "3fff::1", "5f00::1"])(
		"does not classify %s as public",
		(host) => {
			expect(classifyAddress(host)).not.toBe("public");
		},
	);

	it("refuses a local-use NAT64 URL", () => {
		const verdict = assertOutboundUrl("https://[64:ff9b:1::7f00:1]/x", {
			allowPublicHosts: true,
		});
		expect(verdict.allowed).toBe(false);
	});

	it("still classifies a global unicast address as public", () => {
		expect(classifyAddress("2606:4700:4700::1111")).toBe("public");
	});
});

describe("upload text sniffing", () => {
	const encode = (prefix: number): Uint8Array =>
		new TextEncoder().encode(`${"a".repeat(prefix)}${"é".repeat(300)}`);

	it.each([250, 251, 252, 253, 254, 255])(
		"accepts valid UTF-8 whose character straddles byte 256 (prefix %i)",
		(prefix) => {
			const verdict = assertUploadType({
				filename: "n.txt",
				declaredType: "text/plain",
				headBytes: encode(prefix),
				allow: ["text"],
			});
			expect(verdict.ok).toBe(true);
		},
	);
});

describe("JSON payload counter-stack cap", () => {
	it("measures a wide object beyond the counter-stack cap as object keys", () => {
		const keys = Array.from({ length: 3000 }, (_, i) => `"k${i}":1`).join(",");
		const text = `${"[".repeat(512)}{${keys}}${"]".repeat(512)}`;
		const report = checkJsonPayloadLimits(text, { maxDepth: 100_000 });
		expect(report.objectKeys).toBe(3000);
		expect(report.exceeded).toContain("objectKeys");
	});
});

describe("redirect targets with a scheme but no parseable authority", () => {
	it.each(["javascript://\\", "javascript://:", "javascript://@", "http:", "http:/", "http:@"])(
		"refuses %s",
		(value) => {
			expect(resolveRedirectTarget(value)).toEqual({
				allowed: false,
				reason: "unsupported_scheme",
			});
		},
	);

	it("still allows bare relative paths", () => {
		expect(resolveRedirectTarget("dashboard")).toEqual({ allowed: true, target: "dashboard" });
		expect(resolveRedirectTarget("a/b:c")).toEqual({ allowed: true, target: "a/b:c" });
	});
});
