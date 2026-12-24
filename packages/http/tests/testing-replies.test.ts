/**
 * Copyright 2026 ResQ Systems, Inc.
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
 * SPDX-License-Identifier: Apache-2.0
 */

// The reply helpers of `@resq-systems/http/testing`: what each one builds,
// that a reply cannot change after it is made, and that every mistake throws
// where the helper is called, naming the helper.

import { describe, expect, it } from "vitest";
import {
	bytes,
	empty,
	hang,
	json,
	type MockReplyInit,
	networkError,
	redirect,
	text,
} from "../src/testing/index.js";

const decode = (body: Uint8Array | undefined): string | undefined =>
	body === undefined ? undefined : new TextDecoder().decode(body);

describe("json()", () => {
	it("serializes the value with a JSON content type and status 200", () => {
		const reply = json({ id: 1, tags: ["a"] });

		expect(reply).toMatchObject({ kind: "response", status: 200, delayMs: 0, ending: "complete" });
		expect(reply.headers).toEqual([["content-type", "application/json"]]);
		expect(decode(reply.body)).toBe('{"id":1,"tags":["a"]}');
	});

	it("takes its status, headers, delay and ending from init", () => {
		const reply = json(
			{ ok: false },
			{ status: 422, headers: { "x-trace": "t1" }, delayMs: 250, ending: "hang" },
		);

		expect(reply).toMatchObject({ status: 422, delayMs: 250, ending: "hang" });
		expect(reply.headers).toEqual([
			["content-type", "application/json"],
			["x-trace", "t1"],
		]);
	});

	it("keeps a content type given in init instead of its own", () => {
		const reply = json({}, { headers: { "Content-Type": "application/problem+json" } });

		expect(reply.headers).toEqual([["content-type", "application/problem+json"]]);
	});

	it.each([
		["undefined", undefined],
		["a function", () => 1],
		["a symbol", Symbol("s")],
	])("refuses %s, which has no JSON form", (_name, value) => {
		expect(() => json(value)).toThrow(TypeError);
		expect(() => json(value)).toThrow(/^json\(\): a value of type \w+ has no JSON form$/);
	});

	it("refuses a value JSON.stringify throws on, keeping its error as the cause", () => {
		const cyclic: { self?: unknown } = {};
		cyclic.self = cyclic;

		for (const value of [cyclic, 10n]) {
			let thrown: unknown;
			try {
				json(value);
			} catch (error) {
				thrown = error;
			}
			expect(thrown).toBeInstanceOf(TypeError);
			expect(thrown).toMatchObject({ message: "json(): the value cannot be serialized as JSON" });
			expect((thrown as Error).cause).toBeInstanceOf(TypeError);
		}
	});
});

describe("text() and bytes()", () => {
	it("text() sends UTF-8 text/plain", () => {
		const reply = text("héllo");

		expect(reply.headers).toEqual([["content-type", "text/plain; charset=utf-8"]]);
		expect(reply.body).toEqual(new TextEncoder().encode("héllo"));
	});

	it("text() refuses anything but a string", () => {
		expect(() => text(42 as unknown as string)).toThrow("text(): expected a string, got 42");
	});

	it("bytes() copies what it is given, and its body is a fresh copy each time", () => {
		const source = new Uint8Array([1, 2, 3]);
		const reply = bytes(source);
		source[0] = 9;
		const first = reply.body;
		if (first !== undefined) first[1] = 9;

		expect(reply.headers).toEqual([["content-type", "application/octet-stream"]]);
		expect(reply.body).toEqual(new Uint8Array([1, 2, 3]));
	});

	it("bytes() keeps only a pooled Buffer's own bytes, in a buffer of their size", () => {
		const pooled = Buffer.from("abc");
		const body = bytes(pooled).body;
		pooled[0] = 0;

		expect(pooled.buffer.byteLength).toBeGreaterThan(3);
		expect(body?.buffer.byteLength).toBe(3);
		expect(body).toEqual(new Uint8Array([97, 98, 99]));
	});

	it("bytes() takes an ArrayBuffer, and refuses anything else", () => {
		expect(bytes(new Uint8Array([7]).buffer).body).toEqual(new Uint8Array([7]));
		expect(() => bytes("abc" as unknown as Uint8Array)).toThrow(
			"bytes(): expected a Uint8Array or an ArrayBuffer, got string",
		);
	});
});

describe("empty()", () => {
	it("is a 204 with no body at all", () => {
		const reply = empty();

		expect(reply).toMatchObject({ status: 204, headers: [] });
		expect(reply.body).toBeUndefined();
	});

	it.each([205, 304])("has no body for status %i either", (status) => {
		expect(empty({ status }).body).toBeUndefined();
	});

	it("has an empty body, not none, for any other status", () => {
		expect(empty({ status: 200 }).body).toEqual(new Uint8Array(0));
		expect(empty({ status: 503, ending: "reset" }).ending).toBe("reset");
	});

	it("refuses to hang or reset a body a 204 does not have", () => {
		expect(() => empty({ ending: "hang" })).toThrow(
			'empty(): invalid option "ending": status 204 has no body to hang',
		);
	});
});

describe("redirect()", () => {
	it("refuses a location that cannot be a header value, keeping the reason", () => {
		let thrown: unknown;
		try {
			redirect("/x\r\ny: z");
		} catch (error) {
			thrown = error;
		}

		expect(thrown).toBeInstanceOf(TypeError);
		expect(thrown).toMatchObject({
			message: "redirect(): the location cannot be sent as a header value",
		});
		expect((thrown as Error).cause).toBeInstanceOf(TypeError);
		expect(redirect("not a url at all").headers[0]).toEqual(["location", "not a url at all"]);
	});

	it("is a 302 to the location as given, first among its headers", () => {
		const reply = redirect("../next?page=2", { headers: { "x-a": "1", location: "/ignored" } });

		expect(reply.status).toBe(302);
		expect(reply.headers).toEqual([
			["location", "../next?page=2"],
			["x-a", "1"],
		]);
		expect(reply.body).toEqual(new Uint8Array(0));
	});

	it.each([301, 303, 307, 308])("takes status %i", (status) => {
		expect(redirect("/x", { status }).status).toBe(status);
	});

	it("refuses a status that is not a redirect, and a location that is not a string", () => {
		expect(() => redirect("/x", { status: 200 })).toThrow(RangeError);
		expect(() => redirect("/x", { status: 200 })).toThrow(
			'redirect(): invalid option "status": expected 301, 302, 303, 307 or 308, got 200',
		);
		expect(() => redirect(undefined as unknown as string)).toThrow(
			"redirect(): expected a location string, got undefined",
		);
	});
});

describe("networkError() and hang()", () => {
	it("networkError() has a default message and no delay", () => {
		expect(networkError()).toMatchObject({
			kind: "network-error",
			message: "Mock network error",
			delayMs: 0,
		});
	});

	it("networkError() takes a message and a delay", () => {
		expect(networkError({ message: "ECONNRESET", delayMs: 5 })).toMatchObject({
			message: "ECONNRESET",
			delayMs: 5,
		});
	});

	it("networkError() refuses a message that is not a string, and an unknown option", () => {
		expect(() => networkError({ message: 1 as unknown as string })).toThrow(
			'networkError(): invalid option "message": expected a string, got 1',
		);
		expect(() => networkError({ status: 500 } as never)).toThrow(
			'networkError(): unknown option "status": expected "message" or "delayMs"',
		);
	});

	it("hang() is a reply of its own kind", () => {
		expect(hang()).toEqual({ kind: "hang" });
	});
});

describe("init checks, shared by every response helper", () => {
	const helpers: ReadonlyArray<readonly [string, (init: MockReplyInit) => unknown]> = [
		["json()", (init) => json(1, init)],
		["text()", (init) => text("x", init)],
		["bytes()", (init) => bytes(new Uint8Array(1), init)],
		["empty()", (init) => empty({ status: 200, ...init })],
	];

	it.each(helpers)("%s refuses a status outside 200 to 599, or not an integer", (name, build) => {
		for (const status of [199, 600, 200.5, Number.NaN]) {
			expect(() => build({ status })).toThrow(RangeError);
			expect(() => build({ status })).toThrow(
				`${name}: invalid option "status": expected an integer from 200 to 599, got ${status}`,
			);
		}
	});

	it.each(helpers)("%s refuses a delay that is negative or not finite", (name, build) => {
		for (const delayMs of [-1, Number.POSITIVE_INFINITY, Number.NaN]) {
			expect(() => build({ delayMs })).toThrow(
				`${name}: invalid option "delayMs": expected a finite number of milliseconds, 0 or more, got ${delayMs}`,
			);
		}
	});

	it.each(helpers)("%s refuses an unknown ending and an unknown option", (name, build) => {
		expect(() => build({ ending: "abort" as never })).toThrow(
			`${name}: invalid option "ending": expected "complete", "hang" or "reset", got string`,
		);
		expect(() => build({ colour: "red" } as never)).toThrow(
			`${name}: unknown option "colour": expected "status", "headers", "delayMs" or "ending"`,
		);
	});

	it.each(helpers)("%s refuses headers that cannot be sent, keeping the reason", (name, build) => {
		let thrown: unknown;
		try {
			build({ headers: { "bad name": "x" } });
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toMatchObject({
			message: `${name}: invalid option "headers": they cannot be sent`,
		});
		expect((thrown as Error).cause).toBeInstanceOf(TypeError);
		expect(() => build({ headers: "x" as never })).toThrow(
			`${name}: invalid option "headers": expected a record, a list of pairs or a Headers, got string`,
		);
	});

	it.each([
		["json()", 204, () => json(1, { status: 204 })],
		["text()", 304, () => text("x", { status: 304 })],
		["bytes()", 205, () => bytes(new Uint8Array(1), { status: 205 })],
	])("%s refuses a status that cannot carry its body", (name, status, build) => {
		expect(build).toThrow(
			new TypeError(
				`${name}: status ${status} cannot have a body; use empty({ status: ${status} })`,
			),
		);
	});

	it("accepts headers as a list of pairs or a Headers, keeping every set-cookie", () => {
		const fromPairs = text("x", {
			headers: [
				["set-cookie", "a=1"],
				["set-cookie", "b=2"],
			],
		});
		const fromHeaders = text("x", { headers: new Headers([["X-One", "1"]]) });

		expect(fromPairs.headers.filter(([name]) => name === "set-cookie")).toEqual([
			["set-cookie", "a=1"],
			["set-cookie", "b=2"],
		]);
		expect(fromHeaders.headers).toContainEqual(["x-one", "1"]);
	});
});

describe("replies are immutable", () => {
	it("freezes every reply and its headers", () => {
		const replies = [json(1), text("x"), empty(), redirect("/"), networkError(), hang()];

		for (const reply of replies) expect(Object.isFrozen(reply)).toBe(true);
		const { headers } = json(1, { headers: { a: "1" } });
		expect(Object.isFrozen(headers)).toBe(true);
		for (const pair of headers) expect(Object.isFrozen(pair)).toBe(true);
	});

	it("freezes the headers of a reply that has none", () => {
		for (const reply of [empty(), empty({ status: 200 }), empty({ delayMs: 1 })]) {
			expect(reply.headers).toEqual([]);
			expect(Object.isFrozen(reply.headers)).toBe(true);
		}
	});
});

describe("a declared content-length and a body that hangs or resets", () => {
	it.each(["hang", "reset"] as const)(
		"refuses, for ending %s, a length that lets the body complete",
		(ending) => {
			expect(() => json(1, { ending, headers: { "content-length": "1" } })).toThrow(
				new TypeError(
					`json(): invalid option "headers": a content-length of 1 lets the 1-byte body complete, so ending "${ending}" would never be seen; declare more than 1 or leave it out`,
				),
			);
			expect(() => empty({ status: 200, ending, headers: { "content-length": "0" } })).toThrow(
				/^empty\(\): invalid option "headers": a content-length of 0 lets the 0-byte body complete/,
			);
		},
	);

	it("refuses a length that is not a number of bytes", () => {
		expect(() => text("abc", { ending: "reset", headers: { "content-length": "3, 3" } })).toThrow(
			new TypeError(
				'text(): invalid option "headers": a content-length of "3, 3" is not a number of bytes',
			),
		);
	});

	it("takes a length above the body's, which still forces the ending, and any length on a complete body", () => {
		expect(text("abc", { ending: "reset", headers: { "content-length": "10" } }).ending).toBe(
			"reset",
		);
		expect(text("abc", { headers: { "content-length": "1" } }).headers).toContainEqual([
			"content-length",
			"1",
		]);
	});
});
