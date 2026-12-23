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

// `future.checkedRedirects` applies 4.0's redirect rule early. Outside browser
// pages and workers the fetcher follows every redirect itself, as it already does
// when host lists, origin-scoped headers or an idempotency key are set: a client
// that never followed (a mock, Node's http client) now follows, `maxRedirects`
// applies to every call, a loop ends as a final `redirect-limit` failure that
// carries the redacted `location` it was not sent to, and a hop to a scheme other
// than http(s) is refused. In a page the browser's own following is kept.

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Effect, Exit, Layer } from "effect";
import { Option } from "effect";
import {
	FetchHttpClient,
	Headers,
	HttpClient,
	type HttpClientError,
	HttpClientRequest,
	HttpClientResponse,
} from "effect/http";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
	FetcherError,
	type FetcherOptions,
	type FetcherValidationError,
	fetcher,
	type HttpMethod,
} from "../src/index.js";

//#region Helpers

const ORIGIN = "https://api.test";
const START = `${ORIGIN}/start`;
const ON = { checkedRedirects: true } as const;

type Reply = (request: HttpClientRequest.HttpClientRequest) => Response;

/**
 * A client that never follows a redirect, as a test mock or Node's `http` client:
 * it answers each request from `reply` and records it.
 */
const scripted = (reply: Reply) => {
	const requests: HttpClientRequest.HttpClientRequest[] = [];
	const client = HttpClient.make((request) => {
		requests.push(request);
		return Effect.succeed(HttpClientResponse.fromWeb(request, reply(request)));
	});
	return { requests, client, layer: Layer.succeed(HttpClient.HttpClient, client) };
};

const redirect = (location: string, status = 302) =>
	new Response(null, { status, headers: { location } });

const ok = () =>
	new Response(JSON.stringify({ ok: true }), {
		status: 200,
		headers: { "content-type": "application/json" },
	});

const pathOf = (request: HttpClientRequest.HttpClientRequest) => new URL(request.url).pathname;

/** Redirects `/start` to `location` and answers anything else with `{ ok: true }`. */
const startTo =
	(location: string, status = 302): Reply =>
	(request) =>
		pathOf(request) === "/start" ? redirect(location, status) : ok();

/** Redirects every request to the next one: `/loop1`, `/loop2`, ... */
const looping = (): Reply => {
	let hops = 0;
	return () => {
		hops++;
		return redirect(`/loop${hops}`);
	};
};

/** Calls `fetcher` with any method and body, as a JavaScript caller can. */
const call = (
	url: string,
	options: FetcherOptions<unknown>,
	method: HttpMethod = "GET",
	body?: unknown,
): Effect.Effect<unknown, FetcherError | FetcherValidationError, HttpClient.HttpClient> =>
	(
		fetcher as unknown as (
			input: string,
			method: HttpMethod,
			options: FetcherOptions<unknown>,
			params: undefined,
			body: unknown,
		) => Effect.Effect<unknown, FetcherError | FetcherValidationError, HttpClient.HttpClient>
	)(url, method, options, undefined, body);

/** Runs a call from {@link START} against a client answering from `reply`. */
const run = async (
	reply: Reply,
	options: FetcherOptions<unknown>,
	method: HttpMethod = "GET",
	body?: unknown,
) => {
	const { requests, layer } = scripted(reply);
	const exit = await Effect.runPromise(
		Effect.exit(call(START, options, method, body).pipe(Effect.provide(layer))),
	);
	return { exit, requests };
};

const failureOf = (exit: Exit.Exit<unknown, unknown>): FetcherError => {
	if (!Exit.isFailure(exit)) throw new Error("expected the call to fail");
	const error = exit.cause.reasons
		.map((reason) => (reason._tag === "Fail" ? reason.error : undefined))
		.find((value) => value !== undefined);
	if (!(error instanceof FetcherError)) throw new Error(`expected a FetcherError, got ${error}`);
	return error;
};

const valueOf = (exit: Exit.Exit<unknown, unknown>): unknown => {
	if (!Exit.isSuccess(exit)) throw new Error(`expected the call to succeed: ${exit.cause}`);
	return exit.value;
};

const bodyText = (request: HttpClientRequest.HttpClientRequest | undefined): string => {
	const body = request?.body;
	return body?._tag === "Uint8Array" ? new TextDecoder().decode(body.body) : "";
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

//#endregion

//#region Following on servers

describe("future.checkedRedirects: a client that never followed", () => {
	it("gets the 3xx as a status failure without the flag", async () => {
		const { exit, requests } = await run(startTo("/landing"), {});

		expect(failureOf(exit)).toMatchObject({ kind: "status", status: 302 });
		expect(requests).toHaveLength(1);
	});

	it("follows the redirect under the flag", async () => {
		const { exit, requests } = await run(startTo("/landing"), { future: ON });

		expect(valueOf(exit)).toEqual({ ok: true });
		expect(requests.map((request) => request.url)).toEqual([START, `${ORIGIN}/landing`]);
	});

	it.each([301, 302, 303, 307, 308])("follows a %i", async (status) => {
		const { exit, requests } = await run(startTo("/landing", status), { future: ON });

		expect(valueOf(exit)).toEqual({ ok: true });
		expect(requests).toHaveLength(2);
	});

	it.each([300, 304])("does not follow a %i, which is no redirect", async (status) => {
		const { exit, requests } = await run(startTo("/landing", status), { future: ON });

		expect(failureOf(exit)).toMatchObject({ kind: "status", status });
		expect(requests).toHaveLength(1);
	});

	it("resends a POST body on a 307", async () => {
		const { exit, requests } = await run(startTo("/landing", 307), { future: ON }, "POST", {
			a: 1,
		});

		expect(valueOf(exit)).toEqual({ ok: true });
		expect(requests.map((request) => request.method)).toEqual(["POST", "POST"]);
		expect(bodyText(requests[1])).toBe('{"a":1}');
	});

	it.each([
		["a Blob", "raw", new Blob(["blob-body"]), "blob-body"],
		["a string", "raw", "text-body", "text-body"],
		["URL-encoded fields", "urlencoded", { a: "1", b: "2" }, "a=1&b=2"],
	] as const)("resends %s on a 307", async (_name, bodyType, body, sent) => {
		const { exit, requests } = await run(
			startTo("/landing", 307),
			{ future: ON, bodyType },
			"POST",
			body,
		);

		expect(valueOf(exit)).toEqual({ ok: true });
		expect(requests).toHaveLength(2);
		const hop = requests[1]?.body;
		const text =
			hop?._tag === "Uint8Array"
				? new TextDecoder().decode(hop.body)
				: hop?._tag === "Raw" && hop.body instanceof Blob
					? await hop.body.text()
					: hop?._tag === "Raw"
						? String(hop.body)
						: "";
		expect(text).toBe(sent);
	});

	it("resends a FormData body on a 307", async () => {
		const form = new FormData();
		form.set("field", "value");

		const { exit, requests } = await run(startTo("/landing", 307), { future: ON }, "POST", form);

		expect(valueOf(exit)).toEqual({ ok: true });
		expect(requests[1]?.body._tag).toBe("FormData");
	});

	it("sends the idempotency key on same-origin hops only", async () => {
		const reply: Reply = (request) =>
			pathOf(request) === "/start"
				? redirect("/middle", 307)
				: pathOf(request) === "/middle"
					? redirect("https://other.test/end", 307)
					: ok();

		const { exit, requests } = await run(reply, { future: ON, idempotencyKey: "key-1" }, "POST", {
			a: 1,
		});

		expect(valueOf(exit)).toEqual({ ok: true });
		expect(requests.map((request) => request.headers["idempotency-key"])).toEqual([
			"key-1",
			"key-1",
			undefined,
		]);
	});

	it("adds origin-scoped headers to hops on their origin only", async () => {
		const reply: Reply = (request) =>
			new URL(request.url).host === "api.test"
				? pathOf(request) === "/start"
					? redirect("https://other.test/middle")
					: ok()
				: redirect(`${ORIGIN}/end`);

		const { exit, requests } = await run(reply, {
			future: ON,
			originHeaders: { [ORIGIN]: { "x-scoped": "api-only" } },
		});

		expect(valueOf(exit)).toEqual({ ok: true });
		expect(requests.map((request) => request.headers["x-scoped"])).toEqual([
			"api-only",
			undefined,
			"api-only",
		]);
	});

	it("turns a POST into a GET without a body on a 303", async () => {
		const { exit, requests } = await run(startTo("/landing", 303), { future: ON }, "POST", {
			a: 1,
		});

		expect(valueOf(exit)).toEqual({ ok: true });
		expect(requests.map((request) => request.method)).toEqual(["POST", "GET"]);
		expect(requests[1]?.body._tag).toBe("Empty");
	});

	it("keeps credentials on a same-origin hop", async () => {
		const { requests } = await run(startTo("/landing"), {
			future: ON,
			headers: { authorization: "Bearer one", cookie: "session=one" },
		});

		expect(requests[1]?.headers.authorization).toBe("Bearer one");
		expect(requests[1]?.headers.cookie).toBe("session=one");
	});

	it("drops credentials, but not other headers, on a cross-origin hop", async () => {
		const { exit, requests } = await run(startTo("https://other.test/landing"), {
			future: ON,
			headers: {
				authorization: "Bearer one",
				cookie: "session=one",
				"proxy-authorization": "Basic one",
				baggage: "tenant=one",
				"x-note": "kept",
			},
		});

		expect(valueOf(exit)).toEqual({ ok: true });
		const hop = requests[1]?.headers;
		expect(hop?.authorization).toBeUndefined();
		expect(hop?.cookie).toBeUndefined();
		expect(hop?.["proxy-authorization"]).toBeUndefined();
		expect(hop?.baggage).toBeUndefined();
		expect(hop?.["x-note"]).toBe("kept");
	});
});

describe("future.checkedRedirects: hops to other schemes", () => {
	it.each([
		["file:///etc/passwd", "file:"],
		["data:text/plain,hello", "data:"],
		["ftp://files.test/x", "ftp:"],
	])("refuses a hop to %s before it is sent", async (location, protocol) => {
		const { exit, requests } = await run(startTo(location), { future: ON, retries: 2 });

		const error = failureOf(exit);
		expect(error).toMatchObject({ kind: "rejected", reason: "redirect-refused", attempt: 1 });
		expect(error.message).toBe(`Redirect to a '${protocol}' URL is not allowed`);
		expect(requests).toHaveLength(1);
	});
});

describe("future.checkedRedirects: a redirect left unfollowed at the limit", () => {
	it("is refused, without a location, when its target is another scheme", async () => {
		const { exit, requests } = await run(startTo("file:///etc/passwd?x=1"), {
			future: ON,
			maxRedirects: 0,
		});

		const error = failureOf(exit);
		expect(error).toMatchObject({
			kind: "rejected",
			reason: "redirect-refused",
			status: undefined,
		});
		expect(error.message).toBe("Redirect to a 'file:' URL is not allowed");
		expect(error.location).toBeUndefined();
		expect(requests).toHaveLength(1);
	});

	it("is refused, without a location, when its host is blocked", async () => {
		const { exit } = await run(startTo("https://evil.test/x"), {
			future: ON,
			maxRedirects: 0,
			blockedHosts: ["evil.test"],
		});

		const error = failureOf(exit);
		expect(error).toMatchObject({ reason: "redirect-refused", status: undefined });
		expect(error.message).toBe("Redirect to host 'evil.test' is blocked");
		expect(error.location).toBeUndefined();
	});

	it("is refused when the next hop would leave the allowed hosts", async () => {
		const reply: Reply = (request) =>
			pathOf(request) === "/start" ? redirect("/middle") : redirect("https://evil.test/x");

		const { exit, requests } = await run(reply, {
			future: ON,
			maxRedirects: 1,
			allowedHosts: ["api.test"],
		});

		const error = failureOf(exit);
		expect(error).toMatchObject({ reason: "redirect-refused", status: undefined });
		expect(error.message).toBe("Redirect to host 'evil.test' is not allowed");
		expect(error.location).toBeUndefined();
		expect(requests).toHaveLength(2);
	});

	it("keeps its location when it points back to a relative request's own origin", async () => {
		// A relative request on the base URL's origin is exempt from the host lists,
		// and so is a hop back to that origin.
		const { requests, layer } = scripted(startTo("/next"));

		const exit = await Effect.runPromise(
			Effect.exit(
				call("/start", {
					baseUrl: ORIGIN,
					allowedHosts: ["cdn.test"],
					maxRedirects: 0,
					future: ON,
				}).pipe(Effect.provide(layer)),
			),
		);

		expect(failureOf(exit)).toMatchObject({
			reason: "redirect-limit",
			location: `${ORIGIN}/next`,
		});
		expect(requests).toHaveLength(1);
	});

	it("is the limit, as before, without the flag", async () => {
		const { exit } = await run(startTo("https://evil.test/x"), {
			allowedHosts: ["api.test"],
			maxRedirects: 0,
		});

		const error = failureOf(exit);
		expect(error).toMatchObject({ reason: "redirect-limit", status: 302 });
		expect(error.location).toBeUndefined();
	});

	it("keeps its location when the next hop would be allowed", async () => {
		const { exit } = await run(looping(), {
			future: ON,
			maxRedirects: 1,
			allowedHosts: ["api.test"],
		});

		expect(failureOf(exit)).toMatchObject({
			reason: "redirect-limit",
			location: `${ORIGIN}/loop2`,
		});
	});
});

describe("future.checkedRedirects: an empty Location", () => {
	it.each([
		["under the flag", { future: ON }],
		["with host lists", { allowedHosts: ["api.test"] }],
	] as const)("fails as an invalid Location %s, not as the limit", async (_name, options) => {
		const { exit, requests } = await run(startTo(""), options);

		const error = failureOf(exit);
		expect(error).toMatchObject({ reason: "redirect-invalid-location", status: 302 });
		expect(error.location).toBeUndefined();
		expect(requests).toHaveLength(1);
	});
});

describe("future.checkedRedirects: FetchHttpClient.RequestInit", () => {
	/** A client that records the `RequestInit` and redacted header names each request is sent with. */
	const observing = (reply: Reply) => {
		const seen: Array<{
			redirect: RequestRedirect | undefined;
			redacted: ReadonlyArray<string | RegExp>;
			request: HttpClientRequest.HttpClientRequest;
		}> = [];
		const client = HttpClient.make((request) =>
			Effect.gen(function* () {
				const init = yield* Effect.serviceOption(FetchHttpClient.RequestInit);
				const redacted = yield* Headers.CurrentRedactedNames;
				seen.push({
					redirect: Option.isSome(init) ? init.value.redirect : undefined,
					redacted,
					request,
				});
				return HttpClientResponse.fromWeb(request, reply(request));
			}),
		);
		return { seen, client };
	};

	const runWith = async (
		reply: Reply,
		options: FetcherOptions<unknown>,
		init: RequestInit | undefined,
	) => {
		const { seen, client } = observing(reply);
		const effect = call(START, options).pipe(
			Effect.provide(Layer.succeed(HttpClient.HttpClient, client)),
		);
		const exit = await Effect.runPromise(
			Effect.exit(
				init === undefined
					? effect
					: Effect.provideService(effect, FetchHttpClient.RequestInit, init),
			),
		);
		return { exit, seen };
	};

	it("asks the transport not to follow, and follows itself", async () => {
		const { exit, seen } = await runWith(
			startTo("/landing"),
			{ future: ON },
			{ redirect: "follow" },
		);

		expect(valueOf(exit)).toEqual({ ok: true });
		expect(seen.map((entry) => entry.redirect)).toEqual(["manual", "manual"]);
	});

	it.each(["error", "manual"] as const)(
		"leaves redirect: %s to the transport, which does not follow",
		async (redirectMode) => {
			const { exit, seen } = await runWith(
				startTo("/landing"),
				{ future: ON },
				{ redirect: redirectMode },
			);

			// The mock answers as fetch with `redirect: "manual"` would: the 3xx itself.
			expect(failureOf(exit)).toMatchObject({ kind: "status", status: 302 });
			expect(seen.map((entry) => entry.redirect)).toEqual([redirectMode]);
		},
	);

	/** Options that make the fetcher follow redirects itself without the flag. */
	const followingWithoutTheFlag = [
		["host lists", { allowedHosts: ["api.test"] }],
		["origin-scoped headers", { originHeaders: { [ORIGIN]: { "x-origin": "1" } } }],
		["an idempotency key", { idempotencyKey: "key-1" }],
	] as const satisfies ReadonlyArray<readonly [string, FetcherOptions<unknown>]>;

	describe.each(followingWithoutTheFlag)("with %s", (_name, options) => {
		it.each(["error", "manual"] as const)(
			"replaces redirect: %s and follows without the flag",
			async (redirectMode) => {
				const { exit, seen } = await runWith(startTo("/landing"), options, {
					redirect: redirectMode,
				});

				expect(valueOf(exit)).toEqual({ ok: true });
				expect(seen.map((entry) => entry.redirect)).toEqual(["manual", "manual"]);
			},
		);

		it.each(["error", "manual"] as const)(
			"leaves redirect: %s to the transport under the flag, which does not follow",
			async (redirectMode) => {
				const { exit, seen } = await runWith(
					startTo("/landing"),
					{ ...options, future: ON },
					{ redirect: redirectMode },
				);

				expect(failureOf(exit)).toMatchObject({ kind: "status", status: 302 });
				expect(seen.map((entry) => entry.redirect)).toEqual([redirectMode]);
			},
		);

		it("still prepares the first request under the flag", async () => {
			const { seen } = await runWith(
				startTo("/landing"),
				{ ...options, future: ON },
				{ redirect: "manual" },
			);

			expect(seen).toHaveLength(1);
			const [first] = seen;
			if ("originHeaders" in options) {
				expect(first?.request.headers["x-origin"]).toBe("1");
			}
			if ("idempotencyKey" in options) {
				expect(first?.request.headers["idempotency-key"]).toBe("key-1");
			}
		});
	});

	it.each(["error", "manual"] as const)(
		"still checks the request a client rewrote against the host lists under redirect: %s",
		async (redirectMode) => {
			const { seen, client } = observing(startTo("/landing"));
			const rewriting = HttpClient.mapRequest(client, (request) =>
				HttpClientRequest.setUrl(request, "https://other.test/x"),
			);

			const exit = await Effect.runPromise(
				Effect.exit(
					call(START, { allowedHosts: ["api.test"], future: ON }).pipe(
						Effect.provide(Layer.succeed(HttpClient.HttpClient, rewriting)),
						Effect.provideService(FetchHttpClient.RequestInit, { redirect: redirectMode }),
					),
				),
			);

			expect(failureOf(exit)).toMatchObject({ kind: "rejected", reason: "host-not-allowed" });
			expect(seen).toHaveLength(0);
		},
	);

	it("still checks the first request against the host lists under the flag", async () => {
		const { exit, seen } = await runWith(
			startTo("/landing"),
			{ blockedHosts: ["api.test"], future: ON },
			{ redirect: "manual" },
		);

		expect(failureOf(exit)).toMatchObject({ kind: "rejected", reason: "host-blocked" });
		expect(seen).toHaveLength(0);
	});

	it("redacts the RequestInit headers it moves onto the request", async () => {
		const { exit, seen } = await runWith(
			startTo("/landing"),
			{ future: ON },
			{ headers: { "x-vendor-credential": "PRIVATE-HEADER-TEXT" } },
		);

		expect(valueOf(exit)).toEqual({ ok: true });
		for (const entry of seen) {
			expect(entry.request.headers["x-vendor-credential"]).toBe("PRIVATE-HEADER-TEXT");
			expect(entry.redacted).toContain("x-vendor-credential");
		}
	});
});

describe("future.checkedRedirects: a client that fails non-2xx responses", () => {
	it("fails on a redirect, which reaches it before the fetcher can follow", async () => {
		const { requests, client } = scripted(startTo("/landing"));
		const filtered = Layer.succeed(HttpClient.HttpClient, HttpClient.filterStatusOk(client));

		const exit = await Effect.runPromise(
			Effect.exit(call(START, { future: ON }).pipe(Effect.provide(filtered))),
		);

		expect(failureOf(exit)).toMatchObject({
			kind: "transport",
			reason: "client-error",
			status: undefined,
		});
		expect(requests).toHaveLength(1);
	});
});

//#endregion

//#region The redirect limit

describe("future.checkedRedirects: maxRedirects", () => {
	it("applies to a call with no host lists, ending a loop as a final failure", async () => {
		const retryOn = vi.fn(() => true);

		const { exit, requests } = await run(looping(), {
			future: ON,
			maxRedirects: 2,
			retries: 3,
			retryDelay: 1,
			retryOn,
		});

		const error = failureOf(exit);
		expect(error).toMatchObject({
			kind: "rejected",
			reason: "redirect-limit",
			status: 302,
			attempt: 1,
		});
		expect(error.message).toBe("Redirect limit reached (maxRedirects: 2)");
		// The first request and two hops; never retried, and retryOn is not asked.
		expect(requests).toHaveLength(3);
		expect(retryOn).not.toHaveBeenCalled();
	});

	it("follows at most 20 hops by default", async () => {
		const { exit, requests } = await run(looping(), { future: ON });

		expect(failureOf(exit).reason).toBe("redirect-limit");
		expect(requests).toHaveLength(21);
	});

	it("does not follow at all with maxRedirects: 0", async () => {
		const { exit, requests } = await run(startTo("/landing"), { future: ON, maxRedirects: 0 });

		expect(failureOf(exit)).toMatchObject({ reason: "redirect-limit", status: 302 });
		expect(requests).toHaveLength(1);
	});
});

describe("future.checkedRedirects: the location of a redirect not followed", () => {
	it("is the absolute URL the last redirect named", async () => {
		const { exit } = await run(looping(), { future: ON, maxRedirects: 2 });

		expect(failureOf(exit).location).toBe(`${ORIGIN}/loop3`);
	});

	it("is resolved against the request's URL", async () => {
		const { exit } = await run(startTo("next?page=2"), { future: ON, maxRedirects: 0 });

		expect(failureOf(exit).location).toBe(`${ORIGIN}/next?page=2`);
	});

	it("is redacted like the request URL: userinfo, sensitive and caller-named parameters", async () => {
		const { exit } = await run(startTo("https://user:pass@other.test/x?token=t1&page=2&id=7"), {
			future: ON,
			maxRedirects: 0,
			redactedQueryParams: ["page"],
		});

		const error = failureOf(exit);
		expect(error.location).toBe(
			"https://REDACTED:REDACTED@other.test/x?token=REDACTED&page=REDACTED&id=7",
		);
		expect(JSON.stringify(error.toSafeJSON())).not.toMatch(/pass|t1/);
	});

	it("is in toSafeJSON(), and kept by future.bodyFreeMessages", async () => {
		const { exit } = await run(startTo("/next"), {
			future: { ...ON, bodyFreeMessages: true },
			maxRedirects: 0,
		});

		const error = failureOf(exit);
		expect(error.toSafeJSON()).toMatchObject({ location: `${ORIGIN}/next` });
		// Under the flag `JSON.stringify(error)` gives `toSafeJSON()`.
		expect(JSON.stringify(error)).toBe(JSON.stringify(error.toSafeJSON()));
	});

	it("is kept on the body-free copy of a failure a custom client raises", async () => {
		// A nested call's failure, as a client that calls the fetcher raises it.
		const inner = new FetcherError(
			"Redirect limit reached (maxRedirects: 0)",
			START,
			302,
			undefined,
			1,
			{
				kind: "rejected",
				reason: "redirect-limit",
				location: `${ORIGIN}/next`,
			},
		);
		const client = HttpClient.make(() =>
			Effect.fail(inner as unknown as HttpClientError.HttpClientError),
		);

		const exit = await Effect.runPromise(
			Effect.exit(
				call(START, { future: { ...ON, bodyFreeMessages: true } }).pipe(
					Effect.provide(Layer.succeed(HttpClient.HttpClient, client)),
				),
			),
		);

		const error = failureOf(exit);
		expect(error).not.toBe(inner);
		expect(error).toMatchObject({ reason: "redirect-limit", location: `${ORIGIN}/next` });
	});

	it("is absent when the Location cannot be resolved", async () => {
		const { exit } = await run(startTo("http://[::1"), { future: ON });

		const error = failureOf(exit);
		expect(error.reason).toBe("redirect-invalid-location");
		expect(error.location).toBeUndefined();
		expect(error.toSafeJSON()).not.toHaveProperty("location");
	});

	it("is absent without the flag, where host lists make the fetcher follow", async () => {
		const { exit } = await run(startTo("/next"), { allowedHosts: ["api.test"], maxRedirects: 0 });

		const error = failureOf(exit);
		expect(error).toMatchObject({ reason: "redirect-limit", status: 302 });
		expect(error.message).toBe("Redirect limit reached (maxRedirects: 0)");
		expect(error.location).toBeUndefined();
		expect(error.toSafeJSON()).not.toHaveProperty("location");
	});

	it("is set with host lists under the flag", async () => {
		const { exit } = await run(startTo("/next"), {
			allowedHosts: ["api.test"],
			maxRedirects: 0,
			future: ON,
		});

		expect(failureOf(exit).location).toBe(`${ORIGIN}/next`);
	});
});

//#endregion

//#region In a page

describe("future.checkedRedirects: in a browser page", () => {
	it("keeps the browser's own following", async () => {
		const { exit, requests } = await inPage(() => run(startTo("/landing"), { future: ON }));

		// The mock stands in for the browser's fetch: the fetcher does not follow.
		expect(failureOf(exit)).toMatchObject({ kind: "status", status: 302 });
		expect(requests).toHaveLength(1);
	});

	it("leaves a client's own rewrite to another scheme alone, as without the flag", async () => {
		const { requests, client } = scripted(() => ok());
		const rewriting = Layer.succeed(
			HttpClient.HttpClient,
			HttpClient.mapRequest(client, (request) =>
				HttpClientRequest.setUrl(request, "capacitor://localhost/x"),
			),
		);

		const exit = await inPage(() =>
			Effect.runPromise(Effect.exit(call(START, { future: ON }).pipe(Effect.provide(rewriting)))),
		);

		expect(valueOf(exit)).toEqual({ ok: true });
		expect(requests.map((request) => request.url)).toEqual(["capacitor://localhost/x"]);
	});
});

//#endregion

//#region A real connection

describe("future.checkedRedirects: over a real socket with the fetch client", () => {
	let server: Server;
	let port = 0;
	let hits = 0;

	beforeAll(async () => {
		server = createServer((request, response) => {
			hits++;
			if (request.url?.startsWith("/loop")) {
				response.writeHead(302, { location: `/loop${hits}` }).end();
				return;
			}
			if (request.url === "/start") {
				response.writeHead(302, { location: "/landing" }).end();
				return;
			}
			response
				.writeHead(200, { "content-type": "application/json" })
				.end(JSON.stringify({ ok: true }));
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		port = (server.address() as AddressInfo).port;
	});

	afterAll(async () => {
		await new Promise<void>((resolve) => server.close(() => resolve()));
	});

	afterEach(() => {
		hits = 0;
	});

	const viaFetch = (path: string, options: FetcherOptions<unknown>) =>
		Effect.runPromise(
			Effect.exit(
				call(`http://127.0.0.1:${port}${path}`, options).pipe(
					Effect.provide(FetchHttpClient.layer),
				),
			),
		);

	it("follows a redirect", async () => {
		const exit = await viaFetch("/start", { future: ON });

		expect(valueOf(exit)).toEqual({ ok: true });
		expect(hits).toBe(2);
	});

	it("ends a loop at maxRedirects, without retrying it", async () => {
		const exit = await viaFetch("/loop", {
			future: ON,
			maxRedirects: 2,
			retries: 2,
			retryDelay: 1,
		});

		const error = failureOf(exit);
		expect(error).toMatchObject({ kind: "rejected", reason: "redirect-limit", status: 302 });
		expect(error.location).toBe(`http://127.0.0.1:${port}/loop3`);
		expect(hits).toBe(3);
	});

	it("leaves a redirect to fetch under redirect: error, which fails it as a retried transport failure", async () => {
		const exit = await Effect.runPromise(
			Effect.exit(
				call(`http://127.0.0.1:${port}/start`, {
					allowedHosts: ["127.0.0.1"],
					future: ON,
					retries: 1,
					retryDelay: 1,
				}).pipe(
					Effect.provide(FetchHttpClient.layer),
					Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
				),
			),
		);

		expect(failureOf(exit)).toMatchObject({ kind: "transport", attempt: 2 });
		// One request per attempt: neither fetch nor the fetcher followed the hop.
		expect(hits).toBe(2);
	});

	it("leaves the loop to fetch without the flag, which retries it", async () => {
		const exit = await viaFetch("/loop", { maxRedirects: 2, retries: 2, retryDelay: 1 });

		// fetch follows its own 20 hops per attempt and ignores maxRedirects.
		expect(failureOf(exit).kind).toBe("transport");
		expect(hits).toBeGreaterThan(20 * 3);
	});
});

//#endregion

//#region Option validation

describe("future.checkedRedirects: option validation", () => {
	const expected =
		'Invalid option "future": expected { strictRetry?: boolean; terminalOnError?: boolean; bodyFreeMessages?: boolean; strictBody?: boolean; boundedDefaults?: boolean; checkedRedirects?: boolean; strictUrls?: boolean }';

	it.each([
		["yes", "string"],
		[1, "number"],
		[null, "null"],
		[[], "array"],
		[{}, "object"],
	])("refuses checkedRedirects: %j as %s", async (value, kind) => {
		const { exit, requests } = await run(startTo("/landing"), {
			future: { checkedRedirects: value } as unknown as FetcherOptions<unknown>["future"],
		});

		const error = failureOf(exit);
		expect(error).toMatchObject({ kind: "rejected", reason: "invalid-option" });
		expect(error.message).toBe(`${expected}, got { checkedRedirects: ${kind} }`);
		expect(requests).toHaveLength(0);
	});

	it.each([false, undefined])("keeps today's handling with checkedRedirects: %s", async (value) => {
		const { exit, requests } = await run(startTo("/landing"), {
			future: { checkedRedirects: value },
		});

		expect(failureOf(exit)).toMatchObject({ kind: "status", status: 302 });
		expect(requests).toHaveLength(1);
	});
});

//#endregion
