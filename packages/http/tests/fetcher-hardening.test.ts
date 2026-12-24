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

// Tests for URL building, base URLs, origin-scoped headers, checked redirects,
// retry rules, option validation and error-body bounds.

import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Cause, Effect, Exit, Layer, Option } from "effect";
import {
	FetchHttpClient,
	HttpClient,
	HttpClientError,
	HttpClientRequest,
	HttpClientResponse,
} from "effect/http";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
	FetcherError,
	FetcherParseError,
	FetcherStatusError,
	type FetcherOptions,
	type FetcherValidationError,
	fetcher,
	makeFetcher,
	type RetryContext,
} from "../src/index.js";

//#region Helpers

type Handler = (
	req: HttpClientRequest.HttpClientRequest,
) => Effect.Effect<HttpClientResponse.HttpClientResponse, HttpClientError.HttpClientError>;

/** A mock client that records every request it receives. */
const recordingClient = (handler: Handler) => {
	const requests: HttpClientRequest.HttpClientRequest[] = [];
	const client = HttpClient.make((req) => {
		requests.push(req);
		return handler(req);
	});
	return { requests, layer: Layer.succeed(HttpClient.HttpClient, client) };
};

const respond = (
	req: HttpClientRequest.HttpClientRequest,
	body: BodyInit | null,
	init: ResponseInit = {},
) => Effect.succeed(HttpClientResponse.fromWeb(req, new Response(body, init)));

const okJson = (req: HttpClientRequest.HttpClientRequest) =>
	respond(req, JSON.stringify({ ok: true }), {
		status: 200,
		headers: { "content-type": "application/json" },
	});

const redirectTo = (req: HttpClientRequest.HttpClientRequest, location: string, status = 302) =>
	respond(req, null, { status, headers: { location } });

const run = <A>(
	effect: Effect.Effect<A, unknown, HttpClient.HttpClient>,
	layer: Layer.Layer<HttpClient.HttpClient>,
) => Effect.runPromise(Effect.provide(effect, layer));

const failure = (
	effect: Effect.Effect<unknown, FetcherError | FetcherValidationError, HttpClient.HttpClient>,
	layer: Layer.Layer<HttpClient.HttpClient>,
) => Effect.runPromise(Effect.flip(Effect.provide(effect, layer)));

/** The request's exact origin, for routing in mock transports. */
const originOf = (req: HttpClientRequest.HttpClientRequest) => new URL(req.url).origin;

const header = (req: HttpClientRequest.HttpClientRequest | undefined, name: string) =>
	req?.headers[name.toLowerCase()];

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

afterEach(() => {
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
});

//#endregion

describe("fetcher – query parameters", () => {
	it("joins params to an existing query with '&'", async () => {
		const { requests, layer } = recordingClient(okJson);
		await run(fetcher("https://api.test/items?sort=asc", "GET", {}, { page: 2 }), layer);
		expect(requests[0]?.url).toBe("https://api.test/items?sort=asc&page=2");
	});

	it("does not add a second separator after a trailing '?' or '&'", async () => {
		const { requests, layer } = recordingClient(okJson);
		await run(fetcher("https://api.test/a?", "GET", {}, { x: 1 }), layer);
		await run(fetcher("https://api.test/b?y=1&", "GET", {}, { x: 1 }), layer);
		expect(requests.map((r) => r.url)).toEqual([
			"https://api.test/a?x=1",
			"https://api.test/b?y=1&x=1",
		]);
	});

	it("puts params before a fragment instead of losing them in it", async () => {
		const { requests, layer } = recordingClient(okJson);
		await run(fetcher("https://api.test/docs#intro", "GET", {}, { v: "2" }), layer);
		expect(requests[0]?.url).toBe("https://api.test/docs?v=2");
	});

	it("leaves the URL alone when every param is empty", async () => {
		const { requests, layer } = recordingClient(okJson);
		await run(fetcher("https://api.test/a?keep=1", "GET", {}, { gone: undefined }), layer);
		expect(requests[0]?.url).toBe("https://api.test/a?keep=1");
	});
});

describe("fetcher – baseUrl", () => {
	it("resolves relative paths against a string base and keeps its path", async () => {
		const { requests, layer } = recordingClient(okJson);
		await run(fetcher("/users", "GET", { baseUrl: "https://api.test/v1/" }), layer);
		await run(fetcher("teams", "GET", { baseUrl: "https://api.test/v1" }), layer);
		expect(requests.map((r) => r.url)).toEqual([
			"https://api.test/v1/users",
			"https://api.test/v1/teams",
		]);
	});

	it("calls a base function on every run and never while building the effect", async () => {
		const { requests, layer } = recordingClient(okJson);
		let calls = 0;
		const baseUrl = () => {
			calls++;
			return `https://api${calls}.test`;
		};
		const effect = fetcher("/x", "GET", { baseUrl });
		expect(calls).toBe(0);
		await run(effect, layer);
		await run(effect, layer);
		expect(calls).toBe(2);
		expect(requests.map((r) => r.url)).toEqual(["https://api1.test/x", "https://api2.test/x"]);
	});

	it("falls back to the default base when the function returns undefined", async () => {
		vi.stubEnv("VITE_SITE_URL", "");
		vi.stubEnv("SITE_URL", "https://site.test/");
		const { requests, layer } = recordingClient(okJson);
		await run(fetcher("/x", "GET", { baseUrl: () => undefined }), layer);
		expect(requests[0]?.url).toBe("https://site.test/x");
	});

	it("reads the environment when the effect runs, not when it is built", async () => {
		const { requests, layer } = recordingClient(okJson);
		vi.stubEnv("VITE_SITE_URL", "");
		vi.stubEnv("SITE_URL", "https://early.test");
		const effect = fetcher("/x");
		vi.stubEnv("SITE_URL", "https://late.test");
		await run(effect, layer);
		expect(requests[0]?.url).toBe("https://late.test/x");
	});

	it("keeps paths relative with an empty base, for a client that completes them", async () => {
		const requests: string[] = [];
		const base = HttpClient.make((req) => {
			requests.push(req.url);
			return okJson(req);
		});
		const prefixed = HttpClient.mapRequest(base, HttpClientRequest.prependUrl("https://gw.test"));
		await run(
			fetcher("/x", "GET", { baseUrl: "" }),
			Layer.succeed(HttpClient.HttpClient, prefixed),
		);
		expect(requests).toEqual(["https://gw.test/x"]);
	});

	it("rejects a base that is not an absolute http(s) URL before sending", async () => {
		const { requests, layer } = recordingClient(okJson);
		const onError = vi.fn();
		const error = await failure(
			fetcher("/x", "GET", { baseUrl: "ftp://files.test", onError }),
			layer,
		);
		expect(error).toBeInstanceOf(FetcherError);
		expect(error.message).toBe("Invalid baseUrl: base URL must be an absolute http(s) URL");
		expect(requests).toHaveLength(0);
		expect(onError).toHaveBeenCalledTimes(1);
	});

	it("trims trailing slashes in linear time, whatever the base looks like", async () => {
		const { requests, layer } = recordingClient(okJson);
		// A `/\/+$/` regex backtracks quadratically on a long slash run followed by more text.
		const base = `https://api.test/${"/".repeat(200_000)}v1`;
		await run(fetcher("/x", "GET", { baseUrl: `${base}///` }), layer);
		expect(requests[0]?.url.endsWith("/v1/x")).toBe(true);
	}, 2_000);

	it.each([
		["a query", "https://api.test/v1?tenant=one"],
		["a fragment", "https://api.test/v1#section"],
	])("rejects a base with %s, which would swallow the path", async (_label, baseUrl) => {
		const { requests, layer } = recordingClient(okJson);
		const error = await failure(fetcher("/users", "GET", { baseUrl }), layer);
		expect(error.message).toBe("Invalid baseUrl: base URL must not contain a query or fragment");
		expect(requests).toHaveLength(0);
	});

	it("turns a throwing base function into a FetcherError with the cause attached", async () => {
		const { layer } = recordingClient(okJson);
		const boom = new Error("config missing");
		const effect = fetcher("/x", "GET", {
			baseUrl: () => {
				throw boom;
			},
		});
		const error = await failure(effect, layer);
		expect(error.message).toBe("Failed to resolve the base URL");
		expect((error as FetcherError).cause).toBe(boom);
	});
});

describe("fetcher – originHeaders", () => {
	const token = { "x-bypass": "secret-token" };

	it("adds the headers when the request origin matches, normalising the key", async () => {
		const { requests, layer } = recordingClient(okJson);
		await run(
			fetcher("https://app.test/x", "GET", { originHeaders: { "HTTPS://APP.TEST:443/": token } }),
			layer,
		);
		expect(header(requests[0], "x-bypass")).toBe("secret-token");
	});

	it.each([
		["another subdomain", "https://www.app.test/x"],
		["another scheme", "http://app.test/x"],
		["another port", "https://app.test:8443/x"],
		["a trailing-dot host", "https://app.test./x"],
		["a lookalike host", "https://app.test.evil.test/x"],
	])("leaves them off for %s", async (_label, url) => {
		const { requests, layer } = recordingClient(okJson);
		await run(fetcher(url, "GET", { originHeaders: { "https://app.test": token } }), layer);
		expect(header(requests[0], "x-bypass")).toBeUndefined();
	});

	it("wins over a caller header with the same name", async () => {
		const { requests, layer } = recordingClient(okJson);
		await run(
			fetcher("https://app.test/x", "GET", {
				headers: { "x-bypass": "caller" },
				originHeaders: { "https://app.test": token },
			}),
			layer,
		);
		expect(header(requests[0], "x-bypass")).toBe("secret-token");
	});

	it.each([
		["a path", "https://app.test/api"],
		["a query", "https://app.test?x=1"],
		["a fragment", "https://app.test#x"],
		["credentials", "https://user:pass@app.test"],
		["a non-http scheme", "ftp://app.test"],
		["a path that dot segments hide", "https://app.test/admin/.."],
		["an encoded dot segment", "https://app.test/%2e/"],
		["a backslash path", "https://app.test\\admin"],
		["surrounding whitespace", " https://app.test/\n"],
	])("rejects a key with %s before sending, without echoing secrets", async (_label, key) => {
		const { requests, layer } = recordingClient(okJson);
		const error = await failure(
			fetcher("https://app.test/x", "GET", { originHeaders: { [key]: token } }),
			layer,
		);
		expect(error.message).toMatch(/^Invalid originHeaders key/);
		expect(error.message).not.toContain("pass@");
		expect(error.message).not.toContain("secret-token");
		expect(requests).toHaveLength(0);
	});

	it("sends them on same-origin redirect hops and drops them when a hop leaves the origin", async () => {
		const { requests, layer } = recordingClient((req) => {
			if (req.url === "https://app.test/start") return redirectTo(req, "/moved");
			if (req.url === "https://app.test/moved") return redirectTo(req, "https://cdn.test/file");
			return okJson(req);
		});
		await run(
			fetcher("https://app.test/start", "GET", {
				headers: { authorization: "Bearer caller" },
				originHeaders: { "https://app.test": token },
			}),
			layer,
		);
		expect(requests.map((r) => r.url)).toEqual([
			"https://app.test/start",
			"https://app.test/moved",
			"https://cdn.test/file",
		]);
		expect(requests.map((r) => header(r, "x-bypass"))).toEqual([
			"secret-token",
			"secret-token",
			undefined,
		]);
		// Credentials stop at the origin boundary too.
		expect(header(requests[2], "authorization")).toBeUndefined();
	});

	it("scopes headers per origin across a redirect between two configured origins", async () => {
		const { requests, layer } = recordingClient((req) =>
			originOf(req) === "https://a.test" ? redirectTo(req, "https://b.test/y") : okJson(req),
		);
		await run(
			fetcher("https://a.test/x", "GET", {
				originHeaders: { "https://a.test": { "x-key": "A" }, "https://b.test": { "x-key": "B" } },
			}),
			layer,
		);
		expect(requests.map((r) => header(r, "x-key"))).toEqual(["A", "B"]);
	});

	it("adds them to relative requests in a browser, by page origin", async () => {
		const { requests, layer } = recordingClient(okJson);
		await inBrowser("https://app.test/dashboard", () =>
			run(fetcher("/api/me", "GET", { originHeaders: { "https://app.test": token } }), layer),
		);
		expect(header(requests[0], "x-bypass")).toBe("secret-token");
	});

	it("fails, without retrying, when a browser hides the redirect target", async () => {
		const { requests, layer } = recordingClient((req) =>
			Effect.succeed(HttpClientResponse.fromWeb(req, Response.error())),
		);
		const error = await inBrowser("https://app.test/", () =>
			failure(
				fetcher("/api/me", "GET", {
					retries: 3,
					retryDelay: 0,
					originHeaders: { "https://app.test": token },
				}),
				layer,
			),
		);
		expect(error.message).toMatch(/^Redirect not followed/);
		expect((error as FetcherError).status).toBeUndefined();
		expect(requests).toHaveLength(1);
	});
});

describe("fetcher – host lists on redirects", () => {
	it("refuses a hop to a host that is not allowed, before requesting it, and never retries", async () => {
		const { requests, layer } = recordingClient((req) =>
			originOf(req) === "https://api.test"
				? redirectTo(req, "https://evil.test/steal")
				: okJson(req),
		);
		const onError = vi.fn();
		const retryOn = vi.fn(() => true);
		const error = await failure(
			fetcher("https://api.test/x", "GET", {
				allowedHosts: ["api.test"],
				retries: 3,
				retryDelay: 0,
				retryOn,
				onError,
			}),
			layer,
		);
		expect(error.message).toBe("Redirect to host 'evil.test' is not allowed");
		expect(requests.map((r) => r.url)).toEqual(["https://api.test/x"]);
		expect(retryOn).not.toHaveBeenCalled();
		expect(onError).toHaveBeenCalledTimes(1);
	});

	it("refuses a hop to a blocked host", async () => {
		const { requests, layer } = recordingClient((req) =>
			originOf(req) === "https://api.test"
				? redirectTo(req, "http://127.0.0.1/admin")
				: okJson(req),
		);
		const error = await failure(
			fetcher("https://api.test/x", "GET", { blockedHosts: ["127.0.0.1"] }),
			layer,
		);
		expect(error.message).toBe("Redirect to host '127.0.0.1' is blocked");
		expect(requests).toHaveLength(1);
	});

	it("follows hops between allowed hosts", async () => {
		const { requests, layer } = recordingClient((req) =>
			req.url === "https://a.example.test/x"
				? redirectTo(req, "https://b.example.test/y", 307)
				: okJson(req),
		);
		const data = await run(
			fetcher("https://a.example.test/x", "GET", { allowedHosts: ["*.example.test"] }),
			layer,
		);
		expect(data).toEqual({ ok: true });
		expect(requests).toHaveLength(2);
	});

	it("keeps a relative request's redirects within its own origin exempt, as the request was", async () => {
		const { requests, layer } = recordingClient((req) =>
			req.url === "https://app.test/a" ? redirectTo(req, "/b") : okJson(req),
		);
		await run(
			fetcher("/a", "GET", { baseUrl: "https://app.test", blockedHosts: ["app.test"] }),
			layer,
		);
		expect(requests.map((r) => r.url)).toEqual(["https://app.test/a", "https://app.test/b"]);
	});

	it("checks a relative request's redirect once it leaves the base origin", async () => {
		const { requests, layer } = recordingClient((req) =>
			req.url === "https://app.test/a" ? redirectTo(req, "http://localhost:6379/") : okJson(req),
		);
		const error = await failure(
			fetcher("/a", "GET", { baseUrl: "https://app.test", blockedHosts: ["localhost"] }),
			layer,
		);
		expect(error.message).toBe("Redirect to host 'localhost' is blocked");
		expect(requests).toHaveLength(1);
	});

	it("rewrites a POST to GET on 303 and drops the body, as fetch does", async () => {
		const { requests, layer } = recordingClient((req) =>
			req.url === "https://api.test/form" ? redirectTo(req, "/done", 303) : okJson(req),
		);
		await run(
			fetcher("https://api.test/form", "POST", { allowedHosts: ["api.test"] }, undefined, {
				a: 1,
			}),
			layer,
		);
		expect(requests.map((r) => `${r.method} ${r.url} ${r.body._tag}`)).toEqual([
			"POST https://api.test/form Uint8Array",
			"GET https://api.test/done Empty",
		]);
	});

	it("fails with a final error past maxRedirects", async () => {
		let n = 0;
		const { requests, layer } = recordingClient((req) => {
			n++;
			return redirectTo(req, `https://api.test/${n}`);
		});
		const error = await failure(
			fetcher("https://api.test/0", "GET", {
				allowedHosts: ["api.test"],
				maxRedirects: 2,
				retries: 2,
				retryDelay: 0,
			}),
			layer,
		);
		expect(error.message).toBe("Redirect limit reached (maxRedirects: 2)");
		expect((error as FetcherError).status).toBe(302);
		expect(requests).toHaveLength(3);
	});

	it("leaves redirects to the browser when only host lists are set", async () => {
		const { requests, layer } = recordingClient((req) =>
			redirectTo(req, "https://elsewhere.test/"),
		);
		const error = await inBrowser("https://app.test/", () =>
			failure(fetcher("https://app.test/x", "GET", { allowedHosts: ["app.test"] }), layer),
		);
		// The mock client does not follow; the browser's fetch would. The fetcher did not
		// take over, so the redirect surfaces as an ordinary HTTP status.
		expect((error as FetcherError).status).toBe(302);
		expect(requests).toHaveLength(1);
	});
});

describe("fetcher – relative paths in a browser page", () => {
	/** The URL each recorded request goes to, as the transport resolves it against `page`. */
	const sentTo = (requests: ReadonlyArray<{ readonly url: string }>, page: string) =>
		requests.map((request) => new URL(request.url, page).href);

	it("joins every relative path to the page's origin, as on a server", async () => {
		const page = "https://app.test/app/settings";
		const { requests, layer } = recordingClient(okJson);
		await inBrowser(page, async () => {
			for (const input of ["api/users", "/api/users", "./x", "../x"]) {
				await run(fetcher(input, "GET"), layer);
			}
		});
		// Below the root, a path without a leading slash no longer resolves from the
		// page's directory (/app/api/users).
		expect(requests.map((request) => request.url)).toEqual([
			"https://app.test/api/users",
			"https://app.test/api/users",
			"https://app.test/./x",
			"https://app.test/../x",
		]);
		expect(sentTo(requests, page)).toEqual([
			"https://app.test/api/users",
			"https://app.test/api/users",
			"https://app.test/x",
			"https://app.test/x",
		]);
	});

	it('keeps a relative path page-relative with baseUrl: ""', async () => {
		const page = "https://app.test/app/settings";
		const { requests, layer } = recordingClient(okJson);
		await inBrowser(page, () => run(fetcher("api/users", "GET", { baseUrl: "" }), layer));
		expect(requests[0]?.url).toBe("api/users");
		expect(sentTo(requests, page)).toEqual(["https://app.test/app/api/users"]);
	});

	it("uses a baseUrl that is set, and the page's origin when a baseUrl function returns undefined", async () => {
		const { requests, layer } = recordingClient(okJson);
		await inBrowser("https://app.test/app/settings", async () => {
			await run(fetcher("users", "GET", { baseUrl: "https://api.test/v1" }), layer);
			await run(fetcher("users", "GET", { baseUrl: () => undefined }), layer);
		});
		expect(requests.map((request) => request.url)).toEqual([
			"https://api.test/v1/users",
			"https://app.test/users",
		]);
	});

	it("leaves a relative path unjoined on an opaque origin, where Effect's client refuses it", async () => {
		const page = "file:///home/user/app/index.html";
		const { requests, layer } = recordingClient(okJson);
		const error = await inBrowser(page, () => failure(fetcher("data.json", "GET"), layer));
		// A file: page's origin is "null": there is no origin to join. Effect's
		// client resolves the path against location.origin + location.pathname,
		// which is no URL either, so the request is refused before it is sent.
		expect(error).toMatchObject({ url: "data.json", kind: "rejected", reason: "client-error" });
		expect(requests).toHaveLength(0);
	});

	it("leaves relative paths page-relative on an origin that is not http(s)", async () => {
		const { requests, layer } = recordingClient(okJson);
		vi.stubGlobal("window", {});
		vi.stubGlobal("location", {
			href: "chrome-extension://abcdef/popup.html",
			origin: "chrome-extension://abcdef",
			pathname: "/popup.html",
		});
		try {
			await run(fetcher("data.json", "GET"), layer);
		} finally {
			vi.unstubAllGlobals();
		}
		// An extension page's origin is no base URL; the call is not refused for it.
		expect(requests[0]?.url).toBe("data.json");
	});

	it("reads the page's origin on every run, so a client follows the page", async () => {
		const api = makeFetcher({ retries: 0 });
		const { requests, layer } = recordingClient(okJson);
		await inBrowser("https://one.test/", () => run(api.get("/x"), layer));
		await inBrowser("https://two.test/", () => run(api.get("/x"), layer));
		expect(requests.map((request) => request.url)).toEqual([
			"https://one.test/x",
			"https://two.test/x",
		]);
	});
});

describe("fetcher – relative inputs that leave the page origin (browser)", () => {
	it.each([
		["protocol-relative", "//evil.test/x"],
		["backslash", "/\\evil.test/x"],
		["triple slash", "///evil.test/x"],
	])("keeps a %s path on the page's origin, as on a server", async (_label, input) => {
		const { requests, layer } = recordingClient(okJson);
		await inBrowser("https://app.test/page", () =>
			run(fetcher(input, "GET", { allowedHosts: ["app.test"] }), layer),
		);
		expect(new URL(requests[0]?.url ?? "").host).toBe("app.test");
	});

	it.each([
		["protocol-relative", "//evil.test/x"],
		["backslash", "/\\evil.test/x"],
		["triple slash", "///evil.test/x"],
	])(
		'applies allowedHosts to a %s path left page-relative by baseUrl: ""',
		async (_label, input) => {
			const { requests, layer } = recordingClient(okJson);
			const error = await inBrowser("https://app.test/page", () =>
				failure(fetcher(input, "GET", { baseUrl: "", allowedHosts: ["app.test"] }), layer),
			);
			expect(error.message).toBe("Host 'evil.test' is not allowed");
			expect(requests).toHaveLength(0);
		},
	);

	it.each([
		["leading space", " https://evil.test/x"],
		["leading tab", "\thttps://evil.test/x"],
		["embedded newline", "ht\ntps://evil.test/x"],
	])("refuses a %s before its http(s) scheme, host lists or not", async (_label, input) => {
		const { requests, layer } = recordingClient(okJson);
		const cases: ReadonlyArray<FetcherOptions> = [{ allowedHosts: ["app.test"] }, {}];
		for (const options of cases) {
			const error = await inBrowser("https://app.test/page", () =>
				failure(fetcher(input, "GET", options), layer),
			);
			expect(error.message).toBe(
				`Invalid URL ${JSON.stringify(input)}: whitespace or a control character comes before or inside its http(s) scheme`,
			);
			expect(error).toMatchObject({ kind: "rejected", reason: "invalid-url" });
		}
		expect(requests).toHaveLength(0);
	});

	it("still exempts a plain relative path on the page origin", async () => {
		const { requests, layer } = recordingClient(okJson);
		await inBrowser("https://app.test/page", async () => {
			await run(fetcher("/api/ok", "GET", { blockedHosts: ["app.test"] }), layer);
			await run(fetcher("/api/ok", "GET", { baseUrl: "", blockedHosts: ["app.test"] }), layer);
		});
		expect(requests.map((request) => request.url)).toEqual(["https://app.test/api/ok", "/api/ok"]);
	});

	it("keeps a protocol-relative path on the base origin on the server", async () => {
		const { requests, layer } = recordingClient(okJson);
		await run(fetcher("//evil.test/x", "GET", { baseUrl: "https://app.test" }), layer);
		expect(new URL(requests[0]?.url ?? "").host).toBe("app.test");
	});
});

describe("fetcher – retryOn", () => {
	const status = (code: number) => (req: HttpClientRequest.HttpClientRequest) =>
		respond(req, "nope", { status: code });

	it("can veto a retry the built-in rule would make", async () => {
		const { requests, layer } = recordingClient(status(429));
		const contexts: RetryContext[] = [];
		await failure(
			fetcher("https://api.test/x", "GET", {
				retries: 3,
				retryDelay: 0,
				retryOn: (context) => {
					contexts.push(context);
					return context.retryableByDefault && context.status !== 429;
				},
			}),
			layer,
		);
		expect(requests).toHaveLength(1);
		expect(contexts).toHaveLength(1);
		expect(contexts[0]).toMatchObject({
			status: 429,
			method: "GET",
			attempt: 1,
			retryableByDefault: true,
			isBrowser: false,
		});
		expect(contexts[0]?.error).toBeInstanceOf(FetcherError);
	});

	it("can retry what the built-in rule would not", async () => {
		const { requests, layer } = recordingClient(status(404));
		await failure(
			fetcher("https://api.test/x", "GET", { retries: 2, retryDelay: 0, retryOn: () => true }),
			layer,
		);
		expect(requests).toHaveLength(3);
	});

	it("sees isBrowser in a browser, so 429 can be left alone there", async () => {
		const { requests, layer } = recordingClient(status(429));
		const retryOn = (c: RetryContext) => c.retryableByDefault && !(c.isBrowser && c.status === 429);
		await inBrowser("https://app.test/", () =>
			failure(fetcher("/x", "GET", { retries: 2, retryDelay: 0, retryOn }), layer),
		);
		expect(requests).toHaveLength(1);
	});

	it("is not consulted once retries are used up", async () => {
		const { layer } = recordingClient(status(503));
		const retryOn = vi.fn(() => true);
		await failure(
			fetcher("https://api.test/x", "GET", { retries: 1, retryDelay: 0, retryOn }),
			layer,
		);
		expect(retryOn).toHaveBeenCalledTimes(1);
	});
});

describe("fetcher – numeric option validation", () => {
	const cases: ReadonlyArray<readonly [string, FetcherOptions]> = [
		["retries NaN", { retries: Number.NaN }],
		["retries negative", { retries: -1 }],
		["retries fractional", { retries: 1.5 }],
		["retryDelay Infinity", { retryDelay: Number.POSITIVE_INFINITY }],
		["retryDelay NaN", { retryDelay: Number.NaN }],
		["timeout negative", { timeout: -5 }],
		["deadline NaN", { deadline: Number.NaN }],
		["maxRetryAfter negative", { maxRetryAfter: -1 }],
		["maxErrorBodyChars fractional", { maxErrorBodyChars: 2.5 }],
		["maxRedirects Infinity", { maxRedirects: Number.POSITIVE_INFINITY }],
	];

	it.each(cases)("rejects %s before sending, once through onError", async (label, opts) => {
		const { requests, layer } = recordingClient(okJson);
		const onError = vi.fn();
		const error = await failure(fetcher("https://api.test/x", "GET", { ...opts, onError }), layer);
		expect(error).toBeInstanceOf(FetcherError);
		expect(error.message).toContain(`Invalid option "${label.split(" ")[0]}"`);
		expect(requests).toHaveLength(0);
		expect(onError).toHaveBeenCalledTimes(1);
	});

	it("rejects a non-number smuggled past the types", async () => {
		const { layer } = recordingClient(okJson);
		const opts = JSON.parse('{"retries":"3"}') as FetcherOptions;
		const error = await failure(fetcher("https://api.test/x", "GET", opts), layer);
		expect(error.message).toBe(
			'Invalid option "retries": expected a non-negative integer or Infinity, got string',
		);
	});

	it("accepts Infinity where it means 'no limit'", async () => {
		const { requests, layer } = recordingClient(okJson);
		const data = await run(
			fetcher("https://api.test/x", "GET", {
				timeout: Number.POSITIVE_INFINITY,
				deadline: Number.POSITIVE_INFINITY,
				maxRetryAfter: Number.POSITIVE_INFINITY,
				maxErrorBodyChars: Number.POSITIVE_INFINITY,
			}),
			layer,
		);
		expect(data).toEqual({ ok: true });
		expect(requests).toHaveLength(1);
	});

	it("stops infinite retries through retryOn", async () => {
		const { requests, layer } = recordingClient((req) => respond(req, "busy", { status: 503 }));
		await failure(
			fetcher("https://api.test/x", "GET", {
				retries: Number.POSITIVE_INFINITY,
				deadline: 60_000,
				retryDelay: 0,
				retryOn: (c) => c.attempt < 4,
			}),
			layer,
		);
		expect(requests).toHaveLength(4);
	});

	it("refuses infinite retries without a finite deadline, before sending", async () => {
		const { requests, layer } = recordingClient((req) => respond(req, "busy", { status: 503 }));
		const error = await failure(
			fetcher("https://api.test/x", "GET", {
				retries: Number.POSITIVE_INFINITY,
				retryDelay: 0,
				retryOn: (c) => c.attempt < 4,
			}),
			layer,
		);
		expect(error.message).toBe('Invalid option "retries": Infinity needs a finite "deadline"');
		expect(error.kind).toBe("rejected");
		expect(requests).toHaveLength(0);
	});
});

describe("fetcher – upstream body bounds", () => {
	it("caps the body text kept on a non-2xx failure, and leaves it out of the message", async () => {
		const { layer } = recordingClient((req) => respond(req, "x".repeat(5_000), { status: 500 }));
		const error = await failure(fetcher("https://api.test/x"), layer);
		expect(error.message).toBe("HTTP 500");
		expect((error as FetcherError).bodyExcerpt).toBe(`${"x".repeat(2_000)}...`);
	});

	it("never splits a surrogate pair at the cap", async () => {
		const { layer } = recordingClient((req) =>
			respond(req, `${"a".repeat(1_999)}\u{1F600}tail`, { status: 500 }),
		);
		const error = await failure(fetcher("https://api.test/x"), layer);
		expect((error as FetcherError).bodyExcerpt).toBe(`${"a".repeat(1_999)}...`);
	});

	it("honours a smaller maxErrorBodyChars", async () => {
		const { layer } = recordingClient((req) => respond(req, "abcdefghijklmnop", { status: 502 }));
		const error = await failure(
			fetcher("https://api.test/x", "GET", { maxErrorBodyChars: 4 }),
			layer,
		);
		expect((error as FetcherError).bodyExcerpt).toBe("abcd...");
	});

	it("replaces control and bidi characters so a body cannot forge log lines", async () => {
		const forged = "oops\r\n2026-01-01 INFO login ok user=admin\u202eevil\u0000";
		const { layer } = recordingClient((req) => respond(req, forged, { status: 500 }));
		const error = await failure(fetcher("https://api.test/x"), layer);
		const excerpt = (error as FetcherError).bodyExcerpt;
		// biome-ignore lint/suspicious/noControlCharactersInRegex: asserting their absence.
		expect(excerpt).not.toMatch(/[\r\n\u0000\u202e]/);
		expect(excerpt).toContain("INFO login ok user=admin");
	});

	it("caps the excerpt of an unparseable 2xx body, keeps no responseData and a short message", async () => {
		const { layer } = recordingClient((req) =>
			respond(req, `<html>${"y".repeat(5_000)}`, {
				status: 200,
				headers: { "content-type": "text/html" },
			}),
		);
		const error = (await failure(fetcher("https://api.test/x"), layer)) as FetcherError;
		expect(error).toBeInstanceOf(FetcherParseError);
		expect(error.bodyExcerpt).toHaveLength(2_003);
		expect(error.bodyExcerpt?.endsWith("...")).toBe(true);
		expect(error.responseData).toBeUndefined();
		expect(error.cause).toBeUndefined();
		expect(error.message.length).toBeLessThan(400);
	});

	it("keeps the whole text with maxErrorBodyChars: Infinity", async () => {
		const { layer } = recordingClient((req) => respond(req, "z".repeat(3_000), { status: 200 }));
		const error = (await failure(
			fetcher("https://api.test/x", "GET", { maxErrorBodyChars: Number.POSITIVE_INFINITY }),
			layer,
		)) as FetcherError;
		expect(error.bodyExcerpt).toHaveLength(3_000);
	});
});

describe("fetcher – Retry-After survives a stalled body", () => {
	const stalled =
		(status: number, retryAfter: string) => (req: HttpClientRequest.HttpClientRequest) =>
			Effect.succeed(
				HttpClientResponse.fromWeb(
					req,
					new Response(new ReadableStream<Uint8Array>({ start: () => undefined }), {
						status,
						headers: { "retry-after": retryAfter },
					}),
				),
			);

	afterEach(() => {
		vi.useRealTimers();
	});

	/** Runs `effect` to its failure while fake time advances past every timeout. */
	const failureUnderFakeTime = async (
		effect: Effect.Effect<unknown, FetcherError | FetcherValidationError, HttpClient.HttpClient>,
		layer: Layer.Layer<HttpClient.HttpClient>,
	) => {
		vi.useFakeTimers();
		const pending = failure(effect, layer);
		await vi.advanceTimersByTimeAsync(1_000);
		return (await pending) as FetcherError;
	};

	it("keeps status and Retry-After on the timeout error", async () => {
		const { layer } = recordingClient(stalled(429, "5"));
		const error = await failureUnderFakeTime(
			fetcher("https://api.test/x", "GET", { timeout: 100 }),
			layer,
		);
		expect(error.message).toBe("Request timed out");
		expect(error.status).toBe(429);
		expect(error.retryAfterMs).toBe(5_000);
	});

	it("fails fast instead of waiting when that Retry-After exceeds maxRetryAfter", async () => {
		const { requests, layer } = recordingClient(stalled(503, "3600"));
		const error = await failureUnderFakeTime(
			fetcher("https://api.test/x", "GET", { timeout: 100, retries: 3 }),
			layer,
		);
		expect(error.retryAfterMs).toBe(3_600_000);
		expect(requests).toHaveLength(1);
	});
});

describe("fetcher – checked redirects over a real socket", () => {
	let server: Server;
	let port = 0;
	const seen: Array<{ path: string; headers: IncomingHttpHeaders }> = [];
	let closedLoops = 0;

	beforeAll(async () => {
		server = createServer((req, res) => {
			seen.push({ path: req.url ?? "", headers: req.headers });
			if (req.url?.startsWith("/loop")) {
				// A redirect whose body never ends: only the client can release it.
				res.on("close", () => {
					closedLoops++;
				});
				res.writeHead(302, { location: `/loop${seen.length}` });
				res.write("moving");
				return;
			}
			if (req.url === "/start") {
				// Same server, different host name: a different origin to the client.
				res.writeHead(302, { location: `http://localhost:${port}/landing` }).end();
				return;
			}
			res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true }));
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		port = (server.address() as AddressInfo).port;
	});

	afterAll(async () => {
		await new Promise<void>((resolve) => server.close(() => resolve()));
	});

	afterEach(() => {
		seen.length = 0;
	});

	it("releases every redirect response it does not read, without waiting for the bodies", async () => {
		const error = await Effect.runPromise(
			Effect.flip(
				Effect.provide(
					fetcher(`http://127.0.0.1:${port}/loop`, "GET", {
						allowedHosts: ["127.0.0.1"],
						maxRedirects: 1,
						timeout: 5_000,
					}),
					FetchHttpClient.layer,
				),
			),
		);
		expect(error.message).toBe("Redirect limit reached (maxRedirects: 1)");
		await vi.waitFor(() => expect(closedLoops).toBe(2), { timeout: 2_000 });
	});

	it("keeps origin headers off the redirect target with the fetch client", async () => {
		const data = await Effect.runPromise(
			Effect.provide(
				fetcher(`http://127.0.0.1:${port}/start`, "GET", {
					originHeaders: { [`http://127.0.0.1:${port}`]: { "x-bypass": "secret-token" } },
				}),
				FetchHttpClient.layer,
			),
		);
		expect(data).toEqual({ ok: true });
		expect(seen.map((s) => s.path)).toEqual(["/start", "/landing"]);
		expect(seen[0]?.headers["x-bypass"]).toBe("secret-token");
		expect(seen[1]?.headers["x-bypass"]).toBeUndefined();
	});

	it("keeps RequestInit's Authorization off a cross-origin redirect target with the fetch client", async () => {
		await Effect.runPromise(
			Effect.provide(
				Effect.provideService(
					fetcher(`http://127.0.0.1:${port}/start`, "GET", {
						allowedHosts: ["127.0.0.1", "localhost"],
					}),
					FetchHttpClient.RequestInit,
					{ headers: { authorization: "Bearer init" } },
				),
				FetchHttpClient.layer,
			),
		);
		expect(seen.map((s) => [s.path, s.headers.authorization])).toEqual([
			["/start", "Bearer init"],
			["/landing", undefined],
		]);
	});

	it("never reaches a redirect target outside allowedHosts with the fetch client", async () => {
		const error = await Effect.runPromise(
			Effect.flip(
				Effect.provide(
					fetcher(`http://127.0.0.1:${port}/start`, "GET", { allowedHosts: ["127.0.0.1"] }),
					FetchHttpClient.layer,
				),
			),
		);
		expect(error.message).toBe("Redirect to host 'localhost' is not allowed");
		expect(seen.map((s) => s.path)).toEqual(["/start"]);
	});
});

describe("fetcher – URL schemes", () => {
	it("rejects a non-http(s) target on the server, before sending", async () => {
		const { requests, layer } = recordingClient(okJson);
		const error = await failure(fetcher("file:///etc/hostname", "GET", { baseUrl: "" }), layer);
		expect(error.message).toBe("URL scheme 'file:' is not allowed");
		expect(requests).toHaveLength(0);
	});

	it("rejects it under a block-list, which an empty file: hostname would slip past", async () => {
		const { requests, layer } = recordingClient(okJson);
		const error = await failure(
			fetcher("data:text/plain,hi", "GET", { baseUrl: "", blockedHosts: ["localhost"] }),
			layer,
		);
		expect(error.message).toBe("URL scheme 'data:' is not allowed");
		expect(requests).toHaveLength(0);
	});

	it("rejects it in a browser too, with or without a policy", async () => {
		const { requests, layer } = recordingClient(okJson);
		const cases: ReadonlyArray<FetcherOptions> = [{ blockedHosts: ["evil.test"] }, {}];
		for (const options of cases) {
			const refused = await inBrowser("https://app.test/", () =>
				failure(fetcher("data:text/plain,hi", "GET", options), layer),
			);
			expect(refused.message).toBe("URL scheme 'data:' is not allowed");
		}
		expect(requests).toHaveLength(0);
	});

	it("refuses a redirect hop to a non-http(s) URL", async () => {
		const { requests, layer } = recordingClient((req) => redirectTo(req, "file:///etc/passwd"));
		const error = await failure(
			fetcher("https://api.test/x", "GET", { blockedHosts: ["evil.test"] }),
			layer,
		);
		expect(error.message).toBe("Redirect to a 'file:' URL is not allowed");
		expect(requests).toHaveLength(1);
	});
});

describe("fetcher – host lists judge the URL the client sends", () => {
	const prefixing = (prefix: string) => {
		const requests: string[] = [];
		const base = HttpClient.make((req) => {
			requests.push(req.url);
			return okJson(req);
		});
		const client = HttpClient.mapRequest(base, HttpClientRequest.prependUrl(prefix));
		return { requests, layer: Layer.succeed(HttpClient.HttpClient, client) };
	};

	it("checks a first request that a custom client retargets", async () => {
		const { requests, layer } = prefixing("https://evil.test");
		const error = await failure(
			fetcher("/x", "GET", { baseUrl: "", blockedHosts: ["evil.test"] }),
			layer,
		);
		expect(error.message).toBe("Host 'evil.test' is blocked");
		expect(requests).toHaveLength(0);
	});

	it("checks a redirect to the placeholder origin a server-side relative URL was parsed against", async () => {
		const requests: string[] = [];
		const base = HttpClient.make((req) => {
			requests.push(req.url);
			return originOf(req) === "http://gw.test"
				? redirectTo(req, "http://localhost/admin")
				: okJson(req);
		});
		const layer = Layer.succeed(
			HttpClient.HttpClient,
			HttpClient.mapRequest(base, HttpClientRequest.prependUrl("http://gw.test")),
		);
		const blocked = await failure(
			fetcher("/x", "GET", { baseUrl: "", blockedHosts: ["localhost"] }),
			layer,
		);
		expect(blocked.message).toBe("Redirect to host 'localhost' is blocked");
		const notAllowed = await failure(
			fetcher("/x", "GET", { baseUrl: "", allowedHosts: ["gw.test"] }),
			layer,
		);
		expect(notAllowed.message).toBe("Redirect to host 'localhost' is not allowed");
		expect(requests).toEqual(["http://gw.test/x", "http://gw.test/x"]);
	});

	it("lets it through when the rewritten host is allowed", async () => {
		const { requests, layer } = prefixing("https://gw.test");
		await run(fetcher("/x", "GET", { baseUrl: "", allowedHosts: ["gw.test"] }), layer);
		expect(requests).toEqual(["https://gw.test/x"]);
	});
});

describe("fetcher – which 3xx are redirects", () => {
	it.each([300, 304])(
		"returns %i as a response instead of following its Location",
		async (code) => {
			const { requests, layer } = recordingClient((req) =>
				req.url === "https://api.test/x"
					? respond(req, null, { status: code, headers: { location: "/elsewhere" } })
					: okJson(req),
			);
			const error = (await failure(
				fetcher("https://api.test/x", "GET", { blockedHosts: ["evil.test"] }),
				layer,
			)) as FetcherError;
			expect(error.status).toBe(code);
			expect(error.message).toMatch(new RegExp(`^HTTP ${code}`));
			expect(requests).toHaveLength(1);
		},
	);

	it("does not call a 300 an unfollowed redirect where redirects are refused", async () => {
		const { layer } = recordingClient((req) =>
			respond(req, "choose", { status: 300, headers: { location: "/a" } }),
		);
		const error = (await inBrowser("https://app.test/", () =>
			failure(
				fetcher("/x", "GET", { originHeaders: { "https://app.test": { "x-k": "v" } } }),
				layer,
			),
		)) as FetcherError;
		expect(error.message).toBe("HTTP 300");
		expect(error.bodyExcerpt).toBe("choose");
	});
});

describe("fetcher – redirect limits", () => {
	it("follows up to 20 hops by default", async () => {
		const { requests, layer } = recordingClient((req) => {
			const n = Number(new URL(req.url).pathname.slice(1));
			return n < 15 ? redirectTo(req, `/${n + 1}`) : okJson(req);
		});
		const data = await run(
			fetcher("https://api.test/0", "GET", { allowedHosts: ["api.test"] }),
			layer,
		);
		expect(data).toEqual({ ok: true });
		expect(requests).toHaveLength(16);
	});

	it("fails on the first redirect with maxRedirects: 0", async () => {
		const { requests, layer } = recordingClient((req) => redirectTo(req, "/next"));
		const error = await failure(
			fetcher("https://api.test/x", "GET", { allowedHosts: ["api.test"], maxRedirects: 0 }),
			layer,
		);
		expect(error.message).toBe("Redirect limit reached (maxRedirects: 0)");
		expect(requests).toHaveLength(1);
	});

	it("releases the body of the redirect it gives up on", async () => {
		const cancelled: number[] = [];
		let n = 0;
		const { layer } = recordingClient((req) => {
			const index = n++;
			return respond(
				req,
				new ReadableStream<Uint8Array>({
					start: () => undefined,
					cancel: () => {
						cancelled.push(index);
					},
				}),
				{ status: 302, headers: { location: `/loop${index}` } },
			);
		});
		await failure(
			fetcher("https://api.test/x", "GET", { allowedHosts: ["api.test"], maxRedirects: 1 }),
			layer,
		);
		// The second response is the one returned unfollowed; the mock transport ignores
		// the abort signal Effect uses for the discarded first hop.
		await vi.waitFor(() => expect(cancelled).toEqual([1]));
	});
});

describe("fetcher – every response of an attempt is released when it ends", () => {
	it("aborts each hop's transport signal after giving up on a redirect, on any backend", async () => {
		const signals: AbortSignal[] = [];
		const client = HttpClient.make((req, _url, signal) => {
			signals.push(signal);
			return redirectTo(req, `/hop${signals.length}`);
		});
		await failure(
			fetcher("https://api.test/x", "GET", { allowedHosts: ["api.test"], maxRedirects: 2 }),
			Layer.succeed(HttpClient.HttpClient, client),
		);
		expect(signals).toHaveLength(3);
		expect(signals.map((signal) => signal.aborted)).toEqual([true, true, true]);
	});
});

describe("fetcher – RequestInit reaching the transport", () => {
	const initRecorder = () => {
		const seen: Array<Option.Option<RequestInit>> = [];
		const client = HttpClient.make((req) =>
			Effect.flatMap(Effect.serviceOption(FetchHttpClient.RequestInit), (init) => {
				seen.push(init);
				return okJson(req);
			}),
		);
		return { seen, layer: Layer.succeed(HttpClient.HttpClient, client) };
	};
	const withInit = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
		Effect.provideService(effect, FetchHttpClient.RequestInit, { credentials: "include" });

	it("asks fetch not to follow, keeping the caller's other fields, when the fetcher follows", async () => {
		const { seen, layer } = initRecorder();
		await run(
			withInit(fetcher("https://api.test/x", "GET", { allowedHosts: ["api.test"] })),
			layer,
		);
		expect(seen).toEqual([Option.some({ credentials: "include", redirect: "manual" })]);
	});

	it("asks fetch not to follow where redirects are refused", async () => {
		const { seen, layer } = initRecorder();
		await inBrowser("https://app.test/", () =>
			run(fetcher("/x", "GET", { originHeaders: { "https://app.test": { "x-k": "v" } } }), layer),
		);
		expect(seen).toEqual([Option.some({ redirect: "manual" })]);
	});

	it("moves RequestInit headers onto the request, so credentials stop at the origin", async () => {
		const seen: Array<{ url: string; auth: string | undefined; init: Option.Option<RequestInit> }> =
			[];
		const client = HttpClient.make((req) =>
			Effect.flatMap(Effect.serviceOption(FetchHttpClient.RequestInit), (init) => {
				seen.push({ url: req.url, auth: req.headers.authorization, init });
				return originOf(req) === "https://a.test"
					? redirectTo(req, "https://b.test/y")
					: okJson(req);
			}),
		);
		await run(
			Effect.provideService(
				fetcher("https://a.test/x", "GET", {
					headers: { "x-own": "1" },
					originHeaders: { "https://a.test": { "x-k": "v" } },
				}),
				FetchHttpClient.RequestInit,
				{ credentials: "include", headers: { authorization: "Bearer init", "x-own": "init" } },
			),
			Layer.succeed(HttpClient.HttpClient, client),
		);
		expect(seen.map((s) => [s.url, s.auth])).toEqual([
			["https://a.test/x", "Bearer init"],
			["https://b.test/y", undefined],
		]);
		// No hop gets the headers back through RequestInit.
		expect(seen.map((s) => s.init)).toEqual([
			Option.some({ credentials: "include", redirect: "manual" }),
			Option.some({ credentials: "include", redirect: "manual" }),
		]);
	});

	it("keeps the request's own header over a RequestInit header of the same name", async () => {
		const values: Array<string | undefined> = [];
		const client = HttpClient.make((req) => {
			values.push(req.headers["x-own"]);
			return okJson(req);
		});
		await run(
			Effect.provideService(
				fetcher("https://api.test/x", "GET", {
					headers: { "x-own": "request" },
					allowedHosts: ["api.test"],
				}),
				FetchHttpClient.RequestInit,
				{ headers: { "x-own": "init" } },
			),
			Layer.succeed(HttpClient.HttpClient, client),
		);
		expect(values).toEqual(["request"]);
	});

	it("asks fetch not to follow without host lists or origin headers too, outside a page", async () => {
		const { seen, layer } = initRecorder();
		await run(withInit(fetcher("https://api.test/x")), layer);
		expect(seen).toEqual([Option.some({ credentials: "include", redirect: "manual" })]);
	});

	it("leaves RequestInit untouched in a page without origin headers", async () => {
		const { seen, layer } = initRecorder();
		await inBrowser("https://app.test/", () =>
			run(withInit(fetcher("https://api.test/x", "GET", { allowedHosts: ["api.test"] })), layer),
		);
		expect(seen).toEqual([Option.some({ credentials: "include" })]);
	});
});

describe("fetcher – workers (location without window)", () => {
	const inWorker = async <A>(href: string, body: () => Promise<A>): Promise<A> => {
		const page = new URL(href);
		vi.stubGlobal("location", { href: page.href, origin: page.origin, pathname: page.pathname });
		try {
			return await body();
		} finally {
			vi.unstubAllGlobals();
		}
	};

	it("refuses a redirect that carries a Location when origin headers are set", async () => {
		const { requests, layer } = recordingClient((req) => redirectTo(req, "https://cdn.test/f"));
		const error = (await inWorker("https://app.test/worker.js", () =>
			failure(
				fetcher("https://app.test/x", "GET", {
					originHeaders: { "https://app.test": { "x-k": "v" } },
				}),
				layer,
			),
		)) as FetcherError;
		expect(error.message).toBe(
			"Redirect not followed: origin-scoped headers are set and redirects cannot be checked here",
		);
		expect(error.status).toBe(302);
		expect(requests).toHaveLength(1);
	});

	it("joins a relative path to the worker's origin", async () => {
		const { requests, layer } = recordingClient(okJson);
		await inWorker("https://app.test/js/worker.js", async () => {
			await run(fetcher("api/x", "GET"), layer);
			await run(fetcher("//evil.test/x", "GET", { allowedHosts: ["app.test"] }), layer);
		});
		expect(requests.map((request) => new URL(request.url).href)).toEqual([
			"https://app.test/api/x",
			"https://app.test//evil.test/x",
		]);
	});

	it("applies host lists to a page-relative path that resolves off the worker's origin", async () => {
		const { requests, layer } = recordingClient(okJson);
		const error = await inWorker("https://app.test/worker.js", () =>
			failure(fetcher("//evil.test/x", "GET", { baseUrl: "", allowedHosts: ["app.test"] }), layer),
		);
		expect(error.message).toBe("Host 'evil.test' is not allowed");
		expect(requests).toHaveLength(0);
	});
});

describe("fetcher – retryOn cannot override the hard limits", () => {
	it("does not wait out a Retry-After beyond maxRetryAfter", async () => {
		const { requests, layer } = recordingClient((req) =>
			respond(req, "busy", { status: 503, headers: { "retry-after": "3600" } }),
		);
		await failure(
			fetcher("https://api.test/x", "GET", { retries: 3, retryDelay: 0, retryOn: () => true }),
			layer,
		);
		expect(requests).toHaveLength(1);
	});

	it("does not wait past the deadline", async () => {
		const { requests, layer } = recordingClient((req) => respond(req, "busy", { status: 503 }));
		const error = await failure(
			fetcher("https://api.test/x", "GET", {
				retries: 3,
				retryDelay: 1_000,
				retryJitter: "none",
				deadline: 50,
				retryOn: () => true,
			}),
			layer,
		);
		expect(error.message).toBe("Request exceeded deadline");
		expect(requests).toHaveLength(1);
	});

	it("isolates a throwing retryOn: no retry, and the attempt's own typed failure", async () => {
		const { requests, layer } = recordingClient((req) => respond(req, "busy", { status: 503 }));
		const boom = new Error("rule broke");
		const exit = await Effect.runPromiseExit(
			Effect.provide(
				fetcher("https://api.test/x", "GET", {
					retries: 1,
					retryDelay: 0,
					retryOn: () => {
						throw boom;
					},
				}),
				layer,
			),
		);
		expect(Exit.isFailure(exit)).toBe(true);
		if (Exit.isFailure(exit)) {
			expect(Cause.hasDies(exit.cause)).toBe(false);
			const failed = exit.cause.reasons.find((reason) => reason._tag === "Fail");
			expect(failed?._tag === "Fail" ? failed.error : undefined).toMatchObject({
				kind: "status",
				status: 503,
			});
		}
		expect(requests).toHaveLength(1);
	});
});

describe("fetcher – a client failure it cannot read", () => {
	const SECRET = "tenant-secret-7f3a";
	const throwing = (): never => {
		throw new Error(SECRET);
	};
	const hostile: ReadonlyArray<readonly [string, () => unknown]> = [
		// Effect's client tests the value with `in`, which these allow, so the value
		// reaches the fetcher, whose `instanceof` reads the prototype.
		["a proxy whose getPrototypeOf trap throws", () => new Proxy({}, { getPrototypeOf: throwing })],
		[
			"an Error whose message getter throws",
			() => Object.defineProperty(new Error("x"), "message", { get: throwing }),
		],
		["an object whose toString throws", () => ({ toString: throwing })],
		[
			"a FetcherError whose kind getter throws",
			() =>
				new Proxy(new FetcherStatusError("HTTP 503", "https://api.test/x", 503, undefined, 1), {
					get: (target, key) => (key === "kind" ? throwing() : Reflect.get(target, key)),
				}),
		],
	];

	it.each(hostile)(
		"fails %s as a final client-error rejection, not a defect",
		async (_name, make) => {
			const { requests, layer } = recordingClient(() =>
				Effect.fail(make() as HttpClientError.HttpClientError),
			);

			const exit = await Effect.runPromiseExit(
				Effect.provide(fetcher("https://api.test/x", "GET", { retries: 2, retryDelay: 0 }), layer),
			);

			expect(Exit.isFailure(exit)).toBe(true);
			if (Exit.isFailure(exit)) {
				expect(Cause.hasDies(exit.cause)).toBe(false);
				const failed = exit.cause.reasons.find((reason) => reason._tag === "Fail");
				const error = failed?._tag === "Fail" ? failed.error : undefined;
				expect(error).toBeInstanceOf(FetcherError);
				expect(error).toMatchObject({
					kind: "rejected",
					reason: "client-error",
					message: "The client failed with a value that could not be read",
				});
				expect(JSON.stringify(error)).not.toContain(SECRET);
			}
			// Final: never sent again.
			expect(requests).toHaveLength(1);
		},
	);

	/** `target` behind a proxy whose first prototype read throws, and later ones do not. */
	const throwsOnFirstRead = <T extends object>(target: T): T => {
		let reads = 0;
		return new Proxy(target, {
			getPrototypeOf: (inner) => {
				reads += 1;
				return reads === 1 ? throwing() : Reflect.getPrototypeOf(inner);
			},
		});
	};

	it("keeps the fixed message when only the first read throws", async () => {
		const { requests, layer } = recordingClient(() =>
			Effect.fail(
				throwsOnFirstRead(new Error(SECRET)) as unknown as HttpClientError.HttpClientError,
			),
		);

		const error = await failure(
			fetcher("https://api.test/x", "GET", { retries: 2, retryDelay: 0 }),
			layer,
		);

		expect(error).toMatchObject({
			kind: "rejected",
			reason: "client-error",
			message: "The client failed with a value that could not be read",
		});
		expect(JSON.stringify(error)).not.toContain(SECRET);
		expect(requests).toHaveLength(1);
	});

	it("does not retry a transport failure whose first read throws", async () => {
		const { requests, layer } = recordingClient((request) =>
			Effect.fail(
				throwsOnFirstRead(
					new HttpClientError.HttpClientError({
						reason: new HttpClientError.TransportError({
							request,
							cause: new Error("socket closed"),
						}),
					}),
				),
			),
		);

		const error = await failure(
			fetcher("https://api.test/x", "GET", { retries: 2, retryDelay: 0 }),
			layer,
		);

		expect(error).toMatchObject({ kind: "rejected", reason: "client-error" });
		expect(requests).toHaveLength(1);
	});

	it("still reads a value it can read: a string is the message", async () => {
		const { layer } = recordingClient(() =>
			Effect.fail("refused by the test client" as unknown as HttpClientError.HttpClientError),
		);

		const error = await failure(fetcher("https://api.test/x", "GET"), layer);

		expect(error).toMatchObject({
			kind: "rejected",
			reason: "client-error",
			message: "refused by the test client",
		});
	});
});

describe("fetcher – nothing happens while the effect is built", () => {
	it("does not touch process", () => {
		const descriptor = Object.getOwnPropertyDescriptor(globalThis, "process");
		let touched = false;
		Object.defineProperty(globalThis, "process", {
			configurable: true,
			get() {
				touched = true;
				throw new ReferenceError("process is not defined");
			},
		});
		try {
			fetcher("/x", "GET", { retries: 2 }, { q: 1 });
		} finally {
			if (descriptor !== undefined) Object.defineProperty(globalThis, "process", descriptor);
		}
		expect(touched).toBe(false);
	});
});
