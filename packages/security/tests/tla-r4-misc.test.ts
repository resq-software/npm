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

/**
 * @fileoverview Regressions from the round-4 model-checking sweep: payload overflow
 * accounting, `sanitizeForLogging` own `__proto__` keys and depth, and `lns` golden values.
 */

import { describe, expect, it } from "vitest";
import { checkJsonPayloadLimits } from "../src/controls/payload.js";
import { sanitizeForLogging } from "../src/crypto.js";
import { lns } from "../src/hash.js";

describe("checkJsonPayloadLimits past the counter-stack cap", () => {
	const deepWide = (n: number): string => `${"[".repeat(n)}[1],[1],[1]${"]".repeat(n)}`;

	for (const n of [512, 513, 514, 600, 5000]) {
		it(`never reports withinLimits for an oversize array at nesting ${n}`, () => {
			const report = checkJsonPayloadLimits(deepWide(n), {
				maxDepth: 100_000,
				maxArrayLength: 2,
			});
			expect(report.withinLimits).toBe(false);
		});
	}

	it("fails closed on depth when maxDepth is raised above the tracked cap", () => {
		const report = checkJsonPayloadLimits(deepWide(600), { maxDepth: 100_000 });
		expect(report.exceeded).toContain("depth");
		expect(report.depth).toBeGreaterThanOrEqual(600);
	});

	it("still accepts a payload at the tracked cap with a raised maxDepth", () => {
		const report = checkJsonPayloadLimits("[".repeat(512) + "]".repeat(512), {
			maxDepth: 100_000,
		});
		expect(report.withinLimits).toBe(true);
	});

	it("reports a backslash escape by raw width (documented)", () => {
		expect(checkJsonPayloadLimits('{"\\"":1}').stringLength).toBe(2);
		expect(checkJsonPayloadLimits('{"ab":1}').stringLength).toBe(2);
	});
});

describe("sanitizeForLogging own __proto__ and depth", () => {
	it("keeps an own __proto__ key as an own key and leaves the prototype alone", () => {
		const input = JSON.parse('{"__proto__":{"password":"x","user":"bob"},"a":2}') as Record<
			string,
			unknown
		>;
		const out = sanitizeForLogging(input);
		expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
		expect(Object.keys(out).sort()).toEqual(["__proto__", "a"]);
		// biome-ignore lint/plugin/no-json-clones: the JSON round trip is the point: an own __proto__ key must serialize as data.
		expect(JSON.parse(JSON.stringify(out))).toEqual({
			a: 2,
			["__proto__"]: { password: "[REDACTED]", user: "bob" },
		});
		expect(({} as Record<string, unknown>).user).toBeUndefined();
	});

	it("keeps a primitive own __proto__ value and redacts a sensitive-named one", () => {
		const prim = sanitizeForLogging(JSON.parse('{"__proto__":"v"}') as Record<string, unknown>);
		expect(Object.keys(prim)).toEqual(["__proto__"]);
		const redacted = sanitizeForLogging(JSON.parse('{"__proto__":1}'), ["__proto__"]);
		expect(Object.getOwnPropertyDescriptor(redacted, "__proto__")?.value).toBe("[REDACTED]");
	});

	it("does not overflow the stack on very deep acyclic input", () => {
		let deep: Record<string, unknown> = { leaf: 1 };
		for (let i = 0; i < 50_000; i++) deep = { n: deep };
		expect(() => sanitizeForLogging(deep)).not.toThrow();
	});

	it("replaces content beyond the depth limit with a marker and keeps shallow data", () => {
		let deep: Record<string, unknown> = { leaf: 1 };
		for (let i = 0; i < 50_000; i++) deep = { n: deep };
		let cursor: unknown = sanitizeForLogging(deep);
		let levels = 0;
		while (typeof cursor === "object" && cursor !== null) {
			cursor = (cursor as Record<string, unknown>).n;
			levels++;
		}
		expect(cursor).toBe("[Truncated]");
		expect(levels).toBeGreaterThan(50);
	});

	it("still throws RangeError on a cycle", () => {
		const a: Record<string, unknown> = {};
		a.self = a;
		expect(() => sanitizeForLogging(a)).toThrow(RangeError);
	});

	it("handles a shared (non-cyclic) reference without throwing", () => {
		const shared = { token: "t", v: 1 };
		const out = sanitizeForLogging({ a: shared, b: shared });
		expect(out).toEqual({ a: { token: "[REDACTED]", v: 1 }, b: { token: "[REDACTED]", v: 1 } });
	});
});

describe("lns golden values", () => {
	it("pins the rotation schedule and digit map", () => {
		expect(lns("abcdefg1")).toBe("cba6gfed");
		expect(lns("")).toBe("");
	});
});

describe("lns astral-plane handling", () => {
	const inputs = ["a😀b", "😀😀😀😀😀😀", "𠮷野家 12345 😀x", "e\u0301😀7"];
	const nonDigits = (s: string): string[] =>
		Array.from(s)
			.filter((c) => !/[0-9]/.test(c))
			.sort();

	it.each(inputs)("returns well-formed UTF-16 for %j", (input) => {
		expect(lns(input).isWellFormed()).toBe(true);
	});
	it.each(inputs)("preserves every non-digit code point of %j", (input) => {
		expect(nonDigits(lns(input))).toEqual(nonDigits(input));
	});
	it("keeps the UTF-16 length", () => {
		for (const input of inputs) expect(lns(input).length).toBe(input.length);
	});
	it("is deterministic", () => {
		for (const input of inputs) expect(lns(input)).toBe(lns(input));
	});
	it("leaves BMP-only output unchanged", () => {
		expect(lns("abcdefg1")).toBe("cba6gfed");
		expect(lns("hello world 0123456789")).toBe(" olleh4321598765 dlrow");
		expect(lns("12345")).toBe("76598");
	});
});
