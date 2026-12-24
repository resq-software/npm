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

// The `*Response` verbs resolve to a `FetcherResponse`: the decoded body with the
// final status and headers, the redacted request and final URLs, whether a redirect
// was followed, the call's duration, the attempts it made and its trace ID. Every
// verb runs through the same internal path, and the plain verbs map it to its data.

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Effect, Exit, Layer, Schema } from "effect";
import {
	FetchHttpClient,
	HttpClient,
	HttpClientError,
	HttpClientRequest,
	HttpClientResponse,
} from "effect/http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	delResponse,
	type FetcherOptions,
	FetcherRejectedError,
	type FetcherResponse,
	fetcher,
	get,
	getResponse,
	head,
	headResponse,
	makeFetcher,
	optionsResponse,
	patchResponse,
	post,
	postResponse,
	putResponse,
} from "../src/index.js";

//#region Helpers

const ORIGIN = "https://api.test";
const TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736";

type Reply = (request: HttpClientRequest.HttpClientRequest, index: number) => Response;

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
	new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json", ...headers },
	});

/** A client that records each request and answers it with `reply`. */
const scripted = (reply: Reply) => {
	const requests: HttpClientRequest.HttpClientRequest[] = [];
	const client = HttpClient.make((request) => {
		requests.push(request);
		return Effect.succeed(HttpClientResponse.fromWeb(request, reply(request, requests.length - 1)));
	});
	return { requests, client, layer: Layer.succeed(HttpClient.HttpClient, client) };
};

const succeed = async <A, E>(
	effect: Effect.Effect<A, E, HttpClient.HttpClient>,
	layer: Layer.Layer<HttpClient.HttpClient>,
): Promise<A> => {
	const exit = await Effect.runPromise(Effect.exit(effect.pipe(Effect.provide(layer))));
	if (!Exit.isSuccess(exit)) throw new Error(`expected the call to succeed: ${exit.cause}`);
	return exit.value;
};

const pathOf = (request: HttpClientRequest.HttpClientRequest) => new URL(request.url).pathname;

//#endregion

//#region The verbs

describe("the *Response verbs", () => {
	it("getResponse resolves to the data with the response's metadata", async () => {
		const { layer } = scripted(() => json({ ok: true }, 200, { etag: '"v1"' }));

		const response = await succeed(getResponse(`${ORIGIN}/items`), layer);

		expect(response).toMatchObject({
			data: { ok: true },
			status: 200,
			url: `${ORIGIN}/items`,
			finalUrl: `${ORIGIN}/items`,
			redirected: false,
			attempts: 1,
		});
		expect(response.headers.etag).toBe('"v1"');
		expect(response.headers["content-type"]).toBe("application/json");
		expect(response.durationMs).toBeGreaterThanOrEqual(0);
		expect(Number.isFinite(response.durationMs)).toBe(true);
	});

	it.each([
		["postResponse", "POST", () => postResponse(`${ORIGIN}/items`, { a: 1 })],
		["putResponse", "PUT", () => putResponse(`${ORIGIN}/items`, { a: 1 })],
		["patchResponse", "PATCH", () => patchResponse(`${ORIGIN}/items`, { a: 1 })],
		["delResponse", "DELETE", () => delResponse(`${ORIGIN}/items`)],
		["optionsResponse", "OPTIONS", () => optionsResponse(`${ORIGIN}/items`)],
	] as const)("%s sends a %s and resolves to the response", async (_name, method, call) => {
		const { requests, layer } = scripted(() => json({ ok: true }, 201));

		const response = await succeed(call(), layer);

		expect(requests.map((request) => request.method)).toEqual([method]);
		expect(response).toMatchObject({ data: { ok: true }, status: 201, attempts: 1 });
	});

	it("postResponse sends the body as post does", async () => {
		const { requests, layer } = scripted(() => json({ ok: true }));

		await succeed(postResponse(`${ORIGIN}/items`, { name: "a" }), layer);

		expect(requests).toHaveLength(1);
		const [request] = requests;
		expect(request?.body._tag).toBe("Uint8Array");
		const bytes = request?.body._tag === "Uint8Array" ? request.body.body : new Uint8Array();
		expect(JSON.parse(new TextDecoder().decode(bytes))).toEqual({ name: "a" });
	});

	it("headResponse resolves to the headers with no data", async () => {
		const { requests, layer } = scripted(
			() => new Response(null, { status: 200, headers: { etag: '"v2"', "content-length": "42" } }),
		);

		const response: FetcherResponse<void> = await succeed(headResponse(`${ORIGIN}/file`), layer);

		expect(requests.map((request) => request.method)).toEqual(["HEAD"]);
		expect(response.data).toBeUndefined();
		expect(response.status).toBe(200);
		expect(response.headers.etag).toBe('"v2"');
		expect(response.headers["content-length"]).toBe("42");
	});

	it("validates the data with the schema", async () => {
		const { layer } = scripted(() => json({ id: 1, name: "a" }));
		const Item = Schema.Struct({ id: Schema.Number, name: Schema.String });

		const response = await succeed(getResponse(`${ORIGIN}/items/1`, { schema: Item }), layer);

		expect(response.data).toEqual({ id: 1, name: "a" });
	});

	it("still fails a status error as the plain verb does", async () => {
		const { layer } = scripted(() => json({ error: "missing" }, 404));

		const exit = await Effect.runPromise(
			Effect.exit(getResponse(`${ORIGIN}/items/9`).pipe(Effect.provide(layer))),
		);

		expect(Exit.isFailure(exit)).toBe(true);
	});
});

describe("the plain verbs", () => {
	it("keep resolving to the data alone", async () => {
		const { layer } = scripted(() => json({ ok: true }));

		await expect(succeed(get(`${ORIGIN}/items`), layer)).resolves.toEqual({ ok: true });
		await expect(succeed(post(`${ORIGIN}/items`, { a: 1 }), layer)).resolves.toEqual({
			ok: true,
		});
	});

	it("head resolves to the response with no data, as headResponse does", async () => {
		const reply = () =>
			new Response(null, { status: 200, headers: { "content-length": "42", etag: '"v1"' } });

		const viaHead = await succeed(head(`${ORIGIN}/file`), scripted(reply).layer);
		const viaHeadResponse = await succeed(headResponse(`${ORIGIN}/file`), scripted(reply).layer);

		expect(viaHead.data).toBeUndefined();
		expect(viaHead.status).toBe(200);
		expect(viaHead.headers["content-length"]).toBe("42");
		expect(viaHead.headers.etag).toBe('"v1"');
		expect({ ...viaHead, durationMs: 0, traceId: "" }).toEqual({
			...viaHeadResponse,
			durationMs: 0,
			traceId: "",
		});
	});

	it("fetcher(url, 'HEAD') keeps resolving to null", async () => {
		const { layer } = scripted(() => new Response(null, { status: 200 }));

		await expect(succeed(fetcher(`${ORIGIN}/file`, "HEAD"), layer)).resolves.toBeNull();
	});
});

describe("head() and a schema", () => {
	/** The typed failure a call ended with; throws when it succeeded or died. */
	const failed = async <A, E>(
		effect: Effect.Effect<A, E, HttpClient.HttpClient>,
		layer: Layer.Layer<HttpClient.HttpClient>,
	): Promise<E> => {
		const exit = await Effect.runPromise(Effect.exit(effect.pipe(Effect.provide(layer))));
		if (Exit.isSuccess(exit)) throw new Error("expected the call to fail");
		const reason = exit.cause.reasons.find((candidate) => candidate._tag === "Fail");
		if (reason === undefined) throw new Error(`expected a typed failure: ${exit.cause}`);
		return reason.error;
	};
	type HeadOptions = Omit<FetcherOptions<unknown>, "schema">;
	/** Options with a schema, as a caller without types (or a cast) can pass them. */
	const withSchema = (extra: HeadOptions = {}): HeadOptions =>
		({ ...extra, schema: Schema.Struct({ id: Schema.Number }) }) as HeadOptions;
	const empty = () => new Response(null, { status: 200 });
	const api = makeFetcher({ baseUrl: ORIGIN });
	const TARGET = `${ORIGIN}/file?token=hunter2`;

	it.each([
		["head()", (options: HeadOptions) => head(TARGET, options)],
		["headResponse()", (options: HeadOptions) => headResponse(TARGET, options)],
		["a client's head()", (options: HeadOptions) => api.head("/file?token=hunter2", options)],
		[
			"a client's headResponse()",
			(options: HeadOptions) => api.headResponse("/file?token=hunter2", options),
		],
	] as const)("%s refuses it before anything is sent, once to onError", async (_label, call) => {
		const { layer, requests } = scripted(empty);
		const seen: unknown[] = [];

		const error = await failed(call(withSchema({ onError: (e) => seen.push(e) })), layer);

		expect(error).toBeInstanceOf(FetcherRejectedError);
		expect(error).toMatchObject({ kind: "rejected", reason: "invalid-option", attempt: 1 });
		expect(error.message).toContain('"schema"');
		expect(error.url).toContain("/file");
		expect(error.url).not.toContain("hunter2");
		expect(requests).toHaveLength(0);
		expect(seen).toEqual([error]);
	});

	it("lets a schema getter's throw propagate, as every verb does with an option's getter", async () => {
		const thrown = new Error("schema getter");
		const unreadable = (): HeadOptions =>
			Object.defineProperty({}, "schema", {
				enumerable: true,
				get() {
					throw thrown;
				},
			}) as HeadOptions;
		/** What a run died with: the defects in its cause. */
		const defects = async (effect: Effect.Effect<unknown, unknown, HttpClient.HttpClient>) => {
			const { layer, requests } = scripted(empty);
			const exit = await Effect.runPromise(Effect.exit(effect.pipe(Effect.provide(layer))));
			if (Exit.isSuccess(exit)) throw new Error("expected the call to die");
			return {
				died: exit.cause.reasons.flatMap((reason) =>
					reason._tag === "Die" ? [reason.defect] : [],
				),
				sent: requests.length,
			};
		};

		const viaHead = await defects(head(TARGET, unreadable()));
		const viaGet = await defects(get(TARGET, unreadable() as FetcherOptions<unknown>));

		expect(viaHead).toEqual({ died: [thrown], sent: 0 });
		expect(viaGet).toEqual(viaHead);
	});

	it("sends a HEAD whose schema is undefined", async () => {
		const { layer, requests } = scripted(empty);

		const response = await succeed(head(TARGET, { schema: undefined } as HeadOptions), layer);

		expect(response.data).toBeUndefined();
		expect(requests.map((request) => request.method)).toEqual(["HEAD"]);
	});
});

//#endregion

//#region The metadata

describe("FetcherResponse: url and finalUrl", () => {
	it("redacts both like error.url", async () => {
		const { layer } = scripted(() => json({ ok: true }));

		const response = await succeed(
			getResponse(`${ORIGIN}/items?token=PRIVATE-TOKEN-TEXT&page=2`),
			layer,
		);

		expect(response.url).not.toContain("PRIVATE-TOKEN-TEXT");
		expect(response.finalUrl).not.toContain("PRIVATE-TOKEN-TEXT");
		expect(response.url).toContain("page=2");
		expect(response.finalUrl).toContain("page=2");
	});

	it("redacts the caller's redactedQueryParams", async () => {
		const { layer } = scripted(() => json({ ok: true }));

		const response = await succeed(
			getResponse(`${ORIGIN}/items?tenant=PRIVATE-TENANT`, { redactedQueryParams: ["tenant"] }),
			layer,
		);

		expect(response.url).not.toContain("PRIVATE-TENANT");
		expect(response.finalUrl).not.toContain("PRIVATE-TENANT");
	});

	it("includes the query parameters the call adds", async () => {
		const { layer } = scripted(() => json({ ok: true }));

		const response = await succeed(getResponse(`${ORIGIN}/items`, {}, { page: 3 }), layer);

		expect(response.url).toBe(`${ORIGIN}/items?page=3`);
		expect(response.finalUrl).toBe(`${ORIGIN}/items?page=3`);
	});

	it("reports the URL a client rewrote the request to, which is not a redirect", async () => {
		const { requests, client } = scripted(() => json({ ok: true }));
		const rewriting = HttpClient.mapRequest(client, (request) =>
			HttpClientRequest.setUrl(request, `${ORIGIN}/v2/items`),
		);

		const response = await succeed(
			getResponse(`${ORIGIN}/items`),
			Layer.succeed(HttpClient.HttpClient, rewriting),
		);

		expect(requests.map(pathOf)).toEqual(["/v2/items"]);
		expect(response).toMatchObject({
			url: `${ORIGIN}/items`,
			finalUrl: `${ORIGIN}/v2/items`,
			redirected: false,
		});
	});

	it("keeps the fragment on url only, as it is never sent", async () => {
		const { layer } = scripted(() => json({ ok: true }));

		const response = await succeed(getResponse(`${ORIGIN}/items#part`), layer);

		expect(response.url).toBe(`${ORIGIN}/items#part`);
		expect(response.finalUrl).toBe(`${ORIGIN}/items`);
		expect(response.redirected).toBe(false);
	});
});

describe("FetcherResponse: redirects the fetcher follows", () => {
	const following: FetcherOptions<unknown> = { allowedHosts: ["api.test"] };

	it("reports the last hop's URL and redirected", async () => {
		const { layer } = scripted((request) =>
			pathOf(request) === "/start"
				? new Response(null, { status: 302, headers: { location: "/landing?token=HOP-TOKEN" } })
				: json({ ok: true }, 200, { etag: '"landing"' }),
		);

		const response = await succeed(getResponse(`${ORIGIN}/start`, following), layer);

		expect(response.redirected).toBe(true);
		expect(response.finalUrl.startsWith(`${ORIGIN}/landing?`)).toBe(true);
		expect(response.finalUrl).not.toContain("HOP-TOKEN");
		expect(response.url).toBe(`${ORIGIN}/start`);
		expect(response.status).toBe(200);
		expect(response.headers.etag).toBe('"landing"');
		expect(response.attempts).toBe(1);
	});

	it("reports redirected for a redirect back to the same URL", async () => {
		const { requests, layer } = scripted((_request, index) =>
			index === 0
				? new Response(null, { status: 302, headers: { location: "/same" } })
				: json({ ok: true }),
		);

		const response = await succeed(getResponse(`${ORIGIN}/same`, following), layer);

		expect(requests).toHaveLength(2);
		expect(response.redirected).toBe(true);
		expect(response.finalUrl).toBe(`${ORIGIN}/same`);
	});

	it("reports redirected when the fetcher follows a redirect itself", async () => {
		const { layer } = scripted((request) =>
			pathOf(request) === "/start"
				? new Response(null, { status: 301, headers: { location: "/moved" } })
				: json({ ok: true }),
		);

		const response = await succeed(getResponse(`${ORIGIN}/start`), layer);

		expect(response).toMatchObject({ redirected: true, finalUrl: `${ORIGIN}/moved` });
	});
});

describe("FetcherResponse: a client that follows on its own", () => {
	it("reports the last hop's URL and redirected", async () => {
		const { client } = scripted((request) =>
			pathOf(request) === "/start"
				? new Response(null, { status: 302, headers: { location: "/landing" } })
				: json({ ok: true }),
		);
		const following = Layer.succeed(HttpClient.HttpClient, HttpClient.followRedirects(client));

		const response = await succeed(getResponse(`${ORIGIN}/start`), following);

		expect(response).toMatchObject({ redirected: true, finalUrl: `${ORIGIN}/landing` });
	});

	it.each([
		["sends as it is", {}],
		["follows itself", { allowedHosts: ["api.test"] }],
	] as const)(
		"reports no redirect for a client that retries on its own, where the fetcher %s",
		async (_name, options) => {
			let sends = 0;
			const flaky = HttpClient.make((request) => {
				sends++;
				return sends === 1
					? Effect.fail(
							new HttpClientError.HttpClientError({
								reason: new HttpClientError.TransportError({ request }),
							}),
						)
					: Effect.succeed(HttpClientResponse.fromWeb(request, json({ ok: true })));
			});
			const retrying = Layer.succeed(HttpClient.HttpClient, HttpClient.retry(flaky, { times: 1 }));

			const response = await succeed(getResponse(`${ORIGIN}/items`, options), retrying);

			expect(sends).toBe(2);
			expect(response).toMatchObject({
				redirected: false,
				attempts: 1,
				finalUrl: `${ORIGIN}/items`,
			});
		},
	);

	it("reports the redirect where the fetcher would follow too", async () => {
		const { client } = scripted((request) =>
			pathOf(request) === "/start"
				? new Response(null, { status: 302, headers: { location: "/landing" } })
				: json({ ok: true }),
		);
		const following = Layer.succeed(HttpClient.HttpClient, HttpClient.followRedirects(client));

		const response = await succeed(
			getResponse(`${ORIGIN}/start`, { allowedHosts: ["api.test"] }),
			following,
		);

		expect(response).toMatchObject({ redirected: true, finalUrl: `${ORIGIN}/landing` });
	});
});

describe("FetcherResponse: over a real socket with the fetch client", () => {
	let server: Server;
	let port = 0;

	beforeAll(async () => {
		server = createServer((request, response) => {
			if (request.url === "/start") {
				response.writeHead(302, { location: "/landing?token=WIRE-TOKEN" }).end();
				return;
			}
			response
				.writeHead(200, { "content-type": "application/json", "x-served": "landing" })
				.end(JSON.stringify({ ok: true }));
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		port = (server.address() as AddressInfo).port;
	});

	afterAll(async () => {
		await new Promise<void>((resolve) => server.close(() => resolve()));
	});

	it("reports the redirect fetch followed", async () => {
		const response = await succeed(
			getResponse(`http://127.0.0.1:${port}/start`),
			FetchHttpClient.layer,
		);

		expect(response.redirected).toBe(true);
		expect(response.finalUrl.startsWith(`http://127.0.0.1:${port}/landing?`)).toBe(true);
		expect(response.finalUrl).not.toContain("WIRE-TOKEN");
		expect(response.headers["x-served"]).toBe("landing");
	});

	it("reports the redirects the fetcher followed over the wire", async () => {
		const response = await succeed(
			getResponse(`http://127.0.0.1:${port}/start`, { allowedHosts: ["127.0.0.1"] }),
			FetchHttpClient.layer,
		);

		expect(response.redirected).toBe(true);
		expect(response.finalUrl.startsWith(`http://127.0.0.1:${port}/landing?`)).toBe(true);
		expect(response.finalUrl).not.toContain("WIRE-TOKEN");
		expect(response.headers["x-served"]).toBe("landing");
	});

	it("reports no redirect when there was none", async () => {
		const response = await succeed(
			getResponse(`http://127.0.0.1:${port}/landing`),
			FetchHttpClient.layer,
		);

		expect(response).toMatchObject({
			redirected: false,
			finalUrl: `http://127.0.0.1:${port}/landing`,
		});
	});
});

describe("FetcherResponse: attempts, duration and trace ID", () => {
	it("counts the attempts the call made", async () => {
		const { requests, layer } = scripted((_request, index) =>
			index < 2 ? json({ error: "busy" }, 503) : json({ ok: true }),
		);

		const response = await succeed(
			getResponse(`${ORIGIN}/items`, { retries: 3, retryDelay: 1, retryJitter: "none" }),
			layer,
		);

		expect(requests).toHaveLength(3);
		expect(response.attempts).toBe(3);
	});

	it("includes the backoff in durationMs", async () => {
		const { layer } = scripted((_request, index) =>
			index === 0 ? json({ error: "busy" }, 503) : json({ ok: true }),
		);

		const response = await succeed(
			getResponse(`${ORIGIN}/items`, { retries: 1, retryDelay: 40, retryJitter: "none" }),
			layer,
		);

		expect(response.attempts).toBe(2);
		expect(response.durationMs).toBeGreaterThanOrEqual(40);
	});

	it("carries the trace ID the response's traceparent names", async () => {
		const { layer } = scripted(() =>
			json({ ok: true }, 200, { traceparent: `00-${TRACE_ID}-00f067aa0ba902b7-01` }),
		);

		const response = await succeed(getResponse(`${ORIGIN}/items`), layer);

		expect(response.traceId).toBe(TRACE_ID);
	});

	it("carries the trace ID of the caller's span otherwise", async () => {
		const { layer } = scripted(() => json({ ok: true }));

		const [response, spanTraceId] = await succeed(
			Effect.withSpan(
				Effect.zip(
					getResponse(`${ORIGIN}/items`),
					Effect.map(Effect.currentSpan, (span) => span.traceId),
				),
				"caller",
			),
			layer,
		);

		expect(response.traceId).toBe(spanTraceId);
	});
});

//#endregion
