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

// `bodyExcerpt` keeps the cleaned, capped body text of a status or parse
// failure on a field callers read on purpose, and `toSafeJSON()` gives a
// body-free object for logging, whatever the failure.

import { Effect, Layer, Schema } from "effect";
import { HttpClient, HttpClientError, HttpClientResponse } from "effect/http";
import { describe, expect, it } from "vitest";
import {
	FetcherError,
	type FetcherOptions,
	FetcherValidationError,
	fetcher,
} from "../src/index.js";

//#region Helpers

const TARGET = "https://api.test/resource";
const SECRET = "SECRET-BODY-TEXT";

type Reply = (
	req: Parameters<Parameters<typeof HttpClient.make>[0]>[0],
) => Effect.Effect<HttpClientResponse.HttpClientResponse, HttpClientError.HttpClientError>;

const clientLayer = (reply: Reply) =>
	Layer.succeed(
		HttpClient.HttpClient,
		HttpClient.make((req) => reply(req)),
	);

const respond =
	(body: BodyInit | null, init: ResponseInit = {}): Reply =>
	(req) =>
		Effect.succeed(HttpClientResponse.fromWeb(req, new Response(body, init)));

/** A body that fails as soon as it is read. */
const brokenBody = (): ReadableStream<Uint8Array> =>
	new ReadableStream<Uint8Array>({
		start: (controller) => controller.error(new Error("connection reset")),
	});

const failure = (
	reply: Reply,
	options: FetcherOptions<unknown> = {},
	input: string = TARGET,
): Promise<FetcherError | FetcherValidationError> =>
	Effect.runPromise(
		Effect.flip(Effect.provide(fetcher(input, "GET", options), clientLayer(reply))),
	);

const fetcherFailure = async (
	reply: Reply,
	options: FetcherOptions<unknown> = {},
	input: string = TARGET,
): Promise<FetcherError> => {
	const error = await failure(reply, options, input);
	if (!(error instanceof FetcherError))
		throw new Error(`expected a FetcherError, got ${error._tag}`);
	return error;
};

/** Fields `toSafeJSON()` may hold; anything else would be a leak or a mistake. */
const SAFE_FIELDS = new Set([
	"_tag",
	"kind",
	"message",
	"url",
	"status",
	"attempt",
	"traceId",
	"retryAfterMs",
	"reason",
	"timeoutMs",
	"deadlineMs",
	"contentType",
	// A validation error's structured issues, which carry no part of the body
	// (tests/validation-issues.test.ts).
	"issues",
	"issuesTruncated",
]);

/** Checks the shape every safe object must have, and that `secret` appears nowhere in it. */
const expectSafe = (safe: object, secret: string = SECRET): void => {
	expect(Object.getPrototypeOf(safe)).toBe(Object.prototype);
	for (const [key, value] of Object.entries(safe)) {
		expect(SAFE_FIELDS.has(key), `unexpected field ${key}`).toBe(true);
		expect(value, `field ${key} is set to undefined`).not.toBeUndefined();
	}
	expect(JSON.stringify(safe)).not.toContain(secret);
};

//#endregion

describe("bodyExcerpt", () => {
	it("holds a non-2xx body cleaned of control characters, which the message leaves out", async () => {
		const error = await fetcherFailure(respond("boom\u0007\nnext\u202eline", { status: 500 }));

		expect(error.bodyExcerpt).toBe("boom  next line");
		expect(error.message).toBe("HTTP 500");
	});

	it("holds a JSON error body as text, next to the parsed responseData", async () => {
		const body = JSON.stringify({ error: "bad input" });
		const error = await fetcherFailure(
			respond(body, { status: 400, headers: { "content-type": "application/json" } }),
		);

		expect(error.bodyExcerpt).toBe(body);
		expect(error.responseData).toEqual({ error: "bad input" });
	});

	it("holds a 429 body, which the message leaves out", async () => {
		const error = await fetcherFailure(respond(`slow down ${SECRET}`, { status: 429 }));

		expect(error.bodyExcerpt).toBe(`slow down ${SECRET}`);
		expect(error.message).not.toContain(SECRET);
	});

	it.each([
		[10, "x".repeat(50), `${"x".repeat(10)}...`],
		[Number.POSITIVE_INFINITY, "x".repeat(5_000), "x".repeat(5_000)],
		[undefined, "x".repeat(5_000), `${"x".repeat(2_000)}...`],
	])("is capped at maxErrorBodyChars %s", async (maxErrorBodyChars, body, expected) => {
		const error = await fetcherFailure(
			respond(body, { status: 500 }),
			maxErrorBodyChars === undefined ? {} : { maxErrorBodyChars },
		);

		expect(error.bodyExcerpt).toBe(expected);
	});

	it("holds a 2xx body that is not JSON, capped at maxErrorBodyChars, which the message leaves out", async () => {
		const body = `<html>\u0000${"a".repeat(500)}`;
		const error = await fetcherFailure(
			respond(body, { status: 200, headers: { "content-type": "text/html" } }),
		);

		expect(error.kind).toBe("parse");
		expect(error.bodyExcerpt).toBe(`<html> ${"a".repeat(500)}`);
		expect(error.message).toBe("Response is not valid JSON (status 200, content-type text/html)");
	});

	it("is absent when a non-2xx body could not be read", async () => {
		const error = await fetcherFailure(respond(brokenBody(), { status: 500 }));

		expect(error.kind).toBe("status");
		expect(error.bodyExcerpt).toBeUndefined();
		expect(error.message).toBe("HTTP 500");
	});

	it.each([
		["timeout", () => Effect.never, { timeout: 20 }],
		["rejected", respond("unused"), { blockedHosts: ["api.test"] }],
		[
			"transport",
			((req) =>
				Effect.fail(
					new HttpClientError.HttpClientError({
						reason: new HttpClientError.TransportError({ request: req, description: "reset" }),
					}),
				)) satisfies Reply,
			{},
		],
	] as const)("is absent on a %s failure, which has no body", async (kind, reply, options) => {
		const error = await fetcherFailure(reply, options);

		expect(error.kind).toBe(kind);
		expect(error.bodyExcerpt).toBeUndefined();
	});

	it("comes with a deadline error, from the last failure", async () => {
		const error = await fetcherFailure(respond(`busy ${SECRET}`, { status: 503 }), {
			retries: 3,
			retryDelay: 1_000,
			retryJitter: "none",
			deadline: 500,
		});

		expect(error.kind).toBe("deadline");
		expect(error.bodyExcerpt).toBe(`busy ${SECRET}`);
	});

	it("is absent on a timeout whose non-2xx body stalled, which keeps the status", async () => {
		const stalled = new ReadableStream<Uint8Array>({ start: () => undefined });
		const error = await fetcherFailure(respond(stalled, { status: 500 }), { timeout: 30 });

		expect(error.kind).toBe("timeout");
		expect(error.status).toBe(500);
		expect(error.bodyExcerpt).toBeUndefined();
		const safe = error.toSafeJSON();
		expectSafe(safe);
		expect(safe).toMatchObject({ message: "Request timed out", status: 500, timeoutMs: 30 });
	});

	it("is only the cut marker with maxErrorBodyChars 0", async () => {
		const error = await fetcherFailure(respond(SECRET, { status: 500 }), { maxErrorBodyChars: 0 });

		expect(error.bodyExcerpt).toBe("...");
		expect(error.message).toBe("HTTP 500");
	});
});

describe("toSafeJSON", () => {
	describe("on a FetcherError", () => {
		it("reports a status failure by its status alone, with the URL redacted", async () => {
			const error = await fetcherFailure(
				respond(`internal ${SECRET}`, { status: 500 }),
				{},
				`${TARGET}?token=hunter2&page=2`,
			);

			const safe = error.toSafeJSON();

			expectSafe(safe);
			expectSafe(safe, "hunter2");
			expect(typeof error.traceId).toBe("string");
			expect(error.traceId).not.toBe("");
			expect(safe).toEqual({
				_tag: "FetcherStatusError",
				kind: "status",
				message: "HTTP 500",
				status: 500,
				attempt: 1,
				url: error.url,
				traceId: error.traceId,
			});
			expect(safe.url).toContain("page=2");
		});

		it("keeps a 429's Retry-After", async () => {
			const error = await fetcherFailure(
				respond(SECRET, { status: 429, headers: { "retry-after": "120" } }),
			);

			const safe = error.toSafeJSON();

			expectSafe(safe);
			expect(safe).toMatchObject({ kind: "status", message: "HTTP 429", retryAfterMs: 120_000 });
		});

		it("reports a parse failure by its status and content type", async () => {
			const error = await fetcherFailure(
				respond(`<html>${SECRET}</html>`, {
					status: 200,
					headers: { "content-type": "text/html" },
				}),
			);

			const safe = error.toSafeJSON();

			expectSafe(safe);
			expect(safe).toMatchObject({
				kind: "parse",
				message: "Response is not valid JSON (status 200, content-type text/html)",
				status: 200,
				contentType: "text/html",
			});
		});

		it("reports a parse failure without a content type", async () => {
			const error = await fetcherFailure(
				respond(new TextEncoder().encode(SECRET), { status: 200 }),
			);

			const safe = error.toSafeJSON();

			expectSafe(safe);
			expect(safe.message).toBe("Response is not valid JSON (status 200)");
			expect(safe).not.toHaveProperty("contentType");
		});

		it("leaves out the last failure's body on a deadline error", async () => {
			const error = await fetcherFailure(respond(`busy ${SECRET}`, { status: 503 }), {
				retries: 3,
				retryDelay: 1_000,
				retryJitter: "none",
				deadline: 500,
			});

			const safe = error.toSafeJSON();

			expectSafe(safe);
			expect(safe).toMatchObject({
				kind: "deadline",
				message: "Request exceeded deadline",
				status: 503,
				deadlineMs: 500,
			});
		});

		it("keeps the timeout", async () => {
			const error = await fetcherFailure(() => Effect.never, { timeout: 20 });

			const safe = error.toSafeJSON();

			expectSafe(safe);
			expect(safe).toMatchObject({ kind: "timeout", message: "Request timed out", timeoutMs: 20 });
		});

		it("keeps a rejection's reason", async () => {
			const error = await fetcherFailure(respond("unused"), { blockedHosts: ["api.test"] });

			const safe = error.toSafeJSON();

			expectSafe(safe);
			expect(safe).toMatchObject({
				kind: "rejected",
				reason: "host-blocked",
				message: error.message,
			});
		});

		it("leaves out an abort's reason, which is the caller's own value", async () => {
			const controller = new AbortController();
			controller.abort({ token: SECRET });
			const error = await fetcherFailure(respond("unused"), { signal: controller.signal });

			const safe = error.toSafeJSON();

			expectSafe(safe);
			expect(safe).toMatchObject({ kind: "aborted", message: "Request aborted", attempt: 1 });
		});

		it("rebuilds the message of a status error a custom client raised", () => {
			const error = new FetcherError(`HTTP 502: ${SECRET}`, TARGET, 502, { secret: SECRET }, 2, {
				bodyExcerpt: SECRET,
				cause: new Error(SECRET),
			});

			const safe = error.toSafeJSON();

			expectSafe(safe);
			expect(safe).toEqual({
				_tag: "FetcherError",
				kind: "status",
				message: "HTTP 502",
				url: TARGET,
				status: 502,
				attempt: 2,
			});
		});

		it.each([
			["a status error", "status", undefined, "HTTP error"],
			["a parse error", "parse", undefined, "Response is not valid JSON"],
			[
				"a parse error with only a content type",
				"parse",
				"text/html",
				"Response is not valid JSON (content-type text/html)",
			],
		] as const)(
			"falls back to a fixed message for %s without a status",
			(_label, kind, contentType, message) => {
				const error = new FetcherError(`body: ${SECRET}`, TARGET, undefined, SECRET, undefined, {
					kind,
					contentType,
				});

				const safe = error.toSafeJSON();

				expectSafe(safe);
				expect(safe.message).toBe(message);
			},
		);

		it("keeps the message of another kind a custom client raised, as documented", () => {
			const error = new FetcherError("upstream said no", TARGET, undefined, undefined, 1, {
				kind: "transport",
				reason: "client-error",
			});

			expect(error.toSafeJSON()).toEqual({
				_tag: "FetcherError",
				kind: "transport",
				reason: "client-error",
				message: "upstream said no",
				url: TARGET,
				attempt: 1,
			});
		});

		it("leaves out the fields an error does not have, rather than setting them to undefined", () => {
			const safe = new FetcherError("Request timed out", TARGET, undefined, undefined, undefined, {
				kind: "timeout",
			}).toSafeJSON();

			expect(Object.keys(safe).sort()).toEqual(["_tag", "kind", "message", "url"]);
		});

		it("is what a log line can print with JSON.stringify", async () => {
			const error = await fetcherFailure(respond(SECRET, { status: 500 }));

			expect(JSON.parse(JSON.stringify(error.toSafeJSON()))).toEqual(error.toSafeJSON());
		});
	});

	describe("on a FetcherValidationError", () => {
		it("leaves out the problems and the decoded body", async () => {
			const error = await failure(
				respond(JSON.stringify({ id: SECRET }), {
					status: 200,
					headers: { "content-type": "application/json" },
				}),
				{ schema: Schema.Struct({ id: Schema.Number }) },
			);
			if (!(error instanceof FetcherValidationError))
				throw new Error("expected a validation error");

			const safe = error.toSafeJSON();

			expectSafe(safe);
			expect(typeof error.traceId).toBe("string");
			expect(safe).toEqual({
				_tag: "FetcherValidationError",
				kind: "validation",
				message: "Response validation failed",
				url: TARGET,
				attempt: 1,
				traceId: error.traceId,
				issues: [
					{
						path: ["id"],
						code: "invalid_type",
						expected: "number",
						summary: "The value has the wrong type",
					},
				],
				issuesTruncated: false,
			});
			// The error itself still holds the body the safe object leaves out.
			expect(error.responseData).toEqual({ id: SECRET });
			expect(error.problems).not.toBe("");
		});

		it("uses the fixed message and leaves out missing fields for an error built by hand", () => {
			const safe = new FetcherValidationError(`custom ${SECRET}`, TARGET, SECRET, {
				id: SECRET,
			}).toSafeJSON();

			expectSafe(safe);
			expect(safe).toEqual({
				_tag: "FetcherValidationError",
				kind: "validation",
				message: "Response validation failed",
				url: TARGET,
				issues: [],
				issuesTruncated: false,
			});
		});
	});
});
