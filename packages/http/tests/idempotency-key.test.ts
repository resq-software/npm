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
 * `idempotencyKey` and `DEFAULT_RETRY_STATUSES`.
 *
 * A call has one key, made when the effect runs: it goes out as the
 * `Idempotency-Key` header on every attempt and on redirect hops to the first
 * request's origin, never to another origin. A key that is not a usable header
 * value, or that clashes with an `Idempotency-Key` the caller set by hand,
 * fails pre-flight and nothing is sent.
 */

import { Effect, Exit, Layer } from "effect";
import {
	FetchHttpClient,
	type HttpClientError,
	HttpClient,
	HttpClientRequest,
	HttpClientResponse,
} from "effect/http";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	DEFAULT_RETRY_STATUSES,
	type FetcherError,
	type FetcherOptions,
	type FetcherValidationError,
	fetcher,
} from "../src/index.js";
import { headerIdempotencyKey } from "../src/idempotency.js";

//#region Helpers

const TARGET = "https://api.test/orders";
const KEY = "order-7f3c2a";
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

type Handler = (
	request: HttpClientRequest.HttpClientRequest,
) => Effect.Effect<HttpClientResponse.HttpClientResponse, HttpClientError.HttpClientError>;

/** A client that records every request it receives, redirect hops included. */
const recordingClient = (handler: Handler) => {
	const requests: HttpClientRequest.HttpClientRequest[] = [];
	const client = HttpClient.make((request) => {
		requests.push(request);
		return handler(request);
	});
	return { requests, layer: Layer.succeed(HttpClient.HttpClient, client) };
};

const respond = (
	request: HttpClientRequest.HttpClientRequest,
	status: number,
	headers: Record<string, string> = {},
) => Effect.succeed(HttpClientResponse.fromWeb(request, new Response(null, { status, headers })));

const created: Handler = (request) => respond(request, 201);

/** Redirects the first request to another origin, then answers `201`. */
const crossOriginOnce: Handler = (request) =>
	request.url === TARGET
		? respond(request, 307, { location: "https://other.test/orders" })
		: respond(request, 201);

/** Answers `503` until the `succeedOn`-th request, then `201`. */
const flaky = (succeedOn: number): Handler => {
	let seen = 0;
	return (request) => {
		seen += 1;
		return respond(request, seen < succeedOn ? 503 : 201);
	};
};

/** The `Idempotency-Key` each recorded request carried. */
const keysOf = (requests: ReadonlyArray<HttpClientRequest.HttpClientRequest>) =>
	requests.map((request) => request.headers["idempotency-key"]);

const post = (options: FetcherOptions<unknown>, url = TARGET) =>
	fetcher(url, "POST", { retryDelay: 0, ...options }, undefined, { item: 1 });

const runExit = (
	effect: Effect.Effect<unknown, FetcherError | FetcherValidationError, HttpClient.HttpClient>,
	layer: Layer.Layer<HttpClient.HttpClient>,
) => Effect.runPromise(Effect.exit(Effect.provide(effect, layer)));

const failureOf = (exit: Exit.Exit<unknown, FetcherError | FetcherValidationError>) => {
	if (!Exit.isFailure(exit)) throw new Error("expected the call to fail");
	const reason = exit.cause.reasons.find((candidate) => candidate._tag === "Fail");
	if (reason === undefined) throw new Error("expected a typed failure");
	return reason.error;
};

/** Simulates a browser page at `href` for the duration of `body`. */
const inBrowser = async <A>(href: string, body: () => Promise<A>): Promise<A> => {
	const page = new URL(href);
	vi.stubGlobal("window", {});
	vi.stubGlobal("location", { href: page.href, origin: page.origin, pathname: page.pathname });
	try {
		return await body();
	} finally {
		vi.unstubAllGlobals();
	}
};

/** Replaces `globalThis.crypto` for the duration of `body`. */
const withCrypto = async <A>(crypto: unknown, body: () => Promise<A>): Promise<A> => {
	vi.stubGlobal("crypto", crypto);
	try {
		return await body();
	} finally {
		vi.unstubAllGlobals();
	}
};

afterEach(() => {
	vi.unstubAllGlobals();
});

//#endregion

//#region Sending the key

describe("idempotencyKey: the header", () => {
	it("sends a given key as the Idempotency-Key header", async () => {
		const { requests, layer } = recordingClient(created);

		const exit = await runExit(post({ idempotencyKey: KEY }), layer);

		expect(Exit.isSuccess(exit)).toBe(true);
		expect(keysOf(requests)).toEqual([KEY]);
	});

	it("sends no Idempotency-Key header without the option", async () => {
		const { requests, layer } = recordingClient(created);

		await runExit(post({}), layer);

		expect(keysOf(requests)).toEqual([undefined]);
	});

	it("sends the same key on every retry", async () => {
		const { requests, layer } = recordingClient(flaky(3));

		const exit = await runExit(post({ idempotencyKey: KEY, retries: 2 }), layer);

		expect(Exit.isSuccess(exit)).toBe(true);
		expect(keysOf(requests)).toEqual([KEY, KEY, KEY]);
	});

	it("is sent on any method, PUT and DELETE included", async () => {
		const { requests, layer } = recordingClient(created);

		await runExit(fetcher(TARGET, "PUT", { idempotencyKey: KEY }, undefined, { item: 1 }), layer);
		await runExit(fetcher(TARGET, "DELETE", { idempotencyKey: KEY }), layer);

		expect(keysOf(requests)).toEqual([KEY, KEY]);
	});
});

describe("idempotencyKey: true", () => {
	it("makes a v4 UUID and keeps it for every retry of the run", async () => {
		const { requests, layer } = recordingClient(flaky(2));

		await runExit(post({ idempotencyKey: true, retries: 1 }), layer);

		const [first, second] = keysOf(requests);
		expect(first).toMatch(UUID_V4);
		expect(second).toBe(first);
	});

	it("makes a new key each time the same effect runs", async () => {
		const { requests, layer } = recordingClient(created);
		const call = post({ idempotencyKey: true });

		await runExit(call, layer);
		await runExit(call, layer);

		const [first, second] = keysOf(requests);
		expect(first).toMatch(UUID_V4);
		expect(second).toMatch(UUID_V4);
		expect(second).not.toBe(first);
	});

	it("reuses a given key each time the same effect runs", async () => {
		const { requests, layer } = recordingClient(created);
		const call = post({ idempotencyKey: KEY });

		await runExit(call, layer);
		await runExit(call, layer);

		expect(keysOf(requests)).toEqual([KEY, KEY]);
	});

	it("builds the UUID from getRandomValues where randomUUID is missing", async () => {
		const { requests, layer } = recordingClient(created);
		const getRandomValues = <T extends ArrayBufferView>(array: T): T => {
			new Uint8Array(array.buffer, array.byteOffset, array.byteLength).fill(0xff);
			return array;
		};

		await withCrypto({ getRandomValues }, () => runExit(post({ idempotencyKey: true }), layer));

		expect(keysOf(requests)).toEqual(["ffffffff-ffff-4fff-bfff-ffffffffffff"]);
	});

	it("fails pre-flight when no source of randomness exists", async () => {
		const { requests, layer } = recordingClient(created);

		const exit = await withCrypto(undefined, () => runExit(post({ idempotencyKey: true }), layer));

		const error = failureOf(exit);
		expect(error).toMatchObject({ kind: "rejected", reason: "invalid-option" });
		expect(error.message).toBe(
			'Invalid option "idempotencyKey": no crypto.randomUUID or crypto.getRandomValues to make a key',
		);
		expect(requests).toHaveLength(0);
	});

	it.each([
		[
			"throws",
			{
				randomUUID: () => {
					throw new Error("insecure context");
				},
			},
		],
		["is not a function", { randomUUID: "not a function" }],
	])("falls back to getRandomValues when randomUUID %s", async (_label, broken) => {
		const { requests, layer } = recordingClient(created);
		const getRandomValues = <T extends ArrayBufferView>(array: T): T => {
			new Uint8Array(array.buffer, array.byteOffset, array.byteLength).fill(0);
			return array;
		};

		await withCrypto({ ...broken, getRandomValues }, () =>
			runExit(post({ idempotencyKey: true }), layer),
		);

		expect(keysOf(requests)).toEqual(["00000000-0000-4000-8000-000000000000"]);
	});

	it("fails pre-flight when getRandomValues throws and randomUUID is missing", async () => {
		const { requests, layer } = recordingClient(created);
		const getRandomValues = () => {
			throw new Error("quota exceeded");
		};

		const exit = await withCrypto({ getRandomValues }, () =>
			runExit(post({ idempotencyKey: true }), layer),
		);

		expect(failureOf(exit)).toMatchObject({ kind: "rejected", reason: "invalid-option" });
		expect(failureOf(exit).message).not.toContain("quota");
		expect(requests).toHaveLength(0);
	});
});

//#endregion

//#region Redirects

describe("idempotencyKey: redirect hops", () => {
	it("keeps the key on a hop to the same origin", async () => {
		const { requests, layer } = recordingClient((request) =>
			request.url === TARGET
				? respond(request, 307, { location: "/orders/v2" })
				: respond(request, 201),
		);

		const exit = await runExit(post({ idempotencyKey: KEY }), layer);

		expect(Exit.isSuccess(exit)).toBe(true);
		expect(requests.map((request) => request.url)).toEqual([TARGET, "https://api.test/orders/v2"]);
		expect(keysOf(requests)).toEqual([KEY, KEY]);
	});

	it("keeps the key on a same-origin hop that a 303 turns into a GET", async () => {
		const { requests, layer } = recordingClient((request) =>
			request.url === TARGET
				? respond(request, 303, { location: "/orders/7" })
				: respond(request, 200),
		);

		await runExit(post({ idempotencyKey: KEY }), layer);

		expect(requests.map((request) => request.method)).toEqual(["POST", "GET"]);
		expect(keysOf(requests)).toEqual([KEY, KEY]);
	});

	it("drops the key on a hop to another origin", async () => {
		const { requests, layer } = recordingClient((request) =>
			request.url === TARGET
				? respond(request, 307, { location: "https://other.test/orders" })
				: respond(request, 201),
		);

		const exit = await runExit(post({ idempotencyKey: KEY }), layer);

		expect(Exit.isSuccess(exit)).toBe(true);
		expect(requests.map((request) => request.url)).toEqual([TARGET, "https://other.test/orders"]);
		expect(keysOf(requests)).toEqual([KEY, undefined]);
	});

	it("sends the key again when a later hop returns to the first origin", async () => {
		const { requests, layer } = recordingClient((request) => {
			if (request.url === TARGET)
				return respond(request, 307, { location: "https://other.test/a" });
			if (request.url === "https://other.test/a")
				return respond(request, 307, { location: "https://api.test/orders/final" });
			return respond(request, 201);
		});

		await runExit(post({ idempotencyKey: KEY }), layer);

		expect(keysOf(requests)).toEqual([KEY, undefined, KEY]);
	});

	it("drops an Idempotency-Key from FetchHttpClient.RequestInit on a hop to another origin", async () => {
		const { requests, layer } = recordingClient(crossOriginOnce);

		await runExit(
			Effect.provideService(post({ idempotencyKey: KEY }), FetchHttpClient.RequestInit, {
				headers: { "Idempotency-Key": "inherited" },
			}),
			layer,
		);

		// The option is the call's only key: the inherited one is replaced on the
		// first request and never reaches the other origin.
		expect(keysOf(requests)).toEqual([KEY, undefined]);
	});

	it("drops an Idempotency-Key a custom client adds on a hop to another origin", async () => {
		const requests: HttpClientRequest.HttpClientRequest[] = [];
		const base = HttpClient.make((request) => {
			requests.push(request);
			return crossOriginOnce(request);
		});
		const client = HttpClient.mapRequest(
			base,
			HttpClientRequest.setHeader("Idempotency-Key", "from-client"),
		);
		const layer = Layer.succeed(HttpClient.HttpClient, client as HttpClient.HttpClient);

		await runExit(post({ idempotencyKey: KEY }), layer);

		expect(keysOf(requests)).toEqual([KEY, undefined]);
	});

	it("drops a matching key set in headers on a hop to another origin too", async () => {
		const { requests, layer } = recordingClient((request) =>
			request.url === TARGET
				? respond(request, 307, { location: "https://other.test/orders" })
				: respond(request, 201),
		);

		await runExit(post({ idempotencyKey: KEY, headers: { "Idempotency-Key": KEY } }), layer);

		expect(keysOf(requests)).toEqual([KEY, undefined]);
	});

	it("scopes the key to the origin a custom client actually sends to, not the URL it was given", async () => {
		const requests: HttpClientRequest.HttpClientRequest[] = [];
		const base = HttpClient.make((request) => {
			requests.push(request);
			return request.url === "https://gw.test/orders"
				? respond(request, 307, { location: "https://api.test/orders" })
				: respond(request, 201);
		});
		const client = HttpClient.mapRequest(base, (request) => ({
			...request,
			url: request.url.replace("https://api.test", "https://gw.test"),
		}));
		const layer = Layer.succeed(HttpClient.HttpClient, client as HttpClient.HttpClient);

		await runExit(post({ idempotencyKey: KEY }), layer);

		// The rewrite applies to the first request only; the hop goes back to the
		// origin the call was given, which is not where the key was sent.
		expect(requests.map((request) => request.url)).toEqual([
			"https://gw.test/orders",
			"https://api.test/orders",
		]);
		expect(keysOf(requests)).toEqual([KEY, undefined]);
	});

	it("goes with the first request in a browser page", async () => {
		const { requests, layer } = recordingClient(created);

		const exit = await inBrowser("https://app.test/", () =>
			runExit(post({ idempotencyKey: KEY }), layer),
		);

		expect(Exit.isSuccess(exit)).toBe(true);
		expect(keysOf(requests)).toEqual([KEY]);
	});

	it("leaves redirects to the browser in a page: neither followed by the fetcher nor refused", async () => {
		// This client does not follow redirects, as a browser's fetch would. Left
		// to the transport, the 307 comes back as an ordinary status failure; the
		// fetcher following it would send a second request, and refusing it would
		// fail with a redirect reason.
		const { requests, layer } = recordingClient((request) =>
			respond(request, 307, { location: "https://api.test/orders/v2" }),
		);

		const exit = await inBrowser("https://app.test/", () =>
			runExit(post({ idempotencyKey: KEY }), layer),
		);

		const error = failureOf(exit);
		expect(error).toMatchObject({ status: 307 });
		expect(error.kind).not.toBe("rejected");
		expect(requests).toHaveLength(1);
	});

	it("still refuses redirects in a page when originHeaders are set too", async () => {
		const { layer } = recordingClient((request) =>
			respond(request, 307, { location: "https://api.test/orders/v2" }),
		);

		const exit = await inBrowser("https://app.test/", () =>
			runExit(
				post({ idempotencyKey: KEY, originHeaders: { "https://api.test": { "x-team": "a" } } }),
				layer,
			),
		);

		expect(failureOf(exit)).toMatchObject({
			kind: "rejected",
			reason: "redirect-unfollowable",
		});
	});

	it("sends the key on a first request the transport cannot resolve, left for the client", async () => {
		// A backend that completes relative URLs itself, below the point where the
		// fetcher looks at the request: the fetcher sees only "/orders".
		const requests: HttpClientRequest.HttpClientRequest[] = [];
		const client = HttpClient.makeWith<
			HttpClientError.HttpClientError,
			never,
			HttpClientError.HttpClientError,
			never
		>(
			(request) =>
				Effect.flatMap(request, (sent) => {
					requests.push(sent);
					return respond(sent, 201);
				}),
			Effect.succeed,
		);
		const layer = Layer.succeed(HttpClient.HttpClient, client);

		await runExit(post({ idempotencyKey: KEY, baseUrl: "" }, "/orders"), layer);

		expect(requests.map((request) => request.url)).toEqual(["/orders"]);
		expect(keysOf(requests)).toEqual([KEY]);
	});

	it("sends the key with a FormData body, still without a hand-set Content-Type", async () => {
		const { requests, layer } = recordingClient(created);
		const form = new FormData();
		form.set("item", "1");

		await runExit(
			fetcher(
				TARGET,
				"POST",
				{
					idempotencyKey: KEY,
					originHeaders: { "https://api.test": { "content-type": "text/plain" } },
				},
				undefined,
				form,
			),
			layer,
		);

		expect(keysOf(requests)).toEqual([KEY]);
		expect(requests[0]?.headers["content-type"]).toBeUndefined();
		expect(requests[0]?.body._tag).toBe("FormData");
	});
});

//#endregion

//#region Validation

describe("idempotencyKey: validation", () => {
	it.each([
		[
			"an empty string",
			"",
			"a string that is empty, has spaces at either end or is not printable ASCII",
		],
		[
			"a leading space",
			" key",
			"a string that is empty, has spaces at either end or is not printable ASCII",
		],
		[
			"a trailing space",
			"key ",
			"a string that is empty, has spaces at either end or is not printable ASCII",
		],
		[
			"a line break",
			"key\r\nX-Injected: 1",
			"a string that is empty, has spaces at either end or is not printable ASCII",
		],
		[
			"a non-ASCII character",
			"clé",
			"a string that is empty, has spaces at either end or is not printable ASCII",
		],
		[
			"a tab",
			"key\tvalue",
			"a string that is empty, has spaces at either end or is not printable ASCII",
		],
		[
			"a DEL character",
			"key\x7F",
			"a string that is empty, has spaces at either end or is not printable ASCII",
		],
		["false", false, "boolean"],
		["a number", 42, "number"],
		["null", null, "null"],
		["an object", { key: KEY }, "object"],
	])("rejects %s before sending", async (_label, value, shown) => {
		const { requests, layer } = recordingClient(created);

		const exit = await runExit(
			post({ idempotencyKey: value as FetcherOptions<unknown>["idempotencyKey"] }),
			layer,
		);

		const error = failureOf(exit);
		expect(error).toMatchObject({ kind: "rejected", reason: "invalid-option" });
		expect(error.message).toBe(
			`Invalid option "idempotencyKey": expected true or a non-empty string of printable ASCII characters, got ${shown}`,
		);
		expect(error.message).not.toContain("X-Injected");
		expect(requests).toHaveLength(0);
	});

	it.each([
		["a single character", "k"],
		["the lowest and highest printable characters", "!~"],
	])("accepts %s", async (_label, key) => {
		const { requests, layer } = recordingClient(created);

		await runExit(post({ idempotencyKey: key }), layer);

		expect(keysOf(requests)).toEqual([key]);
	});

	it("accepts a key with inner spaces and quotes, as the IETF draft's quoted form needs", async () => {
		const { requests, layer } = recordingClient(created);

		await runExit(post({ idempotencyKey: '"order 7"' }), layer);

		expect(keysOf(requests)).toEqual(['"order 7"']);
	});

	it.each([
		["headers", { headers: { "Idempotency-Key": "other" } }],
		["headers, in another case", { headers: { "idempotency-KEY": "other" } }],
		["originHeaders", { originHeaders: { "https://api.test": { "idempotency-key": "other" } } }],
		[
			"originHeaders for another origin",
			{ originHeaders: { "https://other.test": { "Idempotency-Key": "other" } } },
		],
	])("rejects a key that differs from one set in %s", async (_label, extra) => {
		const { requests, layer } = recordingClient(created);

		const exit = await runExit(post({ idempotencyKey: KEY, ...extra }), layer);

		const error = failureOf(exit);
		expect(error).toMatchObject({ kind: "rejected", reason: "invalid-option" });
		expect(error.message).toBe(
			'Invalid option "idempotencyKey": differs from the Idempotency-Key header set in headers or originHeaders',
		);
		expect(error.message).not.toContain("other");
		expect(requests).toHaveLength(0);
	});

	it("rejects true alongside a hand-set Idempotency-Key, which a new key would differ from", async () => {
		const { requests, layer } = recordingClient(created);

		const exit = await runExit(
			post({ idempotencyKey: true, headers: { "Idempotency-Key": KEY } }),
			layer,
		);

		expect(failureOf(exit)).toMatchObject({ kind: "rejected", reason: "invalid-option" });
		expect(requests).toHaveLength(0);
	});

	it("accepts a key equal to one set in headers, and sends it once", async () => {
		const { requests, layer } = recordingClient(created);

		const exit = await runExit(
			post({ idempotencyKey: KEY, headers: { "Idempotency-Key": KEY } }),
			layer,
		);

		expect(Exit.isSuccess(exit)).toBe(true);
		expect(keysOf(requests)).toEqual([KEY]);
	});

	it("accepts a key equal to one set in originHeaders, which still goes to its own origin", async () => {
		const { requests, layer } = recordingClient((request) =>
			request.url === TARGET
				? respond(request, 307, { location: "https://other.test/orders" })
				: respond(request, 201),
		);

		const exit = await runExit(
			post({
				idempotencyKey: KEY,
				originHeaders: { "https://other.test": { "Idempotency-Key": KEY } },
			}),
			layer,
		);

		// The option sends the key to the first origin; the originHeaders entry
		// sends the same key to the origin it names, as originHeaders always do.
		expect(Exit.isSuccess(exit)).toBe(true);
		expect(keysOf(requests)).toEqual([KEY, KEY]);
	});

	it("drops a headers-only key on a hop to another origin when origin headers are set too", async () => {
		const { requests, layer } = recordingClient(crossOriginOnce);

		await runExit(
			post({
				headers: { "Idempotency-Key": KEY },
				originHeaders: { "https://api.test": { "x-team": "a" } },
			}),
			layer,
		);

		// Since 4.0 a key set in headers is the call's key, scoped as the option's is.
		expect(keysOf(requests)).toEqual([KEY, undefined]);
	});

	it("leaves an Idempotency-Key set only in headers as it is", async () => {
		const { requests, layer } = recordingClient(created);

		await runExit(post({ headers: { "Idempotency-Key": KEY } }), layer);

		expect(keysOf(requests)).toEqual([KEY]);
	});
});

//#endregion

//#region A key set in headers

describe("an Idempotency-Key set in headers, without the option", () => {
	it("goes on the first request, and not on a hop to another origin", async () => {
		const { requests, layer } = recordingClient(crossOriginOnce);

		const exit = await runExit(post({ headers: { "Idempotency-Key": KEY } }), layer);

		expect(Exit.isSuccess(exit)).toBe(true);
		expect(requests.map((request) => request.url)).toEqual([TARGET, "https://other.test/orders"]);
		expect(keysOf(requests)).toEqual([KEY, undefined]);
	});

	it("matches the header's name in any case", async () => {
		const { requests, layer } = recordingClient(crossOriginOnce);

		await runExit(post({ headers: { "idempotency-KEY": KEY } }), layer);

		expect(keysOf(requests)).toEqual([KEY, undefined]);
	});

	it("keeps the key on a same-origin hop that a 303 turns into a GET", async () => {
		const { requests, layer } = recordingClient((request) =>
			request.url === TARGET
				? respond(request, 303, { location: "/orders/7" })
				: respond(request, 200),
		);

		await runExit(post({ headers: { "Idempotency-Key": KEY } }), layer);

		expect(requests.map((request) => request.method)).toEqual(["POST", "GET"]);
		expect(keysOf(requests)).toEqual([KEY, KEY]);
	});

	it("sends the key again when a later hop returns to the first origin", async () => {
		const { requests, layer } = recordingClient((request) => {
			if (request.url === TARGET)
				return respond(request, 307, { location: "https://other.test/a" });
			if (request.url === "https://other.test/a")
				return respond(request, 307, { location: "https://api.test/orders/final" });
			return respond(request, 201);
		});

		await runExit(post({ headers: { "Idempotency-Key": KEY } }), layer);

		expect(keysOf(requests)).toEqual([KEY, undefined, KEY]);
	});

	it("gives way, on the first origin, to that origin's own key in originHeaders", async () => {
		const { requests, layer } = recordingClient(crossOriginOnce);

		await runExit(
			post({
				headers: { "Idempotency-Key": KEY },
				originHeaders: { "https://api.test": { "Idempotency-Key": "origin-key" } },
			}),
			layer,
		);

		// Origin headers override the call's headers on their origin, as for any header.
		expect(keysOf(requests)).toEqual(["origin-key", undefined]);
	});

	it("leaves a key in originHeaders on the origin it names", async () => {
		const { requests, layer } = recordingClient(crossOriginOnce);

		await runExit(
			post({
				headers: { "Idempotency-Key": KEY },
				originHeaders: { "https://other.test": { "Idempotency-Key": "other-key" } },
			}),
			layer,
		);

		expect(keysOf(requests)).toEqual([KEY, "other-key"]);
	});

	it("does not let the built-in rule retry a POST whose hop to another origin went without it", async () => {
		const { requests, layer } = recordingClient((request) =>
			request.url === TARGET
				? respond(request, 307, { location: "https://other.test/orders" })
				: respond(request, 503),
		);

		const exit = await runExit(post({ retries: 2, headers: { "Idempotency-Key": KEY } }), layer);

		// A 307 sends the POST on to other.test without the key, so sending it again
		// could apply it twice there: the attempt is not retried.
		expect(Exit.isFailure(exit)).toBe(true);
		expect(keysOf(requests)).toEqual([KEY, undefined]);
	});

	it("still lets it retry a POST whose every request carried the key", async () => {
		const { requests, layer } = recordingClient((request) =>
			request.url === TARGET
				? respond(request, 307, { location: "/orders/v2" })
				: respond(request, 503),
		);

		const exit = await runExit(post({ retries: 2, headers: { "Idempotency-Key": KEY } }), layer);

		expect(Exit.isFailure(exit)).toBe(true);
		expect(keysOf(requests)).toEqual([KEY, KEY, KEY, KEY, KEY, KEY]);
	});
});

describe("headerIdempotencyKey", () => {
	it("reads the last entry named Idempotency-Key, in any case, as the request carries it", () => {
		expect(headerIdempotencyKey({ "Idempotency-Key": "a", "idempotency-key": "b" })).toBe("b");
		expect(headerIdempotencyKey({ accept: "application/json" })).toBeUndefined();
	});

	it("finds no key in headers it cannot read, or when the value sent is not a string", () => {
		expect(headerIdempotencyKey(undefined)).toBeUndefined();
		expect(headerIdempotencyKey(null)).toBeUndefined();
		expect(headerIdempotencyKey("Idempotency-Key: a")).toBeUndefined();
		expect(headerIdempotencyKey({ "Idempotency-Key": 7 })).toBeUndefined();
		expect(headerIdempotencyKey({ "Idempotency-Key": "a", "idempotency-key": 7 })).toBeUndefined();
		const unreadable = new Proxy(
			{},
			{
				ownKeys: () => {
					throw new Error("unreadable");
				},
			},
		);
		expect(headerIdempotencyKey(unreadable)).toBeUndefined();
	});
});

//#endregion

//#region DEFAULT_RETRY_STATUSES

describe("DEFAULT_RETRY_STATUSES", () => {
	it("lists the statuses the 4.0 default retries, and cannot be changed", () => {
		expect(DEFAULT_RETRY_STATUSES).toEqual([408, 429, 500, 502, 503, 504]);
		expect(Object.isFrozen(DEFAULT_RETRY_STATUSES)).toBe(true);
	});

	/** The README's example: the 4.0 statuses plus `521`, other failures as today. */
	const statuses: ReadonlyArray<number> = [...DEFAULT_RETRY_STATUSES, 521];
	const retryOn: NonNullable<FetcherOptions<unknown>["retryOn"]> = ({
		status,
		retryableByDefault,
	}) => (status === undefined || status < 400 ? retryableByDefault : statuses.includes(status));

	/** Answers `status` once, then `201`. */
	const failsOnceWith = (status: number, body: string | null = null) => {
		const recorded = recordingClient((request) =>
			recorded.requests.length === 1
				? Effect.succeed(
						HttpClientResponse.fromWeb(
							request,
							new Response(body, { status, headers: { "content-type": "application/json" } }),
						),
					)
				: respond(request, 201),
		);
		return recorded;
	};

	it.each([
		["a listed status", 503, 2],
		["a status added to the list", 521, 2],
		["a 5xx left out of the list, which 3.x retried", 501, 1],
	])("retries %s in the documented retryOn and nothing else", async (_label, status, sent) => {
		const { requests, layer } = failsOnceWith(status);

		await runExit(post({ retries: 1, retryOn }), layer);

		expect(requests).toHaveLength(sent);
	});

	it("leaves a 2xx body that is not JSON unretried in the documented retryOn, as the built-in rule does", async () => {
		const { requests, layer } = failsOnceWith(200, "{not json");

		const exit = await runExit(post({ retries: 1, retryOn }), layer);

		expect(Exit.isFailure(exit)).toBe(true);
		expect(requests).toHaveLength(1);
	});
});

//#endregion
