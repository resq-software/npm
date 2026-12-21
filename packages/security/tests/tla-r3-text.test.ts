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
import { sanitizeFilename } from "../src/paths.js";
import { isValidUrl, redactPII, sanitizeUrl, validateUserInput } from "../src/sanitize.js";
import { validatePersonName } from "../src/validators.js";

/**
 * Wall-clock budget for the linear-time checks. Quadratic behaviour at these sizes
 * costs seconds, so the budget is generous enough to survive CPU contention.
 */
const LINEAR_BUDGET_MS = 1_000;

/** Fastest of several runs: scheduler noise only ever adds time. */
const fastest = (run: () => void, attempts = 3): number => {
	let best = Number.POSITIVE_INFINITY;
	for (let attempt = 0; attempt < attempts; attempt++) {
		const started = performance.now();
		run();
		best = Math.min(best, performance.now() - started);
	}
	return best;
};

describe("sanitizeUrl: separators split by characters the URL parser removes", () => {
	it.each(["\t", "\n", "\r"])("rejects '/' + %j + '/host', which resolves to //host", (gap) => {
		const value = `/${gap}/evil.example`;

		expect(new URL(value, "https://app.example/").host).toBe("evil.example");
		expect(isValidUrl(value)).toBe(false);
		expect(sanitizeUrl(value)).not.toBe(value);
	});

	it("rejects '/' + TAB + backslash + host", () => {
		expect(isValidUrl("/\t\\evil.example")).toBe(false);
	});

	it("rejects the same value behind a leading C0 control", () => {
		expect(isValidUrl("\u0001//evil.example")).toBe(false);
	});

	it("still accepts an ordinary root-relative path", () => {
		expect(isValidUrl("/docs/page?x=1")).toBe(true);
	});
});

describe("sanitizeFilename: whitespace that trim() removes but the dot regexes miss", () => {
	it.each([
		["\u00a0..\u00a0", ".."],
		["\u00a0.htaccess", ".htaccess"],
		["a.\u00a0", "a."],
		[" .txt", ".txt"],
		["\u00a0.\u00a0", "."],
	])("never returns a dot, hidden or dot-terminated name for %j", (input, bad) => {
		const result = sanitizeFilename(input);

		expect(result).not.toBe(bad);
		expect(result.startsWith(".")).toBe(false);
		expect(result.endsWith(".")).toBe(false);
		expect(result).not.toBe("..");
	});

	it("is idempotent on a leading space before a dotted name", () => {
		const once = sanitizeFilename(" .txt");

		expect(sanitizeFilename(once)).toBe(once);
	});

	it("keeps an ordinary name", () => {
		expect(sanitizeFilename("report.pdf")).toBe("report.pdf");
	});
});

describe("validatePersonName: whitespace other than a space", () => {
	it.each(["\n", "\t", "\u2028", "   ", "Ada\nAdmin", "Ada\rBcc", "Ada\u000bB"])(
		"rejects %j",
		(value) => {
			expect(validatePersonName(value)).toBe(false);
		},
	);

	it("still accepts a spaced, hyphenated, apostrophised name", () => {
		expect(validatePersonName("Mary-Jane O'Brien")).toBe(true);
	});
});

describe("validateUserInput: unterminated tags and spaced handlers", () => {
	it("leaves no angle bracket behind when HTML is not allowed", () => {
		const out = validateUserInput("<img src=x onerror =alert(1);//");

		expect(out).not.toContain("<");
		expect(out).not.toMatch(/on\w+\s*=/i);
	});

	it("removes an inline handler with whitespace before the equals sign", () => {
		expect(validateUserInput("click onclick  =go()")).not.toMatch(/on\w+\s*=/i);
	});

	it("still strips whole tags", () => {
		expect(validateUserInput("<b>hi</b> there")).toBe("hi there");
	});
});

describe("linear time", () => {
	const N = 40_000;

	it("sanitizeFilename stays linear on a long dot/space run", () => {
		const input = `a${". ".repeat(N)}\u0001a`;

		expect(fastest(() => sanitizeFilename(input))).toBeLessThan(LINEAR_BUDGET_MS / 4);
	});

	it("validateUserInput stays linear on a run of '<'", () => {
		const input = "<".repeat(N * 5);

		expect(fastest(() => validateUserInput(input, 100))).toBeLessThan(LINEAR_BUDGET_MS / 4);
	});

	it("redactPII stays linear on a run of word boundaries before an '@'-less tail", () => {
		const input = "a.".repeat(N);

		expect(fastest(() => redactPII(input))).toBeLessThan(LINEAR_BUDGET_MS / 4);
	});
});

describe("sanitizeFilename: truncation never leaves a dot or space at the end", () => {
	it.each([
		[`${"a".repeat(254)} b b b b b`],
		[`${"a".repeat(254)}. b. b. b`],
		[`${"a".repeat(250)}.txt `.repeat(2)],
	])("trims after cutting to the length limit (%#)", (input) => {
		const result = sanitizeFilename(input);

		expect(result.length).toBeLessThanOrEqual(255);
		expect(result).not.toMatch(/[.\s]$/);
		expect(result).not.toMatch(/^[.\s]/);
	});
});
