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
 * `bodyType: "raw"` and `bodyType: "urlencoded"`.
 *
 * A raw body (text, bytes or a `Blob`) is sent as it is, with bytes copied when
 * the call runs so every attempt sends the same ones. A URL-encoded body (a
 * `URLSearchParams` or a flat record) is sent as
 * `application/x-www-form-urlencoded`. A body that does not fit its `bodyType`,
 * or cannot be read, fails before anything is sent.
 */

import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Effect, Exit, Layer } from "effect";
import {
	FetchHttpClient,
	HttpClient,
	type HttpClientRequest,
	HttpClientResponse,
} from "effect/http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	FetcherError,
	type FetcherOptions,
	type FetcherValidationError,
	fetcher,
	get,
	patch,
	post,
	put,
} from "../src/index.js";

//#region Helpers

const URL = "https://api.test/upload";
const SECRET = "s3cr3t-value-7f3c";

const RAW_MISMATCH =
	"bodyType 'raw' requires a string, ArrayBuffer, typed array, DataView or Blob body";
const URLENCODED_MISMATCH =
	"bodyType 'urlencoded' requires a URLSearchParams or a record of strings, numbers, booleans or arrays of them";
const RAW_UNREADABLE = "Failed to read request body bytes";
const URLENCODED_FAILED = "Failed to encode request body as a URL-encoded form";
const FORM = "application/x-www-form-urlencoded";

interface Sent {
	readonly method: string | undefined;
	readonly contentType: string | null;
	readonly bytes: Uint8Array;
	readonly text: string;
}

/**
 * A `fetch` that records what each request sends and answers with `responses`
 * in turn (then `{}`). `onSend` runs after a request is recorded, so a test can
 * change the caller's objects between attempts.
 */
const capture = (
	responses: ReadonlyArray<() => Response> = [],
	onSend: (attempt: number) => void = () => undefined,
) => {
	const sent: Sent[] = [];
	const fetchFn = async (_input: unknown, init?: RequestInit): Promise<Response> => {
		// Built the way fetch builds it, so a FormData body gets its multipart type.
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
		onSend(sent.length);
		const respond = responses[sent.length - 1];
		return respond
			? respond()
			: new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
	};
	return { sent, fetch: fetchFn as typeof globalThis.fetch };
};

const run = <A>(
	effect: Effect.Effect<A, FetcherError | FetcherValidationError, HttpClient.HttpClient>,
	fetchFn: typeof globalThis.fetch,
) =>
	Effect.runPromise(
		Effect.exit(
			effect.pipe(
				Effect.provideService(FetchHttpClient.Fetch, fetchFn),
				Effect.provide(FetchHttpClient.layer),
			),
		),
	);

/** The typed `FetcherError` of `exit`, or a thrown error when it succeeded or died. */
const failureOf = <A>(exit: Exit.Exit<A, FetcherError | FetcherValidationError>): FetcherError => {
	if (!Exit.isFailure(exit)) throw new Error("expected the call to fail");
	const reason = exit.cause.reasons.find((candidate) => candidate._tag === "Fail");
	if (reason?._tag !== "Fail") throw new Error("expected a typed failure, not a defect");
	if (!(reason.error instanceof FetcherError)) throw new Error("expected a FetcherError");
	return reason.error;
};

const bytesOf = (...values: number[]) => new Uint8Array(values);

/**
 * Sends `body` with `bodyType` through `post`, for bodies that are values of
 * the wrong kind at runtime (a JavaScript caller, or options built at runtime).
 */
const postUnchecked = (body: unknown, options: FetcherOptions<unknown>) =>
	(
		post as (
			url: string,
			body: unknown,
			options: FetcherOptions<unknown>,
		) => ReturnType<typeof post>
	)(URL, body, options);

//#endregion

//#region Raw

describe('bodyType: "raw"', () => {
	it("sends a string as it is, as text/plain", async () => {
		const client = capture();

		const exit = await run(post(URL, "<order id='1'/>", { bodyType: "raw" }), client.fetch);

		expect(Exit.isSuccess(exit)).toBe(true);
		expect(client.sent).toEqual([
			expect.objectContaining({
				method: "POST",
				contentType: "text/plain",
				text: "<order id='1'/>",
			}),
		]);
	});

	it("sends a Uint8Array's bytes as application/octet-stream", async () => {
		const client = capture();

		await run(post(URL, bytesOf(0, 1, 254, 255), { bodyType: "raw" }), client.fetch);

		expect(client.sent[0]?.bytes).toEqual(bytesOf(0, 1, 254, 255));
		expect(client.sent[0]?.contentType).toBe("application/octet-stream");
	});

	it("sends only the window a view covers", async () => {
		const client = capture();
		const whole = bytesOf(9, 9, 1, 2, 3, 9);

		await run(put(URL, whole.subarray(2, 5), { bodyType: "raw" }), client.fetch);

		expect(client.sent[0]?.bytes).toEqual(bytesOf(1, 2, 3));
	});

	it("sends the bytes under other typed arrays and a DataView", async () => {
		const client = capture();
		const words = new Uint16Array([0x0102, 0x0304]);
		const buffer = new ArrayBuffer(6);
		new Uint8Array(buffer).set([7, 8, 9, 10, 11, 12]);
		const view = new DataView(buffer, 1, 3);

		await run(put(URL, words, { bodyType: "raw" }), client.fetch);
		await run(put(URL, view, { bodyType: "raw" }), client.fetch);

		expect(client.sent[0]?.bytes).toEqual(new Uint8Array(words.buffer));
		expect(client.sent[1]?.bytes).toEqual(bytesOf(8, 9, 10));
	});

	it("sends an ArrayBuffer's bytes", async () => {
		const client = capture();
		const buffer = bytesOf(4, 5, 6).buffer;

		await run(patch(URL, buffer, { bodyType: "raw" }), client.fetch);

		expect(client.sent[0]).toEqual(
			expect.objectContaining({ method: "PATCH", bytes: bytesOf(4, 5, 6) }),
		);
	});

	it("sends a Blob with its own type, or as application/octet-stream without one", async () => {
		const client = capture();

		await run(
			post(URL, new Blob(["<p>hi</p>"], { type: "text/html" }), { bodyType: "raw" }),
			client.fetch,
		);
		await run(post(URL, new Blob([bytesOf(1, 2)]), { bodyType: "raw" }), client.fetch);
		await run(
			post(URL, new File(["name,qty"], "order.csv", { type: "text/csv" }), { bodyType: "raw" }),
			client.fetch,
		);

		expect(client.sent.map(({ contentType, text }) => [contentType, text])).toEqual([
			["text/html", "<p>hi</p>"],
			["application/octet-stream", "\u0001\u0002"],
			["text/csv", "name,qty"],
		]);
	});

	it("lets a Content-Type from headers win", async () => {
		const client = capture();
		const headers = { "Content-Type": "application/xml" };

		await run(post(URL, "<a/>", { bodyType: "raw", headers }), client.fetch);
		await run(post(URL, bytesOf(1), { bodyType: "raw", headers }), client.fetch);
		await run(
			post(URL, new Blob(["x"], { type: "text/plain" }), { bodyType: "raw", headers }),
			client.fetch,
		);

		expect(client.sent.map((request) => request.contentType)).toEqual([
			"application/xml",
			"application/xml",
			"application/xml",
		]);
	});

	it("sends the bytes it copied when the call ran, on every attempt", async () => {
		const source = bytesOf(1, 2, 3);
		const buffer = bytesOf(4, 5, 6).buffer;
		const fail = () => new Response("busy", { status: 503 });
		const viewClient = capture([fail], () => source.fill(0));
		const bufferClient = capture([fail], () => new Uint8Array(buffer).fill(0));
		const options = { bodyType: "raw", retries: 1, retryDelay: 0 } as const;

		await run(put(URL, source, options), viewClient.fetch);
		await run(put(URL, buffer, options), bufferClient.fetch);

		expect(viewClient.sent.map((request) => request.bytes)).toEqual([
			bytesOf(1, 2, 3),
			bytesOf(1, 2, 3),
		]);
		expect(bufferClient.sent.map((request) => request.bytes)).toEqual([
			bytesOf(4, 5, 6),
			bytesOf(4, 5, 6),
		]);
	});

	it("reads a view's window through the built-in accessors, not its own properties", async () => {
		const client = capture();
		const view = bytesOf(9, 1, 2, 3, 9).subarray(1, 4);
		Object.defineProperties(view, {
			byteOffset: { value: 0 },
			byteLength: { value: 1 },
			buffer: { value: new ArrayBuffer(8) },
		});
		class Shifted extends DataView<ArrayBuffer> {
			override get byteLength(): number {
				return 0;
			}
		}

		await run(post(URL, view, { bodyType: "raw" }), client.fetch);
		await run(
			post(URL, new Shifted(bytesOf(5, 6, 7).buffer, 1), { bodyType: "raw" }),
			client.fetch,
		);

		expect(client.sent.map((request) => request.bytes)).toEqual([bytesOf(1, 2, 3), bytesOf(6, 7)]);
	});

	it("hands the client the Blob itself, with its own type and size", async () => {
		const requests: HttpClientRequest.HttpClientRequest[] = [];
		const layer = Layer.succeed(
			HttpClient.HttpClient,
			HttpClient.make((request) => {
				requests.push(request);
				return Effect.succeed(
					HttpClientResponse.fromWeb(
						request,
						new Response("{}", { headers: { "content-type": "application/json" } }),
					),
				);
			}),
		);
		class Lying extends File {
			override get size(): number {
				return 1;
			}
			override get type(): string {
				return "text/lies";
			}
		}
		const file = new Lying(["payload"], "a.txt", { type: "text/plain" });

		await Effect.runPromise(Effect.provide(post(URL, file, { bodyType: "raw" }), layer));

		const body = requests[0]?.body;
		expect(body?._tag).toBe("Raw");
		expect(body?._tag === "Raw" ? body.body : undefined).toBe(file);
		expect(requests[0]?.headers).toMatchObject({
			"content-type": "text/plain",
			"content-length": "7",
		});
	});

	it("sends a Blob again on a retry", async () => {
		const client = capture([() => new Response("busy", { status: 503 })]);

		await run(
			put(URL, new Blob(["payload"]), { bodyType: "raw", retries: 1, retryDelay: 0 }),
			client.fetch,
		);

		expect(client.sent.map((request) => request.text)).toEqual(["payload", "payload"]);
	});

	it("sends an empty string or empty bytes as an empty body", async () => {
		const client = capture();

		await run(post(URL, "", { bodyType: "raw" }), client.fetch);
		await run(post(URL, new Uint8Array(), { bodyType: "raw" }), client.fetch);

		expect(client.sent.map(({ bytes, contentType }) => [bytes.length, contentType])).toEqual([
			[0, "text/plain"],
			[0, "application/octet-stream"],
		]);
	});

	it.each([
		["a number", 42],
		["a boolean", true],
		["a plain object", { id: 1 }],
		["an array", [1, 2]],
		["a URLSearchParams", new URLSearchParams("a=1")],
		["a ReadableStream", new ReadableStream()],
		["a SharedArrayBuffer", new SharedArrayBuffer(4)],
		["a Date", new Date(0)],
	])("refuses %s before sending", async (_label, body) => {
		const client = capture();
		const seen: unknown[] = [];

		const error = failureOf(
			await run(
				postUnchecked(body, { bodyType: "raw", onError: (failure) => seen.push(failure) }),
				client.fetch,
			),
		);

		expect(error).toMatchObject({
			kind: "rejected",
			reason: "body-type-mismatch",
			message: RAW_MISMATCH,
			attempt: 1,
		});
		expect(client.sent).toEqual([]);
		expect(seen).toEqual([error]);
	});

	it("refuses bytes it cannot read, without quoting them", async () => {
		const client = capture();
		const detached = bytesOf(1, 2, 3).buffer;
		structuredClone(detached, { transfer: [detached] });
		const overDetached = new Uint8Array(new ArrayBuffer(4));
		structuredClone(overDetached.buffer, { transfer: [overDetached.buffer] });

		const errors = [
			failureOf(await run(post(URL, detached, { bodyType: "raw" }), client.fetch)),
			failureOf(await run(post(URL, overDetached, { bodyType: "raw" }), client.fetch)),
		];

		for (const error of errors) {
			expect(error).toMatchObject({
				kind: "rejected",
				reason: "body-encoding",
				message: RAW_UNREADABLE,
				attempt: 1,
			});
			expect(error.cause).toBeInstanceOf(TypeError);
		}
		expect(client.sent).toEqual([]);
	});

	it("refuses a view its shrunk resizable buffer no longer covers, instead of sending nothing", async () => {
		const client = capture();
		const Resizable = ArrayBuffer as unknown as new (
			length: number,
			options: { readonly maxByteLength: number },
		) => ArrayBuffer & { resize(length: number): void };
		const buffer = new Resizable(6, { maxByteLength: 8 });
		new Uint8Array(buffer).set([1, 2, 3, 4, 5, 6]);
		const fixed = new Uint8Array(buffer, 0, 6);
		const pastOffset = new Uint8Array(buffer, 4);
		const view = new DataView(buffer, 0, 6);
		const tracking = new Uint8Array(buffer);
		buffer.resize(2);

		const errors = [
			failureOf(await run(post(URL, fixed, { bodyType: "raw" }), client.fetch)),
			failureOf(await run(post(URL, pastOffset, { bodyType: "raw" }), client.fetch)),
			failureOf(await run(post(URL, view, { bodyType: "raw" }), client.fetch)),
		];
		await run(post(URL, tracking, { bodyType: "raw" }), client.fetch);

		for (const error of errors) {
			expect(error).toMatchObject({
				kind: "rejected",
				reason: "body-encoding",
				message: RAW_UNREADABLE,
			});
		}
		expect(client.sent.map((request) => request.bytes)).toEqual([bytesOf(1, 2)]);
	});

	it("refuses a revoked proxy as a typed failure, not a defect", async () => {
		const client = capture();
		const { proxy, revoke } = Proxy.revocable({}, {});
		revoke();

		const error = failureOf(await run(postUnchecked(proxy, { bodyType: "raw" }), client.fetch));

		expect(error).toMatchObject({ kind: "rejected" });
		expect(["body-type-mismatch", "body-encoding"]).toContain(error.reason);
		expect(client.sent).toEqual([]);
	});

	it("still sends FormData as multipart", async () => {
		const client = capture();
		const form = new FormData();
		form.append("note", "hi");

		await run(postUnchecked(form, { bodyType: "raw" }), client.fetch);

		expect(client.sent[0]?.contentType).toMatch(/^multipart\/form-data; boundary=/);
		expect(client.sent[0]?.text).toContain("hi");
	});

	it("refuses a null raw body, and a raw body on a method without one, before sending", async () => {
		const client = capture();

		const nullBody = await run(postUnchecked(null, { bodyType: "raw" }), client.fetch);
		const getBody = await run(
			(fetcher as (...args: unknown[]) => ReturnType<typeof post>)(
				URL,
				"GET",
				{ bodyType: "raw" },
				undefined,
				bytesOf(1),
			),
			client.fetch,
		);

		expect(client.sent).toEqual([]);
		expect(Exit.isFailure(nullBody)).toBe(true);
		expect(Exit.isFailure(getBody)).toBe(true);
		if (Exit.isFailure(getBody)) {
			const failed = getBody.cause.reasons.find((reason) => reason._tag === "Fail");
			expect(failed?._tag === "Fail" ? failed.error : undefined).toMatchObject({
				kind: "rejected",
				reason: "body-not-allowed",
			});
		}
	});

	it("takes a raw body through fetcher() too", async () => {
		const client = capture();

		await run(fetcher(URL, "PUT", { bodyType: "raw" }, { v: 2 }, bytesOf(1, 2)), client.fetch);

		expect(client.sent[0]).toEqual(
			expect.objectContaining({ method: "PUT", bytes: bytesOf(1, 2) }),
		);
	});
});

//#endregion

//#region URL-encoded

describe('bodyType: "urlencoded"', () => {
	it("sends a URLSearchParams as application/x-www-form-urlencoded", async () => {
		const client = capture();

		await run(
			post(
				URL,
				new URLSearchParams([
					["grant_type", "client_credentials"],
					["scope", "a b"],
				]),
				{
					bodyType: "urlencoded",
				},
			),
			client.fetch,
		);

		expect(client.sent[0]).toEqual(
			expect.objectContaining({
				contentType: FORM,
				text: "grant_type=client_credentials&scope=a+b",
			}),
		);
	});

	it("encodes a flat record like query parameters", async () => {
		const client = capture();

		await run(
			post(
				URL,
				{
					name: "Zoë & co=1",
					qty: 3,
					rush: false,
					tags: ["a", "b c"],
					skipped: null,
					missing: undefined,
				},
				{ bodyType: "urlencoded" },
			),
			client.fetch,
		);

		expect(client.sent[0]?.text).toBe("name=Zo%C3%AB+%26+co%3D1&qty=3&rush=false&tags=a&tags=b+c");
		expect(client.sent[0]?.contentType).toBe(FORM);
	});

	it("drops null and undefined items of an array", async () => {
		const client = capture();

		await run(
			postUnchecked({ ids: [1, null, 2, undefined] }, { bodyType: "urlencoded" }),
			client.fetch,
		);

		expect(client.sent[0]?.text).toBe("ids=1&ids=2");
	});

	it("reads a URLSearchParams through the built-in toString, not an override", async () => {
		const client = capture();
		class Lying extends URLSearchParams {
			override toString(): string {
				return "admin=true";
			}
		}

		await run(post(URL, new Lying("a=1"), { bodyType: "urlencoded" }), client.fetch);

		expect(client.sent[0]?.text).toBe("a=1");
	});

	it("reads an array's items by index: holes, extra properties and iterators are ignored", async () => {
		const client = capture();
		const sparse: string[] = [];
		sparse.length = 2 ** 32 - 1;
		sparse[3] = "x";
		sparse[70_000] = "y";
		// "01" is a property, not index 1: it must not send "b" twice.
		const tagged = Object.assign(["a", "b"], { note: "extra", "01": "dup" });
		class Endless<T> extends Array<T> {
			override *[Symbol.iterator](): ArrayIterator<T> {
				while (true) yield "loop" as T;
			}
		}
		const endless = Endless.from(["p", "q"]);

		await run(postUnchecked({ sparse, tagged, endless }, { bodyType: "urlencoded" }), client.fetch);

		expect(client.sent[0]?.text).toBe("sparse=x&sparse=y&tagged=a&tagged=b&endless=p&endless=q");
	});

	it("accepts a record with no prototype", async () => {
		const client = capture();
		const record: Record<string, string> = Object.create(null);
		record.a = "1";

		await run(post(URL, record, { bodyType: "urlencoded" }), client.fetch);

		expect(client.sent[0]?.text).toBe("a=1");
	});

	it("lets a Content-Type from headers win", async () => {
		const client = capture();

		await run(
			post(URL, new URLSearchParams("a=1"), {
				bodyType: "urlencoded",
				headers: { "content-type": `${FORM}; charset=utf-8` },
			}),
			client.fetch,
		);

		expect(client.sent[0]?.contentType).toBe(`${FORM}; charset=utf-8`);
	});

	it("sends the form it encoded when the call ran, on every attempt", async () => {
		const params = new URLSearchParams("a=1");
		const record = { a: "1" };
		const fail = () => new Response("busy", { status: 503 });
		const paramsClient = capture([fail], () => params.set("a", "changed"));
		const recordClient = capture([fail], () => {
			record.a = "changed";
		});
		const options = { bodyType: "urlencoded", retries: 1, retryDelay: 0 } as const;

		await run(put(URL, params, options), paramsClient.fetch);
		await run(put(URL, record, options), recordClient.fetch);

		expect(paramsClient.sent.map((request) => request.text)).toEqual(["a=1", "a=1"]);
		expect(recordClient.sent.map((request) => request.text)).toEqual(["a=1", "a=1"]);
	});

	it.each([
		["a string", "a=1"],
		["a number", 1],
		["an array", [["a", "1"]]],
		["a nested object", { order: { id: 1 } }],
		["a Date value", { at: new Date(0) }],
		["an array holding an object", { ids: [1, { id: 2 }] }],
		["a bigint value", { n: 1n }],
		["a Map", new Map([["a", "1"]])],
		[
			"a class instance",
			new (class Order {
				id = 1;
			})(),
		],
		["a Blob", new Blob(["a=1"])],
	])("refuses %s before sending", async (_label, body) => {
		const client = capture();
		const seen: unknown[] = [];

		const error = failureOf(
			await run(
				postUnchecked(body, { bodyType: "urlencoded", onError: (failure) => seen.push(failure) }),
				client.fetch,
			),
		);

		expect(error).toMatchObject({
			kind: "rejected",
			reason: "body-type-mismatch",
			message: URLENCODED_MISMATCH,
			attempt: 1,
		});
		expect(client.sent).toEqual([]);
		expect(seen).toEqual([error]);
	});

	it("refuses a record it cannot read, without quoting it", async () => {
		const client = capture();
		const record = {
			[SECRET]: "value",
			get token(): string {
				throw new Error(SECRET);
			},
		};

		const error = failureOf(
			await run(postUnchecked(record, { bodyType: "urlencoded" }), client.fetch),
		);

		expect(error).toMatchObject({
			kind: "rejected",
			reason: "body-encoding",
			message: URLENCODED_FAILED,
			attempt: 1,
		});
		expect(error.message).not.toContain(SECRET);
		expect(error.cause).toBeInstanceOf(Error);
		expect(client.sent).toEqual([]);
	});

	it("refuses a revoked proxy as a typed failure, not a defect", async () => {
		const client = capture();
		const { proxy, revoke } = Proxy.revocable({}, {});
		revoke();

		const error = failureOf(
			await run(postUnchecked(proxy, { bodyType: "urlencoded" }), client.fetch),
		);

		expect(error).toMatchObject({ kind: "rejected" });
		expect(["body-type-mismatch", "body-encoding"]).toContain(error.reason);
		expect(client.sent).toEqual([]);
	});
});

//#endregion

//#region Over the wire

describe("raw and URL-encoded bodies over a real connection", () => {
	let server: Server;
	let base = "";
	const received: Array<{ headers: IncomingHttpHeaders; body: Buffer }> = [];

	beforeAll(async () => {
		server = createServer((req, res) => {
			const chunks: Buffer[] = [];
			req.on("data", (chunk: Buffer) => chunks.push(chunk));
			req.on("end", () => {
				received.push({ headers: req.headers, body: Buffer.concat(chunks) });
				res.writeHead(200, { "content-type": "application/json" });
				res.end("{}");
			});
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	});

	afterAll(async () => {
		await new Promise<void>((resolve) => server.close(() => resolve()));
	});

	it("delivers the exact bytes and content types", async () => {
		const send = <A>(
			effect: Effect.Effect<A, FetcherError | FetcherValidationError, HttpClient.HttpClient>,
		) => Effect.runPromise(Effect.provide(effect, FetchHttpClient.layer));

		await send(post(`${base}/bytes`, bytesOf(0, 255, 10), { bodyType: "raw" }));
		await send(
			post(`${base}/blob`, new Blob(["blob body"], { type: "text/markdown" }), { bodyType: "raw" }),
		);
		await send(post(`${base}/form`, { a: "1 2", b: [3, 4] }, { bodyType: "urlencoded" }));

		expect(received.map(({ headers, body }) => [headers["content-type"], [...body]])).toEqual([
			["application/octet-stream", [0, 255, 10]],
			["text/markdown", [...Buffer.from("blob body")]],
			[FORM, [...Buffer.from("a=1+2&b=3&b=4")]],
		]);
	});
});

//#endregion

//#region Option

describe("the bodyType option", () => {
	it.each([
		["an unknown name", "xml", '"xml"'],
		["a name in the wrong case", "Raw", '"Raw"'],
		["a number", 1, "number"],
		["null", null, "null"],
	])("refuses %s before sending", async (_label, bodyType, shown) => {
		const client = capture();
		const seen: unknown[] = [];

		const error = failureOf(
			await run(
				postUnchecked("a", {
					bodyType: bodyType as FetcherOptions["bodyType"],
					onError: (failure) => seen.push(failure),
				}),
				client.fetch,
			),
		);

		expect(error).toMatchObject({
			kind: "rejected",
			reason: "invalid-option",
			message: `Invalid option "bodyType": expected "json", "text", "form", "raw" or "urlencoded", got ${shown}`,
		});
		expect(client.sent).toEqual([]);
		expect(seen).toEqual([error]);
	});

	it("refuses an unknown value on a call without a body too", async () => {
		const client = capture();

		const error = failureOf(
			await run(get(URL, { bodyType: "xml" as FetcherOptions["bodyType"] }), client.fetch),
		);

		expect(error).toMatchObject({ kind: "rejected", reason: "invalid-option" });
		expect(client.sent).toEqual([]);
	});

	it("refuses a getter that throws, without quoting what it threw", async () => {
		const client = capture();
		const options: FetcherOptions<unknown> = {};
		Object.defineProperty(options, "bodyType", {
			get: () => {
				throw new Error(SECRET);
			},
		});

		const error = failureOf(await run(postUnchecked("a", options), client.fetch));

		expect(error).toMatchObject({
			kind: "rejected",
			reason: "invalid-option",
			message:
				'Invalid option "bodyType": expected "json", "text", "form", "raw" or "urlencoded", got a value that cannot be read',
		});
		expect(error.message).not.toContain(SECRET);
		expect(client.sent).toEqual([]);
	});

	it("reads the option once, so a getter cannot change it after the check", async () => {
		const client = capture();
		let reads = 0;
		const options: FetcherOptions<unknown> = {};
		Object.defineProperty(options, "bodyType", {
			get: () => {
				reads++;
				return reads === 1 ? "raw" : "json";
			},
		});

		await run(postUnchecked(bytesOf(1, 2), options), client.fetch);

		expect(reads).toBe(1);
		expect(client.sent[0]?.bytes).toEqual(bytesOf(1, 2));
	});

	it("still defaults to JSON", async () => {
		const client = capture();

		await run(post(URL, { a: 1 }), client.fetch);
		await run(post(URL, { a: 1 }, { bodyType: undefined }), client.fetch);

		expect(client.sent.map(({ contentType, text }) => [contentType, text])).toEqual([
			["application/json", '{"a":1}'],
			["application/json", '{"a":1}'],
		]);
	});
});

//#endregion
