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

// Regression tests for the 3.2.x patch fixes: what the package span ends with,
// pre-flight redaction, 3xx retries, request-body serialisation, the FormData
// content type and the attempt number of body-encoding failures.

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Cause, Deferred, Effect, Exit, Fiber, Layer, Tracer } from "effect";
import {
	FetchHttpClient,
	HttpClient,
	type HttpClientError,
	type HttpClientRequest,
	HttpClientResponse,
} from "effect/http";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
	createHttpRedactionLayer,
	FetcherError,
	type FetcherOptions,
	type FetcherValidationError,
	fetcher,
	get,
	post,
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

const json = (req: HttpClientRequest.HttpClientRequest, body: unknown, status = 200) =>
	respond(req, JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});

const okJson = (req: HttpClientRequest.HttpClientRequest) => json(req, { ok: true });

const failure = (
	effect: Effect.Effect<unknown, FetcherError | FetcherValidationError, HttpClient.HttpClient>,
	layer: Layer.Layer<HttpClient.HttpClient>,
) => Effect.runPromise(Effect.flip(Effect.provide(effect, layer)));

interface EndedSpan {
	readonly name: string;
	readonly exit: Exit.Exit<unknown, unknown>;
}

/** A tracer that keeps every span's exit, as an exporter would receive it. */
const exitTracer = () => {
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
					ended.push({ name: options.name, exit });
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

/**
 * The package's own span. Effect's `HttpClient` opens a child span for the
 * exchange; a parent ends after its child, so the package's span ends last.
 */
const packageSpan = (ended: ReadonlyArray<EndedSpan>): EndedSpan => {
	const span = ended[ended.length - 1];
	if (span === undefined) throw new Error("no span ended");
	return span;
};

/** Everything an exporter could read from an exit, as text. */
const exitText = (exit: Exit.Exit<unknown, unknown>): string =>
	Exit.isSuccess(exit) ? String(JSON.stringify(exit.value)) : Cause.pretty(exit.cause);

//#endregion

describe("3.2.x – the package span never ends with a response body", () => {
	it("ends a successful call's span without the decoded body", async () => {
		const { ended, layer: tracer } = exitTracer();
		const { layer } = recordingClient((req) => json(req, { secret: "SECRETBODY" }));

		const data = await Effect.runPromise(
			get("https://api.test/x").pipe(Effect.provide(layer), Effect.provide(tracer)),
		);

		expect(data).toEqual({ secret: "SECRETBODY" });
		const span = packageSpan(ended);
		expect(span.name).toBe("GET");
		expect(Exit.isSuccess(span.exit)).toBe(true);
		expect(exitText(span.exit)).not.toContain("SECRETBODY");
	});

	it("keeps a throwing onError's exception out of the call and the span", async () => {
		const { ended, layer: tracer } = exitTracer();
		const { layer } = recordingClient((req) => json(req, { leak: "SECRETBODY" }, 500));

		const exit = await Effect.runPromiseExit(
			get("https://api.test/x", {
				onError: (error) => {
					throw new Error(`hook: ${error instanceof Error ? error.message : String(error)}`);
				},
			}).pipe(Effect.provide(layer), Effect.provide(tracer)),
		);

		// The hook's throw is isolated: the caller receives the call's own failure.
		expect(exitText(exit)).toContain("HTTP 500");
		expect(exitText(exit)).not.toContain("hook: HTTP 500");
		const span = packageSpan(ended);
		expect(Exit.isFailure(span.exit)).toBe(true);
		expect(exitText(span.exit)).not.toContain("SECRETBODY");
	});

	it("keeps a throwing retryOn's exception out of the call and the span", async () => {
		const { ended, layer: tracer } = exitTracer();
		const { layer } = recordingClient((req) => json(req, { leak: "SECRETBODY" }, 503));

		const exit = await Effect.runPromiseExit(
			get("https://api.test/x", {
				retries: 1,
				retryOn: (context) => {
					throw new Error(`retryOn: ${context.error.message}`);
				},
			}).pipe(Effect.provide(layer), Effect.provide(tracer)),
		);

		expect(exitText(exit)).toContain("HTTP 503");
		expect(exitText(exit)).not.toContain("retryOn: HTTP 503");
		const span = packageSpan(ended);
		expect(Exit.isFailure(span.exit)).toBe(true);
		expect(exitText(span.exit)).not.toContain("SECRETBODY");
	});

	it("ends a typed failure's span with a body-free phrase", async () => {
		const { ended, layer: tracer } = exitTracer();
		const { layer } = recordingClient((req) => json(req, { leak: "SECRETBODY" }, 500));

		const exit = await Effect.runPromiseExit(
			get("https://api.test/x").pipe(Effect.provide(layer), Effect.provide(tracer)),
		);

		// The body stays on the error for the caller, out of every message.
		if (Exit.isSuccess(exit)) throw new Error("expected the call to fail");
		const failed = exit.cause.reasons.find((reason) => reason._tag === "Fail");
		expect(failed?._tag === "Fail" ? failed.error : undefined).toMatchObject({
			responseData: { leak: "SECRETBODY" },
		});
		expect(exitText(exit)).not.toContain("SECRETBODY");
		const span = packageSpan(ended);
		expect(exitText(span.exit)).toContain("HTTP 500");
		expect(exitText(span.exit)).not.toContain("SECRETBODY");
	});

	it("records an interrupted call as an interruption", async () => {
		const { ended, layer: tracer } = exitTracer();
		// The client signals once the request is in flight, so the interrupt
		// lands inside the call without waiting on the wall clock.
		const inFlight = Deferred.makeUnsafe<void>();
		const { layer } = recordingClient(() =>
			Deferred.succeed(inFlight, undefined).pipe(Effect.andThen(Effect.never)),
		);

		await Effect.runPromise(
			Effect.gen(function* () {
				const fiber = yield* Effect.forkChild(
					get("https://api.test/x", { timeout: Number.POSITIVE_INFINITY }),
				);
				yield* Deferred.await(inFlight);
				yield* Fiber.interrupt(fiber);
			}).pipe(Effect.provide(layer), Effect.provide(tracer)),
		);

		const span = packageSpan(ended);
		expect(Exit.isFailure(span.exit)).toBe(true);
		if (Exit.isFailure(span.exit)) {
			expect(Cause.hasInterruptsOnly(span.exit.cause)).toBe(true);
		}
	});
});

describe("3.2.x – pre-flight rejections honour the redaction layer", () => {
	const redaction = createHttpRedactionLayer({ queryParams: ["tenant"] });

	const cases: ReadonlyArray<readonly [string, string, FetcherOptions]> = [
		["an invalid option", "/x?tenant=S3CRET", { retries: -1 }],
		["an invalid base URL", "/x?tenant=S3CRET", { baseUrl: "https://api.test/?page=1" }],
		[
			"an invalid originHeaders key",
			"/x?tenant=S3CRET",
			{ originHeaders: { "https://api.test/?tenant=S3CRET": { "x-k": "v" } } },
		],
		["a blocked host", "https://evil.test/x?tenant=S3CRET", { blockedHosts: ["evil.test"] }],
		[
			"a host off the allow-list",
			"https://evil.test/x?tenant=S3CRET",
			{ allowedHosts: ["api.test"] },
		],
		["an invalid URL", "https://bad host.test/x?tenant=S3CRET", {}],
	];

	it.each(cases)("redacts the URL and message of %s", async (_case, url, options) => {
		const { requests, layer } = recordingClient(okJson);

		const error = await Effect.runPromise(
			Effect.flip(fetcher(url, "GET", options)).pipe(
				Effect.provide(layer),
				Effect.provide(redaction),
			),
		);

		expect(error).toBeInstanceOf(FetcherError);
		expect(error.url).not.toContain("S3CRET");
		expect(error.url).toContain("tenant=REDACTED");
		expect(error.message).not.toContain("S3CRET");
		expect(requests).toHaveLength(0);
	});

	it("still redacts names passed per call", async () => {
		const { layer } = recordingClient(okJson);
		const error = await failure(
			fetcher("/x?region=S3CRET", "GET", { retries: -1, redactedQueryParams: ["region"] }),
			layer,
		);
		expect(error.url).toContain("region=REDACTED");
	});
});

describe("3.2.x – a 3xx on the error path is not retried by default", () => {
	// Outside a page the fetcher follows a redirect with a `Location` itself, so a
	// 3xx reaches the error path without one, or as the hop past `maxRedirects`.
	it.each([301, 302, 303, 304, 307, 308])(
		"does not retry a %i the client returned without a Location",
		async (status) => {
			const { requests, layer } = recordingClient((req) => respond(req, null, { status }));

			const error = (await failure(
				fetcher("https://api.test/x", "GET", { retries: 2, retryDelay: 0 }),
				layer,
			)) as FetcherError;

			expect(error.status).toBe(status);
			expect(error.kind).toBe("status");
			expect(requests).toHaveLength(1);
		},
	);

	it.each([301, 302, 303, 307, 308])(
		"does not retry a %i left unfollowed at maxRedirects",
		async (status) => {
			const { requests, layer } = recordingClient((req) =>
				respond(req, null, { status, headers: { location: "https://api.test/y" } }),
			);

			const error = (await failure(
				fetcher("https://api.test/x", "GET", { retries: 2, retryDelay: 0, maxRedirects: 0 }),
				layer,
			)) as FetcherError;

			expect(error.status).toBe(status);
			expect(error.reason).toBe("redirect-limit");
			expect(requests).toHaveLength(1);
		},
	);

	it("still lets retryOn retry a 3xx", async () => {
		const contexts: RetryContext[] = [];
		const { requests, layer } = recordingClient((req) => respond(req, null, { status: 304 }));

		await failure(
			fetcher("https://api.test/x", "GET", {
				retries: 1,
				retryDelay: 0,
				retryOn: (context) => {
					contexts.push(context);
					return true;
				},
			}),
			layer,
		);

		expect(requests).toHaveLength(2);
		expect(contexts[0]).toMatchObject({ status: 304, retryableByDefault: false });
	});

	it("keeps retrying a 5xx", async () => {
		const { requests, layer } = recordingClient((req) => json(req, {}, 502));
		await failure(fetcher("https://api.test/x", "GET", { retries: 2, retryDelay: 0 }), layer);
		expect(requests).toHaveLength(3);
	});
});

describe("3.2.x – request-body encoding failures", () => {
	const circular = (): Record<string, unknown> => {
		const body: Record<string, unknown> = { password: "S3CRET" };
		body.self = body;
		return body;
	};
	const withBigInt = (): Record<string, unknown> => ({ count: 1n, password: "S3CRET" });
	// `JSON.stringify` returns `undefined` for it without throwing; sent as is,
	// it would go out as an empty body.
	const withoutJsonForm = (): Record<string, unknown> => ({
		password: "S3CRET",
		toJSON: () => undefined,
	});

	const cases = [
		["json", "a circular object", circular],
		["json", "a BigInt", withBigInt],
		["json", "no JSON form", withoutJsonForm],
		["text", "a circular object", circular],
		["text", "a BigInt", withBigInt],
		["text", "no JSON form", withoutJsonForm],
	] as const;

	it.each(cases)(
		"fails a bodyType %s body with %s as a typed, final error",
		async (bodyType, _what, makeBody) => {
			const onError = vi.fn();
			const { requests, layer } = recordingClient(okJson);

			const error = (await failure(
				fetcher(
					"https://api.test/x",
					"POST",
					{ bodyType, onError, retries: 2, retryDelay: 0 },
					undefined,
					makeBody() as never,
				),
				layer,
			)) as FetcherError;

			expect(error).toBeInstanceOf(FetcherError);
			expect(error.message).toBe(
				`Failed to serialize request body as ${bodyType === "json" ? "JSON" : "text"}`,
			);
			expect(error.message).not.toContain("S3CRET");
			expect(error.cause).toBeDefined();
			expect(error.attempt).toBe(1);
			expect(onError).toHaveBeenCalledTimes(1);
			expect(onError).toHaveBeenCalledWith(error);
			expect(requests).toHaveLength(0);
		},
	);

	it("reports attempt 1 for a bodyType form mismatch", async () => {
		const { requests, layer } = recordingClient(okJson);

		const error = (await failure(
			fetcher("https://api.test/x", "POST", { bodyType: "form" }, undefined, { a: 1 }),
			layer,
		)) as FetcherError;

		expect(error.message).toBe("bodyType 'form' requires a FormData body");
		expect(error.attempt).toBe(1);
		expect(requests).toHaveLength(0);
	});
});

describe("3.2.x – a FormData body keeps its multipart boundary", () => {
	let server: Server;
	let port = 0;
	const contentTypes: Array<string | undefined> = [];
	const bodies: string[] = [];
	const paths: Array<string | undefined> = [];

	beforeAll(async () => {
		server = createServer((req, res) => {
			contentTypes.push(req.headers["content-type"]);
			paths.push(req.url);
			let body = "";
			req.setEncoding("utf8");
			req.on("data", (chunk: string) => {
				body += chunk;
			});
			req.on("end", () => {
				bodies.push(body);
				// A 307 makes the client resend the same method and body to /b.
				if (req.url === "/a") {
					res.writeHead(307, { location: "/b" }).end();
					return;
				}
				res.writeHead(200, { "content-type": "application/json" }).end("{}");
			});
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		port = (server.address() as AddressInfo).port;
	});

	afterAll(
		() =>
			new Promise<void>((resolve) => {
				server.close(() => resolve());
			}),
	);

	const send = (body: FormData | string, options: FetcherOptions) =>
		Effect.runPromise(
			post(`http://127.0.0.1:${port}/upload`, body, options).pipe(
				Effect.provide(FetchHttpClient.layer),
			),
		);

	it.each(["Content-Type", "content-type", "CONTENT-TYPE"])(
		"drops a caller %s header so the runtime's boundary is sent",
		async (name) => {
			const form = new FormData();
			form.append("field", "value");

			await send(form, { headers: { [name]: "multipart/form-data" } });

			expect(contentTypes.at(-1)).toMatch(/^multipart\/form-data; ?boundary=/);
			expect(bodies.at(-1)).toContain('name="field"');
		},
	);

	it("drops a Content-Type set through originHeaders for a FormData body", async () => {
		const form = new FormData();
		form.append("field", "value");

		await send(form, {
			originHeaders: { [`http://127.0.0.1:${port}`]: { "content-type": "multipart/form-data" } },
		});

		expect(contentTypes.at(-1)).toMatch(/^multipart\/form-data; ?boundary=/);
	});

	it("keeps the boundary on a 307 hop that resends the FormData body", async () => {
		const form = new FormData();
		form.append("field", "value");
		const before = paths.length;

		// originHeaders makes the fetcher follow the redirect itself, applying the
		// origin's headers again on the hop.
		await Effect.runPromise(
			post(`http://127.0.0.1:${port}/a`, form, {
				originHeaders: { [`http://127.0.0.1:${port}`]: { "content-type": "multipart/form-data" } },
			}).pipe(Effect.provide(FetchHttpClient.layer)),
		);

		expect(paths.slice(before)).toEqual(["/a", "/b"]);
		for (const contentType of contentTypes.slice(before)) {
			expect(contentType).toMatch(/^multipart\/form-data; ?boundary=/);
		}
		expect(bodies.at(-1)).toContain('name="field"');
	});

	it("keeps a caller Content-Type on a body that is not FormData", async () => {
		await send("a,b", { bodyType: "text", headers: { "Content-Type": "text/csv" } });
		expect(contentTypes.at(-1)).toBe("text/csv");
	});
});
