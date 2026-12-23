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

// `future.strictUrls` applies 4.0's input rule early: an input that names a
// scheme other than `http` or `https` fails pre-flight as `scheme-not-allowed`
// on every runtime, rather than being joined onto the base URL as a relative
// path (`<base>/file:///etc/passwd`) or, in a page, sent as it is. The scheme is
// read as the URL parser reads it, so `users:search` names the scheme `users`
// and a relative path with a colon is written `./users:search`.

import { Effect, Exit, Layer } from "effect";
import { HttpClient, type HttpClientRequest, HttpClientResponse } from "effect/http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FetcherError, type FetcherOptions, fetcher } from "../src/index.js";

//#region Helpers

const ORIGIN = "https://api.test";
const ON = { strictUrls: true } as const;

/** A client that records each request and answers it with `{ ok: true }`. */
const recording = () => {
	const requests: HttpClientRequest.HttpClientRequest[] = [];
	const client = HttpClient.make((request) => {
		requests.push(request);
		return Effect.succeed(
			HttpClientResponse.fromWeb(
				request,
				new Response(JSON.stringify({ ok: true }), {
					status: 200,
					headers: { "content-type": "application/json" },
				}),
			),
		);
	});
	return { requests, layer: Layer.succeed(HttpClient.HttpClient, client) };
};

/** Runs a `GET` of `input` and returns how it ended, what was sent and what `onError` saw. */
const run = async (input: string, options: FetcherOptions<unknown>) => {
	const { requests, layer } = recording();
	const seen: unknown[] = [];
	const exit = await Effect.runPromise(
		Effect.exit(
			fetcher(input, "GET", { ...options, onError: (error) => seen.push(error) }).pipe(
				Effect.provide(layer),
			),
		),
	);
	return { exit, requests, seen };
};

const failureOf = (exit: Exit.Exit<unknown, unknown>): FetcherError => {
	if (!Exit.isFailure(exit)) throw new Error("expected the call to fail");
	const error = exit.cause.reasons
		.map((reason) => (reason._tag === "Fail" ? reason.error : undefined))
		.find((value) => value !== undefined);
	if (!(error instanceof FetcherError)) throw new Error(`expected a FetcherError, got ${error}`);
	return error;
};

/** Simulates a browser page for the duration of `body`. */
const inPage = async <A>(body: () => Promise<A>): Promise<A> => {
	vi.stubGlobal("window", {});
	vi.stubGlobal("location", {
		href: "https://app.test/page",
		origin: "https://app.test",
		pathname: "/page",
	});
	try {
		return await body();
	} finally {
		vi.unstubAllGlobals();
	}
};

afterEach(() => {
	vi.unstubAllGlobals();
});

const expectRefused = (result: Awaited<ReturnType<typeof run>>, scheme: string): FetcherError => {
	const error = failureOf(result.exit);
	expect(error).toMatchObject({ kind: "rejected", reason: "scheme-not-allowed", attempt: 1 });
	expect(error.message).toBe(`URL scheme '${scheme}' is not allowed`);
	expect(result.requests).toHaveLength(0);
	expect(result.seen).toEqual([error]);
	return error;
};

//#endregion

//#region On a server

describe("future.strictUrls: an input with another scheme, on a server with a base URL", () => {
	it("is joined onto the base as a path without the flag", async () => {
		const { exit, requests } = await run("file:///etc/passwd", { baseUrl: ORIGIN });

		expect(Exit.isSuccess(exit)).toBe(true);
		expect(requests.map((request) => request.url)).toEqual([`${ORIGIN}/file:///etc/passwd`]);
	});

	it.each([
		["file:///etc/passwd", "file:"],
		["data:text/plain,hello", "data:"],
		["ftp://files.test/x", "ftp:"],
		["javascript:void(0)", "javascript:"],
		["blob:https://api.test/0f6c", "blob:"],
		["mailto:someone@api.test", "mailto:"],
		["ws://api.test/socket", "ws:"],
		["users:search", "users:"],
		["localhost:8080/x", "localhost:"],
		["C:\\Windows\\win.ini", "c:"],
		["svn+ssh://host.test/repo", "svn+ssh:"],
	])("refuses %s before anything is sent", async (input, scheme) => {
		expectRefused(await run(input, { baseUrl: ORIGIN, future: ON }), scheme);
	});

	it.each([
		["  FILE:///etc/passwd", "file:"],
		["\u0000\u001ffile:///etc/passwd", "file:"],
		["file:///etc/passwd \n", "file:"],
		["fi\tle:///etc/passwd", "file:"],
		["da\nta:text/plain,hello", "data:"],
		["j\rav\tascript:void(0)", "javascript:"],
	])("reads the scheme as the URL parser does: %j", async (input, scheme) => {
		expectRefused(await run(input, { baseUrl: ORIGIN, future: ON }), scheme);
	});

	it("names a scheme of 32 characters in full", async () => {
		const scheme = "b".repeat(32);

		expectRefused(await run(`${scheme}:rest`, { baseUrl: ORIGIN, future: ON }), `${scheme}:`);
	});

	it("names a long scheme by its first 32 characters", async () => {
		const scheme = "a".repeat(100);

		expectRefused(
			await run(`${scheme}:rest`, { baseUrl: ORIGIN, future: ON }),
			`${"a".repeat(32)}...`,
		);
	});

	it("reports the input redacted", async () => {
		const error = expectRefused(
			await run("javascript:go?token=PRIVATE-QUERY-TEXT&page=2", { baseUrl: ORIGIN, future: ON }),
			"javascript:",
		);

		expect(error.url).not.toContain("PRIVATE-QUERY-TEXT");
		expect(JSON.stringify(error.toSafeJSON())).not.toContain("PRIVATE-QUERY-TEXT");
	});

	it("is refused once, not retried", async () => {
		const retryOn = vi.fn(() => true);

		const result = await run("file:///etc/passwd", {
			baseUrl: ORIGIN,
			future: ON,
			retries: 3,
			retryDelay: 1,
			retryOn,
		});

		expectRefused(result, "file:");
		expect(retryOn).not.toHaveBeenCalled();
	});
});

describe("future.strictUrls: inputs that name no other scheme", () => {
	it.each([
		["https://api.test/x", "https://api.test/x"],
		["HTTP://api.test/x", "http://api.test/x"],
		["/users:search", `${ORIGIN}/users:search`],
		["./users:search", `${ORIGIN}/users:search`],
		["v1/items:batchGet", `${ORIGIN}/v1/items:batchGet`],
		["1abc:x", `${ORIGIN}/1abc:x`],
		[":x", `${ORIGIN}/:x`],
		["a b:c", `${ORIGIN}/a%20b:c`],
		["?q=a:b", `${ORIGIN}/?q=a:b`],
		["users", `${ORIGIN}/users`],
	])("sends %s", async (input, url) => {
		const { exit, requests } = await run(input, { baseUrl: ORIGIN, future: ON });

		expect(Exit.isSuccess(exit)).toBe(true);
		expect(requests.map((request) => new URL(request.url).href)).toEqual([new URL(url).href]);
	});
});

describe("future.strictUrls: an http(s) URL behind whitespace or a control character", () => {
	const hidden = (input: string) =>
		`Invalid URL ${JSON.stringify(input)}: whitespace or a control character comes before or inside its http(s) scheme`;

	it.each([
		" https://other.test/x",
		"\thttps://other.test/x",
		"\u0000http://other.test/x",
		"\r\nHTTPS://other.test/x",
		"ht\ttps://other.test/x",
		"https\n://other.test/x",
	])("is refused as an invalid URL: %j", async (input) => {
		const result = await run(input, { baseUrl: ORIGIN, future: ON, retries: 2 });

		const error = failureOf(result.exit);
		expect(error).toMatchObject({ kind: "rejected", reason: "invalid-url", attempt: 1 });
		expect(error.message).toBe(hidden(input));
		expect(result.requests).toHaveLength(0);
		expect(result.seen).toEqual([error]);
	});

	it("redacts the input it quotes", async () => {
		const input = " https://other.test/x?token=PRIVATE-TOKEN-TEXT";

		const error = failureOf((await run(input, { baseUrl: ORIGIN, future: ON })).exit);

		expect(error.reason).toBe("invalid-url");
		expect(error.message).not.toContain("PRIVATE-TOKEN-TEXT");
		expect(error.url).not.toContain("PRIVATE-TOKEN-TEXT");
	});

	it("is refused in a browser page, where the transport would read it as absolute", async () => {
		const result = await inPage(() => run(" https://other.test/x", { future: ON }));

		expect(failureOf(result.exit)).toMatchObject({ kind: "rejected", reason: "invalid-url" });
		expect(result.requests).toHaveLength(0);
	});

	it("is joined onto the base as a path without the flag, as before", async () => {
		const { exit, requests } = await run(" https://other.test/x", { baseUrl: ORIGIN });

		expect(Exit.isSuccess(exit)).toBe(true);
		expect(requests.map((request) => new URL(request.url).origin)).toEqual([ORIGIN]);
	});

	it("leaves an http(s) URL with nothing before its scheme alone", async () => {
		const { exit, requests } = await run("https:other.test/x", { baseUrl: ORIGIN, future: ON });

		expect(Exit.isSuccess(exit)).toBe(true);
		expect(requests.map((request) => new URL(request.url).href)).toEqual(["https://other.test/x"]);
	});
});

describe("future.strictUrls: on a server without a base URL", () => {
	it.each([
		["without the flag", {}],
		["under the flag", { future: ON }],
	] as const)("refuses another scheme %s, as before", async (_name, options) => {
		expectRefused(await run("file:///etc/passwd", { baseUrl: "", ...options }), "file:");
	});
});

//#endregion

//#region In a page

describe("future.strictUrls: in a browser page", () => {
	it.each([
		["data:text/plain,hello", "data:"],
		["blob:https://app.test/0f6c", "blob:"],
	])("sends %s as it is without the flag", async (input) => {
		const { exit, requests } = await inPage(() => run(input, {}));

		expect(Exit.isSuccess(exit)).toBe(true);
		expect(requests.map((request) => request.url)).toEqual([input]);
	});

	it.each([
		["data:text/plain,hello", "data:"],
		["blob:https://app.test/0f6c", "blob:"],
		["javascript:void(0)", "javascript:"],
	])("refuses %s under the flag", async (input, scheme) => {
		expectRefused(await inPage(() => run(input, { future: ON })), scheme);
	});

	it("still sends a relative path", async () => {
		const { exit, requests } = await inPage(() => run("/users:search", { future: ON }));

		expect(Exit.isSuccess(exit)).toBe(true);
		expect(requests).toHaveLength(1);
	});
});

//#endregion

//#region Option validation

describe("future.strictUrls: option validation", () => {
	const expected =
		'Invalid option "future": expected { strictRetry?: boolean; terminalOnError?: boolean; bodyFreeMessages?: boolean; strictBody?: boolean; boundedDefaults?: boolean; checkedRedirects?: boolean; strictUrls?: boolean }';

	it.each([
		["yes", "string"],
		[1, "number"],
		[null, "null"],
		[[], "array"],
		[{}, "object"],
	])("refuses strictUrls: %j as %s", async (value, kind) => {
		const { exit, requests } = await run("file:///etc/passwd", {
			baseUrl: ORIGIN,
			future: { strictUrls: value } as unknown as FetcherOptions<unknown>["future"],
		});

		const error = failureOf(exit);
		expect(error).toMatchObject({ kind: "rejected", reason: "invalid-option" });
		expect(error.message).toBe(`${expected}, got { strictUrls: ${kind} }`);
		expect(requests).toHaveLength(0);
	});

	it("checks the options before the input", async () => {
		const { exit } = await run("file:///etc/passwd", {
			baseUrl: ORIGIN,
			future: ON,
			retries: -1,
		});

		expect(failureOf(exit)).toMatchObject({ reason: "invalid-option" });
	});

	it.each([false, undefined])("keeps today's handling with strictUrls: %s", async (value) => {
		const { exit, requests } = await run("file:///etc/passwd", {
			baseUrl: ORIGIN,
			future: { strictUrls: value },
		});

		expect(Exit.isSuccess(exit)).toBe(true);
		expect(requests).toHaveLength(1);
	});
});

//#endregion
