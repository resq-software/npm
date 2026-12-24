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

// `endpoint()`: every rule a contract must meet is checked when it is built,
// so a contract that could send a request outside its template never exists.

import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import { empty, endpoint, json } from "../src/endpoint/index.js";

//#region Helpers

const Item = Schema.Struct({ id: Schema.String });

/** Builds an endpoint from a definition the type checker would refuse. */
const build = (definition: unknown) => () => endpoint(definition as never);

const minimal = { method: "GET", path: "/items", responses: { 200: json(Item) } };

//#endregion

describe("endpoint – what it builds", () => {
	it("keeps the definition, frozen", () => {
		const getItem = endpoint({
			method: "GET",
			path: "/items/:id",
			params: { id: Schema.String },
			query: { full: Schema.optionalKey(Schema.Boolean) },
			responses: { 200: json(Item), 304: empty() },
		});
		expect(getItem._tag).toBe("Endpoint");
		expect(getItem.method).toBe("GET");
		expect(getItem.path).toBe("/items/:id");
		expect(Object.keys(getItem.params)).toEqual(["id"]);
		expect(Object.keys(getItem.responses)).toEqual(["200", "304"]);
		expect(Object.isFrozen(getItem)).toBe(true);
		expect(Object.isFrozen(getItem.params)).toBe(true);
		expect(Object.isFrozen(getItem.responses)).toBe(true);
	});

	it("copies what it keeps, so a later change to the definition changes nothing", () => {
		const responses: Record<number, unknown> = { 200: json(Item) };
		const made = endpoint({ method: "GET", path: "/items", responses } as never);
		responses[500] = json(Item);
		expect(Object.keys(made.responses)).toEqual(["200"]);
	});

	it("accepts a trailing slash, a literal colon inside a segment and every method", () => {
		expect(build({ ...minimal, path: "/items/" })).not.toThrow();
		expect(build({ ...minimal, path: "/models/flash:generate" })).not.toThrow();
		for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
			expect(build({ ...minimal, method })).not.toThrow();
		}
		expect(build({ method: "HEAD", path: "/items", responses: { 200: empty() } })).not.toThrow();
	});

	it("accepts a parameter marked redact", () => {
		expect(
			build({
				...minimal,
				path: "/users/:email",
				params: { email: { schema: Schema.String, redact: true } },
			}),
		).not.toThrow();
	});

	it("declares statuses with json() and empty()", () => {
		expect(json(Item)).toEqual({ _tag: "json", schema: Item });
		expect(empty()).toEqual({ _tag: "empty" });
		expect(Object.isFrozen(json(Item))).toBe(true);
		expect(() => json("nope" as never)).toThrow(/json\(\) takes a schema/);
	});
});

describe("endpoint – what it refuses", () => {
	it("refuses anything but a definition object and a known method", () => {
		expect(build(undefined)).toThrow(TypeError);
		expect(build({ ...minimal, method: "TRACE" })).toThrow(/method must be one of/);
		expect(build({ ...minimal, method: "get" })).toThrow(/method must be one of/);
	});

	it.each([
		["items", "a single"],
		["//evil.test/items", "a single"],
		["/items?x=1", "must not hold"],
		["/items#top", "must not hold"],
		["/items\\x", "must not hold"],
		["/it ems", "must not hold"],
		["/items\u0000", "must not hold"],
		["/items/../admin", '"." or ".."'],
		["/items/./x", '"." or ".."'],
		["/items/%2e%2e/admin", '"." or ".."'],
		["/items/.%2E/admin", '"." or ".."'],
		["/items/%2E/x", '"." or ".."'],
		["/items//x", "empty segment"],
	])("refuses the path %j", (path, message) => {
		expect(build({ ...minimal, path })).toThrow(message);
	});

	it("refuses a path that is not a string", () => {
		expect(build({ ...minimal, path: 7 })).toThrow(/path must be a string/);
	});

	it("refuses a parameter not named like an identifier, or named twice", () => {
		expect(build({ ...minimal, path: "/items/:", params: {} })).toThrow(/named like an identifier/);
		expect(build({ ...minimal, path: "/items/:1st", params: {} })).toThrow(
			/named like an identifier/,
		);
		expect(build({ ...minimal, path: "/a/:id/b/:id", params: { id: Schema.String } })).toThrow(
			/appears twice/,
		);
	});

	it("refuses params that do not match the path's parameters one for one", () => {
		const path = "/items/:id";
		expect(build({ ...minimal, path })).toThrow(/params must declare "id"/);
		expect(build({ ...minimal, path, params: {} })).toThrow(/params must declare "id"/);
		expect(
			build({ ...minimal, path, params: { id: Schema.String, extra: Schema.String } }),
		).toThrow(/declares "extra", which the path does not hold/);
		expect(build({ ...minimal, params: { id: Schema.String } })).toThrow(
			/declares "id", which the path does not hold/,
		);
		expect(build({ ...minimal, path, params: "id" })).toThrow(/params must be an object/);
	});

	it("refuses a parameter that is not a schema, or a redact that is not a boolean", () => {
		const path = "/items/:id";
		expect(build({ ...minimal, path, params: { id: "string" } })).toThrow(/must be a schema/);
		expect(build({ ...minimal, path, params: { id: { schema: "string" } } })).toThrow(
			/must be a schema/,
		);
		expect(
			build({ ...minimal, path, params: { id: { schema: Schema.String, redact: "yes" } } }),
		).toThrow(/redact must be a boolean/);
	});

	it("refuses a query that is not an object of schemas", () => {
		expect(build({ ...minimal, query: "full" })).toThrow(/query must be an object/);
		expect(build({ ...minimal, query: { full: true } })).toThrow(
			/query field "full" must be a schema/,
		);
	});

	it("refuses a body on GET and HEAD, and a body that is not a schema", () => {
		expect(build({ ...minimal, body: Item })).toThrow(/a GET request has no body/);
		expect(build({ method: "HEAD", path: "/x", body: Item, responses: { 200: empty() } })).toThrow(
			/a HEAD request has no body/,
		);
		expect(build({ ...minimal, method: "POST", body: { id: "x" } })).toThrow(
			/body must be a schema/,
		);
	});

	it("refuses no statuses, a status outside 100–599 and a followed redirect", () => {
		expect(build({ ...minimal, responses: {} })).toThrow(/at least one status/);
		expect(build({ ...minimal, responses: [] })).toThrow(/keyed by status/);
		for (const status of ["99", "600", "2xx", "200.5", "0200", "-200"]) {
			expect(build({ ...minimal, responses: { [status]: empty() } })).toThrow(/from 100 to 599/);
		}
		for (const status of [301, 302, 303, 307, 308]) {
			expect(build({ ...minimal, responses: { [status]: empty() } })).toThrow(
				/followed as a redirect/,
			);
		}
		// Other 3xx statuses can be declared.
		expect(build({ ...minimal, responses: { 304: empty(), 300: json(Item) } })).not.toThrow();
	});

	it("refuses a declared status not made by json() or empty()", () => {
		expect(build({ ...minimal, responses: { 200: Item } })).toThrow(/json\(schema\) or empty\(\)/);
		expect(build({ ...minimal, responses: { 200: { _tag: "json", schema: "x" } } })).toThrow(
			/json\(schema\) or empty\(\)/,
		);
	});

	it("refuses a HEAD status with a body", () => {
		expect(build({ method: "HEAD", path: "/x", responses: { 200: json(Item) } })).toThrow(
			/must be empty\(\)/,
		);
	});
});
