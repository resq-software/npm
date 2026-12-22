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
 * Structured validation issues: Effect's schema issue tree turned into a short,
 * flat list that is safe to log.
 *
 * Each issue names where the problem is (`path`), what kind it is (`code`, a
 * closed set), what the schema expected when the schema says so (`expected`),
 * and a fixed sentence per code (`summary`). Nothing in an issue comes from the
 * response: no input value, no message a custom filter built, and no property
 * key the schema does not declare (such a key shows as `[key]`).
 *
 * The walk is bounded three ways, so a large or deeply nested failure costs a
 * fixed amount of work: at most 64 issues, 32 issue-tree nodes deep (about two
 * per level of nesting), and 8,192 nodes in all.
 *
 * @module
 */

import type { SchemaAST, SchemaIssue } from "effect";
import { messageExcerpt } from "./error-text.js";

//#region Types

/**
 * What kind of problem a {@link ValidationIssue} reports. A closed set:
 *
 * - `invalid_type`: the value has the wrong type (a string where the schema
 *   wants a number, a value no member of a union accepts).
 * - `invalid_value`: the value has the right type but is not allowed (a failed
 *   transformation, for example).
 * - `check_failed`: a check on the value failed (`isMinLength`, a custom filter).
 * - `missing_key`: a required key or tuple element is missing.
 * - `unexpected_key`: a key the schema does not allow, reported only by a
 *   schema whose own parse options reject excess keys (the fetcher sets none).
 * - `forbidden`: the schema cannot process the value (an asynchronous step run
 *   synchronously, for example).
 * - `one_of`: the value matches more than one member of an exclusive union.
 * - `truncated`: the issue tree was cut at a limit before any other issue was
 *   found.
 */
export type ValidationIssueCode =
	| "invalid_type"
	| "invalid_value"
	| "check_failed"
	| "missing_key"
	| "unexpected_key"
	| "forbidden"
	| "one_of"
	| "truncated";

/**
 * One problem a schema found in a response body, safe to log: it carries no
 * part of the body.
 */
export interface ValidationIssue {
	/**
	 * Where the problem is: property names the schema declares, indexes the
	 * decoder reported into array and tuple schemas, and `"[key]"` for any other
	 * key (a record key, an excess key, any number in a custom check's own path),
	 * which may come from the response. Empty for the body itself; at most 64
	 * segments.
	 */
	readonly path: ReadonlyArray<string | number>;
	readonly code: ValidationIssueCode;
	/**
	 * What the schema expected, from the schema itself: its `identifier`
	 * annotation, a type name such as `number`, a union's members, or a check's
	 * own description. Left out when the schema gives none, and never built
	 * from the response or from a custom filter's message. At most 200
	 * characters.
	 */
	readonly expected?: string;
	/** A fixed sentence for {@link code}. */
	readonly summary: string;
}

/**
 * What {@link collectValidationIssues} returns.
 *
 * @internal
 */
export interface CollectedValidationIssues {
	/** At most {@link MAX_VALIDATION_ISSUES} issues, in the tree's order. */
	readonly issues: ReadonlyArray<ValidationIssue>;
	/** Whether the walk stopped at a limit and left part of the tree out. */
	readonly truncated: boolean;
}

/** An issue node still to visit, with what its ancestors established. */
interface NodeFrame {
	readonly kind: "node";
	readonly issue: SchemaIssue.Issue;
	/** 1 for the root. */
	readonly depth: number;
	readonly path: ReadonlyArray<string | number>;
	/** The schema the node's `Pointer` keys are looked up in. */
	readonly scope: SchemaAST.AST | undefined;
	/** The nearest enclosing check, which an `InvalidValue` below it failed. */
	readonly filter: SchemaAST.Filter<unknown> | undefined;
	/**
	 * Whether the node is part of a check's own report (below a `Filter`), whose
	 * path keys the check chose and may have built from the response.
	 */
	readonly custom: boolean;
}

/**
 * The children of one node still to visit, from `next` on. Visiting them one
 * at a time keeps the stack small however many children a node has.
 */
interface ChildrenFrame {
	readonly kind: "children";
	readonly issues: ReadonlyArray<SchemaIssue.Issue>;
	readonly next: number;
	readonly depth: number;
	readonly path: ReadonlyArray<string | number>;
	readonly scope: SchemaAST.AST | undefined;
	readonly filter: SchemaAST.Filter<unknown> | undefined;
	readonly custom: boolean;
}

type Frame = NodeFrame | ChildrenFrame;

//#endregion

//#region Constants

/** Most issues kept. */
export const MAX_VALIDATION_ISSUES = 64;

/** Deepest issue-tree node visited; the root is at depth 1. */
export const MAX_ISSUE_DEPTH = 32;

/** Most issue-tree nodes visited in one walk. */
export const MAX_ISSUE_NODES = 8_192;

/** The path segment that stands for a key the schema does not declare. */
export const UNDECLARED_KEY = "[key]";

/** Longest path kept; a deeper `Pointer` is cut like a node past the depth limit. */
const MAX_PATH_SEGMENTS = 64;

/** Most characters of an `expected` description, the `...` that marks a cut included. */
const MAX_EXPECTED_CHARS = 200;

const CUT_MARK = "...";

/** Most union members named in an `expected` description. */
const MAX_UNION_MEMBERS = 16;

/** Deepest nesting of unions and suspended schemas an `expected` description follows. */
const MAX_EXPECTED_DEPTH = 4;

const SUMMARIES: Readonly<Record<ValidationIssueCode, string>> = Object.freeze({
	invalid_type: "The value has the wrong type",
	invalid_value: "The value is not allowed",
	check_failed: "The value failed a check",
	missing_key: "A required key is missing",
	unexpected_key: "The key is not allowed",
	forbidden: "The value cannot be processed",
	one_of: "The value matches more than one member of a union",
	truncated: "Further issues were left out at the package's limits",
});

//#endregion

//#region Expected

/** The annotations Effect reads a schema's identifier from. */
const identifierOf = (ast: SchemaAST.AST): string | undefined => {
	const checks = ast.checks;
	const annotations =
		checks === undefined ? ast.annotations : checks[checks.length - 1]?.annotations;
	const identifier = annotations?.identifier;
	return typeof identifier === "string" ? identifier : undefined;
};

/** The `expected` annotation of a union or a declaration. */
const expectedAnnotationOf = (ast: SchemaAST.AST): string | undefined => {
	const expected = ast.annotations?.expected;
	return typeof expected === "string" ? expected : undefined;
};

const describeMembers = (members: ReadonlyArray<string>, total: number): string => {
	const unique = [...new Set(members)];
	return total > MAX_UNION_MEMBERS ? `${unique.join(" | ")} | ${CUT_MARK}` : unique.join(" | ");
};

/**
 * Describes what `ast` accepts the way Effect's own messages do, from the
 * schema alone. Bounded: unions name at most {@link MAX_UNION_MEMBERS} members
 * and nesting is followed {@link MAX_EXPECTED_DEPTH} deep.
 */
const describe = (ast: SchemaAST.AST, depth: number): string => {
	const identifier = identifierOf(ast);
	if (identifier !== undefined) return identifier;
	switch (ast._tag) {
		case "Declaration":
			return expectedAnnotationOf(ast) ?? "<Declaration>";
		case "Null":
			return "null";
		case "Undefined":
			return "undefined";
		case "Void":
			return "void";
		case "Never":
			return "never";
		case "Any":
			return "any";
		case "Unknown":
			return "unknown";
		case "ObjectKeyword":
			return "object | array | function";
		case "String":
		case "TemplateLiteral":
			return "string";
		case "Number":
			return "number";
		case "Boolean":
			return "boolean";
		case "BigInt":
			return "bigint";
		case "Symbol":
			return "symbol";
		case "UniqueSymbol":
			return String(ast.symbol);
		case "Literal":
			return typeof ast.literal === "string" ? JSON.stringify(ast.literal) : String(ast.literal);
		case "Enum":
			return describeMembers(
				ast.enums.slice(0, MAX_UNION_MEMBERS).map(([, value]) => JSON.stringify(value)),
				ast.enums.length,
			);
		case "Arrays":
			return "array";
		case "Objects":
			return ast.propertySignatures.length === 0 && ast.indexSignatures.length === 0
				? "object | array"
				: "object";
		case "Union": {
			const annotated = expectedAnnotationOf(ast);
			if (annotated !== undefined) return annotated;
			if (ast.types.length === 0) return "never";
			if (depth >= MAX_EXPECTED_DEPTH) return CUT_MARK;
			return describeMembers(
				ast.types.slice(0, MAX_UNION_MEMBERS).map((member) => describe(member, depth + 1)),
				ast.types.length,
			);
		}
		case "Suspend":
			return depth >= MAX_EXPECTED_DEPTH ? CUT_MARK : describe(ast.thunk(), depth + 1);
		default:
			// A schema kind this package does not know (a newer Effect).
			return "unknown";
	}
};

/** `text` capped at {@link MAX_EXPECTED_CHARS} with characters that could break a log line replaced. */
const capExpected = (text: string): string =>
	messageExcerpt(text, MAX_EXPECTED_CHARS - CUT_MARK.length);

/**
 * What the schema expected, capped; `undefined` when describing the schema
 * throws (a suspended schema whose thunk fails, for example).
 */
const expectedOf = (ast: SchemaAST.AST): string | undefined => {
	try {
		return capExpected(describe(ast, 0));
	} catch {
		return undefined;
	}
};

/** A check's own description (`expected`), never its custom message. */
const checkExpectedOf = (filter: SchemaAST.Filter<unknown>): string | undefined => {
	const expected = filter.annotations?.expected;
	return typeof expected === "string" ? capExpected(expected) : undefined;
};

//#endregion

//#region Paths

/** `ast` with suspended schemas resolved, or `undefined` when that fails. */
const resolveSuspended = (ast: SchemaAST.AST | undefined): SchemaAST.AST | undefined => {
	let current = ast;
	for (let step = 0; current?._tag === "Suspend"; step++) {
		if (step >= MAX_EXPECTED_DEPTH) return undefined;
		try {
			current = current.thunk();
		} catch {
			return undefined;
		}
	}
	return current;
};

/**
 * One `Pointer` key as it may be shown, and the schema of the value it leads
 * to. A key is shown when `scope` declares it: a property of a struct, or an
 * index into an array or tuple schema that the decoder itself reported. Any
 * other key may have come from the response (a record key, or a number a custom
 * check built from a value) and shows as `[key]`.
 *
 * @param custom - Whether the key is part of a check's own report. Its numbers
 *   show as `[key]` even where the schema has a place for them: a check can
 *   build one from the value (an id, a count), and nothing tells it apart from
 *   a position.
 */
const resolveKey = (
	scope: SchemaAST.AST | undefined,
	key: PropertyKey,
	custom: boolean,
): { readonly segment: string | number; readonly scope: SchemaAST.AST | undefined } => {
	const resolved = resolveSuspended(scope);
	if (typeof key === "number") {
		// An index is shown only when the decoder reported it and the schema has a
		// place for it: a declared tuple element, or any index when there is a rest
		// (every array schema has one).
		return !custom &&
			resolved?._tag === "Arrays" &&
			Number.isSafeInteger(key) &&
			key >= 0 &&
			(key < resolved.elements.length || resolved.rest.length > 0)
			? { segment: key, scope: resolved.elements[key] ?? resolved.rest[0] }
			: { segment: UNDECLARED_KEY, scope: undefined };
	}
	if (resolved?._tag === "Objects") {
		const property = resolved.propertySignatures.find((signature) => signature.name === key);
		if (property !== undefined) {
			return { segment: typeof key === "symbol" ? String(key) : key, scope: property.type };
		}
	}
	return { segment: UNDECLARED_KEY, scope: undefined };
};

const extendPath = (
	path: ReadonlyArray<string | number>,
	keys: ReadonlyArray<PropertyKey>,
	scope: SchemaAST.AST | undefined,
	custom: boolean,
): { readonly path: ReadonlyArray<string | number>; readonly scope: SchemaAST.AST | undefined } => {
	const segments: Array<string | number> = [...path];
	let current = scope;
	for (const key of keys) {
		const next = resolveKey(current, key, custom);
		segments.push(next.segment);
		current = next.scope;
	}
	return { path: segments, scope: current };
};

//#endregion

//#region Collect

const makeIssue = (
	path: ReadonlyArray<string | number>,
	code: ValidationIssueCode,
	expected?: string,
): ValidationIssue =>
	Object.freeze({
		path: Object.freeze([...path]),
		code,
		...(expected === undefined ? {} : { expected }),
		summary: SUMMARIES[code],
	});

/**
 * The issue a leaf node reports, or `undefined` for a node with children (whose
 * children the walk visits instead).
 */
const leafIssue = (frame: NodeFrame): ValidationIssue | undefined => {
	const { issue, path } = frame;
	switch (issue._tag) {
		case "InvalidType":
			return makeIssue(path, "invalid_type", expectedOf(issue.ast));
		case "InvalidValue":
			return frame.filter === undefined
				? makeIssue(path, "invalid_value")
				: makeIssue(path, "check_failed", checkExpectedOf(frame.filter));
		case "MissingKey":
			return makeIssue(path, "missing_key");
		case "UnexpectedKey":
			return makeIssue(path, "unexpected_key");
		case "Forbidden":
			return makeIssue(path, "forbidden");
		case "OneOf":
			return makeIssue(path, "one_of", expectedOf(issue.ast));
		case "AnyOf":
			// A union none of whose members took the value reports what it accepts;
			// one whose members failed further in reports their issues instead.
			return issue.issues.length === 0
				? makeIssue(path, "invalid_type", expectedOf(issue.ast))
				: undefined;
		case "Pointer":
		case "Composite":
		case "Encoding":
		case "Filter":
			return undefined;
		default:
			// A node kind this package does not know (a newer Effect): reported without
			// looking inside, so nothing unknown is read from it.
			return makeIssue(path, "invalid_value");
	}
};

/**
 * Turns Effect's schema issue tree into at most {@link MAX_VALIDATION_ISSUES}
 * log-safe {@link ValidationIssue}s, in the tree's order.
 *
 * The walk visits at most {@link MAX_ISSUE_NODES} nodes and none deeper than
 * {@link MAX_ISSUE_DEPTH}. When it stops at a limit, `truncated` is `true`; if
 * it found no issue by then, the result holds a single `truncated` issue at the
 * path where the walk was first cut.
 *
 * The result, each issue and each path are frozen.
 *
 * @param root - The `issue` of the `SchemaError` a decode failed with.
 * @internal
 */
export const collectValidationIssues = (root: SchemaIssue.Issue): CollectedValidationIssues => {
	const issues: ValidationIssue[] = [];
	const stack: Frame[] = [
		{
			kind: "node",
			issue: root,
			depth: 1,
			path: [],
			scope: undefined,
			filter: undefined,
			custom: false,
		},
	];
	let visited = 0;
	let truncated = false;
	let cutAt: ReadonlyArray<string | number> | undefined;
	const cut = (path: ReadonlyArray<string | number>): void => {
		truncated = true;
		cutAt ??= path;
	};

	for (let frame = stack.pop(); frame !== undefined; frame = stack.pop()) {
		if (frame.kind === "children") {
			const { issues: children, next, ...context } = frame;
			const child = children[next];
			if (next + 1 < children.length) stack.push({ ...frame, next: next + 1 });
			if (child !== undefined) stack.push({ ...context, kind: "node", issue: child });
			continue;
		}
		if (issues.length >= MAX_VALIDATION_ISSUES || visited >= MAX_ISSUE_NODES) {
			cut(frame.path);
			break;
		}
		// A node cut at the depth limit counts too, so a wide node just past the limit
		// cannot make the walk step through every child.
		visited++;
		if (frame.depth > MAX_ISSUE_DEPTH) {
			cut(frame.path);
			continue;
		}

		const leaf = leafIssue(frame);
		if (leaf !== undefined) {
			issues.push(leaf);
			continue;
		}
		const { issue, path, scope, filter, custom } = frame;
		const depth = frame.depth + 1;
		switch (issue._tag) {
			case "Pointer": {
				// Checked before any key is resolved: a custom check can return a path of
				// any length, and each key becomes one segment.
				if (path.length + issue.path.length > MAX_PATH_SEGMENTS) {
					cut(path);
					break;
				}
				const next = extendPath(path, issue.path, scope, custom);
				stack.push({
					kind: "node",
					issue: issue.issue,
					depth,
					path: next.path,
					scope: next.scope,
					filter,
					custom,
				});
				break;
			}
			case "Composite":
			case "AnyOf":
				stack.push({
					kind: "children",
					issues: issue.issues,
					next: 0,
					depth,
					path,
					scope: issue.ast,
					filter,
					custom,
				});
				break;
			case "Encoding":
				stack.push({
					kind: "node",
					issue: issue.issue,
					depth,
					path,
					scope: issue.ast,
					filter,
					custom,
				});
				break;
			case "Filter":
				// Everything below is what the check returned, so its numbers are its own.
				stack.push({
					kind: "node",
					issue: issue.issue,
					depth,
					path,
					scope,
					filter: issue.filter,
					custom: true,
				});
				break;
		}
	}

	if (truncated && issues.length === 0) issues.push(makeIssue(cutAt ?? [], "truncated"));
	return Object.freeze({ issues: Object.freeze(issues), truncated });
};

//#endregion

//#region Copy

/**
 * One path segment of an issue handed to the error's constructor: a string, or
 * an index (a non-negative safe integer). Anything else shows as `[key]`.
 */
const copySegment = (segment: unknown): string | number =>
	typeof segment === "string" ||
	(typeof segment === "number" && Number.isSafeInteger(segment) && segment >= 0)
		? segment
		: UNDECLARED_KEY;

/**
 * An `expected` handed to the error's constructor, held to the collector's
 * bounds. Text within them is only cleaned, so an issue the collector built
 * (already capped) is copied unchanged.
 */
const copyExpected = (text: string): string =>
	text.length <= MAX_EXPECTED_CHARS ? messageExcerpt(text, MAX_EXPECTED_CHARS) : capExpected(text);

/**
 * One issue handed to the error's constructor, held to the bounds the collector
 * keeps: only the documented fields (an issue built by hand can carry others,
 * an input value say, that `toSafeJSON()` would otherwise log), a known `code`
 * with its fixed `summary`, `expected` capped, and at most
 * {@link MAX_PATH_SEGMENTS} path segments. `undefined` for an entry that is not
 * an issue (not an object, an unknown code, a field that cannot be read); `cut`
 * when its path was shortened.
 */
const copyIssue = (
	entry: unknown,
): { readonly issue: ValidationIssue; readonly cut: boolean } | undefined => {
	if (typeof entry !== "object" || entry === null) return undefined;
	try {
		const { path, code, expected } = entry as Readonly<Record<string, unknown>>;
		if (typeof code !== "string" || !Object.hasOwn(SUMMARIES, code)) return undefined;
		const known = code as ValidationIssueCode;
		const segments: ReadonlyArray<unknown> = Array.isArray(path)
			? path.slice(0, MAX_PATH_SEGMENTS + 1)
			: [];
		return {
			issue: Object.freeze({
				path: Object.freeze(segments.slice(0, MAX_PATH_SEGMENTS).map(copySegment)),
				code: known,
				...(typeof expected === "string" ? { expected: copyExpected(expected) } : {}),
				summary: SUMMARIES[known],
			}),
			cut: segments.length > MAX_PATH_SEGMENTS,
		};
	} catch {
		// A getter that throws, or a revoked `Proxy`.
		return undefined;
	}
};

/**
 * The issues a {@link FetcherValidationError} keeps from its constructor's
 * metadata: at most {@link MAX_VALIDATION_ISSUES}, each copied by
 * {@link copyIssue}, frozen. `truncated` is `true` when `givenTruncated` is, or
 * when anything was left out: entries past the limit, entries that are not
 * issues, or path segments past the limit.
 *
 * @internal
 */
export const copyValidationIssues = (
	given: ReadonlyArray<ValidationIssue> | undefined,
	givenTruncated: boolean | undefined,
): CollectedValidationIssues => {
	let list: ReadonlyArray<unknown>;
	try {
		list = Array.isArray(given) ? given.slice(0, MAX_VALIDATION_ISSUES + 1) : [];
	} catch {
		return Object.freeze({ issues: Object.freeze([]), truncated: true });
	}
	let truncated = givenTruncated === true || list.length > MAX_VALIDATION_ISSUES;
	const issues: ValidationIssue[] = [];
	for (const entry of list.slice(0, MAX_VALIDATION_ISSUES)) {
		const copied = copyIssue(entry);
		if (copied === undefined || copied.cut) truncated = true;
		if (copied !== undefined) issues.push(copied.issue);
	}
	return Object.freeze({ issues: Object.freeze(issues), truncated });
};

//#endregion
