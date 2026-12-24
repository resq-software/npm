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

// `responseType` says how a `2xx` body is read: `"json"` (the default) parses it,
// `"text"` decodes it (with a valid `charset` label, UTF-8 otherwise), `"bytes"`
// returns it as an exact `Uint8Array`, and `"void"` does not read it at all and
// releases the connection. Every type that reads honours `maxResponseBytes`; a
// status failure is read as before, whatever the type.

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Effect, Exit, Layer, Schema } from "effect";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	type FetcherError,
	type FetcherOptions,
	fetcher,
	get,
	getResponse,
	head,
	headResponse,
	post,
} from "../src/index.js";

//#region Helpers

const URL_ = "https://api.test/file";
const LATIN1_CAFE = new Uint8Array([0x63, 0x61, 0x66, 0xe9]);

const scripted = (reply: () => Response) => {
	let sends = 0;
	const client = HttpClient.make((request) => {
		sends++;
		return Effect.succeed(HttpClientResponse.fromWeb(request, reply()));
	});
	return { sends: () => sends, layer: Layer.succeed(HttpClient.HttpClient, client) };
};

const exitOf = <A, E>(
	effect: Effect.Effect<A, E, HttpClient.HttpClient>,
	layer: Layer.Layer<HttpClient.HttpClient>,
) => Effect.runPromise(Effect.exit(effect.pipe(Effect.provide(layer))));

const succeed = async <A, E>(
	effect: Effect.Effect<A, E, HttpClient.HttpClient>,
	layer: Layer.Layer<HttpClient.HttpClient>,
): Promise<A> => {
	const exit = await exitOf(effect, layer);
	if (!Exit.isSuccess(exit)) throw new Error(`expected the call to succeed: ${exit.cause}`);
	return exit.value;
};

const failure = async <A, E>(
	effect: Effect.Effect<A, E, HttpClient.HttpClient>,
	layer: Layer.Layer<HttpClient.HttpClient>,
): Promise<FetcherError> => {
	const exit = await exitOf(effect, layer);
	if (Exit.isSuccess(exit)) throw new Error("expected the call to fail");
	const error = exit.cause.reasons.find((reason) => reason._tag === "Fail")?.error;
	if (error === undefined) throw new Error(`expected a failure: ${exit.cause}`);
	return error as FetcherError;
};

/** A body that never ends, recording whether it was cancelled. */
const endless = () => {
	const state = { cancelled: false, pulls: 0 };
	const body = new ReadableStream<Uint8Array>({
		pull: (controller) => {
			state.pulls++;
			if (state.pulls === 1) controller.enqueue(new Uint8Array([1, 2, 3]));
			return new Promise<void>(() => undefined);
		},
		cancel: () => {
			state.cancelled = true;
		},
	});
	return { state, body };
};

//#endregion

//#region The types

describe('responseType: "text"', () => {
	it("returns the body as a string, not parsed", async () => {
		const { layer } = scripted(
			() => new Response('{"a":1}', { headers: { "content-type": "application/json" } }),
		);

		await expect(succeed(get(URL_, { responseType: "text" }), layer)).resolves.toBe('{"a":1}');
	});

	it("decodes with the charset the content type names", async () => {
		const { layer } = scripted(
			() =>
				new Response(LATIN1_CAFE, {
					headers: { "content-type": "text/plain; charset=ISO-8859-1" },
				}),
		);

		await expect(succeed(get(URL_, { responseType: "text" }), layer)).resolves.toBe("café");
	});

	it("reads a quoted charset label, in any case, among other parameters", async () => {
		const { layer } = scripted(
			() =>
				new Response(LATIN1_CAFE, {
					headers: { "content-type": 'text/plain; format=flowed; CharSet="windows-1252"' },
				}),
		);

		await expect(succeed(get(URL_, { responseType: "text" }), layer)).resolves.toBe("café");
	});

	it("reads a quoted label followed by whitespace before the next parameter", async () => {
		const { layer } = scripted(
			() =>
				new Response(LATIN1_CAFE, {
					headers: { "content-type": 'text/plain; charset="windows-1252" ; format=flowed' },
				}),
		);

		await expect(succeed(get(URL_, { responseType: "text" }), layer)).resolves.toBe("café");
	});

	it.each([
		[
			"a semicolon inside an earlier quoted value",
			'text/plain; x="a;charset=utf-8;b"; charset=windows-1252',
		],
		["a quoted-pair escape", 'text/plain; charset="windows\\-1252"'],
		["an empty charset before a valid one", 'text/plain; charset=""; charset=windows-1252'],
		["an unterminated quoted label", 'text/plain; charset="windows-1252'],
		["a parameter with no value", "text/plain; flowed; charset=windows-1252"],
		["a blank unquoted charset before a valid one", "text/plain; charset= ; charset=windows-1252"],
		["whitespace after the equals sign", 'text/plain; charset= "windows-1252"'],
		["a tab before a quoted label", 'text/plain; charset=\t"windows-1252"'],
		[
			"a charset of other whitespace before a valid one",
			"text/plain; charset=\f; charset=windows-1252",
		],
	])("finds the charset past %s", async (_case, contentType) => {
		const { layer } = scripted(
			() => new Response(LATIN1_CAFE, { headers: { "content-type": contentType } }),
		);

		await expect(succeed(get(URL_, { responseType: "text" }), layer)).resolves.toBe("café");
	});

	it.each([
		["an unknown label", "text/plain; charset=x-not-a-charset"],
		["no label", "text/plain"],
		["no content type", undefined],
		["an empty label", "text/plain; charset="],
		["the replacement label", "text/plain; charset=replacement"],
	])("falls back to UTF-8 with %s", async (_name, contentType) => {
		const headers: Record<string, string> =
			contentType === undefined ? {} : { "content-type": contentType };
		const { layer } = scripted(() => new Response(new TextEncoder().encode("café ✓"), { headers }));

		await expect(succeed(get(URL_, { responseType: "text" }), layer)).resolves.toBe("café ✓");
	});

	it("drops a leading UTF-8 byte-order mark and replaces malformed bytes", async () => {
		const { layer } = scripted(
			() =>
				new Response(new Uint8Array([0xef, 0xbb, 0xbf, 0x68, 0x69, 0xff]), {
					headers: { "content-type": "text/plain; charset=utf-8" },
				}),
		);

		await expect(succeed(get(URL_, { responseType: "text" }), layer)).resolves.toBe("hi\uFFFD");
	});

	it("carries nothing from a body that ends inside a character into the next call", async () => {
		const bodies = [new Uint8Array([0x61, 0xe2, 0x82]), new Uint8Array([0x68, 0x69])];
		let next = 0;
		const { layer } = scripted(() => new Response(bodies[next++] ?? new Uint8Array(0)));

		await expect(succeed(get(URL_, { responseType: "text" }), layer)).resolves.toBe("a\uFFFD");
		await expect(succeed(get(URL_, { responseType: "text" }), layer)).resolves.toBe("hi");
	});

	it("returns an empty string for an empty body", async () => {
		const { layer } = scripted(() => new Response(null, { status: 204 }));

		await expect(succeed(get(URL_, { responseType: "text" }), layer)).resolves.toBe("");
	});

	it("validates the string with the schema", async () => {
		const { layer } = scripted(() => new Response("42"));

		await expect(
			succeed(get(URL_, { responseType: "text", schema: Schema.NumberFromString }), layer),
		).resolves.toBe(42);
	});
});

describe('responseType: "bytes"', () => {
	it("returns the exact bytes", async () => {
		const sent = new Uint8Array([0, 255, 1, 2, 0x7b]);
		const { layer } = scripted(
			() => new Response(sent, { headers: { "content-type": "application/json" } }),
		);

		const bytes = await succeed(get(URL_, { responseType: "bytes" }), layer);

		expect(bytes).toBeInstanceOf(Uint8Array);
		expect([...bytes]).toEqual([...sent]);
		expect(bytes.byteOffset).toBe(0);
		expect(bytes.buffer.byteLength).toBe(sent.byteLength);
	});

	it("returns bytes of their own, never the stream's chunk", async () => {
		const backing = new Uint8Array(16).fill(9);
		const chunk = backing.subarray(4, 8);
		chunk.set([1, 2, 3, 4]);
		const { layer } = scripted(
			() =>
				new Response(
					new ReadableStream<Uint8Array>({
						start: (controller) => {
							controller.enqueue(chunk);
							controller.close();
						},
					}),
				),
		);

		const bytes = await succeed(get(URL_, { responseType: "bytes" }), layer);
		chunk.fill(0);

		expect([...bytes]).toEqual([1, 2, 3, 4]);
		expect(bytes.byteOffset).toBe(0);
		expect(bytes.buffer.byteLength).toBe(4);
	});

	it("copies a Node Buffer chunk too, whose slice() is a view", async () => {
		const chunk = Buffer.from([1, 2, 3, 4]);
		const { layer } = scripted(
			() =>
				new Response(
					new ReadableStream<Uint8Array>({
						start: (controller) => {
							controller.enqueue(chunk);
							controller.close();
						},
					}),
				),
		);

		const bytes = await succeed(get(URL_, { responseType: "bytes" }), layer);
		chunk.fill(0);

		expect([...bytes]).toEqual([1, 2, 3, 4]);
		expect(bytes.byteOffset).toBe(0);
		expect(bytes.buffer.byteLength).toBe(4);
	});

	it("returns no bytes for an empty body", async () => {
		const { layer } = scripted(() => new Response(null, { status: 204 }));

		const bytes = await succeed(get(URL_, { responseType: "bytes" }), layer);

		expect(bytes).toBeInstanceOf(Uint8Array);
		expect(bytes.byteLength).toBe(0);
	});
});

describe('responseType: "void"', () => {
	it("resolves to undefined without reading the body, and releases it", async () => {
		const { state, body } = endless();
		const { layer } = scripted(() => new Response(body));

		await expect(succeed(get(URL_, { responseType: "void" }), layer)).resolves.toBeUndefined();
		expect(state.cancelled).toBe(true);
	});

	it("is not held to maxResponseBytes, since nothing is read", async () => {
		const { layer } = scripted(
			() => new Response("x".repeat(64), { headers: { "content-length": "64" } }),
		);

		await expect(
			succeed(post(URL_, { a: 1 }, { responseType: "void", maxResponseBytes: 8 }), layer),
		).resolves.toBeUndefined();
	});
});

describe('responseType: "json" and the default', () => {
	it("parses the body as before", async () => {
		const { layer } = scripted(() => new Response('{"a":1}'));

		await expect(succeed(get(URL_), layer)).resolves.toEqual({ a: 1 });
		await expect(succeed(get(URL_, { responseType: "json" }), layer)).resolves.toEqual({ a: 1 });
	});

	it("still fails a body that is not JSON", async () => {
		const { layer } = scripted(() => new Response("plain words"));

		const error = await failure(get(URL_), layer);

		expect(error.kind).toBe("parse");
	});
});

//#endregion

//#region Limits, status failures, HEAD and the entry points

describe("responseType: limits and status failures", () => {
	it.each(["text", "bytes"] as const)(
		"holds %s to maxResponseBytes, declared or streamed",
		async (responseType) => {
			const declared = scripted(
				() => new Response("x".repeat(64), { headers: { "content-length": "64" } }),
			);
			const streamed = scripted(() => new Response("x".repeat(64)));

			const options = { responseType, maxResponseBytes: 8 } as const;
			expect(await failure(get(URL_, options), declared.layer)).toMatchObject({
				kind: "too-large",
				source: "content-length",
			});
			expect(await failure(get(URL_, options), streamed.layer)).toMatchObject({
				kind: "too-large",
				source: "stream",
			});
		},
	);

	it.each(["text", "bytes", "void"] as const)(
		"fails a status error as before under %s",
		async (responseType) => {
			const { layer } = scripted(() => new Response('{"error":"gone"}', { status: 410 }));

			const error = await failure(get(URL_, { responseType }), layer);

			expect(error).toMatchObject({ kind: "status", status: 410, responseData: { error: "gone" } });
		},
	);

	it.each([
		["text", ""],
		["void", undefined],
	] as const)(
		"gives a HEAD call's data under %s its empty value",
		async (responseType, expected) => {
			const { layer } = scripted(() => new Response(null, { status: 200 }));

			await expect(succeed(fetcher(URL_, "HEAD", { responseType }), layer)).resolves.toBe(expected);
		},
	);

	it("gives a HEAD call's data an empty Uint8Array under bytes", async () => {
		const { layer } = scripted(() => new Response(null, { status: 200 }));

		const bytes = await succeed(fetcher(URL_, "HEAD", { responseType: "bytes" }), layer);

		expect(bytes.byteLength).toBe(0);
	});

	it.each(["json", "text", "bytes", "void"] as const)(
		"gives head() no data under %s",
		async (responseType) => {
			const { layer } = scripted(() => new Response(null, { status: 200 }));

			const response = await succeed(head(URL_, { responseType }), layer);

			expect(response.data).toBeUndefined();
			expect(response.status).toBe(200);
		},
	);

	it("reaches the *Response verbs and fetcher()", async () => {
		const { layer } = scripted(
			() => new Response("hi", { headers: { "content-type": "text/plain" } }),
		);

		const response = await succeed(getResponse(URL_, { responseType: "text" }), layer);
		const headed = await succeed(headResponse(URL_, { responseType: "text" }), layer);
		const direct = await succeed(fetcher(URL_, "GET", { responseType: "bytes" }), layer);

		expect(response).toMatchObject({ data: "hi", status: 200 });
		expect(headed.data).toBeUndefined();
		expect([...direct]).toEqual([...new TextEncoder().encode("hi")]);
	});
});

describe("responseType: the option", () => {
	it.each([
		["an unknown name", "blob", 'got "blob"'],
		["a different case", "TEXT", 'got "TEXT"'],
		["a number", 1, "got number"],
		["null", null, "got null"],
	])("refuses %s before anything is sent", async (_name, value, got) => {
		const { sends, layer } = scripted(() => new Response("{}"));
		const options = { responseType: value } as unknown as FetcherOptions;

		const error = await failure(get(URL_, options), layer);

		expect(error).toMatchObject({ kind: "rejected", reason: "invalid-option" });
		expect(error.message).toContain(
			'Invalid option "responseType": expected "json", "text", "bytes" or "void"',
		);
		expect(error.message).toContain(got);
		expect(sends()).toBe(0);
	});

	it("refuses a responseType that cannot be read", async () => {
		const { sends, layer } = scripted(() => new Response("{}"));
		const options = Object.defineProperty({}, "responseType", {
			enumerable: true,
			get: () => {
				throw new Error("PRIVATE-GETTER-TEXT");
			},
		}) as FetcherOptions;

		const error = await failure(get(URL_, options), layer);

		expect(error).toMatchObject({ kind: "rejected", reason: "invalid-option" });
		expect(error.message).toContain("got a value that cannot be read");
		expect(error.message).not.toContain("PRIVATE-GETTER-TEXT");
		expect(sends()).toBe(0);
	});

	it("reads it once per run, for every attempt", async () => {
		let reads = 0;
		let replies = 0;
		const { layer } = scripted(() =>
			++replies === 1 ? new Response("busy", { status: 503 }) : new Response("done"),
		);
		const options = Object.defineProperty(
			{ retries: 1, retryDelay: 1, retryJitter: "none" },
			"responseType",
			{
				enumerable: true,
				get: () => {
					reads++;
					return reads === 1 ? "text" : "json";
				},
			},
		) as FetcherOptions;

		await expect(succeed(get(URL_, options), layer)).resolves.toBe("done");
		expect(reads).toBe(1);
	});
});

//#endregion

//#region A real connection

describe("responseType over a real socket", () => {
	let server: Server;
	let base = "";

	beforeAll(async () => {
		server = createServer((request, response) => {
			if (request.url === "/latin1") {
				response
					.writeHead(200, { "content-type": "text/plain; charset=iso-8859-1" })
					.end(Buffer.from(LATIN1_CAFE));
				return;
			}
			if (request.url === "/binary") {
				response
					.writeHead(200, { "content-type": "application/octet-stream" })
					.end(Buffer.from([0, 1, 254, 255]));
				return;
			}
			// Headers and one chunk, then nothing: a body that never ends.
			response.writeHead(200, { "content-type": "application/octet-stream" });
			response.write(Buffer.from([1, 2, 3]));
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	});

	afterAll(async () => {
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	});

	it("decodes text with the server's charset", async () => {
		await expect(
			succeed(get(`${base}/latin1`, { responseType: "text" }), FetchHttpClient.layer),
		).resolves.toBe("café");
	});

	it("returns binary bytes", async () => {
		const bytes = await succeed(
			get(`${base}/binary`, { responseType: "bytes" }),
			FetchHttpClient.layer,
		);

		expect([...bytes]).toEqual([0, 1, 254, 255]);
	});

	it("completes without reading a body that never ends", async () => {
		await expect(
			succeed(
				get(`${base}/endless`, { responseType: "void", timeout: 2_000 }),
				FetchHttpClient.layer,
			),
		).resolves.toBeUndefined();
	});
});

//#endregion
