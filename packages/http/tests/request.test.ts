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

// `request({ method, url, body, params, ...options })` is the options-object form
// of a call: the same run as the verbs, so the same result, and its body follows
// the same rules: only `undefined` means "no body", a `GET` or `HEAD` body is
// refused, and a `DELETE` or `OPTIONS` body is sent. `del()` and `options()`
// take a body as `options.body`.

import { Effect, Exit, Schema } from "effect";
import { FetchHttpClient, type HttpClient } from "effect/http";
import { describe, expect, it } from "vitest";
import {
	del,
	delResponse,
	FetcherError,
	type FetcherResponse,
	type FetcherValidationError,
	fetcher,
	get,
	getResponse,
	head,
	headResponse,
	type HttpMethod,
	makeFetcher,
	options,
	optionsResponse,
	post,
	request,
	requestResponse,
} from "../src/index.js";

//#region Helpers

const BASE = "https://api.test";
const URL_ = `${BASE}/resource`;
/** Text that stands in for private body content, so tests can show it is not quoted. */
const MARKER = "PRIVATE-BODY-TEXT";
const JSON_TYPE = "application/json";
const METHODS: ReadonlyArray<HttpMethod> = [
	"GET",
	"POST",
	"PUT",
	"PATCH",
	"DELETE",
	"OPTIONS",
	"HEAD",
];

interface Sent {
	readonly url: string;
	readonly method: string | undefined;
	readonly contentType: string | null;
	readonly headers: Headers;
	readonly text: string;
	readonly hasBody: boolean;
}

const jsonReply = (value: unknown, status = 200) =>
	new Response(JSON.stringify(value), { status, headers: { "content-type": JSON_TYPE } });

/**
 * A `fetch` that records what each request sends and answers with `respond`
 * (by default a JSON `{ "ok": true }`).
 */
const capture = (respond: (sent: Sent) => Response = () => jsonReply({ ok: true })) => {
	const sent: Sent[] = [];
	const fetchFn = async (input: unknown, init?: RequestInit): Promise<Response> => {
		const hasBody = init?.body !== undefined && init.body !== null;
		// Built the way fetch builds it: a GET or HEAD body would throw here.
		const built = new Request("https://capture.test/", {
			...(init?.method === undefined ? {} : { method: init.method }),
			...(init?.headers === undefined ? {} : { headers: init.headers }),
			...(hasBody ? { body: init?.body ?? null } : {}),
		});
		const entry: Sent = {
			url: input instanceof URL ? input.href : String(input),
			method: init?.method,
			contentType: built.headers.get("content-type"),
			headers: built.headers,
			text: await built.text(),
			hasBody,
		};
		sent.push(entry);
		return respond(entry);
	};
	return { sent, fetch: fetchFn as typeof globalThis.fetch };
};

/** Runs `effect` against a recording `fetch` and returns how it ended and what it sent. */
const run = async <A, E>(
	effect: Effect.Effect<A, E, HttpClient.HttpClient>,
	respond?: (sent: Sent) => Response,
) => {
	const { sent, fetch } = capture(respond);
	const exit = await Effect.runPromise(
		Effect.exit(
			effect.pipe(
				Effect.provideService(FetchHttpClient.Fetch, fetch),
				Effect.provide(FetchHttpClient.layer),
			),
		),
	);
	return { exit, sent };
};

const valueOf = <A, E>(exit: Exit.Exit<A, E>): A => {
	if (!Exit.isSuccess(exit)) throw new Error(`expected the call to succeed: ${exit.cause}`);
	return exit.value;
};

/** The typed `FetcherError` of `exit`; throws when it succeeded or died. */
const failureOf = (exit: Exit.Exit<unknown, unknown>): FetcherError => {
	if (!Exit.isFailure(exit)) throw new Error("expected the call to fail");
	const reason = exit.cause.reasons.find((candidate) => candidate._tag === "Fail");
	if (reason?._tag !== "Fail") throw new Error(`expected a typed failure, not ${exit.cause}`);
	if (!(reason.error instanceof FetcherError)) throw new Error("expected a FetcherError");
	return reason.error;
};

type AnyEffect = Effect.Effect<
	unknown,
	FetcherError | FetcherValidationError,
	HttpClient.HttpClient
>;

/** `request` as a JavaScript caller sees it: any argument at all. */
const looseRequest = request as unknown as (init?: unknown) => AnyEffect;
const looseRequestResponse = requestResponse as unknown as (init?: unknown) => AnyEffect;
/** `del` and `options` with any options. */
const looseDel = del as unknown as (url: string, options?: unknown) => AnyEffect;
const looseOptions = options as unknown as (url: string, options?: unknown) => AnyEffect;

/** An object whose every read of a key is counted. */
const counting = <O extends object>(init: O) => {
	const reads = new Map<PropertyKey, number>();
	const proxy = new Proxy(init, {
		get: (target, key, receiver) => {
			reads.set(key, (reads.get(key) ?? 0) + 1);
			return Reflect.get(target, key, receiver);
		},
	});
	return { proxy, reads };
};

/** An init whose `key` throws when it is read. */
const throwingOn = (key: string, init: Record<string, unknown> = { url: URL_ }) =>
	Object.defineProperty({ ...init }, key, {
		enumerable: true,
		get: () => {
			throw new Error(MARKER);
		},
	});

class Order {
	readonly id = 7;
	readonly note = MARKER;
}

//#endregion

describe("request(): the same run as the verbs", () => {
	it("sends a GET when no method is given, and resolves to the data", async () => {
		const { exit, sent } = await run(request({ url: URL_ }));
		expect(valueOf(exit)).toEqual({ ok: true });
		expect(sent).toHaveLength(1);
		expect(sent[0]?.method).toBe("GET");
		expect(sent[0]?.url).toBe(URL_);
		expect(sent[0]?.hasBody).toBe(false);
	});

	it.each(METHODS)("sends %s with the method named", async (method) => {
		const { exit, sent } = await run(looseRequest({ url: URL_, method }));
		expect(Exit.isSuccess(exit)).toBe(true);
		expect(sent.map((entry) => entry.method)).toEqual([method]);
	});

	it("resolves to the same data as the verb for each method", async () => {
		const verbs: ReadonlyArray<readonly [HttpMethod, AnyEffect]> = [
			["GET", get(URL_)],
			["POST", post(URL_)],
			["DELETE", del(URL_)],
			["OPTIONS", options(URL_)],
			// `head()` resolves to the response; `fetcher()` gives a HEAD call's data.
			["HEAD", fetcher(URL_, "HEAD")],
		];
		for (const [method, verb] of verbs) {
			const viaVerb = valueOf((await run(verb)).exit);
			const viaRequest = valueOf((await run(looseRequest({ url: URL_, method }))).exit);
			expect(viaRequest).toEqual(viaVerb);
		}
	});

	it("appends params to the URL as the verbs do", async () => {
		const { sent } = await run(
			request({ url: `${URL_}?a=1#frag`, params: { b: 2, list: [3, 4], skip: null } }),
		);
		expect(sent[0]?.url).toBe(`${URL_}?a=1&b=2&list=3&list=4`);
	});

	it("treats null params as none", async () => {
		const { exit, sent } = await run(looseRequest({ url: URL_, params: null }));
		expect(Exit.isSuccess(exit)).toBe(true);
		expect(sent[0]?.url).toBe(URL_);
	});

	it("uses the rest of the object as the options", async () => {
		const { exit, sent } = await run(
			request({
				url: "/items",
				baseUrl: BASE,
				headers: { "x-trace": "1" },
				responseType: "text",
			}),
			() => new Response("plain", { status: 200, headers: { "content-type": "text/plain" } }),
		);
		expect(valueOf(exit)).toBe("plain");
		expect(sent[0]?.url).toBe(`${BASE}/items`);
		expect(sent[0]?.headers.get("x-trace")).toBe("1");
	});

	it("decodes with a schema", async () => {
		const User = Schema.Struct({ id: Schema.Number });
		const { exit } = await run(request({ url: URL_, schema: User }), () => jsonReply({ id: 3 }));
		expect(valueOf(exit)).toEqual({ id: 3 });
		const bad = await run(request({ url: URL_, schema: User }), () => jsonReply({ id: "x" }));
		expect(Exit.isFailure(bad.exit)).toBe(true);
	});

	it("fails on a status error as the verbs do, and retries the same way", async () => {
		const { exit, sent } = await run(request({ url: URL_, retries: 1, retryDelay: 0 }), () =>
			jsonReply({ error: true }, 503),
		);
		const error = failureOf(exit);
		expect(error.status).toBe(503);
		expect(error.attempt).toBe(2);
		expect(sent).toHaveLength(2);
	});

	it("requestResponse() resolves to the call's FetcherResponse, as the verb's", async () => {
		const reply = () => jsonReply({ ok: true }, 201);
		const { exit } = await run(requestResponse({ url: URL_, params: { q: "x" } }), reply);
		const response = valueOf(exit) as FetcherResponse<unknown>;
		expect(response.data).toEqual({ ok: true });
		expect(response.status).toBe(201);
		expect(response.url).toBe(`${URL_}?q=x`);
		expect(response.attempts).toBe(1);
		const viaVerb = valueOf((await run(getResponse(URL_, {}, { q: "x" }), reply)).exit);
		// Only what differs between any two runs is set aside.
		const steady = (resolved: FetcherResponse<unknown>) => ({
			...resolved,
			durationMs: 0,
			headers: {},
			traceId: typeof resolved.traceId,
		});
		expect(steady(response)).toEqual(steady(viaVerb as FetcherResponse<unknown>));
	});

	it("a HEAD call resolves as head() and headResponse() do, on a client too", async () => {
		const steady = (resolved: FetcherResponse<unknown>) => ({
			...resolved,
			durationMs: 0,
			headers: {},
			traceId: typeof resolved.traceId,
		});
		// A HEAD response has no body.
		const empty = () => new Response(null, { status: 200 });
		const viaResponse = valueOf(
			(await run(requestResponse({ url: URL_, method: "HEAD" }), empty)).exit,
		);
		const viaVerb = valueOf((await run(headResponse(URL_), empty)).exit);
		expect(viaResponse.data).toBeUndefined();
		expect(steady(viaResponse)).toEqual(steady(viaVerb));
		expect(valueOf((await run(request({ url: URL_, method: "HEAD" }), empty)).exit)).toBeNull();
		expect(valueOf((await run(fetcher(URL_, "HEAD"), empty)).exit)).toBeNull();
		expect(steady(valueOf((await run(head(URL_), empty)).exit))).toEqual(steady(viaVerb));

		const api = makeFetcher({ baseUrl: BASE });
		const client = valueOf(
			(await run(api.requestResponse({ url: "/resource", method: "HEAD" }), empty)).exit,
		);
		expect(client.data).toBeUndefined();
		expect(
			valueOf((await run(api.request({ url: "/resource", method: "HEAD" }), empty)).exit),
		).toBeNull();

		// A method chosen at run time resolves the same way.
		const chosen: HttpMethod = "HEAD";
		const loose = valueOf((await run(requestResponse({ url: URL_, method: chosen }), empty)).exit);
		expect(loose.data).toBeUndefined();
	});

	it("is cold: building it reads nothing, and each run reads the object again", async () => {
		const { proxy, reads } = counting({ url: URL_ });
		const effect = request(proxy);
		expect(reads.size).toBe(0);
		await run(effect);
		await run(effect);
		expect(reads.get("url")).toBe(2);
	});
});

describe("request(): body rules", () => {
	it("sends a JSON body with POST, PUT and PATCH", async () => {
		for (const method of ["POST", "PUT", "PATCH"] as const) {
			const { sent } = await run(request({ url: URL_, method, body: { a: 1 } }));
			expect(sent[0]?.text).toBe('{"a":1}');
			expect(sent[0]?.contentType).toBe(JSON_TYPE);
		}
	});

	it("sends a DELETE or OPTIONS body", async () => {
		for (const method of ["DELETE", "OPTIONS"] as const) {
			const { exit, sent } = await run(request({ url: URL_, method, body: { id: 1 } }));
			expect(Exit.isSuccess(exit)).toBe(true);
			expect(sent[0]?.method).toBe(method);
			expect(sent[0]?.text).toBe('{"id":1}');
			expect(sent[0]?.contentType).toBe(JSON_TYPE);
		}
	});

	it("sends null as the JSON document null, as post() does", async () => {
		const viaRequest = await run(request({ url: URL_, method: "POST", body: null }));
		expect(viaRequest.sent[0]?.text).toBe("null");
		expect(viaRequest.sent[0]?.contentType).toBe(JSON_TYPE);
		const viaPost = await run(post(URL_, null));
		expect(viaPost.sent[0]?.text).toBe("null");
		expect(viaPost.sent[0]?.contentType).toBe(JSON_TYPE);
	});

	it("sends no body when body is undefined", async () => {
		const { sent } = await run(request({ url: URL_, method: "POST", body: undefined }));
		expect(sent[0]?.hasBody).toBe(false);
	});

	it.each(["GET", "HEAD"] as const)(
		"refuses a %s body before anything is sent, null included",
		async (method) => {
			for (const body of [{ a: MARKER }, null, "", 0]) {
				const { exit, sent } = await run(looseRequest({ url: URL_, method, body }));
				const error = failureOf(exit);
				expect(sent).toHaveLength(0);
				expect(error.kind).toBe("rejected");
				expect(error.reason).toBe("body-not-allowed");
				expect(error.attempt).toBe(1);
				expect(error.message).toBe(`A ${method} request cannot carry a body`);
				expect(JSON.stringify(error.toSafeJSON())).not.toContain(MARKER);
			}
		},
	);

	it("refuses a GET body when no method is given", async () => {
		const { exit, sent } = await run(looseRequest({ url: URL_, body: {} }));
		expect(failureOf(exit).reason).toBe("body-not-allowed");
		expect(sent).toHaveLength(0);
	});

	it("refuses a body JSON would not send as written", async () => {
		for (const body of [new Blob([MARKER]), new Order(), new Map(), new Uint8Array([1])]) {
			const { exit, sent } = await run(looseRequest({ url: URL_, method: "POST", body }));
			const error = failureOf(exit);
			expect(sent).toHaveLength(0);
			expect(error.reason).toBe("body-type-mismatch");
			expect(error.message).not.toContain(MARKER);
		}
	});

	it("sends raw and URL-encoded bodies with the bodyType that sends them", async () => {
		const raw = await run(
			request({ url: URL_, method: "PUT", bodyType: "raw", body: new Uint8Array([104, 105]) }),
		);
		expect(raw.sent[0]?.text).toBe("hi");
		expect(raw.sent[0]?.contentType).toBe("application/octet-stream");
		const form = await run(
			request({
				url: URL_,
				method: "DELETE",
				bodyType: "urlencoded",
				body: { a: "1", b: [2, 3] },
			}),
		);
		expect(form.sent[0]?.text).toBe("a=1&b=2&b=3");
		expect(form.sent[0]?.contentType).toBe("application/x-www-form-urlencoded");
	});

	it("sends a FormData body as multipart", async () => {
		const data = new FormData();
		data.set("field", "value");
		const { sent } = await run(request({ url: URL_, method: "POST", body: data }));
		expect(sent[0]?.contentType).toMatch(/^multipart\/form-data; boundary=/);
		expect(sent[0]?.text).toContain("value");
	});

	it("holds fetcher()'s positional body to the same rules", async () => {
		const looseFetcher = fetcher as unknown as (...args: unknown[]) => AnyEffect;
		const viaFetcher = await run(looseFetcher(URL_, "DELETE", {}, undefined, { a: 1 }));
		expect(viaFetcher.sent[0]?.text).toBe('{"a":1}');
		expect(viaFetcher.sent[0]?.contentType).toBe(JSON_TYPE);
		const refused = await run(looseFetcher(URL_, "GET", {}, undefined, { a: 1 }));
		expect(refused.sent).toHaveLength(0);
		expect(Exit.isFailure(refused.exit)).toBe(true);
	});
});

describe("del() and options() take a body as options.body", () => {
	const looseDelResponse = delResponse as unknown as (url: string, o: unknown) => AnyEffect;
	const looseOptionsResponse = optionsResponse as unknown as (url: string, o: unknown) => AnyEffect;
	const routes: ReadonlyArray<readonly [string, (body: unknown) => AnyEffect]> = [
		["del", (body) => looseDel(URL_, { body })],
		["options", (body) => looseOptions(URL_, { body })],
		["delResponse", (body) => looseDelResponse(URL_, { body })],
		["optionsResponse", (body) => looseOptionsResponse(URL_, { body })],
	];

	it.each(routes)("%s sends a JSON body", async (_name, call) => {
		const { exit, sent } = await run(call({ id: 1 }));
		expect(Exit.isSuccess(exit)).toBe(true);
		expect(sent[0]?.text).toBe('{"id":1}');
		expect(sent[0]?.contentType).toBe(JSON_TYPE);
	});

	it.each(routes)("%s sends null as JSON and no body for undefined", async (_name, call) => {
		expect((await run(call(null))).sent[0]?.text).toBe("null");
		expect((await run(call(undefined))).sent[0]?.hasBody).toBe(false);
	});

	it.each(routes)("%s refuses a body JSON would not send as written", async (_name, call) => {
		const { exit, sent } = await run(call(new Order()));
		expect(failureOf(exit).reason).toBe("body-type-mismatch");
		expect(sent).toHaveLength(0);
	});

	it("del() and options() without a body send none, as before", async () => {
		expect((await run(del(URL_))).sent[0]?.hasBody).toBe(false);
		expect((await run(options(URL_, { retries: 0 }))).sent[0]?.hasBody).toBe(false);
	});

	it("sends a raw body with bodyType: 'raw'", async () => {
		const { sent } = await run(del(URL_, { bodyType: "raw", body: "<gone/>" }));
		expect(sent[0]?.text).toBe("<gone/>");
		expect(sent[0]?.contentType).toMatch(/^text\/plain/);
	});

	it("reads options.body once per run", async () => {
		const { proxy, reads } = counting({ body: { id: 1 } });
		const effect = looseDel(URL_, proxy);
		await run(effect);
		expect(reads.get("body")).toBe(1);
		await run(effect);
		expect(reads.get("body")).toBe(2);
	});

	it("refuses an options.body that cannot be read, without quoting it", async () => {
		const { exit, sent } = await run(looseDel(`${URL_}?token=${MARKER}`, throwingOn("body", {})));
		const error = failureOf(exit);
		expect(sent).toHaveLength(0);
		expect(error.reason).toBe("invalid-option");
		expect(error.message).toBe('Invalid option "body": got a value that cannot be read');
		expect(error.url).toBe(`${URL_}?token=REDACTED`);
	});

	it("the other verbs do not read options.body", async () => {
		const looseGet = get as unknown as (url: string, o: unknown) => AnyEffect;
		expect((await run(looseGet(URL_, { body: { a: 1 } }))).sent[0]?.hasBody).toBe(false);
		const loosePost = post as unknown as (url: string, b: unknown, o: unknown) => AnyEffect;
		const posted = await run(loosePost(URL_, { from: "argument" }, { body: { from: "options" } }));
		expect(posted.sent[0]?.text).toBe('{"from":"argument"}');
		const { proxy, reads } = counting({ body: { a: 1 } });
		await run(looseGet(URL_, proxy));
		expect(reads.has("body")).toBe(false);
	});
});

describe("request(): the call's own fields are checked first", () => {
	it.each([
		[undefined, "undefined"],
		[null, "null"],
		["https://api.test", "string"],
		[[{ url: URL_ }], "array"],
		[() => URL_, "function"],
		[7, "number"],
	])("refuses %j as the request", async (init, kind) => {
		const { exit, sent } = await run(looseRequest(init));
		const error = failureOf(exit);
		expect(sent).toHaveLength(0);
		expect(error.kind).toBe("rejected");
		expect(error.reason).toBe("invalid-option");
		expect(error.attempt).toBe(1);
		expect(error.url).toBe("");
		expect(error.message).toBe(`Invalid request: expected an options object, got ${kind}`);
	});

	it("refuses an object it cannot read, such as a revoked Proxy, with a client's onError", async () => {
		const { proxy, revoke } = Proxy.revocable({ url: URL_ }, {});
		revoke();
		const { exit, sent } = await run(looseRequest(proxy));
		const error = failureOf(exit);
		expect(sent).toHaveLength(0);
		expect(error.reason).toBe("invalid-option");
		expect(error.url).toBe("");
		expect(error.message).toBe(
			"Invalid request: expected an options object, got an object that cannot be read",
		);

		const seen: unknown[] = [];
		const api = makeFetcher({ onError: (failure) => seen.push(failure) });
		const viaClient = await run((api.requestResponse as unknown as typeof looseRequest)(proxy));
		expect(seen).toEqual([failureOf(viaClient.exit)]);
	});

	it.each([
		[{}, "undefined"],
		[{ url: 5 }, "number"],
		[{ url: null }, "null"],
		[{ url: new URL(URL_) }, "object"],
	])("refuses %j without a URL string", async (init, kind) => {
		const { exit, sent } = await run(looseRequest(init));
		const error = failureOf(exit);
		expect(sent).toHaveLength(0);
		expect(error.reason).toBe("invalid-url");
		expect(error.url).toBe("");
		expect(error.message).toBe(`Invalid request option "url": expected a string, got ${kind}`);
	});

	it.each([
		["get", '"get"'],
		["TRACE", '"TRACE"'],
		["", '""'],
		[5, "number"],
		[null, "null"],
	])("refuses method %j", async (method, shown) => {
		const { exit, sent } = await run(looseRequest({ url: URL_, method }));
		const error = failureOf(exit);
		expect(sent).toHaveLength(0);
		expect(error.reason).toBe("invalid-option");
		expect(error.url).toBe(URL_);
		expect(error.message).toBe(
			`Invalid request option "method": expected "GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS" or "HEAD", got ${shown}`,
		);
	});

	it("quotes a method only when it is a short word, so a URL put there is never shown", async () => {
		for (const method of [`${URL_}?token=${MARKER}`, "X".repeat(17), "GE T", "PÖST"]) {
			const { exit } = await run(looseRequest({ url: URL_, method }));
			const { message } = failureOf(exit);
			expect(message.endsWith(", got string")).toBe(true);
			expect(message).not.toContain(MARKER);
		}
		const sixteen = "X".repeat(16);
		const { exit } = await run(looseRequest({ url: URL_, method: sixteen }));
		expect(failureOf(exit).message.endsWith(`, got "${sixteen}"`)).toBe(true);
	});

	it.each([
		["a=1", "string"],
		[[["a", "1"]], "array"],
		[5, "number"],
	])("refuses params %j", async (params, kind) => {
		const { exit, sent } = await run(looseRequest({ url: URL_, params }));
		const error = failureOf(exit);
		expect(sent).toHaveLength(0);
		expect(error.reason).toBe("invalid-option");
		expect(error.message).toBe(
			`Invalid request option "params": expected an object of query parameters, got ${kind}`,
		);
	});

	it.each(["url", "method", "params", "body"])(
		"refuses a %s that cannot be read, without quoting it",
		async (key) => {
			const { exit, sent } = await run(looseRequest(throwingOn(key)));
			const error = failureOf(exit);
			expect(sent).toHaveLength(0);
			expect(error.reason).toBe(key === "url" ? "invalid-url" : "invalid-option");
			expect(error.message).toBe(
				`Invalid request option "${key}": got a value that cannot be read`,
			);
		},
	);

	it("redacts the URL a rejection reports", async () => {
		const secretUrl = `${URL_}?token=${MARKER}`;
		const { exit } = await run(looseRequest({ url: secretUrl, method: "get" }));
		const error = failureOf(exit);
		expect(error.url).toBe(`${URL_}?token=REDACTED`);
		expect(error.message).not.toContain(MARKER);
	});

	it("checks the call's fields before the options", async () => {
		const { exit } = await run(looseRequest({ url: 5, retries: -1, future: "on" }));
		expect(failureOf(exit).reason).toBe("invalid-url");
		const next = await run(looseRequest({ url: URL_, retries: -1 }));
		expect(failureOf(next.exit).message).toContain('"retries"');
	});

	it("passes the rejection to onError once", async () => {
		const seen: unknown[] = [];
		const { exit } = await run(
			looseRequest({ url: 5, onError: (error: unknown) => seen.push(error) }),
		);
		expect(seen).toEqual([failureOf(exit)]);
	});

	it("waits for onError as a hook", async () => {
		const order: string[] = [];
		const { exit } = await run(
			looseRequest({
				url: 5,
				onError: () =>
					Effect.sync(() => {
						order.push("onError");
					}),
			}),
		);
		order.push("failed");
		expect(failureOf(exit).reason).toBe("invalid-url");
		expect(order).toEqual(["onError", "failed"]);
	});

	it("reads each field once per run", async () => {
		const { proxy, reads } = counting({
			url: URL_,
			method: "POST" as const,
			params: { a: 1 },
			body: { b: 2 },
		});
		const { exit } = await run(request(proxy));
		expect(Exit.isSuccess(exit)).toBe(true);
		for (const key of ["url", "method", "params", "body"]) expect(reads.get(key)).toBe(1);
	});

	it("uses the values it read before a baseUrl function can change them", async () => {
		const init: Record<string, unknown> = {
			url: "/before",
			method: "POST",
			body: { v: "before" },
			params: { p: "before" },
		};
		init.baseUrl = () => {
			init.url = "/after";
			init.body = { v: "after" };
			init.params = { p: "after" };
			init.method = "PUT";
			return BASE;
		};
		const { sent } = await run(looseRequest(init));
		expect(sent[0]?.url).toBe(`${BASE}/before?p=before`);
		expect(sent[0]?.method).toBe("POST");
		expect(sent[0]?.text).toBe('{"v":"before"}');
	});

	it("requestResponse() refuses the same requests", async () => {
		const { exit } = await run(looseRequestResponse({ url: URL_, method: "get" }));
		expect(failureOf(exit).reason).toBe("invalid-option");
	});
});

describe("request() on a makeFetcher client", () => {
	it("merges the defaults into the call", async () => {
		const api = makeFetcher({ baseUrl: BASE, headers: { "x-client": "1" } });
		const { exit, sent } = await run(
			api.request({ url: "/items", method: "PATCH", body: { a: 1 }, headers: { "x-call": "2" } }),
		);
		expect(Exit.isSuccess(exit)).toBe(true);
		expect(sent[0]?.url).toBe(`${BASE}/items`);
		expect(sent[0]?.headers.get("x-client")).toBe("1");
		expect(sent[0]?.headers.get("x-call")).toBe("2");
		expect(sent[0]?.text).toBe('{"a":1}');
	});

	it("applies the defaults' host lists, to requestResponse() too", async () => {
		const api = makeFetcher({ allowedHosts: ["api.test"] });
		for (const call of [api.request, api.requestResponse]) {
			const { exit, sent } = await run(call({ url: "https://elsewhere.test/x" }));
			expect(failureOf(exit).reason).toBe("host-not-allowed");
			expect(sent).toHaveLength(0);
		}
	});

	it("passes a refused request to the defaults' onError", async () => {
		const seen: unknown[] = [];
		const api = makeFetcher({ onError: (error) => seen.push(error) });
		const loose = api.request as unknown as (init?: unknown) => AnyEffect;
		for (const init of [null, { url: 5 }]) {
			const { exit } = await run(loose(init));
			expect(failureOf(exit).kind).toBe("rejected");
		}
		expect(seen).toHaveLength(2);
	});

	it("requestResponse(), del() and options() on a client send their bodies", async () => {
		const api = makeFetcher({ baseUrl: BASE });
		const response = await run(api.requestResponse({ url: "/r", method: "DELETE", body: [1] }));
		expect((valueOf(response.exit) as FetcherResponse<unknown>).status).toBe(200);
		expect(response.sent[0]?.url).toBe(`${BASE}/r`);
		expect(response.sent[0]?.text).toBe("[1]");
		expect((await run(api.del("/d", { body: { a: 1 } }))).sent[0]?.text).toBe('{"a":1}');
		expect((await run(api.options("/o", { body: "x" }))).sent[0]?.text).toBe('"x"');
		expect((await run(api.delResponse("/d", { body: 1 }))).sent[0]?.text).toBe("1");
		expect((await run(api.optionsResponse("/o", { body: true }))).sent[0]?.text).toBe("true");
	});

	it.each(["body", "url", "method", "params"])(
		"refuses %s as a default: it belongs to one call",
		(key) => {
			const defaults = { [key]: key === "params" ? {} : "x" } as unknown as Parameters<
				typeof makeFetcher
			>[0];
			expect(() => makeFetcher(defaults)).toThrow(
				new TypeError(
					`makeFetcher: "${key}" is part of one call's request, so it is set on the call, not as a default`,
				),
			);
		},
	);
});
