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
 */

// `future.strictBody` applies 4.0's request-body rules early. A body is sent as
// written or the call is refused before anything is sent: only `undefined` means
// "no body" (`null` is the JSON document `null`), a `GET` or `HEAD` body fails
// with `body-not-allowed`, an `OPTIONS` or `DELETE` body is sent, and an object
// body that is not a plain object, an array or a `FormData` fails with
// `body-type-mismatch` unless `bodyType` says how to send it.

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { runInNewContext } from "node:vm";
import { Effect, Exit } from "effect";
import { FetchHttpClient, type HttpClient } from "effect/http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type EncodableBody, encodeRequest } from "../src/request-body.js";
import {
	FetcherError,
	type FetcherOptions,
	type FetcherValidationError,
	fetcher,
	type HttpMethod,
} from "../src/index.js";

//#region Helpers

const URL = "https://api.test/resource";
/** Text that stands in for private body content, so tests can show it is not quoted. */
const MARKER = "PRIVATE-BODY-TEXT";
const ON = { strictBody: true } as const;
const JSON_TYPE = "application/json";

interface Sent {
	readonly method: string | undefined;
	readonly contentType: string | null;
	readonly bytes: Uint8Array;
	readonly text: string;
}

/**
 * A `fetch` that records what each request sends and answers with `responses`
 * in turn (then `{}`).
 */
const capture = (responses: ReadonlyArray<() => Response> = []) => {
	const sent: Sent[] = [];
	const fetchFn = async (_input: unknown, init?: RequestInit): Promise<Response> => {
		// Built the way fetch builds it: a GET or HEAD body would throw here.
		const request = new Request("https://capture.test/", {
			...(init?.method === undefined ? {} : { method: init.method }),
			...(init?.headers === undefined ? {} : { headers: init.headers }),
			...(init?.body === undefined || init.body === null ? {} : { body: init.body }),
		});
		const bytes = new Uint8Array(await request.arrayBuffer());
		sent.push({
			method: init?.method,
			contentType: request.headers.get("content-type"),
			bytes,
			text: new TextDecoder().decode(bytes),
		});
		const respond = responses[sent.length - 1];
		return respond
			? respond()
			: new Response("{}", { status: 200, headers: { "content-type": JSON_TYPE } });
	};
	return { sent, fetch: fetchFn as typeof globalThis.fetch };
};

/**
 * Calls `fetcher` with any method and body, as a JavaScript caller or one whose
 * method is a runtime value can: the overloads would refuse most of these.
 */
const call = (
	method: HttpMethod,
	body: unknown,
	options: FetcherOptions<unknown>,
): Effect.Effect<unknown, FetcherError | FetcherValidationError, HttpClient.HttpClient> =>
	(
		fetcher as unknown as (
			input: string,
			method: HttpMethod,
			options: FetcherOptions<unknown>,
			params: undefined,
			body: unknown,
		) => Effect.Effect<unknown, FetcherError | FetcherValidationError, HttpClient.HttpClient>
	)(URL, method, options, undefined, body);

/** Runs a call against a recording `fetch` and returns how it ended and what it sent. */
const send = async (
	method: HttpMethod,
	body: unknown,
	options: FetcherOptions<unknown> = {},
	responses: ReadonlyArray<() => Response> = [],
) => {
	const { sent, fetch } = capture(responses);
	const exit = await Effect.runPromise(
		Effect.exit(
			call(method, body, options).pipe(
				Effect.provideService(FetchHttpClient.Fetch, fetch),
				Effect.provide(FetchHttpClient.layer),
			),
		),
	);
	return { exit, sent };
};

/** The typed `FetcherError` of `exit`; throws when it succeeded or died. */
const failureOf = (
	exit: Exit.Exit<unknown, FetcherError | FetcherValidationError>,
): FetcherError => {
	if (!Exit.isFailure(exit)) throw new Error("expected the call to fail");
	const reason = exit.cause.reasons.find((candidate) => candidate._tag === "Fail");
	if (reason?._tag !== "Fail") throw new Error("expected a typed failure, not a defect");
	if (!(reason.error instanceof FetcherError)) throw new Error("expected a FetcherError");
	return reason.error;
};

const expectSucceeded = (exit: Exit.Exit<unknown, unknown>): void => {
	expect(Exit.isSuccess(exit)).toBe(true);
};

class Order {
	readonly id = 7;
	readonly note = MARKER;
}

/** Object bodies that are not plain objects, arrays or `FormData`. */
const NOT_PLAIN: ReadonlyArray<readonly [string, () => object]> = [
	["a Blob", () => new Blob([MARKER])],
	["an ArrayBuffer", () => new TextEncoder().encode(MARKER).buffer],
	["a typed array", () => new TextEncoder().encode(MARKER)],
	["a DataView", () => new DataView(new TextEncoder().encode(MARKER).buffer)],
	["a URLSearchParams", () => new URLSearchParams({ note: MARKER })],
	["a ReadableStream", () => new Blob([MARKER]).stream()],
	["a Date", () => new Date(0)],
	["a Map", () => new Map([["note", MARKER]])],
	["a Set", () => new Set([MARKER])],
	["a class instance", () => new Order()],
	["an Error", () => new Error(MARKER)],
	["a boxed string", () => Object(MARKER) as object],
	[
		"a null-rooted class instance",
		() =>
			runInNewContext(
				"new (class extends null { constructor() { return Object.assign(Object.create(new.target.prototype), { note }); } })()",
				{ note: MARKER },
			) as object,
	],
	[
		"an object inheriting from a null-prototype object",
		() => Object.create(Object.assign(Object.create(null) as object, { note: MARKER })) as object,
	],
	[
		"an object whose prototype claims Object as its constructor",
		() =>
			Object.create(
				Object.assign(Object.create(null) as object, { constructor: Object, note: MARKER }),
			) as object,
	],
];

//#endregion

//#region null

describe("future.strictBody: null", () => {
	it.each(["POST", "PUT", "PATCH"] as const)(
		"sends a null %s body as the JSON document null",
		async (method) => {
			const on = await send(method, null, { future: ON });
			const off = await send(method, null, {});

			expectSucceeded(on.exit);
			expect(on.sent).toEqual([
				expect.objectContaining({ method, contentType: JSON_TYPE, text: "null" }),
			]);
			expectSucceeded(off.exit);
			expect(off.sent).toEqual([expect.objectContaining({ method, text: "" })]);
			expect(off.sent[0]?.contentType).toBeNull();
		},
	);

	it('sends a null body with bodyType "text" as the text null', async () => {
		const { exit, sent } = await send("POST", null, { bodyType: "text", future: ON });

		expectSucceeded(exit);
		expect(sent[0]).toMatchObject({ text: "null" });
		expect(sent[0]?.contentType).toMatch(/^text\/plain/);
	});

	it.each(["form", "raw", "urlencoded"] as const)(
		'refuses a null body with bodyType "%s", which does not send it',
		async (bodyType) => {
			const { exit, sent } = await send("POST", null, { bodyType, future: ON });

			expect(failureOf(exit)).toMatchObject({
				kind: "rejected",
				reason: "body-type-mismatch",
				attempt: 1,
			});
			expect(sent).toEqual([]);
		},
	);

	it("still means no body when the body is undefined", async () => {
		const { exit, sent } = await send("POST", undefined, { future: ON });

		expectSucceeded(exit);
		expect(sent[0]).toMatchObject({ text: "", contentType: null });
	});
});

//#endregion

//#region GET and HEAD

describe("future.strictBody: GET and HEAD", () => {
	it.each(["GET", "HEAD"] as const)("refuses a %s body before anything is sent", async (method) => {
		const errors: unknown[] = [];

		const { exit, sent } = await send(
			method,
			{ note: MARKER },
			{ retries: 2, retryDelay: 0, future: ON, onError: (error) => errors.push(error) },
		);

		const error = failureOf(exit);
		expect(error).toMatchObject({ kind: "rejected", reason: "body-not-allowed", attempt: 1 });
		expect(error.message).toBe(`A ${method} request cannot carry a body`);
		expect(error.message).not.toContain(MARKER);
		expect(JSON.stringify(error.toSafeJSON())).not.toContain(MARKER);
		expect(sent).toEqual([]);
		expect(errors).toEqual([error]);
	});

	it.each([
		["null", null],
		["an empty string", ""],
		["false", false],
		["0", 0],
		["a FormData", new FormData()],
		["a Blob", new Blob([MARKER])],
	] as const)(
		"refuses %s as a GET body too: only undefined means no body",
		async (_label, body) => {
			const { exit, sent } = await send("GET", body, { future: ON });

			expect(failureOf(exit)).toMatchObject({ reason: "body-not-allowed" });
			expect(sent).toEqual([]);
		},
	);

	it.each(["GET", "HEAD"] as const)("refuses a %s body whatever its bodyType", async (method) => {
		const { exit } = await send(method, new URLSearchParams({ a: "1" }), {
			bodyType: "urlencoded",
			future: ON,
		});

		expect(failureOf(exit)).toMatchObject({ reason: "body-not-allowed" });
	});

	it.each(["GET", "HEAD"] as const)("sends a %s without a body as before", async (method) => {
		const { exit, sent } = await send(method, undefined, { future: ON });

		expectSucceeded(exit);
		expect(sent).toEqual([expect.objectContaining({ method, text: "" })]);
	});

	it.each(["GET", "HEAD"] as const)("drops a %s body without the flag", async (method) => {
		const { exit, sent } = await send(method, { note: MARKER }, {});

		expectSucceeded(exit);
		expect(sent).toEqual([expect.objectContaining({ method, text: "" })]);
	});
});

//#endregion

//#region DELETE and OPTIONS

describe("future.strictBody: DELETE and OPTIONS", () => {
	it.each(["DELETE", "OPTIONS"] as const)("sends a %s body", async (method) => {
		const on = await send(method, { id: 7 }, { future: ON });
		const off = await send(method, { id: 7 }, {});

		expectSucceeded(on.exit);
		expect(on.sent).toEqual([
			expect.objectContaining({ method, contentType: JSON_TYPE, text: '{"id":7}' }),
		]);
		expectSucceeded(off.exit);
		expect(off.sent).toEqual([expect.objectContaining({ method, text: "" })]);
	});

	it.each([
		["text", "hello", "hello", /^text\/plain/],
		["raw", new Uint8Array([1, 2, 3]), "\u0001\u0002\u0003", /^application\/octet-stream/],
		["urlencoded", { a: "1", b: "two" }, "a=1&b=two", /^application\/x-www-form-urlencoded/],
	] as const)(
		'sends a DELETE body with bodyType "%s"',
		async (bodyType, body, text, contentType) => {
			const { exit, sent } = await send("DELETE", body, { bodyType, future: ON });

			expectSucceeded(exit);
			expect(sent[0]?.text).toBe(text);
			expect(sent[0]?.contentType).toMatch(contentType);
		},
	);

	it("sends a DELETE FormData body as multipart", async () => {
		const form = new FormData();
		form.append("id", "7");

		const { exit, sent } = await send("DELETE", form, { future: ON });

		expectSucceeded(exit);
		expect(sent[0]?.contentType).toMatch(/^multipart\/form-data; boundary=/);
		expect(sent[0]?.text).toContain('name="id"');
	});

	it("sends a null DELETE body as the JSON document null", async () => {
		const { exit, sent } = await send("DELETE", null, { future: ON });

		expectSucceeded(exit);
		expect(sent[0]).toMatchObject({ text: "null", contentType: JSON_TYPE });
	});

	it("refuses a DELETE body its bodyType does not send", async () => {
		const { exit, sent } = await send("DELETE", { a: "1" }, { bodyType: "form", future: ON });

		expect(failureOf(exit)).toMatchObject({ reason: "body-type-mismatch" });
		expect(sent).toEqual([]);
	});
});

//#endregion

//#region Object bodies

describe("future.strictBody: object bodies", () => {
	it.each(NOT_PLAIN)("refuses %s as a JSON body", async (_label, body) => {
		const errors: unknown[] = [];

		const { exit, sent } = await send("POST", body(), {
			future: ON,
			onError: (error) => errors.push(error),
		});

		const error = failureOf(exit);
		expect(error).toMatchObject({ kind: "rejected", reason: "body-type-mismatch", attempt: 1 });
		expect(error.message).toBe(
			"bodyType 'json' requires a plain object, an array, a string, a number, a boolean, null or a FormData body",
		);
		expect(error.message).not.toContain(MARKER);
		expect(sent).toEqual([]);
		expect(errors).toEqual([error]);
	});

	it.each(NOT_PLAIN)('refuses %s as a bodyType "text" body', async (_label, body) => {
		const { exit, sent } = await send("PUT", body(), { bodyType: "text", future: ON });

		const error = failureOf(exit);
		expect(error).toMatchObject({ reason: "body-type-mismatch" });
		expect(error.message).toBe(
			"bodyType 'text' requires a plain object, an array, a string, a number, a boolean, null or a FormData body",
		);
		expect(sent).toEqual([]);
	});

	it.each([
		["a Blob", () => new Blob([MARKER]), "{}"],
		["a Date", () => new Date(0), '"1970-01-01T00:00:00.000Z"'],
		["a Map", () => new Map([["note", MARKER]]), "{}"],
		["a class instance", () => new Order(), `{"id":7,"note":"${MARKER}"}`],
	] as const)("encodes %s as JSON without the flag", async (_label, body, text) => {
		const { exit, sent } = await send("POST", body(), {});

		expectSucceeded(exit);
		expect(sent[0]?.text).toBe(text);
	});

	it.each([
		[
			"a plain object",
			() => ({ id: 7, at: new Date(0) }),
			'{"id":7,"at":"1970-01-01T00:00:00.000Z"}',
		],
		[
			"an object with no prototype",
			() => Object.assign(Object.create(null) as object, { id: 7 }),
			'{"id":7}',
		],
		["an object from another realm", () => runInNewContext("({ id: 7 })") as object, '{"id":7}'],
		["an array", () => [1, { id: 7 }], '[1,{"id":7}]'],
		["an array from another realm", () => runInNewContext("[1, 2]") as object, "[1,2]"],
		["a Proxy of a plain object", () => new Proxy({ id: 7 }, {}), '{"id":7}'],
	] as const)("sends %s as JSON", async (_label, body, text) => {
		const { exit, sent } = await send("POST", body(), { future: ON });

		expectSucceeded(exit);
		expect(sent[0]).toMatchObject({ text, contentType: JSON_TYPE });
	});

	it.each([
		["a string", "hello", '"hello"'],
		["a number", 7, "7"],
		["a boolean", false, "false"],
	] as const)("sends %s as JSON", async (_label, body, text) => {
		const { exit, sent } = await send("PATCH", body, { future: ON });

		expectSucceeded(exit);
		expect(sent[0]).toMatchObject({ text, contentType: JSON_TYPE });
	});

	it.each([
		["raw", () => new Blob(["bytes"]), "bytes"],
		["raw", () => new TextEncoder().encode("bytes"), "bytes"],
		["urlencoded", () => new URLSearchParams({ a: "1" }), "a=1"],
	] as const)('sends a body bodyType "%s" says how to send', async (bodyType, body, text) => {
		const { exit, sent } = await send("POST", body(), { bodyType, future: ON });

		expectSucceeded(exit);
		expect(sent[0]?.text).toBe(text);
	});

	it.each(["json", "text", "form"] as const satisfies ReadonlyArray<
		FetcherOptions<unknown>["bodyType"]
	>)('sends a FormData body as multipart with bodyType "%s"', async (bodyType) => {
		const form = new FormData();
		form.append("id", "7");

		const { exit, sent } = await send("POST", form, { bodyType, future: ON });

		expectSucceeded(exit);
		expect(sent[0]?.contentType).toMatch(/^multipart\/form-data; boundary=/);
	});

	it.each([
		["an object", "json", () => ({ id: 7 })],
		["an array", "json", () => [1, 2]],
		["an object", "text", () => ({ id: 7 })],
		["an array", "text", () => [1, 2]],
	] as const)(
		'fails a revoked Proxy of %s with bodyType "%s" as body-encoding, not as a defect',
		async (_label, bodyType, target) => {
			const { proxy, revoke } = Proxy.revocable(target(), {});
			revoke();
			const errors: unknown[] = [];

			const { exit, sent } = await send("POST", proxy, {
				bodyType,
				future: ON,
				onError: (error) => errors.push(error),
			});

			const error = failureOf(exit);
			expect(error).toMatchObject({ kind: "rejected", reason: "body-encoding", attempt: 1 });
			expect(error.cause).toBeInstanceOf(TypeError);
			expect(sent).toEqual([]);
			expect(errors).toEqual([error]);
		},
	);

	it.each([
		["a function", "json", () => () => MARKER],
		["a function", "text", () => () => MARKER],
		["a symbol", "json", () => Symbol(MARKER)],
		["a symbol", "text", () => Symbol(MARKER)],
	] as const)('refuses %s with bodyType "%s"', async (_label, bodyType, body) => {
		const { exit, sent } = await send("POST", body(), { bodyType, future: ON });

		const error = failureOf(exit);
		expect(error).toMatchObject({ kind: "rejected", reason: "body-type-mismatch", attempt: 1 });
		expect(error.message).toBe(
			`bodyType '${bodyType}' requires a plain object, an array, a string, a number, a boolean, null or a FormData body`,
		);
		expect(error.message).not.toContain(MARKER);
		expect(sent).toEqual([]);
	});

	it('sends a function body\'s source with bodyType "text" without the flag', async () => {
		const { exit, sent } = await send("POST", () => MARKER, { bodyType: "text" });

		expectSucceeded(exit);
		// Its source text, not its result.
		expect(sent[0]?.text).toMatch(/=>\s*MARKER/);
	});

	it("refuses a FormData look-alike that instanceof does not recognise (a polyfill, another realm's)", async () => {
		const formLike = runInNewContext("new (class FormData { append() {} })()") as object;

		const { exit, sent } = await send("POST", formLike, { future: ON });

		expect(failureOf(exit)).toMatchObject({ reason: "body-type-mismatch" });
		expect(sent).toEqual([]);
	});

	it.each([
		["an object", "json", () => ({ id: 7 })],
		["an object", "text", () => ({ id: 7 })],
		["an array", "json", () => [1, 2]],
		["an array", "text", () => [1, 2]],
	] as const)(
		'refuses %s whose prototype read throws only the first time, with bodyType "%s"',
		async (_label, bodyType, target) => {
			const trapError = new Error("no prototype the first time");
			let reads = 0;
			const body = new Proxy(target(), {
				getPrototypeOf: (inner) => {
					reads += 1;
					if (reads === 1) throw trapError;
					return Reflect.getPrototypeOf(inner);
				},
			});

			const { exit, sent } = await send("POST", body, { bodyType, future: ON });

			const error = failureOf(exit);
			expect(error).toMatchObject({ kind: "rejected", reason: "body-encoding", attempt: 1 });
			expect(error.cause).toBe(trapError);
			expect(sent).toEqual([]);
			expect(reads).toBe(1);
		},
	);

	it("reads a body's prototype once to check it", () => {
		let reads = 0;
		const body = new Proxy(
			{ id: 7 },
			{
				getPrototypeOf: (inner) => {
					reads += 1;
					return Reflect.getPrototypeOf(inner);
				},
			},
		);

		const encoded = encodeRequest(
			"POST",
			"https://api.test/x",
			body as EncodableBody,
			"json",
			true,
		);

		expect(encoded._tag).toBe("Encoded");
		// One read decides it; the encoder uses that decision rather than reading again.
		expect(reads).toBe(1);
	});

	it("encodes a body as the check decided, even when a second prototype read would throw", () => {
		const trapError = new Error("no prototype the second time");
		let reads = 0;
		const body = new Proxy(
			{ id: 7 },
			{
				getPrototypeOf: (inner) => {
					reads += 1;
					if (reads > 1) throw trapError;
					return Reflect.getPrototypeOf(inner);
				},
			},
		);

		const encoded = encodeRequest(
			"POST",
			"https://api.test/x",
			body as EncodableBody,
			"json",
			true,
		);

		expect(encoded._tag).toBe("Encoded");
		expect(reads).toBe(1);
	});

	it("does not JSON-encode a body the check took for a FormData when a later read says otherwise", () => {
		let reads = 0;
		const body = new Proxy(new Date(0), {
			getPrototypeOf: () => {
				reads += 1;
				return reads === 1 ? FormData.prototype : Date.prototype;
			},
		});

		const encoded = encodeRequest(
			"POST",
			"https://api.test/x",
			body as unknown as EncodableBody,
			"json",
			true,
		);

		// One decision: the check said FormData, so the body goes as one and is never
		// JSON-encoded past the plain-object check.
		expect(encoded._tag === "Encoded" ? encoded.request.body._tag : encoded._tag).toBe("FormData");
		expect(reads).toBe(1);
	});

	it("sends a FormData with a function on its prototype chain as a FormData, as instanceof does", () => {
		const form = new FormData();
		form.set("note", "kept");
		const intermediate = function Intermediate() {};
		Object.setPrototypeOf(intermediate, FormData.prototype);
		Object.setPrototypeOf(form, intermediate);

		expect(form instanceof FormData).toBe(true);
		const encoded = encodeRequest("POST", "https://api.test/x", form, "json", true);

		expect(encoded._tag === "Encoded" ? encoded.request.body._tag : encoded._tag).toBe("FormData");
	});

	it("still sends a FormData subclass's instance as a FormData", () => {
		class Form extends FormData {}
		const form = new Form();
		form.set("note", "kept");

		const encoded = encodeRequest("POST", "https://api.test/x", form, "json", true);

		expect(encoded._tag).toBe("Encoded");
		expect(encoded._tag === "Encoded" ? encoded.request.body._tag : undefined).toBe("FormData");
	});

	it.each([
		["an object", "json", () => ({ id: 7 }), '{"id":7}'],
		["an object", "text", () => ({ id: 7 }), '{"id":7}'],
		["an array", "json", () => [1, 2], "[1,2]"],
		["an array", "text", () => [1, 2], "[1,2]"],
	] as const)(
		'refuses %s whose prototype cannot be read with bodyType "%s", rather than sending it unchecked',
		async (_label, bodyType, target, sentWithoutFlag) => {
			const trapError = new Error("no prototype for you");
			const body = new Proxy(target(), {
				getPrototypeOf: () => {
					throw trapError;
				},
			});

			const on = await send("POST", body, { bodyType, future: ON });
			const off = await send("POST", body, { bodyType });

			const error = failureOf(on.exit);
			expect(error).toMatchObject({ kind: "rejected", reason: "body-encoding", attempt: 1 });
			expect(error.message).toBe(
				`Failed to serialize request body as ${bodyType === "json" ? "JSON" : "text"}`,
			);
			expect(error.cause).toBe(trapError);
			expect(on.sent).toEqual([]);
			expectSucceeded(off.exit);
			expect(off.sent[0]?.text).toBe(sentWithoutFlag);
		},
	);

	it("checks only the body itself, not the values inside it", async () => {
		const { exit, sent } = await send(
			"POST",
			{ file: new Blob(["x"]), when: new Date(0) },
			{ future: ON },
		);

		expectSucceeded(exit);
		expect(sent[0]?.text).toBe('{"file":{},"when":"1970-01-01T00:00:00.000Z"}');
	});
});

//#endregion

//#region Redirects

const redirect = (status: number) => () =>
	new Response(null, { status, headers: { location: "https://api.test/moved" } });

/** A host list makes the fetcher follow redirects itself, so each hop reaches `fetch`. */
const FOLLOWING: FetcherOptions<unknown> = { allowedHosts: ["api.test"], future: ON };

describe("future.strictBody: redirects", () => {
	it.each([301, 302, 307, 308])("sends a DELETE body again at a %i hop", async (status) => {
		const { exit, sent } = await send("DELETE", { id: 7 }, FOLLOWING, [redirect(status)]);

		expectSucceeded(exit);
		expect(sent).toEqual([
			expect.objectContaining({ method: "DELETE", text: '{"id":7}' }),
			expect.objectContaining({ method: "DELETE", text: '{"id":7}' }),
		]);
	});

	it.each(["DELETE", "OPTIONS"] as const)(
		"follows a 303 for %s as a GET without the body",
		async (method) => {
			const { exit, sent } = await send(method, { id: 7 }, FOLLOWING, [redirect(303)]);

			expectSucceeded(exit);
			expect(sent).toEqual([
				expect.objectContaining({ method, text: '{"id":7}' }),
				expect.objectContaining({ method: "GET", text: "" }),
			]);
		},
	);
});

//#endregion

describe("future.strictBody: a DELETE body over a real connection", () => {
	let server: Server;
	let base = "";
	const received: Array<{ method: string | undefined; url: string | undefined; body: string }> = [];

	beforeAll(async () => {
		server = createServer((req, res) => {
			const chunks: Buffer[] = [];
			req.on("data", (chunk: Buffer) => chunks.push(chunk));
			req.on("end", () => {
				received.push({ method: req.method, url: req.url, body: Buffer.concat(chunks).toString() });
				if (req.url === "/start") {
					res.writeHead(307, { location: "/moved" });
					res.end();
					return;
				}
				res.writeHead(200, { "content-type": JSON_TYPE });
				res.end("{}");
			});
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	});

	afterAll(async () => {
		await new Promise<void>((resolve) => server.close(() => resolve()));
	});

	it("reaches the server, and fetch sends it again when it follows a 307 itself", async () => {
		const exit = await Effect.runPromise(
			Effect.exit(
				Effect.provide(
					(
						fetcher as unknown as (
							input: string,
							method: HttpMethod,
							options: FetcherOptions<unknown>,
							params: undefined,
							body: unknown,
						) => Effect.Effect<
							unknown,
							FetcherError | FetcherValidationError,
							HttpClient.HttpClient
						>
					)(`${base}/start`, "DELETE", { future: ON }, undefined, { id: 7 }),
					FetchHttpClient.layer,
				),
			),
		);

		expectSucceeded(exit);
		expect(received).toEqual([
			{ method: "DELETE", url: "/start", body: '{"id":7}' },
			{ method: "DELETE", url: "/moved", body: '{"id":7}' },
		]);
	});
});

//#endregion

//#region With other flags and options

describe("future.strictBody: with other flags", () => {
	it("refuses a GET body body-free under bodyFreeMessages", async () => {
		const { exit } = await send(
			"GET",
			{ note: MARKER },
			{ future: { ...ON, bodyFreeMessages: true } },
		);

		const error = failureOf(exit);
		expect(error.reason).toBe("body-not-allowed");
		expect(JSON.stringify(error)).toBe(JSON.stringify(error.toSafeJSON()));
	});

	it("hands the refusal to onError once under terminalOnError", async () => {
		const errors: unknown[] = [];

		const { exit } = await send(
			"HEAD",
			{ note: MARKER },
			{
				retries: 2,
				future: { ...ON, terminalOnError: true },
				onError: (error) => errors.push(error),
			},
		);

		expect(errors).toEqual([failureOf(exit)]);
	});

	it("is never retried, even when retryOn says so", async () => {
		let asked = 0;

		const { exit, sent } = await send(
			"GET",
			{},
			{
				retries: 3,
				retryDelay: 0,
				retryOn: () => {
					asked += 1;
					return true;
				},
				future: ON,
			},
		);

		expect(failureOf(exit).reason).toBe("body-not-allowed");
		expect(sent).toEqual([]);
		expect(asked).toBe(0);
	});
});

//#endregion

//#region Option validation

describe("future.strictBody: option validation", () => {
	const expected =
		'Invalid option "future": expected { strictRetry?: boolean; terminalOnError?: boolean; bodyFreeMessages?: boolean; strictBody?: boolean; boundedDefaults?: boolean; checkedRedirects?: boolean; strictUrls?: boolean }';

	it.each([
		["yes", "string"],
		[1, "number"],
		[null, "null"],
		[[], "array"],
		[{}, "object"],
	] as const)("refuses strictBody: %o as %s", async (value, got) => {
		const { exit, sent } = await send(
			"POST",
			{ id: 7 },
			{
				future: { strictBody: value } as unknown as FetcherOptions<unknown>["future"],
			},
		);

		const error = failureOf(exit);
		expect(error).toMatchObject({ kind: "rejected", reason: "invalid-option" });
		expect(error.message).toBe(`${expected}, got { strictBody: ${got} }`);
		expect(sent).toEqual([]);
	});

	it("accepts false and undefined, which keep today's rules", async () => {
		const off = await send("GET", { id: 7 }, { future: { strictBody: false } });
		const unset = await send("GET", { id: 7 }, { future: { strictBody: undefined } });

		expectSucceeded(off.exit);
		expect(off.sent[0]?.text).toBe("");
		expectSucceeded(unset.exit);
		expect(unset.sent[0]?.text).toBe("");
	});
});

//#endregion

//#region A realm whose Object.prototype.constructor was changed

describe("future.strictBody: a realm whose Object.prototype.constructor was changed", () => {
	const encode = (body: object) =>
		encodeRequest("POST", "https://api.test/x", body as EncodableBody, "json", true);

	/** Runs `body` with this realm's `Object.prototype.constructor` set by `change`, then restores it. */
	const withConstructor = <A>(change: () => void, body: () => A): A => {
		const original = Object.getOwnPropertyDescriptor(Object.prototype, "constructor");
		if (original === undefined) throw new Error("expected Object.prototype.constructor");
		try {
			change();
			return body();
		} finally {
			Object.defineProperty(Object.prototype, "constructor", original);
		}
	};

	it.each([
		[
			"removed",
			() => {
				delete (Object.prototype as { constructor?: unknown }).constructor;
			},
		],
		[
			"replaced",
			() => {
				Object.defineProperty(Object.prototype, "constructor", {
					value: function Other() {},
					configurable: true,
					writable: true,
				});
			},
		],
	])("still sends this realm's plain objects when it is %s", (_name, change) => {
		const encoded = withConstructor(change, () => encode({ id: 7 }));

		expect(encoded._tag).toBe("Encoded");
		expect(Object.getOwnPropertyDescriptor(Object.prototype, "constructor")?.value).toBe(Object);
	});

	it("refuses another realm's plain objects when it is removed there, failing closed", () => {
		const body = runInNewContext("delete Object.prototype.constructor; ({ id: 7 })") as object;

		expect(encode(body)).toMatchObject({ _tag: "Refused", reason: "body-type-mismatch" });
	});

	it("still refuses a null-rooted prototype while this realm's is removed", () => {
		const body = Object.create(Object.assign(Object.create(null) as object, { id: 7 })) as object;

		const encoded = withConstructor(
			() => {
				delete (Object.prototype as { constructor?: unknown }).constructor;
			},
			() => encode(body),
		);

		expect(encoded).toMatchObject({ _tag: "Refused", reason: "body-type-mismatch" });
	});
});

//#endregion
