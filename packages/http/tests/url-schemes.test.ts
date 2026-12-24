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

// The input rule: an input that names a scheme other than `http` or `https`
// fails pre-flight as `scheme-not-allowed` on every runtime, where 3.x joined it
// onto the base URL as a relative path (`<base>/file:///etc/passwd`) or, in a
// page, sent it as it was. The scheme is read as the URL parser reads it, so
// `users:search` names the scheme `users` and a relative path with a colon is
// written `./users:search`. An http(s) URL with whitespace or a control
// character before or inside its scheme is refused as `invalid-url`.

import { Effect, Exit, Layer } from "effect";
import { HttpClient, type HttpClientRequest, HttpClientResponse } from "effect/http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FetcherError, type FetcherOptions, fetcher } from "../src/index.js";

//#region Helpers

const ORIGIN = "https://api.test";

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

describe("URL input rule: an input with another scheme, on a server with a base URL", () => {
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
		expectRefused(await run(input, { baseUrl: ORIGIN }), scheme);
	});

	it.each([
		["  FILE:///etc/passwd", "file:"],
		["\u0000\u001ffile:///etc/passwd", "file:"],
		["file:///etc/passwd \n", "file:"],
		["fi\tle:///etc/passwd", "file:"],
		["da\nta:text/plain,hello", "data:"],
		["j\rav\tascript:void(0)", "javascript:"],
	])("reads the scheme as the URL parser does: %j", async (input, scheme) => {
		expectRefused(await run(input, { baseUrl: ORIGIN }), scheme);
	});

	it("names a scheme of 32 characters in full", async () => {
		const scheme = "b".repeat(32);

		expectRefused(await run(`${scheme}:rest`, { baseUrl: ORIGIN }), `${scheme}:`);
	});

	it("names a long scheme by its first 32 characters", async () => {
		const scheme = "a".repeat(100);

		expectRefused(await run(`${scheme}:rest`, { baseUrl: ORIGIN }), `${"a".repeat(32)}...`);
	});

	it("reports the input redacted", async () => {
		const error = expectRefused(
			await run("javascript:go?token=PRIVATE-QUERY-TEXT&page=2", { baseUrl: ORIGIN }),
			"javascript:",
		);

		expect(error.url).not.toContain("PRIVATE-QUERY-TEXT");
		expect(JSON.stringify(error.toSafeJSON())).not.toContain("PRIVATE-QUERY-TEXT");
	});

	it("is refused once, not retried", async () => {
		const retryOn = vi.fn(() => true);

		const result = await run("file:///etc/passwd", {
			baseUrl: ORIGIN,
			retries: 3,
			retryDelay: 1,
			retryJitter: "none",
			retryOn,
		});

		expectRefused(result, "file:");
		expect(retryOn).not.toHaveBeenCalled();
	});
});

describe("URL input rule: inputs that name no other scheme", () => {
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
		const { exit, requests } = await run(input, { baseUrl: ORIGIN });

		expect(Exit.isSuccess(exit)).toBe(true);
		expect(requests.map((request) => new URL(request.url).href)).toEqual([new URL(url).href]);
	});
});

describe("URL input rule: an http(s) URL behind whitespace or a control character", () => {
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
		const result = await run(input, { baseUrl: ORIGIN, retries: 2 });

		const error = failureOf(result.exit);
		expect(error).toMatchObject({ kind: "rejected", reason: "invalid-url", attempt: 1 });
		expect(error.message).toBe(hidden(input));
		expect(result.requests).toHaveLength(0);
		expect(result.seen).toEqual([error]);
	});

	it("redacts the input it quotes", async () => {
		const input = " https://other.test/x?token=PRIVATE-TOKEN-TEXT";

		const error = failureOf((await run(input, { baseUrl: ORIGIN })).exit);

		expect(error.reason).toBe("invalid-url");
		expect(error.message).not.toContain("PRIVATE-TOKEN-TEXT");
		expect(error.url).not.toContain("PRIVATE-TOKEN-TEXT");
	});

	it("is refused in a browser page, where the transport would read it as absolute", async () => {
		const result = await inPage(() => run(" https://other.test/x", {}));

		expect(failureOf(result.exit)).toMatchObject({ kind: "rejected", reason: "invalid-url" });
		expect(result.requests).toHaveLength(0);
	});

	it("leaves an http(s) URL with nothing before its scheme alone", async () => {
		const { exit, requests } = await run("https:other.test/x", { baseUrl: ORIGIN });

		expect(Exit.isSuccess(exit)).toBe(true);
		expect(requests.map((request) => new URL(request.url).href)).toEqual(["https://other.test/x"]);
	});
});

describe("URL input rule: on a server without a base URL", () => {
	it("refuses another scheme, as 3.x did", async () => {
		expectRefused(await run("file:///etc/passwd", { baseUrl: "" }), "file:");
	});

	it("checks the options before the input", async () => {
		const { exit } = await run("file:///etc/passwd", { baseUrl: ORIGIN, retries: -1 });

		expect(failureOf(exit)).toMatchObject({ reason: "invalid-option" });
	});
});

//#endregion

//#region In a page

describe("URL input rule: in a browser page", () => {
	it.each([
		["data:text/plain,hello", "data:"],
		["blob:https://app.test/0f6c", "blob:"],
		["javascript:void(0)", "javascript:"],
	])("refuses %s, which 3.x sent as it was", async (input, scheme) => {
		expectRefused(await inPage(() => run(input, {})), scheme);
	});

	it("still sends a relative path", async () => {
		const { exit, requests } = await inPage(() => run("/users:search", {}));

		expect(Exit.isSuccess(exit)).toBe(true);
		expect(requests).toHaveLength(1);
	});
});

//#endregion
