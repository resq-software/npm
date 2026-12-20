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
import { checkExpr } from "../src/check.js";
import { compile } from "../src/compile.js";
import { evaluate } from "../src/evaluate.js";
import { parse } from "../src/parse.js";
import { print } from "../src/print.js";

describe("print/parse round-trip (TLA r3)", () => {
	it.each(["(-1)!", "(¬p)!", "(#x)!"])("factorial of prefix operator re-parses: %s", (src) => {
		const ast = parse(src);
		expect(parse(print(ast))).toEqual(ast);
		expect(parse(print(ast, { ascii: true }))).toEqual(ast);
	});

	it("ascii not-in re-parses", () => {
		const ast = parse("1 notin 1");
		const text = print(ast, { ascii: true });
		expect(text).toBe("1 notin 1");
		expect(parse(text)).toEqual(ast);
	});

	it.each(["0.0000001", "1000000000000000000000", "0.000000000123", "123456789012345678901234"])(
		"exponent-range literal re-parses: %s",
		(src) => {
			const ast = parse(src);
			const text = print(ast);
			expect(text).not.toMatch(/e/i);
			expect(parse(text)).toEqual(ast);
		},
	);
});

describe("checkExpr call soundness (TLA r3)", () => {
	const ctx = new Map([["p", "bool" as const]]);

	it("rejects a call whose callee is a conditional function", () => {
		const ast = parse("(if p then \\x -> p else \\x -> x) (\\x -> \\y -> p)");
		expect(checkExpr(ast, ctx).ok).toBe(false);
	});

	it("infers curried call sorts instead of guessing num", () => {
		const bad = parse("(\\x -> \\y -> p)(1)(2) + 1");
		expect(checkExpr(bad, ctx).ok).toBe(false);
		const good = parse("(\\x -> \\y -> x + y)(1)(2) + 1");
		const res = checkExpr(good, ctx);
		expect(res).toEqual({ ok: true, sort: "num" });
		expect(evaluate(compile(good))).toBeDefined();
		const b = checkExpr(parse("(\\x -> \\y -> p)(1)(2)"), ctx);
		expect(b).toEqual({ ok: true, sort: "bool" });
	});
});
