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

// `makeFetcher(defaults)` returns the verbs with `defaults` merged into each call's
// options before pre-flight. The merge is per option, and a call cannot remove a
// default's protection: host lists and redaction names combine, observer hooks
// (and `onError`) compose, signals combine. Every other option is the call's when
// it sets one.

import { getEventListeners } from "node:events";
import { Effect, Exit, Layer, Tracer } from "effect";
import { HttpClient, type HttpClientRequest, HttpClientResponse } from "effect/http";
import { describe, expect, it } from "vitest";
import {
	del,
	delResponse,
	FetcherError,
	type FetcherOptions,
	fetcher,
	type HostPattern,
	type HttpMethod,
	get,
	getResponse,
	head,
	headResponse,
	makeFetcher,
	options,
	optionsResponse,
	patch,
	patchResponse,
	post,
	postResponse,
	put,
	putResponse,
} from "../src/index.js";
import { compileDefaults, mergeDefaults } from "../src/defaults.js";
import { readOnce } from "../src/options.js";

//#region Helpers

const API = "https://api.example.test";

type Reply = (request: HttpClientRequest.HttpClientRequest, sent: number) => Response;

const json = (status: number, value: unknown, headers: Record<string, string> = {}) =>
	new Response(JSON.stringify(value), {
		status,
		headers: { "content-type": "application/json", ...headers },
	});

const OK: Reply = () => json(200, { ok: true });

/** A client that records every request it is sent. */
const recording = (reply: Reply = OK) => {
	const sent: HttpClientRequest.HttpClientRequest[] = [];
	const client = HttpClient.make((request) => {
		sent.push(request);
		return Effect.succeed(HttpClientResponse.fromWeb(request, reply(request, sent.length)));
	});
	return { sent, layer: Layer.succeed(HttpClient.HttpClient, client) };
};

const exitOf = <A, E>(
	effect: Effect.Effect<A, E, HttpClient.HttpClient>,
	layer: Layer.Layer<HttpClient.HttpClient>,
) => Effect.runPromise(Effect.exit(effect.pipe(Effect.provide(layer))));

const succeed = async <A, E>(
	effect: Effect.Effect<A, E, HttpClient.HttpClient>,
	layer: Layer.Layer<HttpClient.HttpClient>,
): Promise<A> => {
	const exit = await exitOf(effect, layer);
	if (!Exit.isSuccess(exit)) throw new Error(`expected the call to succeed: ${exit.cause}`);
	return exit.value;
};

const failure = async <A, E>(
	effect: Effect.Effect<A, E, HttpClient.HttpClient>,
	layer: Layer.Layer<HttpClient.HttpClient>,
): Promise<FetcherError> => {
	const exit = await exitOf(effect, layer);
	if (Exit.isSuccess(exit)) throw new Error("expected the call to fail");
	const error = exit.cause.reasons.find((reason) => reason._tag === "Fail")?.error;
	if (!(error instanceof FetcherError)) throw new Error(`expected a FetcherError: ${exit.cause}`);
	return error;
};

const hostOf = (request: HttpClientRequest.HttpClientRequest) => new URL(request.url).hostname;

interface EndedSpan {
	readonly name: string;
	readonly attributes: ReadonlyMap<string, unknown>;
	readonly events: ReadonlyArray<{
		readonly name: string;
		readonly attributes: Record<string, unknown> | undefined;
	}>;
}

/** A tracer that keeps every span's attributes and events, as an exporter would. */
const recordingTracer = () => {
	const ended: EndedSpan[] = [];
	const tracer = Tracer.make({
		span(options) {
			const attributes = new Map<string, unknown>();
			const events: Array<EndedSpan["events"][number]> = [];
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
				end() {
					ended.push({ name: options.name, attributes, events });
				},
				attribute(key, value) {
					attributes.set(key, value);
				},
				event(name, _startTime, eventAttributes) {
					events.push({ name, attributes: eventAttributes });
				},
				addLinks() {},
			};
			return span;
		},
	});
	return { ended, layer: Layer.succeed(Tracer.Tracer, tracer) };
};

//#endregion

describe("makeFetcher: creation", () => {
	it("returns every verb, frozen", () => {
		const client = makeFetcher();

		expect(Object.keys(client).sort()).toEqual(
			[
				"del",
				"delResponse",
				"fetcher",
				"get",
				"getResponse",
				"getStream",
				"head",
				"headResponse",
				"options",
				"optionsResponse",
				"patch",
				"patchResponse",
				"post",
				"postResponse",
				"put",
				"putResponse",
				"request",
				"requestResponse",
				"withResponse",
			].sort(),
		);
		for (const verb of Object.values(client)) expect(typeof verb).toBe("function");
		expect(Object.isFrozen(client)).toBe(true);
	});

	it.each([
		["null", null],
		["an array", []],
		["a string", "retries"],
		["a number", 3],
	])("refuses defaults that are %s", (label, defaults) => {
		expect(() => makeFetcher(defaults as never)).toThrow(
			new RegExp(`^makeFetcher: the defaults must be an options object, got ${label}$`),
		);
	});

	it("names what a refused value is, never what it holds", () => {
		expect(() => makeFetcher({ baseUrl: 42 } as never)).toThrow(
			/^makeFetcher: Invalid option "baseUrl": expected a URL or a function, got a number$/,
		);
		expect(() => makeFetcher({ respectRetryAfter: "PRIVATE" } as never)).toThrow(
			/^makeFetcher: Invalid option "respectRetryAfter": expected a boolean, got a string$/,
		);
	});

	it("refuses an option it does not know, so a misspelling cannot drop a protection", () => {
		expect(() => makeFetcher({ blockedHost: ["evil.test"] } as never)).toThrow(
			/unknown option "blockedHost"/,
		);
	});

	it.each(["schema", "responseType", "bodyType"])("refuses %s, which types one call", (name) => {
		expect(() => makeFetcher({ [name]: undefined } as never)).toThrow(
			new RegExp(`"${name}" types one call's result or body, so it is set on the call`),
		);
	});

	it("refuses an idempotency key other than true, since a key is never shared", () => {
		expect(() => makeFetcher({ idempotencyKey: "order-1" } as never)).toThrow(/"idempotencyKey"/);
		expect(() => makeFetcher({ idempotencyKey: true })).not.toThrow();
	});

	it.each([
		["retries", { retries: -1 }],
		["timeout", { timeout: Number.NaN }],
		["retryJitter", { retryJitter: "some" }],
		["validation", { validation: "strict" }],
		["tracing", { tracing: "off" }],
		["future", { future: { notAFlag: true } }],
		["signal", { signal: {} }],
		["onRetry", { onRetry: "log" }],
		["onAttemptError", { onAttemptError: 1 }],
		["onError", { onError: {} }],
		["retryOn", { retryOn: true }],
		["allowedHosts", { allowedHosts: "api.example.test" }],
		["blockedHosts", { blockedHosts: [1] }],
		["redactedQueryParams", { redactedQueryParams: [null] }],
		["headers", { headers: ["x", "y"] }],
		["originHeaders", { originHeaders: { "https://a.test/path": { "x-a": "1" } } }],
		["originHeaders", { originHeaders: { "https://a.test": "x" } }],
		["baseUrl", { baseUrl: 42 }],
		["baseUrl", { baseUrl: "ftp://files.example.test" }],
		["baseUrl", { baseUrl: "https://api.example.test/?v=1" }],
		["respectRetryAfter", { respectRetryAfter: "yes" }],
		["idempotencyKey", { idempotencyKey: false }],
	])("refuses an invalid %s, naming it", (name, defaults) => {
		expect(() => makeFetcher(defaults as never)).toThrow(TypeError);
		expect(() => makeFetcher(defaults as never)).toThrow(new RegExp(`^makeFetcher: .*"${name}"`));
	});

	it.each([false, true, { clientSpan: false }])("accepts tracing: %j", (tracing) => {
		expect(() => makeFetcher({ tracing })).not.toThrow();
	});

	it("never quotes a header value in its message", () => {
		const attempt = () =>
			makeFetcher({ headers: { authorization: "PRIVATE-VALUE", "x-n": 7 } } as never);

		expect(attempt).toThrow(TypeError);
		expect(attempt).not.toThrow(/PRIVATE-VALUE/);
	});

	it("reads each default once, when it is made", async () => {
		let reads = 0;
		const defaults = {
			get retries() {
				reads++;
				return 0;
			},
		};
		const client = makeFetcher(defaults);
		const { layer } = recording();
		await succeed(client.get(`${API}/a`), layer);
		await succeed(client.get(`${API}/b`), layer);

		expect(reads).toBe(1);
	});

	it("is not changed by later changes to the defaults", async () => {
		const blockedHosts: HostPattern[] = ["blocked.test"];
		const headers: Record<string, string> = { "x-team": "a" };
		const client = makeFetcher({ blockedHosts, headers });
		blockedHosts.length = 0;
		headers["x-team"] = "b";
		const { sent, layer } = recording();

		await expect(failure(client.get("https://blocked.test/x"), layer)).resolves.toMatchObject({
			reason: "host-blocked",
		});
		await succeed(client.get(`${API}/x`), layer);
		expect(sent[0]?.headers["x-team"]).toBe("a");
	});
});

describe("makeFetcher: options a call replaces", () => {
	it("applies a default when the call leaves the option unset", async () => {
		const client = makeFetcher({ retries: 2, retryDelay: 0 });
		const { sent, layer } = recording(() => json(503, {}));
		await failure(client.get(`${API}/x`), layer);

		expect(sent).toHaveLength(3);
	});

	it("uses the call's value instead", async () => {
		const client = makeFetcher({ retries: 2, retryDelay: 0 });
		const { sent, layer } = recording(() => json(503, {}));
		await failure(client.get(`${API}/x`, { retries: 0 }), layer);

		expect(sent).toHaveLength(1);
	});

	it("treats an option the call sets to undefined as unset", async () => {
		const client = makeFetcher({ retries: 1, retryDelay: 0 });
		const { sent, layer } = recording(() => json(503, {}));
		await failure(client.get(`${API}/x`, { retries: undefined }), layer);

		expect(sent).toHaveLength(2);
	});

	it("replaces retryOn rather than composing it", async () => {
		const seen: string[] = [];
		const client = makeFetcher({
			retries: 1,
			retryDelay: 0,
			retryOn: () => {
				seen.push("default");
				return true;
			},
		});
		const { sent, layer } = recording(() => json(503, {}));
		await failure(
			client.get(`${API}/x`, {
				retryOn: () => {
					seen.push("call");
					return false;
				},
			}),
			layer,
		);

		expect(seen).toEqual(["call"]);
		expect(sent).toHaveLength(1);
	});

	it("resolves relative paths against a default baseUrl", async () => {
		const client = makeFetcher({ baseUrl: API });
		const { sent, layer } = recording();
		await succeed(client.get("/users"), layer);

		expect(sent[0]?.url).toBe(`${API}/users`);
	});

	it("keeps two clients' defaults apart, and out of the plain verbs", async () => {
		const a = makeFetcher({ headers: { "x-client": "a" } });
		const b = makeFetcher({ headers: { "x-client": "b" } });
		const { sent, layer } = recording();
		await succeed(a.get(`${API}/x`), layer);
		await succeed(b.get(`${API}/x`), layer);
		await succeed(get(`${API}/x`), layer);

		expect(sent.map((request) => request.headers["x-client"])).toEqual(["a", "b", undefined]);
	});
});

describe("makeFetcher: headers", () => {
	it("merges names ignoring case, the call winning a clash", async () => {
		const client = makeFetcher({ headers: { Authorization: "Bearer team", "X-Team": "core" } });
		const { sent, layer } = recording();
		await succeed(
			client.get(`${API}/x`, { headers: { authorization: "Bearer user", "x-call": "1" } }),
			layer,
		);

		expect(sent[0]?.headers).toMatchObject({
			authorization: "Bearer user",
			"x-team": "core",
			"x-call": "1",
		});
	});

	it("merges a call's Headers instance too", async () => {
		const client = makeFetcher({ headers: { "x-team": "core" } });
		const { sent, layer } = recording();
		const headers = new Headers({ "X-Call": "1" }) as unknown as Record<string, string>;
		await succeed(client.get(`${API}/x`, { headers }), layer);

		expect(sent[0]?.headers).toMatchObject({ "x-team": "core", "x-call": "1" });
	});
});

describe("makeFetcher: origin headers", () => {
	const ORIGIN = "https://app.example.test";

	it("merges per origin, names ignoring case, the call winning a clash", async () => {
		const client = makeFetcher({
			originHeaders: { [ORIGIN]: { Authorization: "Bearer team", "x-team": "core" } },
		});
		const { sent, layer } = recording();
		await succeed(
			client.get(`${ORIGIN}/x`, {
				originHeaders: { [`${ORIGIN}/`]: { authorization: "Bearer user" } },
			}),
			layer,
		);

		expect(sent[0]?.headers).toMatchObject({ authorization: "Bearer user", "x-team": "core" });
	});

	it("keeps the default's headers off other origins", async () => {
		const client = makeFetcher({ originHeaders: { [ORIGIN]: { authorization: "Bearer team" } } });
		const { sent, layer } = recording();
		await succeed(client.get(`${API}/x`), layer);

		expect(sent[0]?.headers.authorization).toBeUndefined();
	});

	it("still refuses a call's invalid key", async () => {
		const client = makeFetcher({ originHeaders: { [ORIGIN]: { "x-team": "core" } } });
		const { sent, layer } = recording();
		const error = await failure(
			client.get(`${ORIGIN}/x`, { originHeaders: { [`${ORIGIN}/admin`]: { "x-a": "1" } } }),
			layer,
		);

		expect(error).toMatchObject({ kind: "rejected", reason: "invalid-option" });
		expect(sent).toHaveLength(0);
	});
});

describe("makeFetcher: host lists", () => {
	it("blocks a host either list blocks", async () => {
		const client = makeFetcher({ blockedHosts: ["blocked.test"] });
		const { sent, layer } = recording();

		await expect(
			failure(client.get("https://blocked.test/x", { blockedHosts: ["other.test"] }), layer),
		).resolves.toMatchObject({ reason: "host-blocked" });
		await expect(
			failure(client.get("https://other.test/x", { blockedHosts: ["other.test"] }), layer),
		).resolves.toMatchObject({ reason: "host-blocked" });
		expect(sent).toHaveLength(0);
	});

	it("is not unblocked by a call's empty or malformed list", async () => {
		const client = makeFetcher({ blockedHosts: ["blocked.test"] });
		const { sent, layer } = recording();

		await expect(
			failure(client.get("https://blocked.test/x", { blockedHosts: [] }), layer),
		).resolves.toMatchObject({ reason: "host-blocked" });
		await expect(
			failure(client.get("https://blocked.test/x", { blockedHosts: "x" as never }), layer),
		).resolves.toMatchObject({ reason: "host-blocked" });
		expect(sent).toHaveLength(0);
	});

	it("allows only a host on both allow-lists", async () => {
		const client = makeFetcher({ allowedHosts: ["*.example.test"] });
		const { sent, layer } = recording();
		const call = { allowedHosts: ["api.example.test", "other.test"] } as const;

		await succeed(client.get(`${API}/x`, call), layer);
		await expect(failure(client.get("https://other.test/x", call), layer)).resolves.toMatchObject({
			reason: "host-not-allowed",
		});
		await expect(
			failure(client.get("https://www.example.test/x", call), layer),
		).resolves.toMatchObject({ reason: "host-not-allowed" });
		expect(sent.map(hostOf)).toEqual(["api.example.test"]);
	});

	it("keeps the default's allow-list when the call's is empty or unset", async () => {
		const client = makeFetcher({ allowedHosts: ["api.example.test"] });
		const { layer } = recording();

		for (const call of [{}, { allowedHosts: [] }]) {
			await expect(failure(client.get("https://other.test/x", call), layer)).resolves.toMatchObject(
				{ reason: "host-not-allowed" },
			);
		}
	});

	it("checks every redirect hop against the default's lists", async () => {
		const client = makeFetcher({
			blockedHosts: ["blocked.test"],
		});
		const { sent, layer } = recording(() =>
			json(302, {}, { location: "https://blocked.test/landing" }),
		);
		const error = await failure(client.get(`${API}/x`), layer);

		expect(error.reason).toBe("redirect-refused");
		expect(sent.map(hostOf)).toEqual(["api.example.test"]);
	});
});

describe("makeFetcher: redaction", () => {
	it("redacts the names both lists give", async () => {
		const client = makeFetcher({ redactedQueryParams: ["cursor"] });
		const { layer } = recording(() => json(404, {}));
		const error = await failure(
			client.get(`${API}/x?cursor=c1&sid2=s1&page=2`, { redactedQueryParams: ["sid2"] }),
			layer,
		);

		expect(error.url).toBe(`${API}/x?cursor=REDACTED&sid2=REDACTED&page=2`);
	});

	it("keeps the default's names when the call gives none", async () => {
		const client = makeFetcher({ redactedQueryParams: ["cursor"] });
		const { layer } = recording(() => json(404, {}));
		const error = await failure(
			client.get(`${API}/x?cursor=c1`, { redactedQueryParams: [] }),
			layer,
		);

		expect(error.url).toBe(`${API}/x?cursor=REDACTED`);
	});
});

/**
 * A `GET` with a body, which pre-flight refuses. The verb's overloads
 * refuse it at the type level, so it is called through a looser signature.
 */
const fetcherWithBody = (client: ReturnType<typeof makeFetcher>, call: FetcherOptions<unknown>) =>
	(
		client.fetcher as unknown as (
			input: string,
			method: HttpMethod,
			options: FetcherOptions<unknown>,
			params: undefined,
			body: unknown,
		) => Effect.Effect<unknown, unknown, HttpClient.HttpClient>
	)(`${API}/x`, "GET", call, undefined, { secret: "PRIVATE-BODY" });

describe("makeFetcher: the deprecated future option", () => {
	it("accepts a default's flags set to true, which change nothing", async () => {
		const client = makeFetcher({ future: { bodyFreeMessages: true, strictBody: true } });
		const { layer } = recording();
		const error = await failure(fetcherWithBody(client, { future: { strictRetry: true } }), layer);

		expect(error.reason).toBe("body-not-allowed");
		expect(error.message).not.toContain("PRIVATE-BODY");
	});

	it("applies 4.0's rules to a client made without it", async () => {
		const client = makeFetcher({});
		const { layer } = recording(() => json(500, { detail: "PRIVATE-BODY" }));
		const error = await failure(client.get(`${API}/x`, { retries: 0 }), layer);

		expect(error.message).toBe("HTTP 500");
	});

	it("refuses a default's flag set to false when the client is made", () => {
		expect(() => makeFetcher({ future: { bodyFreeMessages: false } as never })).toThrow(
			new TypeError(
				'makeFetcher: Invalid option "future": future.bodyFreeMessages cannot be turned off; 4.0 always applies it, so remove the option',
			),
		);
	});

	it("refuses a call's flag set to false before sending", async () => {
		const client = makeFetcher({ future: { bodyFreeMessages: true } });
		const { sent, layer } = recording(() => json(500, { detail: "PRIVATE-BODY" }));
		const error = await failure(
			client.get(`${API}/x`, { retries: 0, future: { bodyFreeMessages: false } as never }),
			layer,
		);

		expect(error).toMatchObject({ kind: "rejected", reason: "invalid-option" });
		expect(error.message).toBe(
			'Invalid option "future": future.bodyFreeMessages cannot be turned off; 4.0 always applies it, so remove the option',
		);
		expect(sent).toHaveLength(0);
	});

	it("still refuses a call's invalid future", async () => {
		const client = makeFetcher({ future: { bodyFreeMessages: true } });
		const { sent, layer } = recording();
		const error = await failure(
			client.get(`${API}/x`, { future: { notAFlag: true } as never }),
			layer,
		);

		expect(error).toMatchObject({ kind: "rejected", reason: "invalid-option" });
		expect(sent).toHaveLength(0);
	});
});

describe("makeFetcher: hooks", () => {
	it("runs a default's observer hook first, then the call's", async () => {
		const seen: string[] = [];
		const client = makeFetcher({
			retries: 1,
			retryDelay: 0,
			onRetry: () => {
				seen.push("default onRetry");
			},
			onAttemptError: () => {
				seen.push("default onAttemptError");
			},
		});
		const { layer } = recording(() => json(503, {}));
		await failure(
			client.get(`${API}/x`, {
				onRetry: () => {
					seen.push("call onRetry");
				},
				onAttemptError: () => {
					seen.push("call onAttemptError");
				},
			}),
			layer,
		);

		expect(seen.slice(0, 4)).toEqual([
			"default onAttemptError",
			"call onAttemptError",
			"default onRetry",
			"call onRetry",
		]);
	});

	it("still runs the call's hook when the default's throws", async () => {
		const seen: string[] = [];
		const client = makeFetcher({
			retries: 1,
			retryDelay: 0,
			onRetry: () => {
				throw new Error("PRIVATE-HOOK-FAILURE");
			},
		});
		const { sent, layer } = recording(() => json(503, {}));
		const error = await failure(
			client.get(`${API}/x`, {
				onRetry: () => {
					seen.push("call");
				},
			}),
			layer,
		);

		expect(seen).toEqual(["call"]);
		expect(sent).toHaveLength(2);
		expect(error.status).toBe(503);
	});

	it("starts the call's hook without waiting for the default's promise", async () => {
		const seen: string[] = [];
		const client = makeFetcher({
			retries: 1,
			retryDelay: 0,
			onRetry: () => {
				seen.push("default start");
				return new Promise<void>((resolve) =>
					setTimeout(() => {
						seen.push("default end");
						resolve();
					}, 20),
				);
			},
		});
		const { layer } = recording(() => json(503, {}));
		await failure(
			client.get(`${API}/x`, {
				onRetry: () => {
					seen.push("call");
				},
			}),
			layer,
		);

		expect(seen).toEqual(["default start", "call", "default end"]);
	});

	it("runs both onError hooks, the default's first", async () => {
		const seen: string[] = [];
		const client = makeFetcher({ onError: () => seen.push("default") });
		const { layer } = recording(() => json(404, {}));
		await failure(client.get(`${API}/x`, { onError: () => seen.push("call") }), layer);

		expect(seen).toEqual(["default", "call"]);
	});

	it("runs the default's onError once when the call passes the same function", async () => {
		const seen: string[] = [];
		const onError = () => seen.push("shared");
		const client = makeFetcher({ onError });
		const { layer } = recording(() => json(404, {}));
		await failure(client.get(`${API}/x`, { onError }), layer);

		expect(seen).toEqual(["shared"]);
	});

	it("runs a default's onError on a pre-flight rejection", async () => {
		const seen: unknown[] = [];
		const client = makeFetcher({ onError: (error) => seen.push(error) });
		const { layer } = recording();
		await failure(client.get("https://blocked.test/x", { blockedHosts: ["blocked.test"] }), layer);

		expect(seen).toHaveLength(1);
		expect(seen[0]).toMatchObject({ reason: "host-blocked" });
	});
});

describe("makeFetcher: signals", () => {
	it("is aborted by the default's signal", async () => {
		const shutdown = new AbortController();
		shutdown.abort("shutting down");
		const client = makeFetcher({ signal: shutdown.signal });
		const { sent, layer } = recording();
		const error = await failure(client.get(`${API}/x`), layer);

		expect(error).toMatchObject({ kind: "aborted", abortReason: "shutting down" });
		expect(sent).toHaveLength(0);
	});

	it("is aborted by either signal, with that signal's reason", async () => {
		const shutdown = new AbortController();
		const client = makeFetcher({ signal: shutdown.signal });
		const call = new AbortController();
		call.abort("user left");
		const { layer } = recording();
		const error = await failure(client.get(`${API}/x`, { signal: call.signal }), layer);

		expect(error).toMatchObject({ kind: "aborted", abortReason: "user left" });
	});

	it("is aborted by the default's signal mid-call when the call has its own", async () => {
		const shutdown = new AbortController();
		const client = makeFetcher({
			signal: shutdown.signal,
			retries: 3,
			retryDelay: 60_000,
			retryJitter: "none",
		});
		const call = new AbortController();
		const { layer } = recording((_request, sent) => {
			if (sent === 1) setTimeout(() => shutdown.abort("shutting down"), 5);
			return json(503, {});
		});
		const error = await failure(client.get(`${API}/x`, { signal: call.signal }), layer);

		expect(error).toMatchObject({ kind: "aborted", abortReason: "shutting down" });
	});

	it("leaves no listener on either signal once the call ends", async () => {
		const shutdown = new AbortController();
		const call = new AbortController();
		const client = makeFetcher({ signal: shutdown.signal });
		const { layer } = recording();
		await succeed(client.get(`${API}/x`, { signal: call.signal }), layer);
		await failure(client.get(`${API}/x`, { signal: call.signal, timeout: Number.NaN }), layer);

		expect(getEventListeners(shutdown.signal, "abort")).toHaveLength(0);
		expect(getEventListeners(call.signal, "abort")).toHaveLength(0);
	});

	it("still refuses a call's invalid signal", async () => {
		const client = makeFetcher({ signal: new AbortController().signal });
		const { sent, layer } = recording();
		const error = await failure(client.get(`${API}/x`, { signal: {} as never }), layer);

		expect(error).toMatchObject({ kind: "rejected", reason: "invalid-option" });
		expect(sent).toHaveLength(0);
	});
});

describe("makeFetcher: idempotency keys", () => {
	it("makes a new key for every call, kept across its retries", async () => {
		const client = makeFetcher({ idempotencyKey: true, retries: 1, retryDelay: 0 });
		const { sent, layer } = recording((_request, count) =>
			count % 2 === 1 ? json(503, {}) : json(200, {}),
		);
		await succeed(client.post(`${API}/orders`, { a: 1 }), layer);
		await succeed(client.post(`${API}/orders`, { a: 1 }), layer);
		const keys = sent.map((request) => request.headers["idempotency-key"]);

		expect(keys).toHaveLength(4);
		expect(keys[0]).toBeTypeOf("string");
		expect(keys[0]).toBe(keys[1]);
		expect(keys[2]).toBe(keys[3]);
		expect(keys[0]).not.toBe(keys[2]);
	});

	it("uses a key the call gives", async () => {
		const client = makeFetcher({ idempotencyKey: true });
		const { sent, layer } = recording();
		await succeed(client.post(`${API}/orders`, { a: 1 }, { idempotencyKey: "order-7" }), layer);

		expect(sent[0]?.headers["idempotency-key"]).toBe("order-7");
	});
});

describe("makeFetcher: every verb", () => {
	type Call = () => Effect.Effect<unknown, unknown, HttpClient.HttpClient>;
	const strip = (request: HttpClientRequest.HttpClientRequest) => {
		const { traceparent: _t, tracestate: _s, b3: _b, ...headers } = request.headers;
		return { method: request.method, url: request.url, headers, body: request.body };
	};
	const URL_ = `${API}/items`;
	const BODY = { a: 1 };
	const client = makeFetcher();
	const pairs: ReadonlyArray<readonly [string, Call, Call]> = [
		[
			"fetcher",
			() => fetcher(URL_, "PUT", {}, { q: "1" }, BODY),
			() => client.fetcher(URL_, "PUT", {}, { q: "1" }, BODY),
		],
		["fetcher with no method", () => fetcher(URL_), () => client.fetcher(URL_)],
		["get", () => get(URL_, {}, { q: "1" }), () => client.get(URL_, {}, { q: "1" })],
		["post", () => post(URL_, BODY), () => client.post(URL_, BODY)],
		["put", () => put(URL_, BODY), () => client.put(URL_, BODY)],
		["patch", () => patch(URL_, BODY), () => client.patch(URL_, BODY)],
		["del", () => del(URL_), () => client.del(URL_)],
		["options", () => options(URL_), () => client.options(URL_)],
		["head", () => head(URL_), () => client.head(URL_)],
		["getResponse", () => getResponse(URL_), () => client.getResponse(URL_)],
		["postResponse", () => postResponse(URL_, BODY), () => client.postResponse(URL_, BODY)],
		["putResponse", () => putResponse(URL_, BODY), () => client.putResponse(URL_, BODY)],
		["patchResponse", () => patchResponse(URL_, BODY), () => client.patchResponse(URL_, BODY)],
		["delResponse", () => delResponse(URL_), () => client.delResponse(URL_)],
		["optionsResponse", () => optionsResponse(URL_), () => client.optionsResponse(URL_)],
		["headResponse", () => headResponse(URL_), () => client.headResponse(URL_)],
	];

	it.each(pairs)("%s sends and resolves as the plain verb does", async (_name, plain, bound) => {
		const a = recording();
		const b = recording();
		const fromPlain = await succeed(plain(), a.layer);
		const fromBound = await succeed(bound(), b.layer);

		expect(b.sent.map(strip)).toEqual(a.sent.map(strip));
		// The duration and trace id differ from one call to the next.
		const normalise = (value: unknown) =>
			typeof value === "object" && value !== null && "durationMs" in value
				? { ...value, durationMs: 0, traceId: "" }
				: value;
		expect(normalise(fromBound)).toEqual(normalise(fromPlain));
	});
});

describe("makeFetcher: defaults it refuses", () => {
	it.each([
		["headers", { headers: { "Idempotency-Key": "fixed" } }],
		["originHeaders", { originHeaders: { [API]: { "idempotency-key": "fixed" } } }],
	])("refuses an Idempotency-Key in %s, which every call would share", (_name, defaults) => {
		expect(() => makeFetcher(defaults)).toThrow(/idempotencyKey: true/);
	});

	it.each([
		["a name that is not a token", { "x bad": "1" }],
		["a line break in a value", { "x-a": "1\r\nx-b: 2" }],
		["the same name twice in different cases", { "X-A": "1", "x-a": "2" }],
	])("refuses headers with %s", (_label, headers) => {
		expect(() => makeFetcher({ headers })).toThrow(TypeError);
	});

	it("refuses a class instance as headers, whose own entries are not its headers", () => {
		const headers = new Headers({ "x-a": "1" }) as unknown as Record<string, string>;

		expect(() => makeFetcher({ headers })).toThrow(/"headers"/);
	});

	it("accepts defaults made with Object.create(null), or as a class with getters", async () => {
		const bare = Object.assign(Object.create(null) as object, { retries: 0 });
		class Defaults {
			get headers() {
				return { "x-team": "core" };
			}
		}
		const { sent, layer } = recording();
		await succeed(makeFetcher(bare).get(`${API}/a`), layer);
		await succeed(makeFetcher(new Defaults()).get(`${API}/b`), layer);

		expect(sent[1]?.headers["x-team"]).toBe("core");
	});

	it("refuses a misspelt getter on a class", () => {
		class Defaults {
			get blockedHost() {
				return ["evil.test"];
			}
		}

		expect(() => makeFetcher(new Defaults() as never)).toThrow(/unknown option "blockedHost"/);
	});
});

describe("makeFetcher: hardening", () => {
	it("merges into a frozen call options object", async () => {
		const client = makeFetcher({ headers: { "x-team": "core" }, retries: 0 });
		const { sent, layer } = recording();
		const call = Object.freeze({ headers: Object.freeze({ "x-call": "1" }), timeout: 5_000 });
		await succeed(client.get(`${API}/x`, call), layer);

		expect(sent[0]?.headers).toMatchObject({ "x-team": "core", "x-call": "1" });
	});

	it("does not read keys a plain call's options do not have", async () => {
		const call = new Proxy(
			{ retries: 0 },
			{
				get: (target, key) => {
					if (typeof key === "symbol") throw new Error("not an option");
					return Reflect.get(target, key);
				},
			},
		);
		const { layer } = recording();

		await expect(succeed(get(`${API}/x`, call), layer)).resolves.toEqual({ ok: true });
	});

	it("runs a hook once when the call passes the default's own function", async () => {
		let runs = 0;
		const onRetry = () => {
			runs++;
		};
		const client = makeFetcher({ retries: 1, retryDelay: 0, onRetry });
		const { layer } = recording(() => json(503, {}));
		await failure(client.get(`${API}/x`, { onRetry }), layer);

		expect(runs).toBe(1);
	});

	it("goes on when both hooks fail, sync and async", async () => {
		const client = makeFetcher({
			retries: 1,
			retryDelay: 0,
			onRetry: () => {
				throw new Error("PRIVATE-DEFAULT");
			},
		});
		const { sent, layer } = recording(() => json(503, {}));
		const error = await failure(
			client.get(`${API}/x`, { onRetry: () => Promise.reject(new Error("PRIVATE-CALL")) }),
			layer,
		);

		expect(sent).toHaveLength(2);
		expect(error.status).toBe(503);
	});

	it("runs a composed hook's Effect", async () => {
		const seen: string[] = [];
		const client = makeFetcher({ retries: 1, retryDelay: 0, onRetry: () => undefined });
		const { layer } = recording(() => json(503, {}));
		await failure(
			client.get(`${API}/x`, { onRetry: () => Effect.sync(() => seen.push("effect")) }),
			layer,
		);

		expect(seen).toEqual(["effect"]);
	});

	it("still runs the call's onError hook when the default's throws", async () => {
		const seen: string[] = [];
		const client = makeFetcher({
			onError: () => {
				throw new Error("PRIVATE-DEFAULT");
			},
		});
		const { layer } = recording(() => json(404, {}));
		const error = await failure(
			client.get(`${API}/x`, { onError: () => seen.push("call") }),
			layer,
		);

		expect(seen).toEqual(["call"]);
		expect(error.status).toBe(404);
	});

	it("redacts the default's names in a pre-flight rejection's URL", async () => {
		const client = makeFetcher({ redactedQueryParams: ["cursor"], blockedHosts: ["blocked.test"] });
		const { layer } = recording();
		const error = await failure(client.get("https://blocked.test/x?cursor=c1&page=2"), layer);

		expect(error.reason).toBe("host-blocked");
		expect(error.url).toBe("https://blocked.test/x?cursor=REDACTED&page=2");
		expect(error.message).not.toContain("c1");
	});

	it("refuses a call's own Idempotency-Key header alongside the default's idempotencyKey", async () => {
		const client = makeFetcher({ idempotencyKey: true });
		const { sent, layer } = recording();
		const error = await failure(
			client.post(`${API}/orders`, { a: 1 }, { headers: { "Idempotency-Key": "k-1" } }),
			layer,
		);

		expect(error).toMatchObject({ kind: "rejected", reason: "invalid-option" });
		expect(sent).toHaveLength(0);
	});

	it("refuses a call's infinite retries without a deadline, as the plain verb does", async () => {
		const client = makeFetcher({});
		const { sent, layer } = recording();
		const error = await failure(
			client.get(`${API}/x`, { retries: Number.POSITIVE_INFINITY }),
			layer,
		);

		expect(error).toMatchObject({ kind: "rejected", reason: "invalid-option" });
		expect(sent).toHaveLength(0);
	});

	it("uses the call's reason when both signals have already aborted", async () => {
		const shutdown = new AbortController();
		shutdown.abort("shutting down");
		const call = new AbortController();
		call.abort("user left");
		const client = makeFetcher({ signal: shutdown.signal });
		const { layer } = recording();
		const error = await failure(client.get(`${API}/x`, { signal: call.signal }), layer);

		expect(error.abortReason).toBe("user left");
	});

	it("reads a default's nested value once, when it is made", async () => {
		let reads = 0;
		const client = makeFetcher({
			validation: {
				get errors() {
					reads++;
					return "all" as const;
				},
			},
		});
		const { layer } = recording();
		await succeed(client.get(`${API}/a`), layer);
		await succeed(client.get(`${API}/b`), layer);

		expect(reads).toBe(1);
	});

	it("lets the call win a clash under a different key for the same origin", async () => {
		const client = makeFetcher({
			originHeaders: { "https://app.example.test": { Authorization: "Bearer team" } },
		});
		const { sent, layer } = recording();
		await succeed(
			client.get("https://app.example.test/x", {
				originHeaders: { "https://APP.example.test/": { AUTHORIZATION: "Bearer user" } },
			}),
			layer,
		);

		expect(sent[0]?.headers.authorization).toBe("Bearer user");
	});

	it("refuses a redirect off the default's allow-list when the call's list is empty", async () => {
		const client = makeFetcher({ allowedHosts: ["api.example.test"] });
		const { sent, layer } = recording(() => json(302, {}, { location: "https://other.test/" }));
		const error = await failure(client.get(`${API}/x`, { allowedHosts: [] }), layer);

		expect(error.reason).toBe("redirect-refused");
		expect(sent.map(hostOf)).toEqual(["api.example.test"]);
	});

	it("behaves as the plain verbs with no defaults, or empty ones", async () => {
		for (const client of [makeFetcher(), makeFetcher({}), makeFetcher(undefined)]) {
			const { sent, layer } = recording(() => json(404, { detail: "missing" }));
			const error = await failure(client.get(`${API}/x?token=t1`), layer);

			expect(error.url).toBe(`${API}/x?token=REDACTED`);
			expect(sent).toHaveLength(1);
		}
	});
});

describe("makeFetcher: a composed hook's failures on the span", () => {
	it("records each failing side once, by the hook's name, and no message", async () => {
		const { ended, layer: tracer } = recordingTracer();
		const client = makeFetcher({
			retries: 1,
			retryDelay: 0,
			onRetry: () => {
				throw new Error("PRIVATE-DEFAULT");
			},
		});
		const { layer } = recording(() => json(503, {}));
		await failure(
			client.get(`${API}/x`, { onRetry: () => Promise.reject(new Error("PRIVATE-CALL")) }),
			Layer.merge(layer, tracer),
		);
		const span = ended.filter((each) => each.name === "GET").at(-1);
		const marks = (span?.events ?? []).filter((event) => event.name === "resq.http.hook_failed");

		expect(span?.attributes.get("resq.http.hook_failed")).toBe("onRetry");
		expect(marks.map((event) => event.attributes?.["resq.http.hook"])).toEqual(["onRetry"]);
		expect(JSON.stringify({ attributes: [...(span?.attributes ?? [])], marks })).not.toMatch(
			/PRIVATE/,
		);
	});
});

describe("makeFetcher: what the mutation run asked for", () => {
	it("refuses defaults it cannot read", () => {
		const unreadable = new Proxy(
			{},
			{
				ownKeys: () => {
					throw new Error("PRIVATE-TRAP");
				},
			},
		);

		expect(() => makeFetcher(unreadable)).toThrow(/^makeFetcher: the defaults cannot be read$/);
	});

	it.each([
		["a query value", "https://a.test/?token=PRIVATE-QUERY"],
		["userinfo", "https://user:PRIVATE-PASS@a.test"],
	])("redacts %s in a refused origin key", (_label, key) => {
		const attempt = () => makeFetcher({ originHeaders: { [key]: { "x-a": "1" } } });

		expect(attempt).toThrow(/"originHeaders": the key /);
		expect(attempt).not.toThrow(/PRIVATE/);
	});

	it("merges two default keys that name the same origin", async () => {
		const client = makeFetcher({
			originHeaders: {
				[API]: { "x-a": "1" },
				"HTTPS://API.example.test:443/": { "x-b": "2" },
			},
		});
		const { sent, layer } = recording();
		await succeed(client.get(`${API}/x`), layer);

		expect(sent[0]?.headers).toMatchObject({ "x-a": "1", "x-b": "2" });
	});

	it("merges a call's headers into the default's under the same origin key", async () => {
		const client = makeFetcher({
			originHeaders: { [API]: { authorization: "Bearer team", "x-a": "1" } },
		});
		const { sent, layer } = recording();
		await succeed(
			client.get(`${API}/x`, { originHeaders: { [API]: { Authorization: "Bearer user" } } }),
			layer,
		);

		expect(sent[0]?.headers).toMatchObject({ authorization: "Bearer user", "x-a": "1" });
	});

	it("reads a call's future once, with no default future to merge", async () => {
		let reads = 0;
		const client = makeFetcher({ onError: () => undefined });
		const { layer } = recording(() => json(404, {}));
		await failure(
			client.get(`${API}/x`, {
				future: {
					get terminalOnError() {
						reads++;
						return true as const;
					},
				},
				onError: () => undefined,
			}),
			layer,
		);

		expect(reads).toBe(1);
	});

	it("gives a run the same merged value every time it reads one", () => {
		const shutdown = new AbortController();
		const client = compileDefaults({
			headers: { "x-team": "core" },
			signal: shutdown.signal,
			onRetry: () => undefined,
		});
		const call = readOnce({
			headers: { "x-call": "1" },
			signal: new AbortController().signal,
			onRetry: () => undefined,
		}).options;
		const { options, release } = mergeDefaults(call, client);

		expect(options.headers).toBe(options.headers);
		expect(options.signal).toBe(options.signal);
		expect(options.onRetry).toBe(options.onRetry);
		release();
		expect(getEventListeners(shutdown.signal, "abort")).toHaveLength(0);
	});

	it("runs both sides' Effects at once, so one can wait on the other", async () => {
		const seen: string[] = [];
		let open: () => void = () => undefined;
		const gate = new Promise<"opened">((resolve) => {
			open = () => resolve("opened");
		});
		const client = makeFetcher({
			retries: 1,
			retryDelay: 0,
			onRetry: () =>
				Effect.promise(() =>
					Promise.race([
						gate,
						new Promise<"stuck">((resolve) => setTimeout(resolve, 1_000, "stuck")),
					]),
				).pipe(Effect.map((outcome) => seen.push(`default ${outcome}`))),
		});
		const { layer } = recording((_request, count) =>
			count === 1 ? json(503, {}) : OK(_request, count),
		);
		await succeed(
			client.get(`${API}/x`, {
				onRetry: () =>
					Effect.sync(() => {
						seen.push("call");
						open();
					}),
			}),
			layer,
		);

		expect(seen).toEqual(["call", "default opened"]);
	});
});

describe("makeFetcher: a call option whose getter throws", () => {
	const shapeOf = (exit: Exit.Exit<unknown, unknown>) => {
		if (Exit.isSuccess(exit)) return "success";
		const failed = exit.cause.reasons.find((reason) => reason._tag === "Fail");
		if (failed !== undefined) {
			const error = failed.error;
			return error instanceof FetcherError ? `fail:${error.kind}:${error.reason}` : "fail:other";
		}
		return exit.cause.reasons.some((reason) => reason._tag === "Die") ? "die" : "interrupt";
	};

	it.each([
		"retries",
		"headers",
		"originHeaders",
		"signal",
		"onRetry",
		"onError",
		"future",
		"allowedHosts",
		"blockedHosts",
		"redactedQueryParams",
		"baseUrl",
	])("ends a client's call on a throwing %s as the plain verb's does", async (name) => {
		const throwing = () =>
			Object.defineProperty({}, name, {
				enumerable: true,
				get: () => {
					throw new Error("PRIVATE-GETTER");
				},
			}) as FetcherOptions<unknown>;
		const client = makeFetcher({
			retries: 0,
			headers: { "x-team": "core" },
			originHeaders: { [API]: { "x-a": "1" } },
			signal: new AbortController().signal,
			onRetry: () => undefined,
			onError: () => undefined,
			future: { strictRetry: true },
			allowedHosts: ["api.example.test"],
			blockedHosts: ["evil.test"],
			redactedQueryParams: ["cursor"],
			baseUrl: API,
		});
		const plain = recording();
		const viaClient = recording();
		const plainExit = await exitOf(get(`${API}/x`, throwing()), plain.layer);
		const clientExit = await exitOf(client.get(`${API}/x`, throwing()), viaClient.layer);

		expect(shapeOf(clientExit)).toBe(shapeOf(plainExit));
		expect(viaClient.sent).toHaveLength(plain.sent.length);
	});
});

describe("makeFetcher: one Effect run more than once", () => {
	it("merges afresh on every run and leaves no listener behind", async () => {
		const shutdown = new AbortController();
		const client = makeFetcher({ signal: shutdown.signal, idempotencyKey: true });
		const { sent, layer } = recording();
		const call = client.post(`${API}/orders`, { a: 1 }, { signal: new AbortController().signal });
		await succeed(call, layer);
		await succeed(call, layer);

		expect(sent).toHaveLength(2);
		expect(sent[0]?.headers["idempotency-key"]).not.toBe(sent[1]?.headers["idempotency-key"]);
		expect(getEventListeners(shutdown.signal, "abort")).toHaveLength(0);
	});
});
