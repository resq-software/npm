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
 * Structured validation issues on `FetcherValidationError`.
 *
 * `issues` is built from Effect's issue tree with fixed limits, and is safe to
 * log: it carries no input value, no custom filter message and no property key
 * the schema does not declare. `validation.errors` chooses between the first
 * issue (the default) and all of them.
 */

import { Cause, Effect, Exit, Layer, Schema, SchemaIssue } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { describe, expect, it } from "vitest";
import {
	type FetcherError,
	type FetcherOptions,
	FetcherValidationError,
	type FetcherValidationErrorSafeJSON,
	fetcher,
	type ValidationIssue,
} from "../src/index.js";
import { collectValidationIssues } from "../src/validation-issues.js";

//#region Helpers

const URL = "https://api.test/orders";
const SECRET = "s3cr3t-value-7f3c";

const SUMMARY = {
	invalid_type: "The value has the wrong type",
	invalid_value: "The value is not allowed",
	check_failed: "The value failed a check",
	missing_key: "A required key is missing",
	unexpected_key: "The key is not allowed",
	forbidden: "The value cannot be processed",
	one_of: "The value matches more than one member of a union",
	truncated: "Further issues were left out at the package's limits",
} as const;

/** The issue tree Effect builds for `input`, decoded with `options`. */
const issueTree = (
	schema: Schema.Codec<unknown, unknown, never>,
	input: unknown,
	options?: { readonly errors?: "first" | "all"; readonly onExcessProperty?: "error" },
): SchemaIssue.Issue => {
	const exit = Schema.decodeUnknownExit(schema)(input, options);
	if (Exit.isSuccess(exit)) throw new Error("expected the schema to reject the input");
	const error = Cause.squash(exit.cause);
	if (!Schema.isSchemaError(error)) throw new Error("expected a SchemaError");
	return error.issue;
};

const jsonClient = (body: unknown) =>
	Layer.succeed(
		HttpClient.HttpClient,
		HttpClient.make((request) =>
			Effect.succeed(
				HttpClientResponse.fromWeb(
					request,
					new Response(JSON.stringify(body), {
						status: 200,
						headers: { "content-type": "application/json" },
					}),
				),
			),
		),
	);

/** A client answering `body` that counts the requests it receives. */
const countingClient = (body: unknown) => {
	let sent = 0;
	const layer = Layer.succeed(
		HttpClient.HttpClient,
		HttpClient.make((request) => {
			sent++;
			return Effect.succeed(
				HttpClientResponse.fromWeb(
					request,
					new Response(JSON.stringify(body), {
						status: 200,
						headers: { "content-type": "application/json" },
					}),
				),
			);
		}),
	);
	return { layer, sent: (): number => sent };
};

/** Fetches `body` through `schema` and returns the failure. */
const rejection = async <T>(
	schema: Schema.Codec<T, unknown, never>,
	body: unknown,
	options: Omit<FetcherOptions<T>, "schema"> = {},
	client: Layer.Layer<HttpClient.HttpClient> = jsonClient(body),
): Promise<FetcherValidationError | FetcherError> => {
	const exit = await Effect.runPromise(
		Effect.exit(Effect.provide(fetcher(URL, "GET", { ...options, schema }), client)),
	);
	if (!Exit.isFailure(exit)) throw new Error("expected the call to fail");
	const reason = exit.cause.reasons.find((candidate) => candidate._tag === "Fail");
	if (reason === undefined) throw new Error("expected a typed failure");
	return reason.error;
};

const validationFailure = async <T>(
	schema: Schema.Codec<T, unknown, never>,
	body: unknown,
	options: Omit<FetcherOptions<T>, "schema"> = {},
): Promise<FetcherValidationError> => {
	const error = await rejection(schema, body, options);
	if (!(error instanceof FetcherValidationError)) throw new Error(`expected a validation error`);
	return error;
};

/** `depth` nested structs `{ n: { n: … Number } }` and a value that fails at the bottom. */
const nested = (depth: number) => {
	let schema: Schema.Codec<unknown, unknown, never> = Schema.Number;
	let value: unknown = "not a number";
	for (let level = 0; level < depth; level++) {
		schema = Schema.Struct({ n: schema });
		value = { n: value };
	}
	return { schema, value };
};

const issue = (
	path: ReadonlyArray<string | number>,
	code: keyof typeof SUMMARY,
	expected?: string,
): ValidationIssue => ({
	path,
	code,
	...(expected === undefined ? {} : { expected }),
	summary: SUMMARY[code],
});

//#endregion

//#region Codes and paths

describe("collectValidationIssues: codes and paths", () => {
	const Order = Schema.Struct({
		id: Schema.Number,
		name: Schema.String.check(Schema.isMinLength(3)),
		tags: Schema.Array(Schema.String),
	});

	it("reports a wrong type at its path, with what the schema expected", () => {
		const result = collectValidationIssues(issueTree(Order, { id: "7", name: "abc", tags: [] }));

		expect(result).toEqual({ issues: [issue(["id"], "invalid_type", "number")], truncated: false });
	});

	it("reports a missing key", () => {
		const result = collectValidationIssues(issueTree(Order, { name: "abc", tags: [] }));

		expect(result.issues).toEqual([issue(["id"], "missing_key")]);
	});

	it("reports a wrong root type at the empty path", () => {
		const result = collectValidationIssues(issueTree(Order, "nope"));

		expect(result.issues).toEqual([issue([], "invalid_type", "object")]);
	});

	it("reports an array element by its index", () => {
		const result = collectValidationIssues(
			issueTree(Order, { id: 1, name: "abc", tags: ["a", 2] }),
		);

		expect(result.issues).toEqual([issue(["tags", 1], "invalid_type", "string")]);
	});

	it("follows nested structs", () => {
		const { schema, value } = nested(3);

		expect(collectValidationIssues(issueTree(schema, value)).issues).toEqual([
			issue(["n", "n", "n"], "invalid_type", "number"),
		]);
	});

	it("reports a failed check with the check's own description", () => {
		const result = collectValidationIssues(issueTree(Order, { id: 1, name: "ab", tags: [] }));

		expect(result.issues).toEqual([
			issue(["name"], "check_failed", "a value with a length of at least 3"),
		]);
	});

	it("reports every issue with errors: all", () => {
		const tree = issueTree(Order, { id: "7", name: "ab", tags: ["a", 2] }, { errors: "all" });

		expect(collectValidationIssues(tree).issues).toEqual([
			issue(["id"], "invalid_type", "number"),
			issue(["name"], "check_failed", "a value with a length of at least 3"),
			issue(["tags", 1], "invalid_type", "string"),
		]);
	});

	it("names a union's members when the value matches none", () => {
		const result = collectValidationIssues(
			issueTree(Schema.Union([Schema.String, Schema.Number]), true),
		);

		expect(result.issues).toEqual([issue([], "invalid_type", "string | number")]);
	});

	it("names literal members as the schema declares them", () => {
		const result = collectValidationIssues(issueTree(Schema.Literals(["open", "closed"]), "gone"));

		expect(result.issues).toEqual([issue([], "invalid_type", '"open" | "closed"')]);
	});

	it("uses a schema's identifier as what it expected", () => {
		const Named = Schema.Struct({ id: Schema.Number }).annotate({ identifier: "Order" });

		expect(collectValidationIssues(issueTree(Named, 42)).issues).toEqual([
			issue([], "invalid_type", "Order"),
		]);
	});
});

//#endregion

//#region What never appears

describe("collectValidationIssues: nothing from the input", () => {
	it("never quotes an input value", () => {
		const Schema1 = Schema.Struct({
			id: Schema.Number,
			name: Schema.String.check(Schema.isMinLength(64)),
		});
		const tree = issueTree(Schema1, { id: SECRET, name: SECRET }, { errors: "all" });

		expect(JSON.stringify(collectValidationIssues(tree))).not.toContain(SECRET);
	});

	it("shows a record key, which comes from the input, as [key]", () => {
		const Prices = Schema.Record(Schema.String, Schema.Number);
		const result = collectValidationIssues(issueTree(Prices, { [SECRET]: "free" }));

		expect(result.issues).toEqual([issue(["[key]"], "invalid_type", "number")]);
		expect(JSON.stringify(result)).not.toContain(SECRET);
	});

	it("keeps a declared key next to an undeclared one in the same object", () => {
		const Mixed = Schema.StructWithRest(Schema.Struct({ total: Schema.Number }), [
			Schema.Record(Schema.String, Schema.Number),
		]);
		const tree = issueTree(Mixed, { total: "x", [SECRET]: "y" }, { errors: "all" });

		// Effect checks `total` against the struct and again against the record.
		expect(collectValidationIssues(tree).issues).toEqual([
			issue(["total"], "invalid_type", "number"),
			issue(["total"], "invalid_type", "number"),
			issue(["[key]"], "invalid_type", "number"),
		]);
	});

	it("shows a key a check names from the input as [key]", () => {
		const Prices = Schema.Record(Schema.String, Schema.Number).check(
			Schema.makeFilter((prices: Record<string, number>) => {
				const first = Object.keys(prices)[0];
				return first === undefined ? true : { path: [first], issue: "too expensive" };
			}),
		);
		const result = collectValidationIssues(issueTree(Prices, { [SECRET]: 1 }));

		expect(result.issues).toEqual([issue(["[key]"], "check_failed")]);
		expect(JSON.stringify(result)).not.toContain(SECRET);
	});

	it("shows a number a check builds from a value as [key]", () => {
		const Amount = Schema.Struct({ a: Schema.Number }).check(
			Schema.makeFilter((value: { a: number }) => ({ path: [value.a], issue: "z" })),
		);
		const Lookup = Schema.Record(Schema.String, Schema.Number).check(
			Schema.makeFilter((value: Record<string, number>) => ({
				path: [value.pin ?? 0],
				issue: "z",
			})),
		);

		const amount = collectValidationIssues(issueTree(Amount, { a: 424242 }));
		const lookup = collectValidationIssues(issueTree(Lookup, { pin: 9_317 }));

		expect(amount.issues).toEqual([issue(["[key]"], "check_failed")]);
		expect(lookup.issues).toEqual([issue(["[key]"], "check_failed")]);
		expect(JSON.stringify([amount, lookup])).not.toMatch(/424242|9317/);
	});

	it("shows a declared key a check names", () => {
		const Passwords = Schema.Struct({ password: Schema.String, confirm: Schema.String }).check(
			Schema.makeFilter(
				(value: { password: string; confirm: string }) =>
					value.password === value.confirm ? true : { path: ["confirm"], issue: SECRET },
				{ expected: "matching passwords" },
			),
		);
		const result = collectValidationIssues(issueTree(Passwords, { password: "a", confirm: "b" }));

		expect(result.issues).toEqual([issue(["confirm"], "check_failed", "matching passwords")]);
		expect(JSON.stringify(result)).not.toContain(SECRET);
	});

	it("shows an unexpected key as [key]", () => {
		const Strict = Schema.Struct({ id: Schema.Number });
		const tree = issueTree(Strict, { id: 1, [SECRET]: true }, { onExcessProperty: "error" });

		const result = collectValidationIssues(tree);

		expect(result.issues).toEqual([issue(["[key]"], "unexpected_key")]);
		expect(JSON.stringify(result)).not.toContain(SECRET);
	});

	it("never quotes a custom filter message", () => {
		const Code = Schema.String.check(
			Schema.makeFilter((value: string) => value.startsWith("SKU-"), {
				message: `custom text ${SECRET}`,
			}),
		);
		const result = collectValidationIssues(issueTree(Code, "x"));

		expect(result.issues).toEqual([issue([], "check_failed")]);
		expect(JSON.stringify(result)).not.toContain(SECRET);
	});
});

//#endregion

//#region Limits

describe("collectValidationIssues: limits", () => {
	it("keeps at most 64 issues and says it left some out", () => {
		const values = Array.from({ length: 1_000 }, () => "x");
		const tree = issueTree(Schema.Array(Schema.Number), values, { errors: "all" });

		const result = collectValidationIssues(tree);

		expect(result.issues).toHaveLength(64);
		expect(result.truncated).toBe(true);
		expect(result.issues[63]).toEqual(issue([63], "invalid_type", "number"));
	});

	it("keeps exactly 64 issues without saying any were left out", () => {
		const values = Array.from({ length: 64 }, () => "x");
		const tree = issueTree(Schema.Array(Schema.Number), values, { errors: "all" });

		expect(collectValidationIssues(tree)).toMatchObject({ truncated: false });
		expect(collectValidationIssues(tree).issues).toHaveLength(64);
	});

	it("follows 15 levels of nesting (a leaf 31 nodes deep)", () => {
		// 15 levels: 15 composites and 15 pointers above the leaf.
		const { schema, value } = nested(15);

		const result = collectValidationIssues(issueTree(schema, value));

		expect(result.truncated).toBe(false);
		expect(result.issues).toEqual([issue(Array(15).fill("n"), "invalid_type", "number")]);
	});

	it("cuts a deeper tree and reports one truncated issue when nothing else is left", () => {
		const { schema, value } = nested(40);

		const result = collectValidationIssues(issueTree(schema, value));

		expect(result.truncated).toBe(true);
		expect(result.issues).toHaveLength(1);
		expect(result.issues[0]).toMatchObject({ code: "truncated", summary: SUMMARY.truncated });
		expect(result.issues[0]?.expected).toBeUndefined();
	});

	it("keeps the shallow issues next to a cut branch", () => {
		const deep = nested(40);
		const Both = Schema.Struct({ id: Schema.Number, deep: deep.schema });
		const tree = issueTree(Both, { id: "x", deep: deep.value }, { errors: "all" });

		const result = collectValidationIssues(tree);

		expect(result.truncated).toBe(true);
		expect(result.issues).toEqual([issue(["id"], "invalid_type", "number")]);
	});

	it("stops after 8,192 nodes even when no branch yields an issue", () => {
		const deep = nested(40);
		const values = Array.from({ length: 1_000 }, () => deep.value);
		const tree = issueTree(Schema.Array(deep.schema), values, { errors: "all" });

		const result = collectValidationIssues(tree);

		expect(result.truncated).toBe(true);
		expect(result.issues).toEqual([
			expect.objectContaining({ code: "truncated", summary: SUMMARY.truncated }),
		]);
	});

	it("freezes the issues and each issue's path", () => {
		const result = collectValidationIssues(issueTree(Schema.Struct({ id: Schema.Number }), {}));

		expect(Object.isFrozen(result.issues)).toBe(true);
		expect(Object.isFrozen(result.issues[0])).toBe(true);
		expect(Object.isFrozen(result.issues[0]?.path)).toBe(true);
	});
});

//#endregion

//#region Hand-built trees and other shapes

const NUMBER = Schema.Number.ast;

/** `length` `Pointer`s at index 0 above `leaf`; the leaf sits at depth `length + 1`. */
const pointerChain = (length: number, leaf: SchemaIssue.Issue): SchemaIssue.Issue => {
	let node = leaf;
	for (let level = 0; level < length; level++) node = new SchemaIssue.Pointer([0], node);
	return node;
};

const composite = (
	ast: Schema.Top["ast"],
	children: ReadonlyArray<SchemaIssue.Issue>,
): SchemaIssue.Issue => {
	const [first, ...rest] = children;
	if (first === undefined) throw new Error("a composite needs a child");
	return new SchemaIssue.Composite(ast, [first, ...rest]);
};

describe("collectValidationIssues: exact limits", () => {
	it("keeps a leaf at depth 32", () => {
		const result = collectValidationIssues(pointerChain(31, new SchemaIssue.InvalidType(NUMBER)));

		expect(result).toEqual({
			issues: [issue(Array(31).fill("[key]"), "invalid_type", "number")],
			truncated: false,
		});
	});

	it("cuts a leaf at depth 33 and reports where", () => {
		const result = collectValidationIssues(pointerChain(32, new SchemaIssue.InvalidType(NUMBER)));

		expect(result).toEqual({
			issues: [issue(Array(32).fill("[key]"), "truncated")],
			truncated: true,
		});
	});

	/**
	 * 264 branches cut at the depth limit cost 31 nodes each; with the root that
	 * is 8,185 nodes. Then `fillers` one-node issues, then a two-node issue.
	 */
	// The root, then 255 dead branches of 32 nodes each (31 visited and the one cut
	// at depth 33, which counts too): 8,161 nodes. Then `fillers` leaves, the
	// pointer to [999] and its leaf: the leaf is the 8,192nd node with 29 fillers.
	const budgetTree = (fillers: number): SchemaIssue.Issue =>
		composite(Schema.Array(Schema.Number).ast, [
			...Array.from({ length: 255 }, () => pointerChain(40, new SchemaIssue.InvalidType(NUMBER))),
			...Array.from({ length: fillers }, () => new SchemaIssue.InvalidType(Schema.String.ast)),
			new SchemaIssue.Pointer([999], new SchemaIssue.InvalidType(NUMBER)),
		]);

	it("visits the 8,192nd node", () => {
		const result = collectValidationIssues(budgetTree(29));

		expect(result.truncated).toBe(true);
		expect(result.issues).toEqual([
			...Array(29).fill(issue([], "invalid_type", "string")),
			issue([999], "invalid_type", "number"),
		]);
	});

	it("stops before the 8,193rd node", () => {
		const result = collectValidationIssues(budgetTree(30));

		expect(result.truncated).toBe(true);
		expect(result.issues).toEqual(Array(30).fill(issue([], "invalid_type", "string")));
	});

	it("keeps a path of 64 segments and cuts a longer one", () => {
		const leaf = new SchemaIssue.InvalidType(NUMBER);

		expect(
			collectValidationIssues(new SchemaIssue.Pointer(Array(64).fill(1), leaf)).issues,
		).toEqual([issue(Array(64).fill("[key]"), "invalid_type", "number")]);
		expect(collectValidationIssues(new SchemaIssue.Pointer(Array(65).fill(1), leaf))).toEqual({
			issues: [issue([], "truncated")],
			truncated: true,
		});
	});

	it("stops at 64 issues even when the rest of the tree is shallow", () => {
		const children = Array.from(
			{ length: 65 },
			(_, index) => new SchemaIssue.Pointer([index], new SchemaIssue.InvalidType(NUMBER)),
		);

		const result = collectValidationIssues(composite(Schema.Array(Schema.Number).ast, children));

		expect(result.issues.map((entry) => entry.path)).toEqual(
			Array.from({ length: 64 }, (_, index) => [index]),
		);
		expect(result.truncated).toBe(true);
	});
});

describe("collectValidationIssues: other node kinds", () => {
	it("reports forbidden", () => {
		expect(collectValidationIssues(new SchemaIssue.Forbidden({ message: SECRET })).issues).toEqual([
			issue([], "forbidden"),
		]);
	});

	it("reports one_of with the union's members", () => {
		const union = Schema.Union([Schema.String, Schema.Number]).ast;

		expect(collectValidationIssues(new SchemaIssue.OneOf(union, [])).issues).toEqual([
			issue([], "one_of", "string | number"),
		]);
	});

	it("reports invalid_value outside a check, without its message", () => {
		const result = collectValidationIssues(
			new SchemaIssue.InvalidValue({ message: SECRET }, SECRET),
		);

		expect(result.issues).toEqual([issue([], "invalid_value")]);
		expect(JSON.stringify(result)).not.toContain(SECRET);
	});

	it("reports a node kind it does not know as invalid_value without reading it", () => {
		const unknown = { _tag: "Mystery", issue: new SchemaIssue.InvalidType(NUMBER), secret: SECRET };

		const result = collectValidationIssues(unknown as unknown as SchemaIssue.Issue);

		expect(result.issues).toEqual([issue([], "invalid_value")]);
	});

	it("shows a negative or fractional index as [key], even into an array", () => {
		const leaf = new SchemaIssue.InvalidType(NUMBER);
		const Lines = Schema.Array(Schema.Number);

		expect(collectValidationIssues(new SchemaIssue.Pointer([-1, 1.5], leaf)).issues).toEqual([
			issue(["[key]", "[key]"], "invalid_type", "number"),
		]);
		expect(
			collectValidationIssues(
				composite(Lines.ast, [
					new SchemaIssue.Pointer([-1], leaf),
					new SchemaIssue.Pointer([1.5], leaf),
					new SchemaIssue.Pointer([Number.MAX_SAFE_INTEGER + 1], leaf),
				]),
			).issues,
		).toEqual([
			issue(["[key]"], "invalid_type", "number"),
			issue(["[key]"], "invalid_type", "number"),
			issue(["[key]"], "invalid_type", "number"),
		]);
	});

	it("resolves keys against the schema an encoding names", () => {
		const Shape = Schema.Struct({ total: Schema.Number });
		const leaf = new SchemaIssue.InvalidType(NUMBER);

		const result = collectValidationIssues(
			new SchemaIssue.Encoding(Shape.ast, new SchemaIssue.Pointer(["total"], leaf)),
		);

		expect(result.issues).toEqual([issue(["total"], "invalid_type", "number")]);
	});

	it("shows an undeclared symbol key as [key] and a declared one by name", () => {
		const declared = Symbol("order-id");
		const Shape = Schema.Struct({ [declared]: Schema.Number });
		const leaf = new SchemaIssue.InvalidType(NUMBER);

		const result = collectValidationIssues(
			composite(Shape.ast, [
				new SchemaIssue.Pointer([declared], leaf),
				new SchemaIssue.Pointer([Symbol(SECRET)], leaf),
			]),
		);

		expect(result.issues.map((entry) => entry.path)).toEqual([["Symbol(order-id)"], ["[key]"]]);
	});

	it("follows a several-key pointer through declared properties", () => {
		const Shape = Schema.Struct({ order: Schema.Struct({ lines: Schema.Array(Schema.Number) }) });

		const result = collectValidationIssues(
			composite(Shape.ast, [
				new SchemaIssue.Pointer(["order", "lines", 2], new SchemaIssue.InvalidType(NUMBER)),
				new SchemaIssue.Pointer(["order", SECRET], new SchemaIssue.MissingKey(undefined)),
			]),
		);

		expect(result.issues).toEqual([
			issue(["order", "lines", 2], "invalid_type", "number"),
			issue(["order", "[key]"], "missing_key"),
		]);
	});

	it("leaves expected out when describing the schema throws", () => {
		const broken = Schema.suspend((): Schema.Number => {
			throw new Error("not ready");
		});

		expect(collectValidationIssues(new SchemaIssue.InvalidType(broken.ast)).issues).toEqual([
			issue([], "invalid_type"),
		]);
	});
});

describe("collectValidationIssues: schema shapes", () => {
	it("reaches a class's fields through its encoding", () => {
		class Order extends Schema.Class<Order>("Order")({ id: Schema.Number }) {}

		expect(collectValidationIssues(issueTree(Order, { id: "x" })).issues).toEqual([
			issue(["id"], "invalid_type", "number"),
		]);
	});

	it("reports the failing member of a union of structs", () => {
		const Event = Schema.Union([
			Schema.Struct({ kind: Schema.Literal("a"), n: Schema.Number }),
			Schema.Struct({ kind: Schema.Literal("b"), s: Schema.String }),
		]);

		expect(collectValidationIssues(issueTree(Event, { kind: "a", n: "x" })).issues).toEqual([
			issue(["n"], "invalid_type", "number"),
		]);
	});

	it("names a union of structs once", () => {
		const Either = Schema.Union([
			Schema.Struct({ a: Schema.Number }),
			Schema.Struct({ b: Schema.Number }),
		]);

		expect(collectValidationIssues(issueTree(Either, 5)).issues).toEqual([
			issue([], "invalid_type", "object"),
		]);
	});

	it("reports a missing tuple element", () => {
		const Pair = Schema.Tuple([Schema.String, Schema.Number]);

		expect(collectValidationIssues(issueTree(Pair, ["a"])).issues).toEqual([
			issue([1], "missing_key"),
		]);
	});

	it("names enum members", () => {
		const Status = Schema.Enum({ Open: "open", Closed: "closed" } as const);

		expect(collectValidationIssues(issueTree(Status, "gone")).issues).toEqual([
			issue([], "invalid_type", '"open" | "closed"'),
		]);
	});

	it("follows a recursive schema", () => {
		interface Category {
			readonly name: string;
			readonly children: ReadonlyArray<Category>;
		}
		const Category: Schema.Codec<Category> = Schema.Struct({
			name: Schema.String,
			children: Schema.Array(Schema.suspend((): Schema.Codec<Category> => Category)),
		});

		const tree = issueTree(Category, { name: "a", children: [{ name: 1, children: [] }] });

		expect(collectValidationIssues(tree).issues).toEqual([
			issue(["children", 0, "name"], "invalid_type", "string"),
		]);
	});

	it("reports the issue of a suspended union member Effect tried", () => {
		// Effect cannot rule a suspended member out by type, so it decodes the value
		// with it and reports that member's own issue.
		const Lazy = Schema.Union([Schema.String, Schema.suspend(() => Schema.Number)]);

		expect(collectValidationIssues(issueTree(Lazy, true)).issues).toEqual([
			issue([], "invalid_type", "number"),
		]);
	});
});

describe("collectValidationIssues: expected text", () => {
	const literals = (count: number) =>
		Array.from({ length: count }, (_, index) => `v${index}`) as [string, ...Array<string>];

	it("names 16 union members in full", () => {
		const result = collectValidationIssues(issueTree(Schema.Literals(literals(16)), "x"));

		expect(result.issues[0]?.expected).toBe(
			literals(16)
				.map((value) => `"${value}"`)
				.join(" | "),
		);
	});

	it("names the first 16 of a larger union", () => {
		const result = collectValidationIssues(issueTree(Schema.Literals(literals(17)), "x"));

		expect(result.issues[0]?.expected).toBe(
			`${literals(16)
				.map((value) => `"${value}"`)
				.join(" | ")} | ...`,
		);
	});

	it("caps expected at 200 characters", () => {
		const Named = Schema.Struct({ id: Schema.Number }).annotate({ identifier: "I".repeat(300) });

		const expected = collectValidationIssues(issueTree(Named, 1)).issues[0]?.expected;

		expect(expected).toHaveLength(200);
		expect(expected?.endsWith("...")).toBe(true);
	});

	it("replaces characters that could break a log line", () => {
		const Named = Schema.Struct({ id: Schema.Number }).annotate({
			identifier: "Order\nForged: line",
		});

		expect(collectValidationIssues(issueTree(Named, 1)).issues[0]?.expected).toBe(
			"Order Forged: line",
		);
	});

	const expectedFor = (ast: Schema.Top["ast"]): string | undefined =>
		collectValidationIssues(new SchemaIssue.InvalidType(ast)).issues[0]?.expected;

	it("describes a suspended union member", () => {
		expect(
			expectedFor(Schema.Union([Schema.String, Schema.suspend(() => Schema.Number)]).ast),
		).toBe("string | number");
	});

	it("stops describing nested unions four levels down", () => {
		const nestedUnion = Schema.Union([
			Schema.String,
			Schema.Union([
				Schema.Number,
				Schema.Union([
					Schema.Boolean,
					Schema.Union([Schema.Null, Schema.Union([Schema.Undefined, Schema.BigInt])]),
				]),
			]),
		]);

		expect(expectedFor(nestedUnion.ast)).toBe("string | number | boolean | null | ...");
	});

	it("follows four suspended schemas and stops at the fifth", () => {
		const suspended = (levels: number): Schema.Top => {
			let schema: Schema.Top = Schema.Number;
			for (let level = 0; level < levels; level++) {
				const inner = schema;
				schema = Schema.suspend(() => inner);
			}
			return schema;
		};

		expect(expectedFor(suspended(4).ast)).toBe("number");
		expect(expectedFor(suspended(5).ast)).toBe("...");
	});
});

describe("collectValidationIssues: cuts, scopes and schema kinds", () => {
	it("reports the first cut's path when several branches are cut", () => {
		const leaf = new SchemaIssue.InvalidType(NUMBER);

		const result = collectValidationIssues(
			composite(Schema.Array(Schema.Number).ast, [
				new SchemaIssue.Pointer([0], pointerChain(40, leaf)),
				new SchemaIssue.Pointer([1], pointerChain(40, leaf)),
			]),
		);

		expect(result).toEqual({
			issues: [issue([0, ...Array(30).fill("[key]")], "truncated")],
			truncated: true,
		});
	});

	it("resolves several-key pointers through tuple elements and array rests", () => {
		const leaf = new SchemaIssue.InvalidType(NUMBER);
		const Pair = Schema.Tuple([Schema.Struct({ a: Schema.Number }), Schema.String]);
		const Lines = Schema.Array(Schema.Struct({ a: Schema.Number }));
		const Shape = Schema.Struct({ a: Schema.Number });

		expect(
			collectValidationIssues(composite(Pair.ast, [new SchemaIssue.Pointer([0, "a"], leaf)]))
				.issues,
		).toEqual([issue([0, "a"], "invalid_type", "number")]);
		expect(
			collectValidationIssues(composite(Lines.ast, [new SchemaIssue.Pointer([5, "a"], leaf)]))
				.issues,
		).toEqual([issue([5, "a"], "invalid_type", "number")]);
		expect(
			collectValidationIssues(composite(Shape.ast, [new SchemaIssue.Pointer([0], leaf)])).issues,
		).toEqual([issue(["[key]"], "invalid_type", "number")]);
	});

	/** `target` behind `levels` suspended schemas. */
	const behindSuspends = (levels: number, target: Schema.Top): Schema.Top => {
		let schema = target;
		for (let level = 0; level < levels; level++) {
			const inner = schema;
			schema = Schema.suspend(() => inner);
		}
		return schema;
	};

	it("resolves a pointer through four suspended schemas and not five", () => {
		const leaf = new SchemaIssue.InvalidType(Schema.String.ast);
		const pathThrough = (levels: number) => {
			const Shape = Schema.Struct({
				child: behindSuspends(levels, Schema.Struct({ name: Schema.String })),
			});
			return collectValidationIssues(
				composite(Shape.ast, [new SchemaIssue.Pointer(["child", "name"], leaf)]),
			).issues[0]?.path;
		};

		expect(pathThrough(4)).toEqual(["child", "name"]);
		expect(pathThrough(5)).toEqual(["child", "[key]"]);
	});

	const expectedOf = (ast: Schema.Top["ast"]): string | undefined =>
		collectValidationIssues(new SchemaIssue.InvalidType(ast)).issues[0]?.expected;

	it.each([
		["an array", Schema.Array(Schema.Number), "array"],
		["an empty struct", Schema.Struct({}), "object | array"],
		["a record", Schema.Record(Schema.String, Schema.Number), "object"],
		["null", Schema.Null, "null"],
		["undefined", Schema.Undefined, "undefined"],
		["void", Schema.Void, "void"],
		["never", Schema.Never, "never"],
		["unknown", Schema.Unknown, "unknown"],
		["any", Schema.Any, "any"],
		["boolean", Schema.Boolean, "boolean"],
		["bigint", Schema.BigInt, "bigint"],
		["symbol", Schema.Symbol, "symbol"],
		["object", Schema.ObjectKeyword, "object | array | function"],
		["a template literal", Schema.TemplateLiteral(["id-", Schema.Number]), "string"],
		["a unique symbol", Schema.UniqueSymbol(Symbol.for("tag")), "Symbol(tag)"],
		["a number literal", Schema.Literal(5), "5"],
		["a boolean literal", Schema.Literal(true), "true"],
		["a bigint literal", Schema.Literal(1n), "1"],
		[
			"a declaration with expected",
			Schema.declare((u): u is Date => u instanceof Date, { expected: "a Date" }),
			"a Date",
		],
		["a declaration without", Schema.declare((u): u is Date => u instanceof Date), "<Declaration>"],
		[
			"an annotated union",
			Schema.Union([Schema.String, Schema.Number]).annotate({ expected: "an id" }),
			"an id",
		],
		[
			"an identifier on a checked schema",
			Schema.String.check(Schema.isMinLength(1)).annotate({ identifier: "Name" }),
			"Name",
		],
	])("describes %s", (_label, schema, expected) => {
		expect(expectedOf(schema.ast)).toBe(expected);
	});

	it("names the first 16 members of a larger enum", () => {
		const members = Object.fromEntries(
			Array.from({ length: 17 }, (_, index) => [`K${index}`, `v${index}`]),
		);

		expect(expectedOf(Schema.Enum(members).ast)).toBe(
			`${Array.from({ length: 16 }, (_, index) => `"v${index}"`).join(" | ")} | ...`,
		);
	});

	it("caps a check's description at 200 characters", () => {
		const Long = Schema.String.check(Schema.makeFilter(() => false, { expected: "E".repeat(300) }));

		const expected = collectValidationIssues(issueTree(Long, "x")).issues[0]?.expected;

		expect(expected).toBe(`${"E".repeat(197)}...`);
	});
});

//#endregion

describe("collectValidationIssues: bounded work", () => {
	/** `items` behind a proxy that counts reads of its elements. */
	const counted = <A>(items: ReadonlyArray<A>) => {
		let reads = 0;
		const proxy = new Proxy(items, {
			get: (target, key, receiver) => {
				if (typeof key === "string" && /^\d+$/.test(key)) reads++;
				return Reflect.get(target, key, receiver);
			},
		});
		return { proxy, reads: (): number => reads };
	};

	it("counts nodes cut at the depth limit against the node budget", () => {
		const children = counted(
			Array.from({ length: 20_000 }, () => new SchemaIssue.InvalidType(NUMBER)),
		);
		const wide = new SchemaIssue.Composite(
			Schema.Array(Schema.Number).ast,
			children.proxy as unknown as readonly [SchemaIssue.Issue, ...SchemaIssue.Issue[]],
		);

		const result = collectValidationIssues(pointerChain(31, wide));

		expect(result).toEqual({
			issues: [issue(Array(31).fill("[key]"), "truncated")],
			truncated: true,
		});
		expect(children.reads()).toBeLessThanOrEqual(8_192);
	});

	it("cuts an over-long pointer path without resolving its keys", () => {
		const keys = counted(Array.from({ length: 100_000 }, (_, index) => index));
		const leaf = new SchemaIssue.InvalidType(NUMBER);

		const result = collectValidationIssues(
			new SchemaIssue.Pointer(keys.proxy as unknown as ReadonlyArray<PropertyKey>, leaf),
		);

		expect(result).toEqual({ issues: [issue([], "truncated")], truncated: true });
		expect(keys.reads()).toBe(0);
	});

	it("shows a number a check reported as [key], even where the schema has a place for it", () => {
		const pairWith = (index: number) =>
			Schema.Struct({
				pair: Schema.Tuple([Schema.String, Schema.String]).check(
					Schema.makeFilter(() => ({ path: [index], issue: "bad" })),
				),
			});
		const withRest = Schema.Struct({
			pair: Schema.TupleWithRest(Schema.Tuple([Schema.String]), [Schema.String]).check(
				Schema.makeFilter(() => ({ path: [6], issue: "bad" })),
			),
		});

		const past = collectValidationIssues(issueTree(pairWith(6), { pair: ["ab", "cd"] }));
		const atLength = collectValidationIssues(issueTree(pairWith(2), { pair: ["ab", "cd"] }));
		const within = collectValidationIssues(issueTree(pairWith(1), { pair: ["ab", "cd"] }));
		const rest = collectValidationIssues(issueTree(withRest, { pair: ["ab", "cd"] }));

		// A check can build a number from the value (an id, a count): nothing tells
		// it apart from a position, so none is shown.
		expect(past.issues).toEqual([issue(["pair", "[key]"], "check_failed")]);
		expect(atLength.issues).toEqual([issue(["pair", "[key]"], "check_failed")]);
		expect(within.issues).toEqual([issue(["pair", "[key]"], "check_failed")]);
		expect(rest.issues).toEqual([issue(["pair", "[key]"], "check_failed")]);
	});

	it("keeps an index the decoder reported, inside and outside a check", () => {
		const Lines = Schema.Struct({
			lines: Schema.Array(
				Schema.String.check(Schema.makeFilter((line: string) => line.length > 1)),
			).check(Schema.makeFilter((lines: ReadonlyArray<string>) => lines.length > 0)),
		});
		const Pair = Schema.Struct({
			pair: Schema.Tuple([Schema.String, Schema.Number]),
		});

		const element = collectValidationIssues(issueTree(Lines, { lines: ["ab", "c"] }));
		const typed = collectValidationIssues(issueTree(Pair, { pair: ["ab", "x"] }));

		expect(element.issues).toEqual([issue(["lines", 1], "check_failed")]);
		expect(typed.issues).toEqual([issue(["pair", 1], "invalid_type", "number")]);
	});

	it("shows a number a check reported under an array's index as [key]", () => {
		const Grid = Schema.Struct({
			rows: Schema.Array(
				Schema.Array(Schema.Number).check(
					Schema.makeFilter((row: ReadonlyArray<number>) => ({
						path: [row[0] ?? 0],
						issue: "bad",
					})),
				),
			),
		});

		const result = collectValidationIssues(
			issueTree(Grid, {
				rows: [
					[1, 2],
					[0, 3],
				],
			}),
		);

		expect(result.issues).toEqual([issue(["rows", 0, "[key]"], "check_failed")]);
	});
});

//#region On the error

describe("FetcherValidationError: issues", () => {
	const Order = Schema.Struct({ id: Schema.Number, name: Schema.String, total: Schema.Number });
	const bad = { id: "7", name: 1, total: SECRET };

	it("carries the first issue by default", async () => {
		const error = await validationFailure(Order, bad);

		expect(error.issues).toEqual([issue(["id"], "invalid_type", "number")]);
		expect(error.issuesTruncated).toBe(false);
	});

	it("carries every issue with validation: { errors: 'all' }", async () => {
		const error = await validationFailure(Order, bad, { validation: { errors: "all" } });

		expect(error.issues.map((entry) => entry.path)).toEqual([["id"], ["name"], ["total"]]);
	});

	it("puts issues, not the body or problems, in toSafeJSON", async () => {
		const error = await validationFailure(Order, bad, { validation: { errors: "all" } });

		const safe = error.toSafeJSON();

		expect(safe.issues).toEqual(error.issues);
		expect(safe.issuesTruncated).toBe(false);
		expect(JSON.stringify(safe)).not.toContain(SECRET);
		expect(safe).not.toHaveProperty("responseData");
		expect(safe).not.toHaveProperty("problems");
	});

	it("keeps problems as before for the first issue", async () => {
		const error = await validationFailure(Order, bad);

		expect(error.problems.length).toBeGreaterThan(0);
		expect(error.problems).toContain("id");
	});

	it("caps problems at 8 KiB and issues at 64 for a large failing body", async () => {
		const values = Array.from({ length: 50_000 }, (_, index) => `bad-${index}`);

		const error = await validationFailure(Schema.Array(Schema.Number), values, {
			validation: { errors: "all" },
		});

		expect(error.issues).toHaveLength(64);
		expect(error.issuesTruncated).toBe(true);
		expect(error.problems).toHaveLength(8_192);
		expect(error.toSafeJSON()).toMatchObject({ issuesTruncated: true });
		expect(error.toSafeJSON().issues).toHaveLength(64);
	});

	it("stops at the first issue of a large failing body by default", async () => {
		const values = Array.from({ length: 50_000 }, (_, index) => `bad-${index}`);

		const error = await validationFailure(Schema.Array(Schema.Number), values);

		expect(error.issues).toEqual([issue([0], "invalid_type", "number")]);
		expect(error.issuesTruncated).toBe(false);
	});

	it("gives a hand-built error no issues", () => {
		const error = new FetcherValidationError("bad", URL, "problems", null);

		expect(error.issues).toEqual([]);
		expect(error.issuesTruncated).toBe(false);
		expect(error.toSafeJSON()).toMatchObject({ issues: [], issuesTruncated: false });
	});

	it("accepts issues passed to the constructor, frozen", () => {
		const given = [issue(["id"], "missing_key")];

		const error = new FetcherValidationError("bad", URL, "problems", null, 1, {
			issues: given,
			issuesTruncated: true,
		});

		expect(error.issues).toEqual(given);
		expect(Object.isFrozen(error.issues)).toBe(true);
		expect(Object.isFrozen(error.issues[0])).toBe(true);
		expect(Object.isFrozen(error.issues[0]?.path)).toBe(true);
		expect(error.issuesTruncated).toBe(true);
		expect(error.toSafeJSON()).toMatchObject({ issues: given, issuesTruncated: true });
	});

	it("keeps at most 64 issues passed to the constructor and marks the rest as left out", () => {
		const make = (count: number, issuesTruncated?: boolean) =>
			new FetcherValidationError("bad", URL, "problems", null, 1, {
				issues: Array.from({ length: count }, (_, index) => ({
					path: [index],
					code: "invalid_type" as const,
					summary: SUMMARY.invalid_type,
				})),
				...(issuesTruncated === undefined ? {} : { issuesTruncated }),
			});

		const over = make(70);
		const exact = make(64);
		const overButFalse = make(70, false);

		expect(over.issues).toHaveLength(64);
		expect(over.issues[63]?.path).toEqual([63]);
		expect(over.issuesTruncated).toBe(true);
		expect(over.toSafeJSON().issues).toHaveLength(64);
		expect(over.toSafeJSON().issuesTruncated).toBe(true);
		expect(exact.issues).toHaveLength(64);
		expect(exact.issuesTruncated).toBe(false);
		expect(overButFalse.issuesTruncated).toBe(true);
	});

	it("copies only the documented fields of issues passed to the constructor", () => {
		const leaky = {
			path: ["id", { secret: SECRET } as unknown as string],
			code: "missing_key" as const,
			summary: SUMMARY.missing_key,
			input: SECRET,
		};
		const described = {
			path: [],
			code: "invalid_type" as const,
			expected: "number",
			summary: SUMMARY.invalid_type,
			extra: SECRET,
		};

		const error = new FetcherValidationError("bad", URL, "problems", null, 1, {
			issues: [leaky, described],
		});

		expect(Object.keys(error.issues[0] ?? {})).toEqual(["path", "code", "summary"]);
		expect(error.issues[0]?.path).toEqual(["id", "[key]"]);
		expect(Object.keys(error.issues[1] ?? {})).toEqual(["path", "code", "expected", "summary"]);
		expect(JSON.stringify(error.toSafeJSON())).not.toContain(SECRET);
	});

	it("holds issues passed to the constructor to the collector's bounds", () => {
		const forged = {
			path: ["id"],
			code: "missing_key" as const,
			summary: `Customer ${SECRET} is missing`,
		};
		const verbose = {
			path: [],
			code: "invalid_type" as const,
			expected: `${"E".repeat(300)}\n${SECRET}`,
			summary: SUMMARY.invalid_type,
		};
		const deep = {
			path: Array.from({ length: 100 }, (_, index) => `k${index}`),
			code: "invalid_value" as const,
			summary: SUMMARY.invalid_value,
		};
		const odd = {
			path: [-1, 1.5, Number.NaN, 2 ** 60, 3, "x"],
			code: "invalid_value" as const,
			summary: SUMMARY.invalid_value,
		};

		const error = new FetcherValidationError("bad", URL, "problems", null, 1, {
			issues: [forged, verbose, deep, odd],
		});
		const [first, second, third, fourth] = error.issues;

		expect(first).toEqual(issue(["id"], "missing_key"));
		expect(second?.expected).toHaveLength(200);
		expect(second?.expected?.endsWith("...")).toBe(true);
		expect(third?.path).toHaveLength(64);
		expect(third?.path[63]).toBe("k63");
		expect(fourth?.path).toEqual(["[key]", "[key]", "[key]", "[key]", 3, "x"]);
		expect(error.issuesTruncated).toBe(true);
		expect(error.toSafeJSON().issuesTruncated).toBe(true);
		expect(JSON.stringify(error.toSafeJSON())).not.toContain(SECRET);
	});

	it("copies an issue the collector built unchanged, without marking anything left out", () => {
		const Order = Schema.Struct({ id: Schema.Number, name: Schema.String });
		const collected = collectValidationIssues(
			issueTree(Order, { id: "7", name: 1 }, { errors: "all" }),
		);

		const error = new FetcherValidationError("bad", URL, "problems", null, 1, {
			issues: collected.issues,
		});

		expect(error.issues).toEqual(collected.issues);
		expect(error.issuesTruncated).toBe(false);
	});

	it("drops entries passed to the constructor that are not issues, and says so", () => {
		const throwing = {
			get path(): ReadonlyArray<string> {
				throw new Error(SECRET);
			},
			code: "missing_key" as const,
			summary: SUMMARY.missing_key,
		};
		const unknownCode = { path: ["id"], code: "leaked", summary: SECRET };
		const { proxy, revoke } = Proxy.revocable({}, {});
		revoke();
		const given = [
			throwing,
			unknownCode,
			proxy,
			{ path: ["id"], code: "missing_key" as const, summary: SUMMARY.missing_key },
		] as unknown as ReadonlyArray<ValidationIssue>;

		const error = new FetcherValidationError("bad", URL, "problems", null, 1, { issues: given });

		expect(error.issues).toEqual([issue(["id"], "missing_key")]);
		expect(error.issuesTruncated).toBe(true);
		expect(JSON.stringify(error.toSafeJSON())).not.toContain(SECRET);
	});

	it("skips entries that are not objects among issues passed to the constructor", () => {
		const given = [
			null,
			"not an issue",
			{ path: ["id"], code: "missing_key" as const, summary: SUMMARY.missing_key },
		] as unknown as ReadonlyArray<ValidationIssue>;

		const error = new FetcherValidationError("bad", URL, "problems", null, 1, { issues: given });

		expect(error.issues).toEqual([issue(["id"], "missing_key")]);
		expect(error.issuesTruncated).toBe(true);
	});

	it("keeps 3.x code that builds a safe JSON object compiling", () => {
		const legacy: FetcherValidationErrorSafeJSON = {
			_tag: "FetcherValidationError",
			kind: "validation",
			message: "bad",
			url: URL,
		};
		const fromError = new FetcherValidationError("bad", URL, "problems", null, 1).toSafeJSON();
		const issues: ReadonlyArray<ValidationIssue> = fromError.issues;
		const truncated: boolean = fromError.issuesTruncated;

		expect(legacy.issues).toBeUndefined();
		expect(issues).toEqual([]);
		expect(truncated).toBe(false);
	});

	it("copies issues passed to the constructor and leaves them unfrozen", () => {
		const given = [
			{ path: ["id"], code: "missing_key" as const, summary: "A required key is missing" },
		];

		const error = new FetcherValidationError("bad", URL, "problems", null, 1, { issues: given });

		expect(error.issues).not.toBe(given);
		expect(error.issues[0]).not.toBe(given[0]);
		expect(error.issues[0]?.path).not.toBe(given[0]?.path);
		expect(Object.isFrozen(given)).toBe(false);
		expect(Object.isFrozen(given[0])).toBe(false);
		expect(Object.isFrozen(given[0]?.path)).toBe(false);
	});

	it("reports no issues when the schema throws instead of reporting", async () => {
		const Broken = Schema.String.check(
			Schema.makeFilter((): boolean => {
				throw new Error("filter not ready");
			}),
		);

		const error = await validationFailure(Broken, "abc");

		expect(error.issues).toEqual([]);
		expect(error.issuesTruncated).toBe(false);
		expect(error.problems).toContain("filter not ready");
	});
});

//#endregion

//#region The option

const revokedProxy = (): object => {
	const { proxy, revoke } = Proxy.revocable({}, {});
	revoke();
	return proxy;
};

describe("validation option", () => {
	const Order = Schema.Struct({ id: Schema.Number, name: Schema.String });

	it("rejects a validation option whose getter throws, before sending, and calls onError", async () => {
		const client = countingClient({ id: 1, name: "a" });
		const seen: unknown[] = [];
		const options = {
			schema: Order,
			onError: (error: unknown) => {
				seen.push(error);
			},
			get validation(): never {
				throw new Error(SECRET);
			},
		};

		const exit = await Effect.runPromise(
			Effect.exit(Effect.provide(fetcher(URL, "GET", options), client.layer)),
		);

		if (!Exit.isFailure(exit)) throw new Error("expected the call to fail");
		const reason = exit.cause.reasons.find((candidate) => candidate._tag === "Fail");
		expect(reason?._tag).toBe("Fail");
		const error = reason?._tag === "Fail" ? reason.error : undefined;
		expect(error).toMatchObject({ kind: "rejected", reason: "invalid-option" });
		expect(error?.message).toBe(
			'Invalid option "validation": expected { errors?: "first" | "all" }, got a value that cannot be read',
		);
		expect(error?.message).not.toContain(SECRET);
		expect(client.sent()).toBe(0);
		expect(seen).toHaveLength(1);
	});

	it.each([
		["a string", "all", '"all"'],
		["null", null, "null"],
		["an array", [], "array"],
		["a function", () => "all", "function"],
		["an unknown errors value", { errors: "every" }, '{ errors: "every" }'],
		["a non-string errors value", { errors: true }, "{ errors: boolean }"],
		["a null errors value", { errors: null }, "{ errors: null }"],
		["false", false, "boolean"],
		["zero", 0, "number"],
		["an empty string", "", '""'],
		[
			"a 32-character errors value, whole",
			{ errors: "x".repeat(32) },
			`{ errors: "${"x".repeat(32)}" }`,
		],
		[
			"a 33-character errors value, cut",
			{ errors: "x".repeat(33) },
			`{ errors: "${"x".repeat(32)}"... }`,
		],
		["a revoked proxy as errors", { errors: revokedProxy() }, "{ errors: object }"],
		["a revoked proxy", revokedProxy(), "an object whose errors cannot be read"],
	])("rejects %s before sending", async (_label, value, shown) => {
		const client = countingClient({ id: 1, name: "a" });

		const error = await rejection(
			Order,
			{ id: 1, name: "a" },
			{ validation: value as FetcherOptions<unknown>["validation"] },
			client.layer,
		);

		expect(client.sent()).toBe(0);
		expect(error).toMatchObject({ kind: "rejected", reason: "invalid-option" });
		expect(error.message).toBe(
			`Invalid option "validation": expected { errors?: "first" | "all" }, got ${shown}`,
		);
	});

	it("rejects an object whose errors getter throws", async () => {
		const hostile = {
			get errors(): "all" {
				throw new Error("boom");
			},
		};

		const error = await rejection(Order, { id: 1, name: "a" }, { validation: hostile });

		expect(error).toMatchObject({ kind: "rejected", reason: "invalid-option" });
		expect(error.message).toBe(
			'Invalid option "validation": expected { errors?: "first" | "all" }, got an object whose errors cannot be read',
		);
	});

	it("reads errors once, before sending", async () => {
		let reads = 0;
		const flipping = {
			get errors(): "first" | "all" {
				reads++;
				return reads === 1 ? "all" : ("never" as "all");
			},
		};

		const error = await validationFailure(Order, { id: "x", name: 1 }, { validation: flipping });

		expect(reads).toBe(1);
		expect(error.issues).toHaveLength(2);
	});

	it.each([
		["an empty object", {}],
		["errors: first", { errors: "first" as const }],
		["undefined errors", { errors: undefined }],
	])("treats %s as the default", async (_label, value) => {
		const error = await validationFailure(Order, { id: "x", name: 1 }, { validation: value });

		expect(error.issues).toEqual([issue(["id"], "invalid_type", "number")]);
	});

	it("checks the option without a schema too", async () => {
		const exit = await Effect.runPromise(
			Effect.exit(
				Effect.provide(
					fetcher(URL, "GET", { validation: "all" as unknown as FetcherOptions["validation"] }),
					jsonClient({}),
				),
			),
		);

		expect(Exit.isFailure(exit)).toBe(true);
		if (Exit.isFailure(exit)) {
			expect(Cause.squash(exit.cause)).toMatchObject({
				kind: "rejected",
				reason: "invalid-option",
			});
		}
	});

	it("leaves problems whole with errors: first", async () => {
		const long = Array.from({ length: 400 }, (_, index) => `member-${index}-${"y".repeat(20)}`);
		const OneOfMany = Schema.Literals(long as [string, ...Array<string>]);

		const first = await validationFailure(OneOfMany, "nope");
		const all = await validationFailure(OneOfMany, "nope", { validation: { errors: "all" } });

		expect(first.problems.length).toBeGreaterThan(8_192);
		expect(all.problems.length).toBe(8_192);
		expect(all.problems.endsWith("...")).toBe(true);
	});
});

//#endregion
