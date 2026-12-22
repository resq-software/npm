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

// `maxResponseBytes` bounds a 2xx body: going over it cancels the body and fails
// the call as `too-large`. `maxErrorBodyBytes` bounds a non-2xx body read for
// the error: the rest is cancelled and the call still fails as the status
// failure. Both count decoded bytes as they arrive.

import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { gzipSync } from "node:zlib";
import { Cause, Effect, Exit, Layer, Tracer } from "effect";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
	FetcherError,
	type FetcherOptions,
	type FetcherValidationError,
	fetcher,
} from "../src/index.js";

//#region Helpers

const TARGET = "https://api.test/resource";
const encoder = new TextEncoder();

type FetchLayer = Layer.Layer<HttpClient.HttpClient>;

/** A client that answers every request with a fresh `Response`, counting requests. */
const transport = (reply: () => Response): { layer: FetchLayer; requests: () => number } => {
	let requests = 0;
	const layer = Layer.succeed(
		HttpClient.HttpClient,
		HttpClient.make((req) =>
			Effect.sync(() => {
				requests++;
				return HttpClientResponse.fromWeb(req, reply());
			}),
		),
	);
	return { layer, requests: () => requests };
};

interface Source {
	readonly body: ReadableStream<Uint8Array>;
	/** Reads the body answered: with no queue, one per chunk handed out. */
	readonly pulled: () => number;
	/** Times the reader cancelled the body. */
	readonly cancelled: () => number;
}

/** A body that hands out the given chunks one read at a time, then ends. */
const chunked = (...chunks: ReadonlyArray<string>): Source => {
	const queue = chunks.map((chunk) => encoder.encode(chunk));
	let pulled = 0;
	let cancelled = 0;
	const body = new ReadableStream<Uint8Array>(
		{
			pull: (controller) => {
				pulled++;
				const next = queue.shift();
				if (next === undefined) controller.close();
				else controller.enqueue(next);
			},
			cancel: () => {
				cancelled++;
			},
		},
		{ highWaterMark: 0 },
	);
	return { body, pulled: () => pulled, cancelled: () => cancelled };
};

/** A body that hands out `chunk` on every read and never ends. */
const endless = (chunk: string): Source => {
	const bytes = encoder.encode(chunk);
	let pulled = 0;
	let cancelled = 0;
	const body = new ReadableStream<Uint8Array>(
		{
			pull: (controller) => {
				pulled++;
				controller.enqueue(bytes.slice());
			},
			cancel: () => {
				cancelled++;
			},
		},
		{ highWaterMark: 0 },
	);
	return { body, pulled: () => pulled, cancelled: () => cancelled };
};

/** A body that fails as soon as it is read. */
const brokenBody = (): ReadableStream<Uint8Array> =>
	new ReadableStream<Uint8Array>({
		start: (controller) => controller.error(new Error("connection reset")),
	});

const success = (
	layer: FetchLayer,
	options: FetcherOptions<unknown> = {},
	method: "GET" | "HEAD" = "GET",
): Promise<unknown> =>
	Effect.runPromise(
		Effect.provide(
			method === "HEAD" ? fetcher(TARGET, "HEAD", options) : fetcher(TARGET, "GET", options),
			layer,
		),
	);

const failure = async (
	layer: FetchLayer,
	options: FetcherOptions<unknown> = {},
	input: string = TARGET,
): Promise<FetcherError> => {
	const error: FetcherError | FetcherValidationError = await Effect.runPromise(
		Effect.flip(Effect.provide(fetcher(input, "GET", options), layer)),
	);
	if (!(error instanceof FetcherError))
		throw new Error(`expected a FetcherError, got ${error._tag}`);
	return error;
};

const byteLength = (text: string): number => encoder.encode(text).byteLength;

interface EndedSpan {
	readonly attributes: ReadonlyMap<string, unknown>;
	readonly exit: Exit.Exit<unknown, unknown>;
}

/** A tracer that keeps every span's attributes and exit, as an exporter would receive them. */
const recordingTracer = () => {
	const ended: EndedSpan[] = [];
	const tracer = Tracer.make({
		span(options) {
			const attributes = new Map<string, unknown>();
			const span: Tracer.Span = {
				_tag: "Span",
				name: options.name,
				spanId: `span-${ended.length}`,
				traceId: "0af7651916cd43dd8448eb211c80319c",
				sampled: true,
				parent: options.parent,
				annotations: options.annotations,
				status: { _tag: "Started", startTime: options.startTime },
				attributes,
				links: [...options.links],
				kind: options.kind,
				end(_endTime, exit) {
					ended.push({ attributes, exit });
				},
				attribute(key, value) {
					attributes.set(key, value);
				},
				event() {},
				addLinks() {},
			};
			return span;
		},
	});
	return { ended, layer: Layer.succeed(Tracer.Tracer, tracer) };
};

//#endregion

describe("maxResponseBytes", () => {
	it("fails a 2xx body that goes over the limit as too-large, and cancels it", async () => {
		const source = endless("x".repeat(1_024));
		const { layer, requests } = transport(() => new Response(source.body, { status: 200 }));

		const error = await failure(layer, { maxResponseBytes: 4_096, timeout: 5_000 });

		expect(error.kind).toBe("too-large");
		expect(error.message).toBe("Response body exceeded maxResponseBytes (limit 4096 bytes)");
		expect(error.status).toBe(200);
		expect(error.limit).toBe(4_096);
		expect(error.source).toBe("stream");
		// The fifth 1 KiB chunk crossed the limit; nothing after it was read.
		expect(error.received).toBe(5_120);
		expect(source.pulled()).toBe(5);
		expect(source.cancelled()).toBe(1);
		expect(error.responseData).toBeUndefined();
		expect(error.bodyExcerpt).toBeUndefined();
		expect(requests()).toBe(1);
	});

	it("reads a body exactly at the limit, and fails it one byte lower", async () => {
		const body = JSON.stringify({ ok: true, items: [1, 2, 3] });
		const size = byteLength(body);

		await expect(
			success(transport(() => new Response(body)).layer, { maxResponseBytes: size }),
		).resolves.toEqual({ ok: true, items: [1, 2, 3] });

		const error = await failure(transport(() => new Response(body)).layer, {
			maxResponseBytes: size - 1,
		});
		expect(error.kind).toBe("too-large");
		expect(error.source).toBe("stream");
		expect(error.received).toBe(size);
	});

	it("counts decoded bytes, not characters", async () => {
		// Four characters, six bytes: each "é" is two bytes in UTF-8.
		const body = JSON.stringify("éé");

		const error = await failure(transport(() => new Response(body)).layer, {
			maxResponseBytes: 5,
		});
		expect(error.kind).toBe("too-large");
		expect(error.received).toBe(6);
		await expect(
			success(transport(() => new Response(body)).layer, { maxResponseBytes: 6 }),
		).resolves.toBe("éé");
	});

	it("fails fast on a Content-Length above the limit, before reading a byte", async () => {
		const source = endless("x".repeat(1_024));
		const { layer } = transport(
			() => new Response(source.body, { headers: { "content-length": "100000" } }),
		);

		const error = await failure(layer, { maxResponseBytes: 1_000 });

		expect(error.kind).toBe("too-large");
		expect(error.message).toBe(
			"Response body exceeded maxResponseBytes (limit 1000 bytes, Content-Length 100000)",
		);
		expect(error.source).toBe("content-length");
		expect(error.received).toBe(100_000);
		expect(error.limit).toBe(1_000);
		expect(source.pulled()).toBe(0);
		expect(source.cancelled()).toBe(1);
	});

	it("does not trust Content-Length for a compressed body: decoded bytes count", async () => {
		const { layer } = transport(
			() =>
				new Response(JSON.stringify({ ok: true }), {
					headers: { "content-encoding": "gzip", "content-length": "100000" },
				}),
		);

		await expect(success(layer, { maxResponseBytes: 1_000 })).resolves.toEqual({ ok: true });
	});

	it("trusts Content-Length for an identity-encoded body, in any letter case", async () => {
		const { layer } = transport(
			() =>
				new Response("x", {
					headers: { "content-encoding": "Identity", "content-length": "100000" },
				}),
		);

		const error = await failure(layer, { maxResponseBytes: 1_000 });

		expect(error.kind).toBe("too-large");
		expect(error.source).toBe("content-length");
		expect(error.received).toBe(100_000);
	});

	it("treats a Content-Encoding in any letter case as compressed", async () => {
		const { layer } = transport(
			() =>
				new Response(JSON.stringify({ ok: true }), {
					headers: { "content-encoding": "GZIP", "content-length": "100000" },
				}),
		);

		await expect(success(layer, { maxResponseBytes: 1_000 })).resolves.toEqual({ ok: true });
	});

	it.each(["abc", "100000, 100000", "-1", "1e9", "0x10000", "", "99999999999999999999"])(
		"ignores a Content-Length of %j, which is not one exact number",
		async (declared) => {
			const { layer } = transport(
				() =>
					new Response(JSON.stringify({ ok: true }), { headers: { "content-length": declared } }),
			);

			await expect(success(layer, { maxResponseBytes: 1_000 })).resolves.toEqual({ ok: true });
		},
	);

	it("reads a HEAD response as empty, whatever its Content-Length", async () => {
		const { layer } = transport(
			() => new Response(null, { status: 200, headers: { "content-length": "999999" } }),
		);

		await expect(success(layer, { maxResponseBytes: 10 }, "HEAD")).resolves.toBeNull();
	});

	it.each([204, 205])("reads a %i as empty, whatever its Content-Length", async (status) => {
		const { layer } = transport(
			() => new Response(null, { status, headers: { "content-length": "999999" } }),
		);

		await expect(success(layer, { maxResponseBytes: 10 })).resolves.toBeNull();
	});

	it("reads a 204, and a Content-Length of 0, as empty under a limit of 0", async () => {
		await expect(
			success(transport(() => new Response(null, { status: 204 })).layer, {
				maxResponseBytes: 0,
			}),
		).resolves.toBeNull();
		await expect(
			success(transport(() => new Response("", { headers: { "content-length": "0" } })).layer, {
				maxResponseBytes: 0,
			}),
		).resolves.toBeNull();
	});

	it("fails any byte under a limit of 0", async () => {
		const error = await failure(transport(() => new Response("1")).layer, {
			maxResponseBytes: 0,
		});

		expect(error.kind).toBe("too-large");
		expect(error.received).toBe(1);
		expect(error.limit).toBe(0);
	});

	it("is final: not retried, retryOn is not asked, onError sees it once", async () => {
		const retryOn = vi.fn(() => true);
		const onError = vi.fn();
		const { layer, requests } = transport(() => new Response("x".repeat(100)));

		const error = await failure(layer, {
			maxResponseBytes: 10,
			retries: 3,
			retryDelay: 0,
			retryOn,
			onError,
		});

		expect(error.kind).toBe("too-large");
		expect(requests()).toBe(1);
		expect(retryOn).not.toHaveBeenCalled();
		expect(onError).toHaveBeenCalledTimes(1);
		expect(onError).toHaveBeenCalledWith(error);
	});

	it("has no limit by default", async () => {
		const text = "y".repeat(2 * 1024 * 1024);

		await expect(success(transport(() => new Response(JSON.stringify(text))).layer)).resolves.toBe(
			text,
		);
	});

	it("gives a safe object with the limit and no body text", async () => {
		const source = endless("SECRET".repeat(100));
		const error = await failure(transport(() => new Response(source.body)).layer, {
			maxResponseBytes: 1_000,
		});

		expect(typeof error.traceId).toBe("string");
		expect(error.toSafeJSON()).toEqual({
			_tag: "FetcherError",
			kind: "too-large",
			message: "Response body exceeded maxResponseBytes (limit 1000 bytes)",
			url: TARGET,
			status: 200,
			attempt: 1,
			traceId: error.traceId,
			limit: 1_000,
			received: 1_200,
			source: "stream",
		});
	});

	it("marks the span, and keeps the body out of it", async () => {
		const { ended, layer: tracer } = recordingTracer();
		const source = endless("SECRET".repeat(100));

		const exit = await Effect.runPromiseExit(
			fetcher(TARGET, "GET", { maxResponseBytes: 1_000 }).pipe(
				Effect.provide(transport(() => new Response(source.body)).layer),
				Effect.provide(tracer),
			),
		);

		expect(Exit.isFailure(exit)).toBe(true);
		const span = ended[ended.length - 1];
		expect(span?.attributes.get("resq.http.too_large")).toBe(true);
		if (span === undefined || Exit.isSuccess(span.exit)) throw new Error("no failed span");
		expect(Cause.pretty(span.exit.cause)).not.toContain("SECRET");
	});
});

describe("maxErrorBodyBytes", () => {
	it("keeps the first bytes of an error body, cancels the rest, and fails as the status", async () => {
		const source = endless("x".repeat(1_024));
		const { layer } = transport(() => new Response(source.body, { status: 500 }));

		const error = await failure(layer, { maxErrorBodyBytes: 10, timeout: 5_000 });

		expect(error.kind).toBe("status");
		expect(error.status).toBe(500);
		expect(error.bodyExcerpt).toBe(`${"x".repeat(10)}...`);
		expect(error.message).toBe(`HTTP 500: ${"x".repeat(10)}...`);
		expect(error.responseData).toBeUndefined();
		expect(error.limit).toBeUndefined();
		expect(source.pulled()).toBe(1);
		expect(source.cancelled()).toBe(1);
	});

	it.each([
		["a JSON object", '{"error":"bad"}', 5, '{"err...'],
		["a number whose cut text would still parse", "12345", 2, "12..."],
	])("does not parse %s cut short", async (_label, body, limit, excerpt) => {
		const error = await failure(transport(() => new Response(body, { status: 400 })).layer, {
			maxErrorBodyBytes: limit,
		});

		expect(error.kind).toBe("status");
		expect(error.responseData).toBeUndefined();
		expect(error.bodyExcerpt).toBe(excerpt);
	});

	it("reads an error body at the limit in full, and parses it", async () => {
		const body = '{"error":"bad"}';
		const error = await failure(transport(() => new Response(body, { status: 400 })).layer, {
			maxErrorBodyBytes: byteLength(body),
		});

		expect(error.responseData).toEqual({ error: "bad" });
		expect(error.bodyExcerpt).toBe(body);
		expect(error.message).toBe(`HTTP 400: ${body}`);
	});

	it("still retries the status failure, cancelling every body", async () => {
		const sources: Source[] = [];
		const { layer, requests } = transport(() => {
			const source = endless("e".repeat(512));
			sources.push(source);
			return new Response(source.body, { status: 503 });
		});

		const error = await failure(layer, {
			maxErrorBodyBytes: 16,
			retries: 2,
			retryDelay: 0,
			timeout: 5_000,
		});

		expect(error.kind).toBe("status");
		expect(error.status).toBe(503);
		expect(requests()).toBe(3);
		expect(sources.map((source) => source.cancelled())).toEqual([1, 1, 1]);
	});

	it("keeps a 429's Retry-After and its message", async () => {
		const source = endless("r".repeat(256));
		const { layer } = transport(
			() => new Response(source.body, { status: 429, headers: { "retry-after": "1" } }),
		);

		const error = await failure(layer, { maxErrorBodyBytes: 4, retries: 0 });

		expect(error.retryAfterMs).toBe(1_000);
		expect(error.message).toBe(`Rate limit exceeded (429). Please slow down requests to ${TARGET}`);
		expect(error.bodyExcerpt).toBe("rrrr...");
	});

	it("never splits a character at the cut", async () => {
		// "€" is three bytes; a cut after four bytes falls inside it.
		const error = await failure(transport(() => new Response("ab€cd", { status: 500 })).layer, {
			maxErrorBodyBytes: 4,
		});

		expect(error.bodyExcerpt).toBe("ab...");
	});

	it("adds a single cut marker when maxErrorBodyChars cuts too", async () => {
		const error = await failure(
			transport(() => new Response("x".repeat(100), { status: 500 })).layer,
			{ maxErrorBodyBytes: 50, maxErrorBodyChars: 10 },
		);

		expect(error.bodyExcerpt).toBe(`${"x".repeat(10)}...`);
	});

	it("keeps nothing under a limit of 0, and reads an empty body as before", async () => {
		const cut = await failure(transport(() => new Response("abc", { status: 500 })).layer, {
			maxErrorBodyBytes: 0,
		});
		expect(cut.bodyExcerpt).toBe("...");
		expect(cut.message).toBe("HTTP 500: ...");
		expect(cut.responseData).toBeUndefined();

		const empty = await failure(transport(() => new Response("", { status: 500 })).layer, {
			maxErrorBodyBytes: 0,
		});
		expect(empty.bodyExcerpt).toBe("");
		expect(empty.message).toBe("HTTP 500: ");
		expect(empty.responseData).toBeNull();
	});

	it("leaves 2xx bodies to maxResponseBytes, which leaves error bodies alone", async () => {
		await expect(
			success(transport(() => new Response(JSON.stringify({ ok: "a".repeat(100) }))).layer, {
				maxErrorBodyBytes: 5,
			}),
		).resolves.toEqual({ ok: "a".repeat(100) });

		const error = await failure(
			transport(() => new Response("x".repeat(100), { status: 500 })).layer,
			{ maxResponseBytes: 5 },
		);
		expect(error.kind).toBe("status");
		expect(error.bodyExcerpt).toBe("x".repeat(100));
	});

	it("leaves an unreadable error body as before", async () => {
		const error = await failure(
			transport(() => new Response(brokenBody(), { status: 500 })).layer,
			{ maxErrorBodyBytes: 10 },
		);

		expect(error.kind).toBe("status");
		expect(error.bodyExcerpt).toBeUndefined();
		expect(error.message).toBe("HTTP 500: Request failed");
		expect(error.responseData).toBeUndefined();
	});

	it("leaves a body that ends below the limit whole, read chunk by chunk", async () => {
		const source = chunked('{"error":', '"bad"}');
		const error = await failure(transport(() => new Response(source.body, { status: 422 })).layer, {
			maxErrorBodyBytes: 1_000,
		});

		expect(error.responseData).toEqual({ error: "bad" });
		expect(error.bodyExcerpt).toBe('{"error":"bad"}');
		expect(source.cancelled()).toBe(0);
	});

	it.each([
		{ chunks: ["ab", "cd", "ef"], limit: 4, excerpt: "abcd...", label: "on a chunk boundary" },
		{ chunks: ["abc", "def"], limit: 4, excerpt: "abcd...", label: "inside a chunk" },
		{ chunks: ["ab", "€cd"], limit: 3, excerpt: "ab...", label: "inside a character" },
	])("cuts a body read chunk by chunk $label", async ({ chunks, limit, excerpt }) => {
		const source = chunked(...chunks);
		const error = await failure(transport(() => new Response(source.body, { status: 500 })).layer, {
			maxErrorBodyBytes: limit,
		});

		expect(error.bodyExcerpt).toBe(excerpt);
		expect(error.responseData).toBeUndefined();
		expect(source.cancelled()).toBe(1);
	});

	it("keeps a body that ends exactly at the limit over several chunks whole", async () => {
		const source = chunked('{"a"', ":1}");
		const error = await failure(transport(() => new Response(source.body, { status: 500 })).layer, {
			maxErrorBodyBytes: byteLength('{"a":1}'),
		});

		expect(error.responseData).toEqual({ a: 1 });
		expect(error.bodyExcerpt).toBe('{"a":1}');
	});

	it("reads a 304 as empty, whatever its Content-Length", async () => {
		const { layer } = transport(
			() => new Response(null, { status: 304, headers: { "content-length": "999999" } }),
		);

		const error = await failure(layer, { maxErrorBodyBytes: 0 });

		expect(error.kind).toBe("status");
		expect(error.status).toBe(304);
		expect(error.bodyExcerpt).toBe("");
	});
});

describe("reading a body", () => {
	/** A body that hands out one chunk, then fails like a reset connection. */
	const failsAfter = (first: string): ReadableStream<Uint8Array> => {
		let sent = false;
		return new ReadableStream<Uint8Array>(
			{
				pull: (controller) => {
					if (sent) {
						controller.error(new Error("connection reset"));
						return;
					}
					sent = true;
					controller.enqueue(encoder.encode(first));
				},
			},
			{ highWaterMark: 0 },
		);
	};

	/** An endless body whose cancel fails, as a custom body source's might. */
	const refusesCancel = (chunk: string): ReadableStream<Uint8Array> =>
		new ReadableStream<Uint8Array>(
			{
				pull: (controller) => controller.enqueue(encoder.encode(chunk)),
				cancel: () => {
					throw new Error("cancel refused");
				},
			},
			{ highWaterMark: 0 },
		);

	it.each([
		{ label: "fails at once", body: () => brokenBody() },
		{ label: "fails after a chunk", body: () => failsAfter('{"partial":') },
	])("fails a 2xx body that $label as a retried body-read transport failure", async ({ body }) => {
		const { layer, requests } = transport(() => new Response(body()));

		const error = await failure(layer, { retries: 1, retryDelay: 0 });

		expect(error.kind).toBe("transport");
		expect(error.reason).toBe("body-read");
		expect(error.status).toBe(200);
		expect(error.message).toBe(`Failed to parse response: Decode error (200 GET ${TARGET})`);
		expect(requests()).toBe(2);
	});

	it("drops a UTF-8 byte order mark before parsing, as before", async () => {
		const body = `\uFEFF${JSON.stringify({ ok: true })}`;

		await expect(success(transport(() => new Response(body)).layer)).resolves.toEqual({
			ok: true,
		});
		await expect(
			success(transport(() => new Response(body)).layer, { maxResponseBytes: 1_000 }),
		).resolves.toEqual({ ok: true });
	});

	const spoilers: ReadonlyArray<{ label: string; spoil: (response: Response) => void }> = [
		{ label: "locked", spoil: (response) => void response.body?.getReader() },
		{ label: "already used", spoil: (response) => void response.text() },
	];

	it.each(spoilers)(
		"fails a 2xx body a middleware $label as body-read, not a defect",
		async ({ spoil }) => {
			const { layer } = transport(() => {
				const response = new Response(JSON.stringify({ ok: true }));
				spoil(response);
				return response;
			});

			const error = await failure(layer);

			expect(error.kind).toBe("transport");
			expect(error.reason).toBe("body-read");
			expect(error.message).toBe(`Failed to parse response: Decode error (200 GET ${TARGET})`);
		},
	);

	it.each(spoilers)(
		"fails a 500 whose body a middleware $label as the status, not a defect",
		async ({ spoil }) => {
			const { layer } = transport(() => {
				const response = new Response("upstream detail", { status: 500 });
				spoil(response);
				return response;
			});

			const error = await failure(layer);

			expect(error.kind).toBe("status");
			expect(error.status).toBe(500);
			expect(error.message).toBe("HTTP 500: Request failed");
			expect(error.bodyExcerpt).toBeUndefined();
		},
	);

	it("keeps too-large when cancelling the rest of the body fails", async () => {
		const { layer } = transport(() => new Response(refusesCancel("x".repeat(100))));

		const error = await failure(layer, { maxResponseBytes: 150 });

		expect(error.kind).toBe("too-large");
		expect(error.source).toBe("stream");
		expect(error.received).toBe(200);
	});

	it("keeps the cut status failure when cancelling the rest of the body fails", async () => {
		const { layer } = transport(
			() => new Response(refusesCancel("y".repeat(100)), { status: 500 }),
		);

		const error = await failure(layer, { maxErrorBodyBytes: 10 });

		expect(error.kind).toBe("status");
		expect(error.bodyExcerpt).toBe(`${"y".repeat(10)}...`);
	});
});

describe("limit options", () => {
	it.each([
		["maxResponseBytes", -1, "-1"],
		["maxResponseBytes", 1.5, "1.5"],
		["maxResponseBytes", Number.NaN, "NaN"],
		["maxErrorBodyBytes", "10", "string"],
		["maxErrorBodyBytes", -1, "-1"],
	])("rejects %s = %s before sending", async (name, value, shown) => {
		const { layer, requests } = transport(() => new Response("{}"));

		const error = await failure(layer, { [name]: value } as FetcherOptions<unknown>);

		expect(error.kind).toBe("rejected");
		expect(error.reason).toBe("invalid-option");
		expect(error.message).toBe(
			`Invalid option "${name}": expected a non-negative integer or Infinity, got ${shown}`,
		);
		expect(requests()).toBe(0);
	});

	it("accepts Infinity for both", async () => {
		await expect(
			success(transport(() => new Response(JSON.stringify({ ok: true }))).layer, {
				maxResponseBytes: Number.POSITIVE_INFINITY,
				maxErrorBodyBytes: Number.POSITIVE_INFINITY,
			}),
		).resolves.toEqual({ ok: true });
	});
});

describe("on a real socket", () => {
	const TOTAL = 50 * 1024 * 1024;
	const MiB = 1024 * 1024;
	let server: Server;
	let base = "";
	const wire = { closedAt: new Map<string, number>(), errorRequests: 0 };

	/** Streams `total` bytes with backpressure, noting how many went out before the socket closed. */
	const pump = (res: ServerResponse, total: number, route: string): void => {
		const chunk = Buffer.alloc(64 * 1024, "a");
		let sent = 0;
		res.on("close", () => wire.closedAt.set(route, sent));
		const write = (): void => {
			while (sent < total) {
				sent += chunk.length;
				if (!res.write(chunk)) {
					res.once("drain", write);
					return;
				}
			}
			res.end();
		};
		write();
	};

	beforeAll(async () => {
		const bomb = gzipSync(Buffer.alloc(10 * MiB, "a"));
		server = createServer((req, res) => {
			switch (req.url) {
				case "/big":
					res.writeHead(200, { "content-type": "application/json" });
					pump(res, TOTAL, "/big");
					return;
				case "/declared":
					res.writeHead(200, { "content-length": String(TOTAL) });
					pump(res, TOTAL, "/declared");
					return;
				case "/bomb":
					res
						.writeHead(200, {
							"content-encoding": "gzip",
							"content-length": String(bomb.length),
						})
						.end(bomb);
					return;
				case "/error":
					wire.errorRequests++;
					res.writeHead(503).end("e".repeat(100 * 1024));
					return;
				case "/empty":
					res.writeHead(204).end();
					return;
				default:
					res.writeHead(200, { "content-length": "0" }).end();
			}
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	});

	afterAll(async () => {
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	});

	const onWire = (path: string, options: FetcherOptions<unknown>) =>
		failure(
			FetchHttpClient.layer,
			{ allowedHosts: ["127.0.0.1"], timeout: 10_000, ...options },
			`${base}${path}`,
		);

	it("cancels a 2xx body over the limit, so the server stops sending", async () => {
		const error = await onWire("/big", { maxResponseBytes: MiB });

		expect(error.kind).toBe("too-large");
		expect(error.source).toBe("stream");
		expect(error.received).toBeGreaterThan(MiB);
		await vi.waitFor(() => expect(wire.closedAt.has("/big")).toBe(true), { timeout: 5_000 });
		expect(wire.closedAt.get("/big")).toBeLessThan(TOTAL);
	});

	it("fails a declared Content-Length over the limit without reading the body", async () => {
		const error = await onWire("/declared", { maxResponseBytes: MiB });

		expect(error.kind).toBe("too-large");
		expect(error.source).toBe("content-length");
		expect(error.received).toBe(TOTAL);
		await vi.waitFor(() => expect(wire.closedAt.has("/declared")).toBe(true), {
			timeout: 5_000,
		});
		expect(wire.closedAt.get("/declared")).toBeLessThan(TOTAL);
	});

	it("counts the decoded bytes of a compressed body, so a small download cannot expand past the limit", async () => {
		const error = await onWire("/bomb", { maxResponseBytes: MiB });

		expect(error.kind).toBe("too-large");
		expect(error.source).toBe("stream");
	});

	it("truncates a large error body and still retries it", async () => {
		const error = await onWire("/error", {
			maxErrorBodyBytes: 1_024,
			retries: 1,
			retryDelay: 0,
		});

		expect(error.kind).toBe("status");
		expect(error.status).toBe(503);
		expect(error.bodyExcerpt).toBe(`${"e".repeat(1_024)}...`);
		expect(wire.errorRequests).toBe(2);
	});

	it("reads a 204 and a Content-Length of 0 under limits of 0", async () => {
		const read = (path: string) =>
			Effect.runPromise(
				Effect.provide(
					fetcher(`${base}${path}`, "GET", {
						allowedHosts: ["127.0.0.1"],
						maxResponseBytes: 0,
						maxErrorBodyBytes: 0,
					}),
					FetchHttpClient.layer,
				),
			);

		await expect(read("/empty")).resolves.toBeNull();
		await expect(read("/zero")).resolves.toBeNull();
	});
});
