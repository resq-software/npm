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

// A `status` failure keeps an allow-list of the response's headers
// (`STATUS_ERROR_HEADERS`), so a conditional `GET` answered `304` can read its
// validators. `location` and `link` hold URLs and are redacted as `error.url`
// is; `toSafeJSON()` leaves the headers out.

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Effect, Exit, Fiber, Layer } from "effect";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";
import { TestClock } from "effect/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bodyFreeCopy } from "../src/errors.js";
import {
	FetcherError,
	type FetcherErrorHeaders,
	type FetcherOptions,
	get,
	post,
	STATUS_ERROR_HEADERS,
} from "../src/index.js";

//#region Helpers

const URL_ = "https://api.test/items";
const DATE = "Wed, 23 Dec 2026 10:00:00 GMT";

const replying = (reply: () => Response) => {
	let sends = 0;
	const client = HttpClient.make((request) => {
		sends++;
		return Effect.succeed(HttpClientResponse.fromWeb(request, reply()));
	});
	return { sends: () => sends, layer: Layer.succeed(HttpClient.HttpClient, client) };
};

const answering = (status: number, headers: Record<string, string>, body: string | null = null) =>
	replying(() => new Response(body, { status, headers })).layer;

const failure = async <A, E>(
	effect: Effect.Effect<A, E, HttpClient.HttpClient>,
	layer: Layer.Layer<HttpClient.HttpClient>,
): Promise<FetcherError> => {
	const exit = await Effect.runPromise(Effect.exit(effect.pipe(Effect.provide(layer))));
	if (Exit.isSuccess(exit)) throw new Error("expected the call to fail");
	const error = exit.cause.reasons.find((reason) => reason._tag === "Fail")?.error;
	if (!(error instanceof FetcherError)) throw new Error(`expected a FetcherError: ${exit.cause}`);
	return error;
};

const headersOf = async (
	status: number,
	headers: Record<string, string>,
	options: FetcherOptions<unknown> = {},
): Promise<FetcherErrorHeaders | undefined> =>
	(await failure(get(URL_, { retries: 0, ...options }), answering(status, headers))).headers;

//#endregion

describe("STATUS_ERROR_HEADERS", () => {
	it("lists the kept names, lowercase and frozen", () => {
		expect(STATUS_ERROR_HEADERS).toEqual([
			"cache-control",
			"content-type",
			"etag",
			"last-modified",
			"link",
			"location",
			"retry-after",
		]);
		expect(Object.isFrozen(STATUS_ERROR_HEADERS)).toBe(true);
	});
});

describe("headers on a status failure", () => {
	it("gives a conditional GET answered 304 its validators", async () => {
		const error = await failure(
			get(URL_, { retries: 0, headers: { "if-none-match": '"v1"' } }),
			answering(304, { etag: '"v1"', "last-modified": DATE, "cache-control": "max-age=60" }),
		);

		expect(error).toMatchObject({ kind: "status", status: 304 });
		expect(error.headers).toStrictEqual({
			etag: '"v1"',
			"last-modified": DATE,
			"cache-control": "max-age=60",
		});
	});

	it("keeps every allow-listed header and drops every other", async () => {
		const headers = await headersOf(503, {
			"cache-control": "no-store",
			"content-type": "application/json",
			etag: 'W/"v2"',
			"last-modified": DATE,
			link: '</items?page=2>; rel="next"',
			location: "/items/7",
			"retry-after": "120",
			"set-cookie": "session=abc",
			"www-authenticate": 'Bearer realm="api"',
			"x-request-id": "r-1",
			"content-length": "0",
		});

		expect(headers).toStrictEqual({
			"cache-control": "no-store",
			"content-type": "application/json",
			etag: 'W/"v2"',
			"last-modified": DATE,
			link: '</items?page=2>; rel="next"',
			location: "/items/7",
			"retry-after": "120",
		});
	});

	it("matches the names ignoring case", async () => {
		const headers = await headersOf(404, {
			ETag: '"v3"',
			"Last-Modified": DATE,
			"CONTENT-TYPE": "text/plain",
		});

		expect(headers).toStrictEqual({
			etag: '"v3"',
			"last-modified": DATE,
			"content-type": "text/plain",
		});
	});

	it("is an empty, frozen object when none of the names came back", async () => {
		const headers = await headersOf(500, { "x-request-id": "r-2" });

		expect(headers).toStrictEqual({});
		expect(Object.isFrozen(headers)).toBe(true);
	});

	it("is frozen when it has values", async () => {
		const headers = await headersOf(410, { etag: '"v4"' });

		expect(headers).toStrictEqual({ etag: '"v4"' });
		expect(Object.isFrozen(headers)).toBe(true);
	});

	it("keeps Retry-After as sent beside retryAfterMs", async () => {
		const error = await failure(get(URL_, { retries: 0 }), answering(429, { "retry-after": "3" }));

		expect(error.headers?.["retry-after"]).toBe("3");
		expect(error.retryAfterMs).toBe(3000);
	});

	it("is set on a status failure of a body method too", async () => {
		const error = await failure(
			post(URL_, { a: 1 }, { retries: 0 }),
			answering(409, { etag: '"v5"' }),
		);

		expect(error.headers).toStrictEqual({ etag: '"v5"' });
	});

	it("is carried by a deadline error from the last failure", async () => {
		// No TestClock adjustment: a Retry-After past the deadline fails at once.
		const program = Effect.gen(function* () {
			const fiber = yield* Effect.forkChild(
				Effect.flip(get(URL_, { retries: 3, retryDelay: 100, deadline: 5_000 })),
			);
			return yield* Fiber.join(fiber);
		});
		const layer = Layer.merge(
			answering(429, { "retry-after": "30", etag: '"v16"' }),
			TestClock.layer(),
		);

		const error = await Effect.runPromise(program.pipe(Effect.provide(layer)));
		if (!(error instanceof FetcherError)) throw new Error("expected a FetcherError");

		expect(error).toMatchObject({ kind: "deadline", status: 429 });
		expect(error.headers).toStrictEqual({ "retry-after": "30", etag: '"v16"' });
	});

	it("is seen by retryOn and onError", async () => {
		const seen: Array<FetcherErrorHeaders | undefined> = [];
		await failure(
			get(URL_, {
				retries: 1,
				retryDelay: 0,
				retryOn: ({ error }) => {
					seen.push(error instanceof FetcherError ? error.headers : undefined);
					return false;
				},
				onError: (error) => {
					seen.push(error instanceof FetcherError ? error.headers : undefined);
				},
			}),
			answering(503, { etag: '"v6"' }),
		);

		expect(seen).toEqual([{ etag: '"v6"' }, { etag: '"v6"' }]);
	});
});

describe("the URLs a status failure's headers hold", () => {
	it("redacts Location as error.url is redacted", async () => {
		const headers = await headersOf(404, {
			location: "https://user:pass@api.test/next?token=abc&page=2#access_token=xyz",
		});

		expect(headers?.location).toBe(
			"https://REDACTED:REDACTED@api.test/next?token=REDACTED&page=2#access_token=REDACTED",
		);
	});

	it("redacts a relative Location and a Link with the call's own names", async () => {
		const headers = await headersOf(
			404,
			{ location: "/next?cursor=abc&page=2", link: '</next?cursor=abc>; rel="next"' },
			{ redactedQueryParams: ["cursor"] },
		);

		expect(headers).toStrictEqual({
			location: "/next?cursor=REDACTED&page=2",
			link: '</next?cursor=REDACTED>; rel="next"',
		});
	});

	it("redacts every Link target and keeps its parameters", async () => {
		const headers = await headersOf(404, {
			link: '<https://api.test/items?page=2&token=abc>; rel="next", </items?page=1&api_key=def>; rel="prev"',
		});

		expect(headers?.link).toBe(
			'<https://api.test/items?page=2&token=REDACTED>; rel="next", </items?page=1&api_key=REDACTED>; rel="prev"',
		);
	});

	it("redacts a URL in a quoted Link parameter", async () => {
		const headers = await headersOf(404, {
			link: '</a>; rel="alternate"; anchor="https://api.test/b?token=abc"',
		});

		expect(headers?.link).toBe('</a>; rel="alternate"; anchor="https://api.test/b?token=REDACTED"');
	});

	it("reads past an escaped quote inside a quoted value", async () => {
		const headers = await headersOf(404, {
			link: '</a>; title="say \\"hi\\""; anchor="https://api.test/e?token=abc"',
		});

		expect(headers?.link).toBe(
			'</a>; title="say \\"hi\\""; anchor="https://api.test/e?token=REDACTED"',
		);
	});

	it("does not end a quoted value at an escaped quote", async () => {
		const headers = await headersOf(404, {
			link: '</a>; title="say \\"hi"; anchor="https://api.test/f?token=abc"',
		});

		expect(headers?.link).toBe(
			'</a>; title="say \\"hi"; anchor="https://api.test/f?token=REDACTED"',
		);
	});

	it("keeps an escaped quote inside a quoted URL from splitting it", async () => {
		const headers = await headersOf(404, {
			link: '</a>; anchor="https://api.test/i?q=\\"&token=abc"',
		});

		expect(headers?.link).toBe('</a>; anchor="https://api.test/i?q=\\"&token=REDACTED"');
	});

	it("redacts a URL in a quoted value of prose on its own", async () => {
		const headers = await headersOf(404, {
			link: '</a>; title="why?  see https://api.test/j?sig=abc&page=1 now"',
		});

		expect(headers?.link).toBe(
			'</a>; title="why?  see https://api.test/j?sig=REDACTED&page=1 now"',
		);
	});

	it("redacts a URL outside any target or quoted value", async () => {
		const headers = await headersOf(404, {
			link: "</a>; rel=next; href=https://api.test/g?token=abc",
		});

		expect(headers?.link).toBe("</a>; rel=next; href=https://api.test/g?token=REDACTED");
	});

	it("redacts a URL an escaped quote leaves outside its quotes", async () => {
		const headers = await headersOf(404, {
			link: '</a>; title="x\\"; anchor="https://api.test/h?token=abc"',
		});

		expect(headers?.link).toBe('</a>; title="x\\"; anchor="https://api.test/h?token=REDACTED"');
	});

	it("still redacts a target after an unbalanced quote", async () => {
		const headers = await headersOf(404, {
			link: '</a>; title="oops, <https://api.test/c?token=abc>',
		});

		expect(headers?.link).not.toContain("token=abc");
	});

	it("redacts the rest of a Link with an unterminated target", async () => {
		const headers = await headersOf(404, {
			link: '</a>; rel="next", <https://api.test/d?token=abc',
		});

		expect(headers?.link).toBe('</a>; rel="next", <https://api.test/d?token=REDACTED');
	});

	it("keeps a Link that holds no secret as sent", async () => {
		const link = '</items?page=3>; rel="next"; title="Page 3"';

		expect((await headersOf(404, { link }))?.link).toBe(link);
	});
});

describe("where the headers are not", () => {
	it("is not set on a parse failure", async () => {
		const error = await failure(
			get(URL_, { retries: 0 }),
			answering(200, { etag: '"v7"', "content-type": "application/json" }, "not json"),
		);

		expect(error.kind).toBe("parse");
		expect(error.headers).toBeUndefined();
	});

	it("is not set on a too-large failure", async () => {
		const error = await failure(
			get(URL_, { retries: 0, maxResponseBytes: 2 }),
			answering(200, { etag: '"v8"' }, "[1,2,3]"),
		);

		expect(error.kind).toBe("too-large");
		expect(error.headers).toBeUndefined();
	});

	it("is left out of toSafeJSON", async () => {
		const error = await failure(
			get(URL_, { retries: 0 }),
			answering(404, { etag: '"v9"', location: "/x" }),
		);

		expect(error.headers).toBeDefined();
		expect(error.toSafeJSON()).not.toHaveProperty("headers");
	});

	it("is left out of JSON under future.bodyFreeMessages", async () => {
		const error = await failure(
			get(URL_, { retries: 0, future: { bodyFreeMessages: true } }),
			answering(404, { etag: '"v10"' }),
		);

		expect(error.headers).toStrictEqual({ etag: '"v10"' });
		const json = JSON.stringify(error);
		expect(json).toContain('"kind":"status"');
		expect(json).not.toContain("headers");
		expect(json).not.toContain("v10");
	});

	it("is in JSON without future.bodyFreeMessages, as url is", async () => {
		const error = await failure(get(URL_, { retries: 0 }), answering(404, { etag: '"v17"' }));

		const json = JSON.stringify(error);
		expect(json).toContain(`"url":${JSON.stringify(URL_)}`);
		expect(json).toContain(`"headers":${JSON.stringify({ etag: '"v17"' })}`);
	});

	it("is kept by the body-free copy, since headers are not body text", async () => {
		const error = await failure(get(URL_, { retries: 0 }), answering(404, { etag: '"v11"' }));

		expect(bodyFreeCopy(error).headers).toEqual({ etag: '"v11"' });
	});
});

describe("FetcherError's headers metadata", () => {
	const build = (headers: unknown) =>
		new FetcherError("HTTP 404", URL_, 404, undefined, 1, {
			kind: "status",
			headers: headers as FetcherErrorHeaders,
		});

	it("copies only allow-listed names with string values, frozen", () => {
		const given = { etag: '"v12"', "x-secret": "s", location: 7, link: undefined };
		const error = build(given);

		expect(error.headers).toStrictEqual({ etag: '"v12"' });
		expect(error.headers).not.toBe(given);
		expect(Object.isFrozen(error.headers)).toBe(true);
	});

	it("does not follow a change to the caller's object", () => {
		const given: Record<string, string> = { etag: '"v13"' };
		const error = build(given);
		given.etag = '"changed"';

		expect(error.headers?.etag).toBe('"v13"');
	});

	it("skips a header whose getter throws", () => {
		const given = {
			etag: '"v14"',
			get location(): string {
				throw new Error("PRIVATE-GETTER-TEXT");
			},
		};

		expect(build(given).headers).toEqual({ etag: '"v14"' });
	});

	it("is absent when not given", () => {
		expect(new FetcherError("HTTP 404", URL_, 404).headers).toBeUndefined();
	});
});

describe("headers on a status failure over a real socket", () => {
	let server: Server;
	let base = "";

	beforeAll(async () => {
		server = createServer((request, response) => {
			if (request.headers["if-none-match"] === '"v15"') {
				response.writeHead(304, { ETag: '"v15"', "Cache-Control": "max-age=30" }).end();
				return;
			}
			response.writeHead(200, { ETag: '"v15"', "content-type": "application/json" }).end("[1]");
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	});

	afterAll(async () => {
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	});

	it("reads a 304's validator", async () => {
		const error = await failure(
			get(`${base}/items`, { retries: 0, headers: { "if-none-match": '"v15"' } }),
			FetchHttpClient.layer,
		);

		expect(error).toMatchObject({ kind: "status", status: 304 });
		expect(error.headers).toStrictEqual({ etag: '"v15"', "cache-control": "max-age=30" });
	});
});
