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

import { afterEach, describe, expect, it, vi } from "vitest";
import { Cause, Clock, Duration, Effect, Exit, Fiber, Layer, Schema, Tracer } from "effect";
import {
	HttpClient,
	HttpClientError,
	type HttpClientRequest,
	HttpClientResponse,
} from "effect/http";
import { TestClock } from "effect/testing";
import {
	createApiResponseSchema,
	createPaginatedSchema,
	del,
	FetcherError,
	type FetcherOptions,
	FetcherValidationError,
	fetcher,
	get,
	type HostPattern,
	head,
	options,
	patch,
	post,
	put,
} from "../src/index.js";
import { redactingEveryUrlParam } from "../src/observability.js";

/**
 * Creates a test HttpClient layer using the Effect 4 beta API.
 * `HttpClient.make` signature: (request, url, signal, fiber) => Effect
 */
const makeClient = (
	handler: (
		req: HttpClientRequest.HttpClientRequest,
	) => Effect.Effect<HttpClientResponse.HttpClientResponse, HttpClientError.HttpClientError, never>,
) => {
	const client = HttpClient.make((req, _url, _signal, _fiber) => handler(req));
	return Layer.succeed(HttpClient.HttpClient, client);
};

// ------------------------------------------------------------------
// Schemas used across tests
// ------------------------------------------------------------------

const UserSchema = Schema.Struct({
	id: Schema.Number,
	name: Schema.String,
});
type User = typeof UserSchema.Type;

const ItemSchema = Schema.Struct({
	id: Schema.Number,
	title: Schema.String,
	active: Schema.Boolean,
});
type Item = typeof ItemSchema.Type;

// ------------------------------------------------------------------
// Error class tests
// ------------------------------------------------------------------

describe("FetcherError", () => {
	it("stores url, status, responseData, and attempt", () => {
		const error = new FetcherError("bad request", "/api/x", 400, { detail: "oops" }, 2);
		expect(error.message).toBe("bad request");
		expect(error.url).toBe("/api/x");
		expect(error.status).toBe(400);
		expect(error.responseData).toEqual({ detail: "oops" });
		expect(error.attempt).toBe(2);
		expect(error.name).toBe("FetcherError");
	});

	it("toString includes status and attempt", () => {
		const error = new FetcherError("not found", "/api/y", 404, undefined, 1);
		const str = error.toString();
		expect(str).toContain("FetcherError");
		expect(str).toContain("/api/y");
		expect(str).toContain("404");
		expect(str).toContain("Attempt: 1");
	});

	it("toString omits status/attempt when absent", () => {
		const error = new FetcherError("network", "/api/z");
		const str = error.toString();
		expect(str).toContain("/api/z");
		expect(str).not.toContain("Status");
		expect(str).not.toContain("Attempt");
	});

	it("is an instance of Error", () => {
		const error = new FetcherError("fail", "/");
		expect(error).toBeInstanceOf(Error);
	});
});

describe("FetcherValidationError", () => {
	it("stores url, problems, responseData, and attempt", () => {
		const error = new FetcherValidationError(
			"invalid",
			"/api",
			"id: expected number",
			{ id: "x" },
			3,
		);
		expect(error.message).toBe("invalid");
		expect(error.url).toBe("/api");
		expect(error.problems).toBe("id: expected number");
		expect(error.responseData).toEqual({ id: "x" });
		expect(error.attempt).toBe(3);
		expect(error.name).toBe("FetcherValidationError");
	});

	it("toString includes url and optional attempt", () => {
		const error = new FetcherValidationError("bad schema", "/api/check", "nope", null, 2);
		const str = error.toString();
		expect(str).toContain("FetcherValidationError");
		expect(str).toContain("/api/check");
		expect(str).toContain("Attempt: 2");
	});

	it("getProblemsString returns the problems field", () => {
		const error = new FetcherValidationError("fail", "/", "problems-detail", null);
		expect(error.getProblemsString()).toBe("problems-detail");
	});

	it("is an instance of Error", () => {
		const error = new FetcherValidationError("fail", "/", "", null);
		expect(error).toBeInstanceOf(Error);
	});
});

// ------------------------------------------------------------------
// GET requests
// ------------------------------------------------------------------

describe("fetcher – GET", () => {
	it("makes a GET request and returns parsed JSON", async () => {
		const responseData = { id: 1, name: "Test" };
		const clientLayer = makeClient((req) => {
			expect(req.method).toBe("GET");
			expect(req.url).toContain("/api/test");
			return Effect.succeed(
				HttpClientResponse.fromWeb(
					req,
					new Response(JSON.stringify(responseData), { status: 200 }),
				),
			);
		});

		const result = await Effect.runPromise(Effect.provide(fetcher("/api/test"), clientLayer));
		expect(result).toEqual(responseData);
	});

	it("appends query parameters correctly", async () => {
		const params = { page: 1, sort: "desc", active: true, tags: ["a", "b"] };

		const clientLayer = makeClient((req) => {
			const url = new URL(req.url, "http://localhost");
			expect(url.searchParams.get("page")).toBe("1");
			expect(url.searchParams.get("sort")).toBe("desc");
			expect(url.searchParams.get("active")).toBe("true");
			expect(url.searchParams.getAll("tags")).toEqual(["a", "b"]);
			return Effect.succeed(
				HttpClientResponse.fromWeb(req, new Response(JSON.stringify({}), { status: 200 })),
			);
		});

		await Effect.runPromise(Effect.provide(fetcher("/api/search", "GET", {}, params), clientLayer));
	});

	it("skips null/undefined query params", async () => {
		const params = { present: "yes", missing: undefined, gone: null };

		const clientLayer = makeClient((req) => {
			const url = new URL(req.url, "http://localhost");
			expect(url.searchParams.get("present")).toBe("yes");
			expect(url.searchParams.has("missing")).toBe(false);
			expect(url.searchParams.has("gone")).toBe(false);
			return Effect.succeed(
				HttpClientResponse.fromWeb(req, new Response(JSON.stringify({}), { status: 200 })),
			);
		});

		await Effect.runPromise(Effect.provide(fetcher("/api/q", "GET", {}, params), clientLayer));
	});

	it("validates response with Schema.Struct", async () => {
		const validData: User = { id: 1, name: "Alice" };

		const clientLayer = makeClient((req) =>
			Effect.succeed(
				HttpClientResponse.fromWeb(req, new Response(JSON.stringify(validData), { status: 200 })),
			),
		);

		const result: User = await Effect.runPromise(
			Effect.provide(fetcher("/api/user", "GET", { schema: UserSchema }), clientLayer),
		);
		expect(result).toEqual(validData);
	});

	it("fails with FetcherValidationError for invalid schema data", async () => {
		const invalidData = { id: "not-a-number", name: "User" };

		const clientLayer = makeClient((req) =>
			Effect.succeed(
				HttpClientResponse.fromWeb(req, new Response(JSON.stringify(invalidData), { status: 200 })),
			),
		);

		const program = fetcher("/api/user", "GET", { schema: UserSchema });
		const error = await Effect.runPromise(Effect.flip(Effect.provide(program, clientLayer)));

		expect(error).toBeInstanceOf(FetcherValidationError);
		const validationError = error as FetcherValidationError;
		expect(validationError.url).toContain("/api/user");
		expect(validationError.responseData).toEqual(invalidData);
		expect(validationError.problems.length).toBeGreaterThan(0);
	});

	it("passes custom headers", async () => {
		const clientLayer = makeClient((req) => {
			// Effect 4 stores headers on the request object
			const headerRecord = req.headers as unknown as Record<string, string>;
			expect(headerRecord["x-custom"]).toBe("value");
			return Effect.succeed(
				HttpClientResponse.fromWeb(req, new Response(JSON.stringify({}), { status: 200 })),
			);
		});

		await Effect.runPromise(
			Effect.provide(fetcher("/api/h", "GET", { headers: { "x-custom": "value" } }), clientLayer),
		);
	});
});

// ------------------------------------------------------------------
// POST requests
// ------------------------------------------------------------------

describe("fetcher – POST", () => {
	it("sends a POST with JSON body", async () => {
		const requestBody = { title: "New", active: true };
		const responseData: Item = { id: 1, title: "New", active: true };

		const clientLayer = makeClient((req) => {
			expect(req.method).toBe("POST");
			expect(req.url).toContain("/api/items");
			return Effect.succeed(
				HttpClientResponse.fromWeb(
					req,
					new Response(JSON.stringify(responseData), { status: 201 }),
				),
			);
		});

		const result = await Effect.runPromise(
			Effect.provide(post("/api/items", requestBody), clientLayer),
		);
		expect(result).toEqual(responseData);
	});

	it("sends a POST with text body", async () => {
		const clientLayer = makeClient((req) => {
			expect(req.method).toBe("POST");
			return Effect.succeed(
				HttpClientResponse.fromWeb(
					req,
					new Response(JSON.stringify({ ok: true }), { status: 200 }),
				),
			);
		});

		const result = await Effect.runPromise(
			Effect.provide(
				fetcher("/api/text", "POST", { bodyType: "text" }, undefined, "raw text"),
				clientLayer,
			),
		);
		expect(result).toEqual({ ok: true });
	});
});

// ------------------------------------------------------------------
// PUT, PATCH, DELETE, OPTIONS, HEAD helpers
// ------------------------------------------------------------------

describe("HTTP method helpers", () => {
	it("put sends PUT method", async () => {
		const clientLayer = makeClient((req) => {
			expect(req.method).toBe("PUT");
			return Effect.succeed(
				HttpClientResponse.fromWeb(
					req,
					new Response(JSON.stringify({ updated: true }), { status: 200 }),
				),
			);
		});

		const result = await Effect.runPromise(
			Effect.provide(put("/api/items/1", { title: "Updated" }), clientLayer),
		);
		expect(result).toEqual({ updated: true });
	});

	it("patch sends PATCH method", async () => {
		const clientLayer = makeClient((req) => {
			expect(req.method).toBe("PATCH");
			return Effect.succeed(
				HttpClientResponse.fromWeb(
					req,
					new Response(JSON.stringify({ patched: true }), { status: 200 }),
				),
			);
		});

		const result = await Effect.runPromise(
			Effect.provide(patch("/api/items/1", { active: false }), clientLayer),
		);
		expect(result).toEqual({ patched: true });
	});

	it("del sends DELETE method", async () => {
		const clientLayer = makeClient((req) => {
			expect(req.method).toBe("DELETE");
			return Effect.succeed(
				HttpClientResponse.fromWeb(
					req,
					new Response(JSON.stringify({ deleted: true }), { status: 200 }),
				),
			);
		});

		const result = await Effect.runPromise(Effect.provide(del("/api/items/1"), clientLayer));
		expect(result).toEqual({ deleted: true });
	});

	it("options sends OPTIONS method", async () => {
		const clientLayer = makeClient((req) => {
			expect(req.method).toBe("OPTIONS");
			return Effect.succeed(
				HttpClientResponse.fromWeb(
					req,
					new Response(JSON.stringify({ allowed: ["GET", "POST"] }), { status: 200 }),
				),
			);
		});

		const result = await Effect.runPromise(Effect.provide(options("/api/items"), clientLayer));
		expect(result).toEqual({ allowed: ["GET", "POST"] });
	});

	it("head sends HEAD method", async () => {
		const clientLayer = makeClient((req) => {
			expect(req.method).toBe("HEAD");
			return Effect.succeed(
				HttpClientResponse.fromWeb(req, new Response(JSON.stringify({}), { status: 200 })),
			);
		});

		await Effect.runPromise(Effect.provide(head("/api/items"), clientLayer));
	});

	it("get helper returns typed result with schema", async () => {
		const validData: User = { id: 42, name: "Bob" };
		const clientLayer = makeClient((req) =>
			Effect.succeed(
				HttpClientResponse.fromWeb(req, new Response(JSON.stringify(validData), { status: 200 })),
			),
		);

		const result: User = await Effect.runPromise(
			Effect.provide(get("/api/user", { schema: UserSchema }), clientLayer),
		);
		expect(result.id).toBe(42);
		expect(result.name).toBe("Bob");
	});
});

// ------------------------------------------------------------------
// HTTP error handling
// ------------------------------------------------------------------

describe("fetcher – HTTP errors", () => {
	it("returns FetcherError on 404", async () => {
		const clientLayer = makeClient((req) =>
			Effect.succeed(HttpClientResponse.fromWeb(req, new Response("Not Found", { status: 404 }))),
		);

		const error = await Effect.runPromise(
			Effect.flip(Effect.provide(fetcher("/api/missing"), clientLayer)),
		);
		expect(error).toBeInstanceOf(FetcherError);
		const fetcherErr = error as FetcherError;
		expect(fetcherErr.status).toBe(404);
		expect(fetcherErr.url).toContain("/api/missing");
	});

	it("returns FetcherError on 500", async () => {
		const clientLayer = makeClient((req) =>
			Effect.succeed(
				HttpClientResponse.fromWeb(
					req,
					new Response(JSON.stringify({ error: "server" }), { status: 500 }),
				),
			),
		);

		const error = await Effect.runPromise(
			Effect.flip(Effect.provide(fetcher("/api/error"), clientLayer)),
		);
		expect(error).toBeInstanceOf(FetcherError);
		const fetcherErr = error as FetcherError;
		expect(fetcherErr.status).toBe(500);
	});

	it("returns FetcherError naming the status on 429, the body kept as its excerpt", async () => {
		const clientLayer = makeClient((req) =>
			Effect.succeed(HttpClientResponse.fromWeb(req, new Response("Too Many", { status: 429 }))),
		);

		const error = await Effect.runPromise(
			Effect.flip(Effect.provide(fetcher("/api/rate"), clientLayer)),
		);
		expect(error).toBeInstanceOf(FetcherError);
		const fetcherErr = error as FetcherError;
		expect(fetcherErr.status).toBe(429);
		expect(fetcherErr.message).toBe("HTTP 429");
		expect(fetcherErr.bodyExcerpt).toBe("Too Many");
	});

	it("returns FetcherError on network failure", async () => {
		const clientLayer = makeClient((request) =>
			Effect.fail(
				new HttpClientError.HttpClientError({
					reason: new HttpClientError.TransportError({
						request,
						cause: new Error("Connection refused"),
						description: "Connection refused",
					}),
				}),
			),
		);

		const error = await Effect.runPromise(
			Effect.flip(Effect.provide(fetcher("/api/dead"), clientLayer)),
		);
		expect(error).toBeInstanceOf(FetcherError);
		const fetcherErr = error as FetcherError;
		expect(fetcherErr.message).toContain("Connection refused");
		expect(fetcherErr.status).toBeUndefined();
	});
});

// ------------------------------------------------------------------
// Retry logic
// ------------------------------------------------------------------

describe("fetcher – retries", () => {
	it("retries on 503 and succeeds on second attempt", async () => {
		let attempts = 0;
		const clientLayer = makeClient((req) => {
			attempts++;
			if (attempts === 1) {
				return Effect.succeed(
					HttpClientResponse.fromWeb(req, new Response("Service Unavailable", { status: 503 })),
				);
			}
			return Effect.succeed(
				HttpClientResponse.fromWeb(
					req,
					new Response(JSON.stringify({ ok: true }), { status: 200 }),
				),
			);
		});

		const result = await Effect.runPromise(
			Effect.provide(
				fetcher("/api/retry", "GET", { retries: 1, retryDelay: 10, retryJitter: "none" }),
				clientLayer,
			),
		);
		expect(result).toEqual({ ok: true });
		expect(attempts).toBe(2);
	});

	it("does NOT retry on 400 (client error)", async () => {
		let attempts = 0;
		const clientLayer = makeClient((req) => {
			attempts++;
			return Effect.succeed(
				HttpClientResponse.fromWeb(req, new Response("Bad Request", { status: 400 })),
			);
		});

		const error = await Effect.runPromise(
			Effect.flip(
				Effect.provide(
					fetcher("/api/bad", "GET", { retries: 2, retryDelay: 10, retryJitter: "none" }),
					clientLayer,
				),
			),
		);
		expect(error).toBeInstanceOf(FetcherError);
		expect(attempts).toBe(1);
	});

	it("does NOT retry on FetcherValidationError", async () => {
		let attempts = 0;
		const clientLayer = makeClient((req) => {
			attempts++;
			return Effect.succeed(
				HttpClientResponse.fromWeb(
					req,
					new Response(JSON.stringify({ id: "invalid" }), { status: 200 }),
				),
			);
		});

		const error = await Effect.runPromise(
			Effect.flip(
				Effect.provide(
					fetcher("/api/validate", "GET", {
						retries: 2,
						retryDelay: 10,
						retryJitter: "none",
						schema: UserSchema,
					}),
					clientLayer,
				),
			),
		);
		expect(error).toBeInstanceOf(FetcherValidationError);
		expect(attempts).toBe(1);
	});

	it("retries on 429 (rate limit)", async () => {
		let attempts = 0;
		const clientLayer = makeClient((req) => {
			attempts++;
			if (attempts <= 2) {
				return Effect.succeed(
					HttpClientResponse.fromWeb(req, new Response("Rate Limited", { status: 429 })),
				);
			}
			return Effect.succeed(
				HttpClientResponse.fromWeb(
					req,
					new Response(JSON.stringify({ ok: true }), { status: 200 }),
				),
			);
		});

		const result = await Effect.runPromise(
			Effect.provide(
				fetcher("/api/limited", "GET", { retries: 3, retryDelay: 10, retryJitter: "none" }),
				clientLayer,
			),
		);
		expect(result).toEqual({ ok: true });
		expect(attempts).toBe(3);
	});
});

// ------------------------------------------------------------------
// Timeout
// ------------------------------------------------------------------

describe("fetcher – timeout", () => {
	it("fails with FetcherError when timeout is exceeded", async () => {
		const clientLayer = makeClient((req) =>
			Effect.delay(
				Effect.succeed(HttpClientResponse.fromWeb(req, new Response("ok", { status: 200 }))),
				Duration.millis(200),
			),
		);

		const error = await Effect.runPromise(
			Effect.flip(Effect.provide(fetcher("/api/slow", "GET", { timeout: 30 }), clientLayer)),
		);
		expect(error).toBeInstanceOf(FetcherError);
		const fetcherErr = error as FetcherError;
		expect(fetcherErr.message).toContain("Request timed out");
	});
});

describe("fetcher – timeout covers the response body", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("fails the attempt when headers arrive but the body stalls past timeout", async () => {
		vi.useFakeTimers();
		// Arrange: headers resolve immediately, the body stream never yields.
		const clientLayer = makeClient((req) =>
			Effect.succeed(
				HttpClientResponse.fromWeb(
					req,
					new Response(new ReadableStream<Uint8Array>({ start: () => undefined }), {
						status: 200,
					}),
				),
			),
		);
		let settled: unknown;
		const run = Effect.runPromise(
			Effect.flip(Effect.provide(fetcher("/api/stall", "GET", { timeout: 100 }), clientLayer)),
		).then((e) => {
			settled = e;
		});

		// Act
		await vi.advanceTimersByTimeAsync(500);

		// Assert
		expect(settled).toBeInstanceOf(FetcherError);
		expect((settled as FetcherError).message).toContain("Request timed out");
		await run;
	});

	it("fails an error-status attempt whose error body stalls past timeout", async () => {
		vi.useFakeTimers();
		const clientLayer = makeClient((req) =>
			Effect.succeed(
				HttpClientResponse.fromWeb(
					req,
					new Response(new ReadableStream<Uint8Array>({ start: () => undefined }), {
						status: 503,
					}),
				),
			),
		);
		let settled: unknown;
		const run = Effect.runPromise(
			Effect.flip(Effect.provide(fetcher("/api/stall", "GET", { timeout: 100 }), clientLayer)),
		).then((e) => {
			settled = e;
		});

		await vi.advanceTimersByTimeAsync(500);

		expect(settled).toBeInstanceOf(FetcherError);
		expect((settled as FetcherError).message).toContain("Request timed out");
		await run;
	});

	const stalledBodyAttempts = async (status: number | undefined) => {
		vi.useFakeTimers();
		let calls = 0;
		const clientLayer = makeClient((req) => {
			calls++;
			if (status === undefined) return Effect.never;
			return Effect.succeed(
				HttpClientResponse.fromWeb(
					req,
					new Response(new ReadableStream<Uint8Array>({ start: () => undefined }), { status }),
				),
			);
		});
		let settled: unknown;
		const run = Effect.runPromise(
			Effect.flip(
				Effect.provide(
					fetcher("/api/stall", "GET", {
						timeout: 100,
						retries: 2,
						retryDelay: 10,
						retryJitter: "none",
					}),
					clientLayer,
				),
			),
		).then((e) => {
			settled = e;
		});
		await vi.advanceTimersByTimeAsync(5000);
		await run;
		return { calls, error: settled as FetcherError };
	};

	it("keeps the received status and does not retry a non-429 4xx whose body stalls", async () => {
		const { calls, error } = await stalledBodyAttempts(400);
		expect(error).toBeInstanceOf(FetcherError);
		expect(error.message).toContain("Request timed out");
		expect(error.status).toBe(400);
		expect(calls).toBe(1);
	});

	it("retries a 429 whose body stalls", async () => {
		const { calls, error } = await stalledBodyAttempts(429);
		expect(error.status).toBe(429);
		expect(calls).toBe(3);
	});

	it("retries a 5xx whose body stalls", async () => {
		const { calls, error } = await stalledBodyAttempts(503);
		expect(error.status).toBe(503);
		expect(calls).toBe(3);
	});

	it("retries a header timeout (no status received)", async () => {
		const { calls, error } = await stalledBodyAttempts(undefined);
		expect(error.status).toBeUndefined();
		expect(calls).toBe(3);
	});
});

// ------------------------------------------------------------------
// onError callback
// ------------------------------------------------------------------

describe("fetcher – onError callback", () => {
	it("invokes onError for HTTP errors", async () => {
		const errors: unknown[] = [];
		const clientLayer = makeClient((req) =>
			Effect.succeed(HttpClientResponse.fromWeb(req, new Response("Not Found", { status: 404 }))),
		);

		await Effect.runPromise(
			Effect.flip(
				Effect.provide(
					fetcher("/api/missing", "GET", { onError: (e) => errors.push(e) }),
					clientLayer,
				),
			),
		);
		expect(errors.length).toBe(1);
		expect(errors[0]).toBeInstanceOf(FetcherError);
	});

	it("invokes onError for validation errors", async () => {
		const errors: unknown[] = [];
		const clientLayer = makeClient((req) =>
			Effect.succeed(
				HttpClientResponse.fromWeb(
					req,
					new Response(JSON.stringify({ id: "bad" }), { status: 200 }),
				),
			),
		);

		await Effect.runPromise(
			Effect.flip(
				Effect.provide(
					fetcher("/api/user", "GET", { schema: UserSchema, onError: (e) => errors.push(e) }),
					clientLayer,
				),
			),
		);
		expect(errors.length).toBeGreaterThanOrEqual(1);
		expect(errors.some((e) => e instanceof FetcherValidationError)).toBe(true);
	});
});

describe("fetcher – onError for pre-flight failures", () => {
	const okLayer = makeClient((req) =>
		Effect.succeed(HttpClientResponse.fromWeb(req, new Response("{}", { status: 200 }))),
	);
	const collect = async (
		run: (onError: (e: unknown) => void) => Effect.Effect<unknown, unknown, HttpClient.HttpClient>,
	) => {
		const errors: unknown[] = [];
		const result = await Effect.runPromise(
			Effect.flip(
				Effect.provide(
					run((e) => errors.push(e)),
					okLayer,
				),
			),
		);
		return { errors, result };
	};

	it("invokes onError exactly once for an invalid URL", async () => {
		const { errors, result } = await collect((onError) => fetcher("http://", "GET", { onError }));
		expect(result).toBeInstanceOf(FetcherError);
		expect(errors).toEqual([result]);
	});

	it("invokes onError exactly once when allowedHosts rejects the host", async () => {
		const { errors, result } = await collect((onError) =>
			fetcher("https://evil.test/x", "GET", { allowedHosts: ["good.test"], onError }),
		);
		expect(result).toBeInstanceOf(FetcherError);
		expect(errors).toEqual([result]);
	});

	it("invokes onError exactly once when blockedHosts rejects the host", async () => {
		const { errors, result } = await collect((onError) =>
			fetcher("http://localhost/x", "GET", { blockedHosts: ["localhost"], onError }),
		);
		expect(result).toBeInstanceOf(FetcherError);
		expect(errors).toEqual([result]);
	});

	it("defers the pre-flight onError until the effect runs, once per run", async () => {
		// Arrange
		const errors: unknown[] = [];
		const effect = fetcher("http://localhost/x", "GET", {
			blockedHosts: ["localhost"],
			onError: (e) => errors.push(e),
		});

		// Assert: building the effect has no side effect
		expect(errors).toEqual([]);

		// Act
		const first = await Effect.runPromise(Effect.flip(Effect.provide(effect, okLayer)));
		const second = await Effect.runPromise(Effect.flip(Effect.provide(effect, okLayer)));

		// Assert
		expect(first).toBeInstanceOf(FetcherError);
		expect(errors).toEqual([first, second]);
	});

	it("does not throw from fetcher() itself when a pre-flight onError throws", () => {
		// Arrange
		const onError = () => {
			throw new Error("onError failed");
		};

		// Act + Assert
		expect(() => fetcher("http://", "GET", { onError })).not.toThrow();
	});

	it("invokes onError exactly once when bodyType 'form' gets a non-FormData body", async () => {
		const { errors, result } = await collect((onError) =>
			fetcher("/api/x", "POST", { bodyType: "form", onError }, undefined, { a: 1 }),
		);
		expect(result).toBeInstanceOf(FetcherError);
		expect((result as FetcherError).message).toContain("requires a FormData body");
		expect(errors).toEqual([result]);
	});

	it("invokes onError exactly once when the JSON body cannot be serialised", async () => {
		const circular: Record<string, unknown> = {};
		circular.self = circular;
		const { errors, result } = await collect((onError) =>
			fetcher("/api/x", "POST", { onError }, undefined, circular as never),
		);
		expect(result).toBeInstanceOf(FetcherError);
		expect((result as FetcherError).message).toContain("Failed to serialize request body");
		expect(errors).toEqual([result]);
	});
});

// ------------------------------------------------------------------
// Schema helpers
// ------------------------------------------------------------------

describe("createPaginatedSchema", () => {
	it("validates a paginated response", () => {
		const PaginatedItems = createPaginatedSchema(ItemSchema);

		const valid = {
			data: [{ id: 1, title: "A", active: true }],
			pagination: { page: 1, pageSize: 10, total: 1, totalPages: 1 },
		};

		const result = Schema.decodeUnknownExit(PaginatedItems)(valid);
		expect(result._tag).toBe("Success");
	});

	it("rejects invalid paginated data", () => {
		const PaginatedItems = createPaginatedSchema(ItemSchema);

		const invalid = {
			data: [{ id: "bad", title: "A", active: true }],
			pagination: { page: 1, pageSize: 10, total: 1, totalPages: 1 },
		};

		const result = Schema.decodeUnknownExit(PaginatedItems)(invalid);
		expect(result._tag).toBe("Failure");
	});
});

describe("createApiResponseSchema", () => {
	it("validates an API response envelope", () => {
		const ApiUser = createApiResponseSchema(UserSchema);

		const valid = {
			success: true,
			data: { id: 1, name: "Alice" },
		};

		const result = Schema.decodeUnknownExit(ApiUser)(valid);
		expect(result._tag).toBe("Success");
	});

	it("rejects response with invalid data field", () => {
		const ApiUser = createApiResponseSchema(UserSchema);

		const invalid = {
			success: true,
			data: { id: "wrong", name: "Alice" },
		};

		const result = Schema.decodeUnknownExit(ApiUser)(invalid);
		expect(result._tag).toBe("Failure");
	});
});

// ------------------------------------------------------------------
// URL construction
// ------------------------------------------------------------------

describe("fetcher – URL construction", () => {
	it("uses absolute URL when input starts with http", async () => {
		const clientLayer = makeClient((req) => {
			expect(req.url).toBe("https://example.com/api/data");
			return Effect.succeed(
				HttpClientResponse.fromWeb(req, new Response(JSON.stringify({}), { status: 200 })),
			);
		});

		await Effect.runPromise(Effect.provide(fetcher("https://example.com/api/data"), clientLayer));
	});

	it("appends query string to absolute URL", async () => {
		const clientLayer = makeClient((req) => {
			expect(req.url).toContain("https://example.com/api?key=val");
			return Effect.succeed(
				HttpClientResponse.fromWeb(req, new Response(JSON.stringify({}), { status: 200 })),
			);
		});

		await Effect.runPromise(
			Effect.provide(fetcher("https://example.com/api", "GET", {}, { key: "val" }), clientLayer),
		);
	});
});

describe("fetcher – allowedHosts / blockedHosts (SSRF protection)", () => {
	const clientLayer = makeClient((req) =>
		Effect.succeed(
			HttpClientResponse.fromWeb(req, new Response(JSON.stringify({ ok: true }), { status: 200 })),
		),
	);

	it("allows request when host is in allowedHosts", async () => {
		const res = await Effect.runPromise(
			Effect.provide(
				fetcher("https://api.example.com/data", "GET", { allowedHosts: ["api.example.com"] }),
				clientLayer,
			),
		);
		expect(res).toEqual({ ok: true });
	});

	it("blocks request and fails with FetcherError when host is NOT in allowedHosts", async () => {
		const error = await Effect.runPromise(
			Effect.flip(
				Effect.provide(
					fetcher("https://malicious.com/data", "GET", { allowedHosts: ["api.example.com"] }),
					clientLayer,
				),
			),
		);
		expect(error).toBeInstanceOf(FetcherError);
		expect((error as FetcherError).message).toContain("Host 'malicious.com' is not allowed");
	});

	it("supports wildcard subdomains in allowedHosts", async () => {
		const res = await Effect.runPromise(
			Effect.provide(
				fetcher("https://sub.api.example.com/data", "GET", { allowedHosts: ["*.api.example.com"] }),
				clientLayer,
			),
		);
		expect(res).toEqual({ ok: true });
	});

	it("wildcard '*.example.com' matches a subdomain but not an unrelated host", async () => {
		// Positive: a direct subdomain is allowed.
		const allowed = await Effect.runPromise(
			Effect.provide(
				fetcher("https://api.example.com/data", "GET", { allowedHosts: ["*.example.com"] }),
				clientLayer,
			),
		);
		expect(allowed).toEqual({ ok: true });

		// Negative: an unrelated host is rejected (the leading dot in the suffix
		// prevents "evil.com" from matching the "*.example.com" wildcard).
		const error = await Effect.runPromise(
			Effect.flip(
				Effect.provide(
					fetcher("https://evil.com/data", "GET", { allowedHosts: ["*.example.com"] }),
					clientLayer,
				),
			),
		);
		expect(error).toBeInstanceOf(FetcherError);
		expect((error as FetcherError).message).toContain("Host 'evil.com' is not allowed");
	});

	it("wildcard suffix does not match a host that merely ends with the bare label", async () => {
		// "notexample.com" ends with "example.com" but not ".example.com", so the
		// "*.example.com" allow entry must not permit it.
		const error = await Effect.runPromise(
			Effect.flip(
				Effect.provide(
					fetcher("https://notexample.com/data", "GET", { allowedHosts: ["*.example.com"] }),
					clientLayer,
				),
			),
		);
		expect(error).toBeInstanceOf(FetcherError);
		expect((error as FetcherError).message).toContain("Host 'notexample.com' is not allowed");
	});

	it("blocks request and fails with FetcherError when host is in blockedHosts", async () => {
		const error = await Effect.runPromise(
			Effect.flip(
				Effect.provide(
					fetcher("https://localhost/data", "GET", { blockedHosts: ["localhost", "127.0.0.1"] }),
					clientLayer,
				),
			),
		);
		expect(error).toBeInstanceOf(FetcherError);
		expect((error as FetcherError).message).toContain("Host 'localhost' is blocked");
	});

	it("permits the apex domain when using a wildcard allowedHosts entry", async () => {
		const res = await Effect.runPromise(
			Effect.provide(
				fetcher("https://example.com/data", "GET", { allowedHosts: ["*.example.com"] }),
				clientLayer,
			),
		);
		expect(res).toEqual({ ok: true });
	});

	it("blocks subdomains when a wildcard blockedHosts entry is matched", async () => {
		const error = await Effect.runPromise(
			Effect.flip(
				Effect.provide(
					fetcher("https://sub.malicious.com/data", "GET", { blockedHosts: ["*.malicious.com"] }),
					clientLayer,
				),
			),
		);
		expect(error).toBeInstanceOf(FetcherError);
		expect((error as FetcherError).message).toContain("Host 'sub.malicious.com' is blocked");
	});

	it("does not apply blockedHosts to relative inputs (joined to the trusted base URL)", async () => {
		// A relative path resolves against the base URL (localhost server-side); the
		// SSRF host filter must not reject internal `fetcher("/api/...")` calls just
		// because "localhost" is blocked for absolute URLs.
		const res = await Effect.runPromise(
			Effect.provide(
				fetcher("/api/data", "GET", { blockedHosts: ["localhost", "127.0.0.1"] }),
				clientLayer,
			),
		);
		expect(res).toEqual({ ok: true });
	});

	it("applies blockedHosts to absolute URLs the WHATWG parser accepts (case/slash variants)", async () => {
		// URL schemes are case-insensitive and `new URL` treats these all as
		// absolute; none may slip past the host filter as a mistaken relative path.
		const variants = [
			"HTTPS://malicious.com/data", // uppercase scheme
			"https:\\\\malicious.com/data", // backslashes (normalized to //)
			"HTTPS:malicious.com/data", // no slashes
			"http:\\\\malicious.com/data", // http, backslashes
		];
		for (const url of variants) {
			const error = await Effect.runPromise(
				Effect.flip(
					Effect.provide(fetcher(url, "GET", { blockedHosts: ["malicious.com"] }), clientLayer),
				),
			);
			expect(error, url).toBeInstanceOf(FetcherError);
			expect((error as FetcherError).message, url).toContain("is blocked");
		}
	});
});

describe("fetcher – host filters normalise the FQDN spelling once", () => {
	const clientLayer = makeClient((req) =>
		Effect.succeed(HttpClientResponse.fromWeb(req, new Response("{}", { status: 200 }))),
	);
	const run = (url: string, opts: FetcherOptions) =>
		Effect.runPromise(Effect.provide(fetcher(url, "GET", opts), clientLayer)).then(
			() => ({ _tag: "Right" as const }),
			() => ({ _tag: "Left" as const }),
		);

	it.each([
		"http://localhost./x",
		"http://LOCALHOST./x",
		"http://localhost../x",
		"http://LocalHost/x",
	])("blocks %s when blockedHosts lists 'localhost'", async (url) => {
		const result = await run(url, { blockedHosts: ["localhost"] });
		expect(result._tag).toBe("Left");
	});

	it("blocks a trailing-dot host against a trailing-dot or mixed-case pattern", async () => {
		// The type rejects uppercase literals, but patterns from config files or
		// env vars reach the matcher untyped; normalisation must still apply.
		const upperDotted = "LOCALHOST." as HostPattern;
		const mixedDotted = "Localhost." as HostPattern;
		expect((await run("http://localhost/x", { blockedHosts: [upperDotted] }))._tag).toBe("Left");
		expect((await run("http://localhost./x", { blockedHosts: [mixedDotted] }))._tag).toBe("Left");
	});

	it("blocks trailing-dot spellings of an IPv6 loopback in brackets", async () => {
		expect((await run("http://[::1]/x", { blockedHosts: ["::1"] }))._tag).toBe("Left");
		expect((await run("http://[::1]:8080/x", { blockedHosts: ["[::1]"] }))._tag).toBe("Left");
	});

	it("blocks trailing-dot subdomains and the apex against wildcard entries", async () => {
		const opts: FetcherOptions = { blockedHosts: ["*.Malicious.com"] };
		expect((await run("http://sub.malicious.com./x", opts))._tag).toBe("Left");
		expect((await run("http://MALICIOUS.com./x", opts))._tag).toBe("Left");
	});

	it("allows trailing-dot spellings of an allowed host (allowedHosts)", async () => {
		expect(
			(await run("https://api.example.com./x", { allowedHosts: ["api.example.com"] }))._tag,
		).toBe("Right");
		expect(
			(await run("https://API.example.com./x", { allowedHosts: ["*.example.com"] }))._tag,
		).toBe("Right");
		expect(
			(await run("https://api.example.com/x", { allowedHosts: ["api.example.com."] }))._tag,
		).toBe("Right");
	});

	it("does not let a doubly-dotted host satisfy an allow-list entry", async () => {
		// Only one root-label dot is a valid FQDN spelling; "example.com.." is not a DNS name.
		expect((await run("http://example.com../x", { allowedHosts: ["example.com"] }))._tag).toBe(
			"Left",
		);
		expect(
			(await run("http://api.example.com../x", { allowedHosts: ["*.example.com"] }))._tag,
		).toBe("Left");
	});

	it("still rejects hosts that are not on the allow list", async () => {
		expect((await run("https://evil.test./x", { allowedHosts: ["api.example.com"] }))._tag).toBe(
			"Left",
		);
	});

	it("does not over-block: a different host with a trailing dot passes", async () => {
		expect((await run("http://example.com./x", { blockedHosts: ["localhost"] }))._tag).toBe(
			"Right",
		);
	});
});

// ------------------------------------------------------------------
// Tagged errors & Effect.catchTag / Effect.catchTags
// ------------------------------------------------------------------

describe("fetcher – tagged errors", () => {
	it("exposes literal _tag discriminants and supports Effect.catchTag", async () => {
		const clientLayer = makeClient((req) =>
			Effect.succeed(HttpClientResponse.fromWeb(req, new Response("Not Found", { status: 404 }))),
		);

		const recovered = await Effect.runPromise(
			fetcher("/api/missing").pipe(
				Effect.catchTag("FetcherStatusError", (err) =>
					Effect.succeed({ caught: err._tag, status: err.status }),
				),
				Effect.provide(clientLayer),
			),
		);

		expect(recovered).toEqual({ caught: "FetcherStatusError", status: 404 });
	});

	it("supports Effect.catchTags across the status and validation classes", async () => {
		const clientLayer = makeClient((req) =>
			Effect.succeed(
				HttpClientResponse.fromWeb(
					req,
					new Response(JSON.stringify({ id: "wrong-type" }), { status: 200 }),
				),
			),
		);

		const recovered = await Effect.runPromise(
			get("/api/user", { schema: UserSchema }).pipe(
				Effect.catchTags({
					FetcherStatusError: (err) => Effect.succeed(`http:${err.status}`),
					FetcherValidationError: (err) => Effect.succeed(`validation:${err._tag}`),
				}),
				Effect.provide(clientLayer),
			),
		);

		expect(recovered).toBe("validation:FetcherValidationError");
	});

	it("includes traceId in toString when metadata.traceId is set", () => {
		const err = new FetcherError("boom", "/api/x", 500, undefined, 1, {
			traceId: "trace-xyz",
			retryAfterMs: 2_000,
		});
		const valErr = new FetcherValidationError("bad", "/api/x", "mismatch", {}, 1, {
			traceId: "trace-xyz",
		});

		expect(err._tag).toBe("FetcherError");
		expect(err.traceId).toBe("trace-xyz");
		expect(err.retryAfterMs).toBe(2_000);
		expect(err.toString()).toContain("Trace: trace-xyz");

		expect(valErr._tag).toBe("FetcherValidationError");
		expect(valErr.traceId).toBe("trace-xyz");
		expect(valErr.toString()).toContain("Trace: trace-xyz");
	});
});

// ------------------------------------------------------------------
// Lowercase Content-Type reporting on JSON parse errors
// ------------------------------------------------------------------

describe("fetcher – JSON parse error diagnostics", () => {
	it("reports the response content-type header when JSON parsing fails", async () => {
		const clientLayer = makeClient((req) =>
			Effect.succeed(
				HttpClientResponse.fromWeb(
					req,
					new Response("<html>bad gateway</html>", {
						status: 200,
						headers: { "Content-Type": "text/html; charset=utf-8" },
					}),
				),
			),
		);

		const error = await Effect.runPromise(
			Effect.flip(Effect.provide(fetcher("/api/json"), clientLayer)),
		);

		expect(error).toBeInstanceOf(FetcherError);
		expect(error.message).toBe(
			"Response is not valid JSON (status 200, content-type text/html; charset=utf-8)",
		);
		expect(error.message).not.toContain("bad gateway");
	});
});

// ------------------------------------------------------------------
// Retry-After handling (429 & 503)
// ------------------------------------------------------------------

describe("fetcher – Retry-After", () => {
	it("parses delta-seconds Retry-After into FetcherError.retryAfterMs even when retries is 0", async () => {
		const clientLayer = makeClient((req) =>
			Effect.succeed(
				HttpClientResponse.fromWeb(
					req,
					new Response("Slow down", { status: 429, headers: { "Retry-After": "3" } }),
				),
			),
		);

		const error = await Effect.runPromise(
			Effect.flip(Effect.provide(fetcher("/api/rate"), clientLayer)),
		);

		expect(error).toBeInstanceOf(FetcherError);
		expect((error as FetcherError).retryAfterMs).toBe(3_000);
	});

	it("parses HTTP-date Retry-After against the Effect Clock", async () => {
		const baseTimeMs = Date.UTC(2026, 11, 9, 5, 0, 0);
		const retryAtHeader = "Wed, 09 Dec 2026 05:00:07 GMT";
		const clientLayer = makeClient((req) =>
			Effect.succeed(
				HttpClientResponse.fromWeb(
					req,
					new Response("Unavailable", { status: 503, headers: { "Retry-After": retryAtHeader } }),
				),
			),
		);

		const program = Effect.gen(function* () {
			yield* TestClock.setTime(baseTimeMs);
			return yield* Effect.flip(fetcher("/api/maint"));
		});

		const error = await Effect.runPromise(
			program.pipe(Effect.provide(Layer.merge(clientLayer, TestClock.layer()))),
		);

		expect(error).toBeInstanceOf(FetcherError);
		expect((error as FetcherError).retryAfterMs).toBe(7_000);
	});

	it("ignores malformed Retry-After headers gracefully", async () => {
		const clientLayer = makeClient((req) =>
			Effect.succeed(
				HttpClientResponse.fromWeb(
					req,
					new Response("Rate limited", { status: 429, headers: { "Retry-After": "not-a-delay" } }),
				),
			),
		);

		const error = await Effect.runPromise(
			Effect.flip(Effect.provide(fetcher("/api/rate"), clientLayer)),
		);

		expect(error).toBeInstanceOf(FetcherError);
		expect((error as FetcherError).retryAfterMs).toBeUndefined();
	});

	it("waits at least Retry-After before retrying a 429 response", async () => {
		let attempts = 0;
		const clientLayer = makeClient((req) => {
			attempts++;
			if (attempts === 1) {
				return Effect.succeed(
					HttpClientResponse.fromWeb(
						req,
						new Response("Rate limited", { status: 429, headers: { "Retry-After": "5" } }),
					),
				);
			}
			return Effect.succeed(
				HttpClientResponse.fromWeb(
					req,
					new Response(JSON.stringify({ ok: true }), { status: 200 }),
				),
			);
		});

		const program = Effect.gen(function* () {
			const fiber = yield* Effect.forkChild(
				fetcher("/api/rate-wait", "GET", { retries: 1, retryDelay: 100, retryJitter: "none" }),
			);
			// After 4s, the retry must still be waiting on the 5s Retry-After floor.
			yield* TestClock.adjust(Duration.seconds(4));
			expect(attempts).toBe(1);
			// Advancing past 5s allows the second attempt to run and succeed.
			yield* TestClock.adjust(Duration.seconds(1));
			return yield* Fiber.join(fiber);
		});

		const result = await Effect.runPromise(
			program.pipe(Effect.provide(Layer.merge(clientLayer, TestClock.layer()))),
		);

		expect(result).toEqual({ ok: true });
		expect(attempts).toBe(2);
	});

	it("waits max(backoff, Retry-After) when Retry-After is within maxRetryAfter", async () => {
		let attempts = 0;
		const clientLayer = makeClient((req) => {
			attempts++;
			if (attempts === 1) {
				return Effect.succeed(
					HttpClientResponse.fromWeb(
						req,
						new Response("Rate limited", { status: 503, headers: { "Retry-After": "2" } }),
					),
				);
			}
			return Effect.succeed(
				HttpClientResponse.fromWeb(
					req,
					new Response(JSON.stringify({ ok: true }), { status: 200 }),
				),
			);
		});

		const program = Effect.gen(function* () {
			const fiber = yield* Effect.forkChild(
				fetcher("/api/ra-2", "GET", {
					retries: 1,
					retryDelay: 50,
					retryJitter: "none",
					maxRetryAfter: 5_000,
				}),
			);
			yield* TestClock.adjust(Duration.millis(1_999));
			expect(attempts).toBe(1);
			yield* TestClock.adjust(Duration.millis(1));
			return yield* Fiber.join(fiber);
		});

		const result = await Effect.runPromise(
			program.pipe(Effect.provide(Layer.merge(clientLayer, TestClock.layer()))),
		);

		expect(result).toEqual({ ok: true });
		expect(attempts).toBe(2);
	});

	it("fails fast with the real HTTP error when Retry-After exceeds maxRetryAfter", async () => {
		let attempts = 0;
		const clientLayer = makeClient((req) => {
			attempts++;
			return Effect.succeed(
				HttpClientResponse.fromWeb(
					req,
					new Response(JSON.stringify({ reason: "maintenance" }), {
						status: 503,
						headers: { "Retry-After": "3600", "Content-Type": "application/json" },
					}),
				),
			);
		});

		// No TestClock adjustment: if the fetcher slept at all, joining would hang.
		const program = Effect.gen(function* () {
			const fiber = yield* Effect.forkChild(
				Effect.flip(
					fetcher("/api/long-ra", "GET", { retries: 3, retryDelay: 100, retryJitter: "none" }),
				),
			);
			const error = yield* Fiber.join(fiber);
			return { error, slept: yield* Clock.currentTimeMillis };
		});

		const { error, slept } = await Effect.runPromise(
			program.pipe(Effect.provide(Layer.merge(clientLayer, TestClock.layer()))),
		);

		expect(attempts).toBe(1);
		expect(slept).toBe(0);
		expect(error).toBeInstanceOf(FetcherError);
		const fetcherError = error as FetcherError;
		expect(fetcherError.status).toBe(503);
		expect(fetcherError.responseData).toEqual({ reason: "maintenance" });
		expect(fetcherError.retryAfterMs).toBe(3_600_000);
		expect(fetcherError.message).not.toBe("Request exceeded deadline");
	});

	it("fails fast when Retry-After exceeds a custom maxRetryAfter", async () => {
		let attempts = 0;
		const clientLayer = makeClient((req) => {
			attempts++;
			return Effect.succeed(
				HttpClientResponse.fromWeb(
					req,
					new Response("Rate limited", { status: 429, headers: { "Retry-After": "10" } }),
				),
			);
		});

		const program = Effect.gen(function* () {
			const fiber = yield* Effect.forkChild(
				Effect.flip(
					fetcher("/api/custom-cap", "GET", {
						retries: 2,
						retryDelay: 50,
						retryJitter: "none",
						maxRetryAfter: 1_500,
					}),
				),
			);
			return yield* Fiber.join(fiber);
		});

		const error = await Effect.runPromise(
			program.pipe(Effect.provide(Layer.merge(clientLayer, TestClock.layer()))),
		);

		expect(attempts).toBe(1);
		expect(error.status).toBe(429);
		expect(error.retryAfterMs).toBe(10_000);
	});

	it("ignores Retry-After when respectRetryAfter is false", async () => {
		let attempts = 0;
		const clientLayer = makeClient((req) => {
			attempts++;
			if (attempts === 1) {
				return Effect.succeed(
					HttpClientResponse.fromWeb(
						req,
						new Response("Rate limited", { status: 429, headers: { "Retry-After": "60" } }),
					),
				);
			}
			return Effect.succeed(
				HttpClientResponse.fromWeb(
					req,
					new Response(JSON.stringify({ ok: true }), { status: 200 }),
				),
			);
		});

		const program = Effect.gen(function* () {
			const fiber = yield* Effect.forkChild(
				fetcher("/api/ignore-ra", "GET", {
					retries: 1,
					retryDelay: 200,
					retryJitter: "none",
					respectRetryAfter: false,
				}),
			);
			yield* TestClock.adjust(Duration.millis(200));
			return yield* Fiber.join(fiber);
		});

		const result = await Effect.runPromise(
			program.pipe(Effect.provide(Layer.merge(clientLayer, TestClock.layer()))),
		);

		expect(result).toEqual({ ok: true });
		expect(attempts).toBe(2);
	});
});

// ------------------------------------------------------------------
// End-to-end deadline
// ------------------------------------------------------------------

const jsonResponse = (
	req: HttpClientRequest.HttpClientRequest,
	status: number,
	body: unknown,
	headers?: Record<string, string>,
) =>
	HttpClientResponse.fromWeb(
		req,
		new Response(JSON.stringify(body), {
			status,
			headers: { "Content-Type": "application/json", ...headers },
		}),
	);

describe("fetcher – deadline", () => {
	it("aborts cumulative retries when deadline expires and invokes onError", async () => {
		const seenErrors: unknown[] = [];
		let attempts = 0;
		const clientLayer = makeClient((req) => {
			attempts++;
			return Effect.succeed(
				HttpClientResponse.fromWeb(
					req,
					new Response("Unavailable", { status: 503, headers: { "Retry-After": "10" } }),
				),
			);
		});

		const program = Effect.gen(function* () {
			const fiber = yield* Effect.forkChild(
				Effect.flip(
					fetcher("/api/deadline", "GET", {
						retries: 3,
						retryDelay: 1_000,
						retryJitter: "none",
						deadline: 500,
						onError: (err) => seenErrors.push(err),
					}),
				),
			);
			yield* TestClock.adjust(Duration.millis(500));
			const error = yield* Fiber.join(fiber);
			// Retries must have stopped: advancing far past any backoff adds no attempts.
			yield* TestClock.adjust(Duration.seconds(60));
			return error;
		});

		const error = await Effect.runPromise(
			program.pipe(Effect.provide(Layer.merge(clientLayer, TestClock.layer()))),
		);

		expect(error).toBeInstanceOf(FetcherError);
		expect(error.message).toBe("Request exceeded deadline");
		expect(error.status).toBe(503);
		expect(error.retryAfterMs).toBe(10_000);
		expect(attempts).toBe(1);
		expect(seenErrors.length).toBe(1);
		expect(seenErrors[0]).toBe(error);
	});

	it("fails immediately, carrying the last failure, when Retry-After outlasts the deadline", async () => {
		let attempts = 0;
		const clientLayer = makeClient((req) => {
			attempts++;
			return Effect.succeed(
				jsonResponse(req, 429, { error: "slow down" }, { "Retry-After": "30" }),
			);
		});

		// No TestClock adjustment: the failure must not wait for the deadline.
		const program = Effect.gen(function* () {
			const fiber = yield* Effect.forkChild(
				Effect.flip(
					fetcher("/api/ra-deadline", "GET", {
						retries: 3,
						retryDelay: 100,
						retryJitter: "none",
						deadline: 5_000,
					}),
				),
			);
			return yield* Fiber.join(fiber);
		});

		const error = await Effect.runPromise(
			program.pipe(Effect.provide(Layer.merge(clientLayer, TestClock.layer()))),
		);

		expect(attempts).toBe(1);
		expect(error.message).toBe("Request exceeded deadline");
		expect(error.status).toBe(429);
		expect(error.retryAfterMs).toBe(30_000);
		expect(error.responseData).toEqual({ error: "slow down" });
		expect(error.cause).toBeInstanceOf(FetcherError);
		expect((error.cause as FetcherError).status).toBe(429);
	});

	it("cuts off a first attempt that hangs past the deadline", async () => {
		let attempts = 0;
		const clientLayer = makeClient(() => {
			attempts++;
			return Effect.never;
		});

		const program = Effect.gen(function* () {
			const fiber = yield* Effect.forkChild(
				Effect.flip(
					fetcher("/api/hang", "GET", {
						retries: 3,
						retryDelay: 100,
						retryJitter: "none",
						deadline: 5_000,
					}),
				),
			);
			yield* TestClock.adjust(Duration.millis(4_999));
			expect(attempts).toBe(1);
			yield* TestClock.adjust(Duration.millis(1));
			const error = yield* Fiber.join(fiber);
			yield* TestClock.adjust(Duration.seconds(60));
			return error;
		});

		const error = await Effect.runPromise(
			program.pipe(Effect.provide(Layer.merge(clientLayer, TestClock.layer()))),
		);

		expect(error.message).toBe("Request exceeded deadline");
		expect(error.status).toBeUndefined();
		expect(attempts).toBe(1);
	});

	it("carries the last real failure when a later attempt hangs into the deadline", async () => {
		let attempts = 0;
		const clientLayer = makeClient((req) => {
			attempts++;
			if (attempts === 1) {
				return Effect.succeed(jsonResponse(req, 500, { error: "boom" }));
			}
			return Effect.never;
		});

		const program = Effect.gen(function* () {
			const fiber = yield* Effect.forkChild(
				Effect.flip(
					fetcher("/api/late-hang", "GET", {
						retries: 3,
						retryDelay: 1_000,
						retryJitter: "none",
						deadline: 5_000,
					}),
				),
			);
			yield* TestClock.adjust(Duration.millis(1_000));
			expect(attempts).toBe(2);
			yield* TestClock.adjust(Duration.millis(4_000));
			return yield* Fiber.join(fiber);
		});

		const error = await Effect.runPromise(
			program.pipe(Effect.provide(Layer.merge(clientLayer, TestClock.layer()))),
		);

		expect(error.message).toBe("Request exceeded deadline");
		expect(error.status).toBe(500);
		expect(error.responseData).toEqual({ error: "boom" });
		expect((error.cause as FetcherError).status).toBe(500);
		expect(attempts).toBe(2);
	});

	it("fails right away instead of sleeping a backoff that would end after the deadline", async () => {
		let attempts = 0;
		const clientLayer = makeClient((req) => {
			attempts++;
			return Effect.succeed(jsonResponse(req, 500, { error: "boom" }));
		});

		const program = Effect.gen(function* () {
			const fiber = yield* Effect.forkChild(
				Effect.flip(
					fetcher("/api/backoff", "GET", {
						retries: 5,
						retryDelay: 1_000,
						retryJitter: "none",
						deadline: 2_500,
					}),
				),
			);
			// Attempt 2 runs after the 1 s backoff; the next 2 s backoff would end at 3 s.
			yield* TestClock.adjust(Duration.millis(1_000));
			const error = yield* Fiber.join(fiber);
			return { error, now: yield* Clock.currentTimeMillis };
		});

		const { error, now } = await Effect.runPromise(
			program.pipe(Effect.provide(Layer.merge(clientLayer, TestClock.layer()))),
		);

		expect(attempts).toBe(2);
		expect(now).toBe(1_000);
		expect(error.message).toBe("Request exceeded deadline");
		expect(error.status).toBe(500);
		expect(error.attempt).toBe(2);
	});
});

// ------------------------------------------------------------------
// Tracing, span attributes & URL redaction
// ------------------------------------------------------------------

interface CapturedSpan {
	readonly name: string;
	readonly traceId: string;
	readonly attributes: Record<string, unknown>;
	/** `Cause.pretty` of the span's failure, when the span ended in failure. */
	readonly failure: string | undefined;
	readonly kind: string;
	readonly events: ReadonlyArray<unknown>;
}

/**
 * The fetcher's own span. Effect's `HttpClient` opens a child client span of the
 * same name for the exchange; a parent ends after its child, so ours is last.
 */
const fetcherSpan = (spans: ReadonlyArray<CapturedSpan>): CapturedSpan | undefined =>
	spans[spans.length - 1];

const makeTestTracer = (traceId: string) => {
	const spans: CapturedSpan[] = [];
	const tracer = Tracer.make({
		span(options) {
			const attributes = new Map<string, unknown>();
			const events: unknown[] = [];
			const span: Tracer.Span = {
				_tag: "Span",
				name: options.name,
				spanId: "span-1",
				traceId,
				sampled: true,
				parent: options.parent,
				annotations: options.annotations,
				status: { _tag: "Started", startTime: options.startTime },
				attributes,
				links: [...options.links],
				kind: options.kind,
				end(_endTime, exit) {
					spans.push({
						name: this.name,
						traceId: this.traceId,
						attributes: Object.fromEntries(this.attributes),
						failure: Exit.isFailure(exit) ? Cause.pretty(exit.cause) : undefined,
						kind: this.kind,
						events: [...events],
					});
				},
				attribute(key, value) {
					attributes.set(key, value);
				},
				event(...args) {
					events.push(args);
				},
				addLinks() {},
			};
			return span;
		},
	});
	return { spans, layer: Layer.succeed(Tracer.Tracer, tracer) };
};

describe("fetcher – tracing & secret redaction", () => {
	it("creates a client span named after the method with OpenTelemetry HTTP attributes", async () => {
		const { spans, layer: tracerLayer } = makeTestTracer("a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4");
		let wireUrl = "";
		const clientLayer = makeClient((req) => {
			wireUrl = req.url;
			return Effect.succeed(
				HttpClientResponse.fromWeb(
					req,
					new Response(JSON.stringify({ ok: true }), { status: 200 }),
				),
			);
		});

		await Effect.runPromise(
			fetcher(
				"https://api.example.com/items",
				"GET",
				{},
				{ api_key: "sk_secret_123", page: 2 },
			).pipe(Effect.provide(Layer.merge(clientLayer, tracerLayer))),
		);

		// The wire request still carries the real parameter value.
		expect(wireUrl).toBe("https://api.example.com/items?api_key=sk_secret_123&page=2");
		// The span redacts the secret query parameter.
		const span = fetcherSpan(spans);
		expect(span).toBeDefined();
		expect(span?.attributes["http.request.method"]).toBe("GET");
		expect(span?.attributes["url.full"]).toBe(
			"https://api.example.com/items?api_key=REDACTED&page=2",
		);
		expect(span?.attributes["http.response.status_code"]).toBe(200);
		expect(span?.kind).toBe("client");
		expect(span?.attributes["url.scheme"]).toBe("https");
		expect(span?.attributes["server.address"]).toBe("api.example.com");
		expect(span?.attributes["server.port"]).toBe(443);
		expect(span?.attributes["http.request.resend_count"]).toBeUndefined();
		expect(span?.attributes["error.type"]).toBeUndefined();
		expect(span?.failure).toBeUndefined();
		expect(spans.some((s) => s.name === "http.fetcher")).toBe(false);
	});

	it("attaches active span traceId and redacts secret query params on FetcherError", async () => {
		const { layer: tracerLayer } = makeTestTracer("11111111111111111111111111111111");
		const clientLayer = makeClient((req) =>
			Effect.succeed(
				HttpClientResponse.fromWeb(req, new Response("Rate limited", { status: 429 })),
			),
		);

		const error = await Effect.runPromise(
			Effect.flip(
				fetcher(
					"https://api.example.com/v1/search",
					"GET",
					{ redactedQueryParams: ["customSecret"] },
					{ token: "tok_secret", customSecret: "shh", q: "hello" },
				),
			).pipe(Effect.provide(Layer.merge(clientLayer, tracerLayer))),
		);

		expect(error).toBeInstanceOf(FetcherError);
		expect(error.traceId).toBe("11111111111111111111111111111111");
		expect(error.url).toBe(
			"https://api.example.com/v1/search?token=REDACTED&customSecret=REDACTED&q=hello",
		);
		expect(error.message).not.toContain("tok_secret");
		expect(error.message).not.toContain("shh");
	});

	it("prefers upstream traceparent traceId on response errors when present", async () => {
		const upstreamTraceId = "4bf92f3577b34da6a3ce929d0e0e4736";
		const clientLayer = makeClient((req) =>
			Effect.succeed(
				HttpClientResponse.fromWeb(
					req,
					new Response("Internal Error", {
						status: 500,
						headers: { traceparent: `00-${upstreamTraceId}-00f067aa0ba902b7-01` },
					}),
				),
			),
		);

		const error = await Effect.runPromise(
			Effect.flip(Effect.provide(fetcher("/api/upstream"), clientLayer)),
		);

		expect(error).toBeInstanceOf(FetcherError);
		expect(error.traceId).toBe(upstreamTraceId);
	});

	it("honours redactingEveryUrlParam for error URLs and spans while keeping wire URL intact", async () => {
		const { spans, layer: tracerLayer } = makeTestTracer("22222222222222222222222222222222");
		let wireUrl = "";
		const clientLayer = makeClient((req) => {
			wireUrl = req.url;
			return Effect.succeed(
				HttpClientResponse.fromWeb(req, new Response("Forbidden", { status: 403 })),
			);
		});

		const error = await Effect.runPromise(
			redactingEveryUrlParam(
				Effect.flip(
					fetcher("https://hooks.example.com/cb", "GET", {}, { opaque: "supersecret", id: 7 }),
				),
			).pipe(Effect.provide(Layer.merge(clientLayer, tracerLayer))),
		);

		expect(wireUrl).toBe("https://hooks.example.com/cb?opaque=supersecret&id=7");
		expect(error.url).toBe("https://hooks.example.com/cb?opaque=REDACTED&id=REDACTED");
		const span = fetcherSpan(spans);
		expect(span?.attributes["url.full"]).toBe(
			"https://hooks.example.com/cb?opaque=REDACTED&id=REDACTED",
		);
	});

	it("redacts sensitive query parameters on SSRF pre-flight rejections", async () => {
		const clientLayer = makeClient((req) =>
			Effect.succeed(HttpClientResponse.fromWeb(req, new Response("{}", { status: 200 }))),
		);

		const error = await Effect.runPromise(
			Effect.flip(
				Effect.provide(
					fetcher(
						"https://evil.example.com/steal",
						"GET",
						{ blockedHosts: ["evil.example.com"] },
						{ api_key: "top_secret" },
					),
					clientLayer,
				),
			),
		);

		expect(error).toBeInstanceOf(FetcherError);
		expect(error.url).toBe("https://evil.example.com/steal?api_key=REDACTED");
		expect(error.url).not.toContain("top_secret");
	});

	it("records explicit scheme and port in server attributes", async () => {
		const { spans, layer: tracerLayer } = makeTestTracer("33333333333333333333333333333333");
		const clientLayer = makeClient((req) => Effect.succeed(jsonResponse(req, 200, { ok: true })));

		await Effect.runPromise(
			fetcher("http://localhost:8080/health", "POST", {}, undefined, {}).pipe(
				Effect.provide(Layer.merge(clientLayer, tracerLayer)),
			),
		);

		const span = fetcherSpan(spans);
		expect(span?.attributes["url.scheme"]).toBe("http");
		expect(span?.attributes["server.address"]).toBe("localhost");
		expect(span?.attributes["server.port"]).toBe(8080);
	});

	it("sets error.type to the status code and http.request.resend_count after retries", async () => {
		const { spans, layer: tracerLayer } = makeTestTracer("44444444444444444444444444444444");
		let attempts = 0;
		const clientLayer = makeClient((req) => {
			attempts++;
			return Effect.succeed(jsonResponse(req, 500, { error: "down" }));
		});

		const program = Effect.gen(function* () {
			const fiber = yield* Effect.forkChild(
				Effect.flip(
					fetcher("https://api.example.com/flaky", "GET", {
						retries: 2,
						retryDelay: 100,
						retryJitter: "none",
					}),
				),
			);
			yield* TestClock.adjust(Duration.millis(300));
			return yield* Fiber.join(fiber);
		});

		await Effect.runPromise(
			program.pipe(Effect.provide(Layer.mergeAll(clientLayer, tracerLayer, TestClock.layer()))),
		);

		const span = fetcherSpan(spans);
		expect(attempts).toBe(3);
		expect(span?.attributes["error.type"]).toBe("500");
		expect(span?.attributes["http.request.resend_count"]).toBe(2);
		expect(span?.attributes["http.response.status_code"]).toBe(500);
		expect(span?.attributes["http.retry.attempt"]).toBeUndefined();
	});

	it("uses the error tag as error.type when no status was received", async () => {
		const { spans, layer: tracerLayer } = makeTestTracer("55555555555555555555555555555555");
		const clientLayer = makeClient((request) =>
			Effect.fail(
				new HttpClientError.HttpClientError({
					reason: new HttpClientError.TransportError({
						request,
						description: "Connection refused",
					}),
				}),
			),
		);

		await Effect.runPromise(
			Effect.flip(fetcher("https://api.example.com/dead")).pipe(
				Effect.provide(Layer.merge(clientLayer, tracerLayer)),
			),
		);

		expect(fetcherSpan(spans)?.attributes["error.type"]).toBe("FetcherTransportError");
	});

	it("never puts the response body on the span (attributes, failure status, events)", async () => {
		const { spans, layer: tracerLayer } = makeTestTracer("66666666666666666666666666666666");
		const clientLayer = makeClient((req) =>
			Effect.succeed(
				HttpClientResponse.fromWeb(
					req,
					new Response("upstream says: BODY-SECRET-xyz", { status: 500 }),
				),
			),
		);

		const error = await Effect.runPromise(
			Effect.flip(fetcher("https://api.example.com/body")).pipe(
				Effect.provide(Layer.merge(clientLayer, tracerLayer)),
			),
		);

		// The caller still gets the upstream body, in the excerpt and never the message.
		expect((error as FetcherError).bodyExcerpt).toContain("BODY-SECRET-xyz");
		expect(error.message).not.toContain("BODY-SECRET-xyz");
		const span = fetcherSpan(spans);
		expect(span?.failure).toBeDefined();
		expect(span?.failure).not.toContain("BODY-SECRET-xyz");
		expect(span?.failure).toContain("HTTP 500");
		expect(JSON.stringify(span?.attributes)).not.toContain("BODY-SECRET-xyz");
		expect(JSON.stringify(span?.events)).not.toContain("BODY-SECRET-xyz");
	});

	it("scrubs credentials from transport-error messages, URLs and spans", async () => {
		const { spans, layer: tracerLayer } = makeTestTracer("77777777777777777777777777777777");
		const clientLayer = makeClient((request) =>
			Effect.fail(
				new HttpClientError.HttpClientError({
					reason: new HttpClientError.TransportError({
						request,
						description: "Connection refused",
					}),
				}),
			),
		);

		const error = await Effect.runPromise(
			Effect.flip(
				fetcher(
					"https://api.example.com/login",
					"GET",
					{},
					{ password: "hunter2", client_secret: "cs-123", page: 2 },
				),
			).pipe(Effect.provide(Layer.merge(clientLayer, tracerLayer))),
		);

		expect(error.message).not.toContain("hunter2");
		expect(error.message).not.toContain("cs-123");
		expect(error.url).toBe(
			"https://api.example.com/login?password=REDACTED&client_secret=REDACTED&page=2",
		);
		const span = fetcherSpan(spans);
		expect(span?.attributes["url.full"]).toBe(error.url);
		expect(span?.failure ?? "").not.toContain("hunter2");
	});

	it("redacts default sensitive params and URL fragments in FetcherError.url and url.full", async () => {
		const { spans, layer: tracerLayer } = makeTestTracer("88888888888888888888888888888888");
		const clientLayer = makeClient((req) =>
			Effect.succeed(HttpClientResponse.fromWeb(req, new Response("no", { status: 403 }))),
		);

		const error = await Effect.runPromise(
			Effect.flip(
				fetcher(
					"https://app.example.com/cb?jwt=eyJabc&sort=asc#access_token=eyJxyz&token_type=bearer&expires_in=3600",
				),
			).pipe(Effect.provide(Layer.merge(clientLayer, tracerLayer))),
		);

		const expected =
			"https://app.example.com/cb?jwt=REDACTED&sort=asc#access_token=REDACTED&token_type=REDACTED&expires_in=3600";
		expect(error.url).toBe(expected);
		expect(fetcherSpan(spans)?.attributes["url.full"]).toBe(expected);
		expect(error.url).not.toContain("eyJ");
	});

	it("keeps the fragment out of the request and of the HttpClient's own span", async () => {
		const { spans, layer: tracerLayer } = makeTestTracer("99999999999999999999999999999999");
		const requestedUrls: string[] = [];
		const clientLayer = makeClient((request) => {
			requestedUrls.push(request.url);
			return Effect.fail(
				new HttpClientError.HttpClientError({
					reason: new HttpClientError.TransportError({ request, description: "connect fail" }),
				}),
			);
		});

		const error = await Effect.runPromise(
			Effect.flip(
				fetcher("https://app.example.com/cb?page=2#access_token=eyJfrag&token_type=bearer"),
			).pipe(Effect.provide(Layer.merge(clientLayer, tracerLayer))),
		);

		// A fragment is never sent on the wire, so the HttpClient never needs it.
		expect(requestedUrls).toEqual(["https://app.example.com/cb?page=2"]);
		expect(error.url).toBe(
			"https://app.example.com/cb?page=2#access_token=REDACTED&token_type=REDACTED",
		);
		expect(spans.length).toBeGreaterThan(1);
		for (const span of spans) {
			expect(JSON.stringify(span.attributes)).not.toContain("eyJfrag");
			expect(span.failure ?? "").not.toContain("eyJfrag");
			expect(JSON.stringify(span.events)).not.toContain("eyJfrag");
		}
	});

	it("redacts a relative URL with a fragment in transport error messages", async () => {
		const requestedUrls: string[] = [];
		const clientLayer = makeClient((request) => {
			requestedUrls.push(request.url);
			return Effect.fail(
				new HttpClientError.HttpClientError({
					// Some clients put the URL they were given into their own description.
					reason: new HttpClientError.TransportError({
						request,
						description: `connect fail for ${request.url}`,
					}),
				}),
			);
		});

		// With baseUrl: "" the path stays relative in a browser, so the absolute-URL
		// fallback in the scrubber cannot catch it.
		vi.stubGlobal("window", {});
		vi.stubGlobal("location", {
			href: "https://app.example.com/page",
			origin: "https://app.example.com",
			pathname: "/page",
		});
		let error: FetcherError | FetcherValidationError;
		try {
			error = await Effect.runPromise(
				Effect.flip(
					fetcher("/api/data?token=tok-secret&page=2#section", "GET", { baseUrl: "" }),
				).pipe(Effect.provide(clientLayer)),
			);
		} finally {
			vi.unstubAllGlobals();
		}

		// The fragment never reaches the client, so its error names the URL without it.
		expect(requestedUrls.every((u) => !u.includes("#"))).toBe(true);
		expect(requestedUrls.some((u) => u.includes("tok-secret"))).toBe(true);
		expect(error.message).not.toContain("tok-secret");
		expect(error.url).toBe("/api/data?token=REDACTED&page=2#section");
	});

	it("redacts a relative URL joined to the page's origin in a browser", async () => {
		const requestedUrls: string[] = [];
		const clientLayer = makeClient((request) => {
			requestedUrls.push(request.url);
			return Effect.fail(
				new HttpClientError.HttpClientError({
					reason: new HttpClientError.TransportError({
						request,
						description: `connect fail for ${request.url}`,
					}),
				}),
			);
		});

		vi.stubGlobal("window", {});
		vi.stubGlobal("location", {
			href: "https://app.example.com/page",
			origin: "https://app.example.com",
			pathname: "/page",
		});
		let error: FetcherError | FetcherValidationError;
		try {
			error = await Effect.runPromise(
				Effect.flip(fetcher("/api/data?token=tok-secret&page=2#section")).pipe(
					Effect.provide(clientLayer),
				),
			);
		} finally {
			vi.unstubAllGlobals();
		}

		expect(requestedUrls).toEqual(["https://app.example.com/api/data?token=tok-secret&page=2"]);
		expect(error.message).not.toContain("tok-secret");
		expect(error.url).toBe("https://app.example.com/api/data?token=REDACTED&page=2#section");
	});

	it("leaves a plain anchor fragment untouched in FetcherError.url", async () => {
		const clientLayer = makeClient((req) =>
			Effect.succeed(HttpClientResponse.fromWeb(req, new Response("no", { status: 403 }))),
		);

		const error = await Effect.runPromise(
			Effect.flip(fetcher("https://app.example.com/docs?page=1#section")).pipe(
				Effect.provide(clientLayer),
			),
		);

		expect(error.url).toBe("https://app.example.com/docs?page=1#section");
	});
});
