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
 *
 * SPDX-License-Identifier: Apache-2.0
 */

// `mockHttpClient`: what it records, how it answers, and that a whole call
// (delays, retries' backoff and body reads) runs on `TestClock`. Calls whose
// handler or body goes through a promise run on the real clock instead, as
// the module documents.

import { Cause, Duration, Effect, Exit, Fiber, Layer, Option, Stream } from "effect";
import { HttpBody, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { TestClock } from "effect/testing";
import { describe, expect, it } from "vitest";
import { get, head, originLimit, post } from "../src/index.js";
import {
	empty,
	hang,
	json,
	mockHttpClient,
	networkError,
	redirect,
	text,
} from "../src/testing/index.js";

//#region Helpers

const API = "https://api.test";
type AnyExit = Exit.Exit<unknown, unknown>;
type Call = Effect.Effect<unknown, unknown, HttpClient.HttpClient>;

/**
 * Runs `effects` together on a `TestClock`, first for `firstMs` and then for
 * a day, polling each after both steps. `undefined` means still running.
 */
const onTestClock = (
	effects: ReadonlyArray<Call>,
	layer: Layer.Layer<HttpClient.HttpClient>,
	firstMs = 0,
): Promise<{
	readonly early: ReadonlyArray<AnyExit | undefined>;
	readonly exits: ReadonlyArray<AnyExit | undefined>;
}> =>
	Effect.runPromise(
		Effect.gen(function* () {
			const fibers: Array<Fiber.Fiber<unknown, unknown>> = [];
			for (const effect of effects) fibers.push(yield* Effect.forkChild(effect));
			yield* TestClock.adjust(Duration.millis(firstMs));
			const early = fibers.map((fiber) => fiber.pollUnsafe());
			yield* TestClock.adjust(Duration.hours(24));
			const exits = fibers.map((fiber) => fiber.pollUnsafe());
			for (const fiber of fibers) {
				if (fiber.pollUnsafe() === undefined) yield* Effect.forkDetach(Fiber.interrupt(fiber));
			}
			return { early, exits };
		}).pipe(Effect.provide(Layer.merge(layer, TestClock.layer()))),
	);

/** One call on a `TestClock`. */
const once = async (
	effect: Call,
	layer: Layer.Layer<HttpClient.HttpClient>,
): Promise<AnyExit | undefined> => (await onTestClock([effect], layer)).exits[0];

/** One call on the real clock, for handlers and bodies that go through a promise. */
const real = (effect: Call, layer: Layer.Layer<HttpClient.HttpClient>): Promise<AnyExit> =>
	Effect.runPromise(Effect.exit(effect.pipe(Effect.provide(layer))));

const valueOf = (exit: AnyExit | undefined): unknown => {
	if (exit === undefined) throw new Error("expected the call to end, but it is still running");
	if (Exit.isFailure(exit)) throw new Error(`expected success, got ${Cause.pretty(exit.cause)}`);
	return exit.value;
};

const failureOf = (exit: AnyExit | undefined): unknown => {
	if (exit === undefined || Exit.isSuccess(exit)) return undefined;
	const reason = exit.cause.reasons[0];
	return reason !== undefined && reason._tag === "Fail" ? reason.error : undefined;
};

const defectOf = (exit: AnyExit | undefined): unknown => {
	if (exit === undefined || Exit.isSuccess(exit)) return undefined;
	const reason = exit.cause.reasons.find((each) => each._tag === "Die");
	return reason !== undefined && reason._tag === "Die" ? reason.defect : undefined;
};

const encode = (value: string): Uint8Array => new TextEncoder().encode(value);

//#endregion

//#region Recording

describe("mockHttpClient: what it records", () => {
	it("records the method, the URL without its fragment, the path and the headers", async () => {
		const mock = mockHttpClient(json({ id: 1 }));

		const exit = await once(
			get(`${API}/users/1?fields=name#top`, { headers: { "x-trace": "t1" } }),
			mock.layer,
		);

		expect(valueOf(exit)).toEqual({ id: 1 });
		expect(mock.requests).toHaveLength(1);
		expect(mock.requests[0]).toMatchObject({
			index: 0,
			method: "GET",
			url: `${API}/users/1?fields=name`,
			path: "/users/1",
			body: undefined,
			text: undefined,
			formData: undefined,
		});
		expect(mock.requests[0]?.headers["x-trace"]).toBe("t1");
	});

	it("records a JSON body, which json() parses", async () => {
		const mock = mockHttpClient(json({ id: 2 }, { status: 201 }));

		await once(post(`${API}/users`, { name: "Ada" }), mock.layer);

		const [request] = mock.requests;
		expect(request?.text).toBe('{"name":"Ada"}');
		expect(request?.json()).toEqual({ name: "Ada" });
		expect(request?.headers["content-type"]).toBe("application/json");
	});

	it("json() on a request without a body throws a TypeError", async () => {
		const mock = mockHttpClient(json(1));

		await once(get(`${API}/x`), mock.layer);

		expect(() => mock.requests[0]?.json()).toThrow("json(): the request has no body");
	});

	it("records form data as itself, a Blob and URL-encoded text as their bytes", async () => {
		const mock = mockHttpClient(empty());
		const form = new FormData();
		form.set("a", "1");

		await real(post(`${API}/form`, form), mock.layer);
		await real(
			post(`${API}/blob`, new Blob(["raw"], { type: "text/plain" }), { bodyType: "raw" }),
			mock.layer,
		);
		await real(post(`${API}/params`, { b: "2" }, { bodyType: "urlencoded" }), mock.layer);

		const [fromForm, fromBlob, fromParams] = mock.requests;
		expect(fromForm?.formData?.get("a")).toBe("1");
		expect(fromForm?.body).toBeUndefined();
		expect(fromBlob?.text).toBe("raw");
		expect(fromParams?.text).toBe("b=2");
	});

	it("gives a fresh copy of the body each time, and a frozen copy of the list", async () => {
		const mock = mockHttpClient(empty());

		await once(post(`${API}/x`, "abc", { bodyType: "text" }), mock.layer);

		const first = mock.requests[0]?.body;
		if (first !== undefined) first[0] = 0;
		expect(mock.requests[0]?.text).toBe("abc");
		expect(mock.requests[0]?.body).toEqual(encode("abc"));
		expect(Object.isFrozen(mock.requests)).toBe(true);
		expect(Object.isFrozen(mock.requests[0])).toBe(true);
	});
});

//#endregion

//#region Answers

describe("mockHttpClient: how it answers", () => {
	it("answers every request with one reply", async () => {
		const mock = mockHttpClient(json({ same: true }));

		const { exits } = await onTestClock(
			[get(`${API}/a`), get(`${API}/b`), get(`${API}/c`)],
			mock.layer,
		);

		expect(exits.map(valueOf)).toEqual([{ same: true }, { same: true }, { same: true }]);
		expect(mock.requests.map((request) => request.index).sort()).toEqual([0, 1, 2]);
	});

	it("answers a list in order, so a retry gets the next reply", async () => {
		const mock = mockHttpClient([text("busy", { status: 503 }), json({ ok: true })]);

		const exit = await once(get(`${API}/flaky`, { retries: 1 }), mock.layer);

		expect(valueOf(exit)).toEqual({ ok: true });
		expect(mock.requests.map((request) => request.path)).toEqual(["/flaky", "/flaky"]);
	});

	it("ends a request past the end of the list with a defect naming it", async () => {
		const mock = mockHttpClient([json(1)]);

		await once(get(`${API}/x`), mock.layer);
		const exit = await once(get(`${API}/x`), mock.layer);

		expect(defectOf(exit)).toBeInstanceOf(RangeError);
		expect(defectOf(exit)).toMatchObject({
			message: `mockHttpClient(): no reply left for request 1 (GET ${API}/x); the list has 1`,
		});
	});

	it("reset() starts the list over and forgets the requests", async () => {
		const mock = mockHttpClient([json("first"), json("second")]);

		await once(get(`${API}/x`), mock.layer);
		mock.reset();
		const exit = await once(get(`${API}/x`), mock.layer);

		expect(valueOf(exit)).toBe("first");
		expect(mock.requests).toHaveLength(1);
		expect(mock.requests[0]?.index).toBe(0);
	});

	it("passes the recorded request to a handler", async () => {
		const mock = mockHttpClient((request) => json({ seen: request.path, method: request.method }));

		const exit = await once(post(`${API}/echo`, { a: 1 }), mock.layer);

		expect(valueOf(exit)).toEqual({ seen: "/echo", method: "POST" });
	});

	it("takes an Effect from a handler, and its sleep runs on the TestClock", async () => {
		const mock = mockHttpClient(() => Effect.as(Effect.sleep("1 second"), json({ via: "effect" })));

		const { early, exits } = await onTestClock([get(`${API}/x`)], mock.layer, 999);

		expect(early[0]).toBeUndefined();
		expect(valueOf(exits[0])).toEqual({ via: "effect" });
	});

	it("takes a promise or a web Response from a handler", async () => {
		const fromPromise = mockHttpClient(async () => json({ via: "promise" }));
		const fromWeb = mockHttpClient(
			() =>
				new Response(JSON.stringify({ via: "web" }), {
					status: 200,
					headers: { "content-type": "application/json" },
				}),
		);

		expect(valueOf(await real(get(`${API}/x`), fromPromise.layer))).toEqual({ via: "promise" });
		expect(valueOf(await real(get(`${API}/x`), fromWeb.layer))).toEqual({ via: "web" });
	});

	it("ends the call with the handler's own error when it throws", async () => {
		const boom = new Error("boom");
		const mock = mockHttpClient(() => {
			throw boom;
		});

		expect(defectOf(await once(get(`${API}/x`), mock.layer))).toBe(boom);
	});

	it("ends the call with a defect naming the request when a handler answers with something else", async () => {
		const mock = mockHttpClient(() => 42 as never);

		const defect = defectOf(await once(get(`${API}/x`), mock.layer));

		expect(defect).toBeInstanceOf(TypeError);
		expect(defect).toMatchObject({
			message: `mockHttpClient(): the handler answered request 0 (GET ${API}/x) with 42, not a reply from json(), text(), bytes(), empty(), redirect(), networkError() or hang()`,
		});
	});

	it("ends the call with a defect naming the request when a handler answers Response.error()", async () => {
		const mock = mockHttpClient(() => Response.error());

		const defect = defectOf(await real(get(`${API}/x`), mock.layer));

		expect(defect).toBeInstanceOf(RangeError);
		expect(defect).toMatchObject({
			message: `mockHttpClient(): the handler answered request 0 (GET ${API}/x) with a Response of status 0, which cannot be sent; answer networkError() for a failed request`,
		});
	});

	it("sends a redirect for the fetcher to follow", async () => {
		const mock = mockHttpClient((request) =>
			request.path === "/old" ? redirect("/new") : json({ at: request.path }),
		);

		const exit = await once(get(`${API}/old`, { allowedHosts: ["api.test"] }), mock.layer);

		expect(valueOf(exit)).toEqual({ at: "/new" });
		expect(mock.requests.map((request) => request.path)).toEqual(["/old", "/new"]);
	});
});

//#endregion

//#region Failures and time

describe("mockHttpClient: failures and time", () => {
	it("fails a networkError() as a network error", async () => {
		const mock = mockHttpClient(networkError({ message: "ECONNRESET" }));

		expect(failureOf(await once(get(`${API}/x`, { retries: 0 }), mock.layer))).toMatchObject({
			kind: "transport",
			reason: "network",
			message: `Transport: ECONNRESET (GET ${API}/x)`,
		});
	});

	it("holds the headers back for the delay, on the TestClock", async () => {
		const mock = mockHttpClient(json({ late: true }, { delayMs: 1_000 }));

		const { early, exits } = await onTestClock([get(`${API}/x`)], mock.layer, 999);

		expect(early[0]).toBeUndefined();
		expect(valueOf(exits[0])).toEqual({ late: true });
	});

	it("holds a networkError() back for its delay too", async () => {
		const mock = mockHttpClient(networkError({ delayMs: 500 }));

		const { early, exits } = await onTestClock([get(`${API}/x`, { retries: 0 })], mock.layer, 499);

		expect(early[0]).toBeUndefined();
		expect(failureOf(exits[0])).toMatchObject({ kind: "transport", reason: "network" });
	});

	it("never answers a hang(), so the timeout ends the call", async () => {
		const mock = mockHttpClient(hang());

		expect(
			failureOf(await once(get(`${API}/x`, { timeout: 1_000, retries: 0 }), mock.layer)),
		).toMatchObject({ kind: "timeout" });
	});

	it("never ends a hanging body, so the deadline ends the call", async () => {
		const mock = mockHttpClient(json({ a: 1 }, { ending: "hang" }));

		expect(
			failureOf(await once(get(`${API}/x`, { deadline: 500, retries: 0 }), mock.layer)),
		).toMatchObject({ kind: "deadline" });
	});

	it("fails a body that is reset while it is read", async () => {
		const mock = mockHttpClient(json({ a: 1 }, { ending: "reset" }));

		const failure = failureOf(await once(get(`${API}/x`, { retries: 0 }), mock.layer));

		expect(failure).toMatchObject({ kind: "transport", reason: "body-read" });
	});

	it("counts requests in flight, as an origin limit lets them through", async () => {
		const mock = mockHttpClient(json(1, { delayMs: 100 }));
		const limit = originLimit({ concurrency: 2 });
		const calls = Array.from({ length: 5 }, (_, index) =>
			get(`${API}/${index}`, { originLimit: limit }),
		);

		const { exits } = await onTestClock(calls, mock.layer);

		expect(exits.every((exit) => exit !== undefined && Exit.isSuccess(exit))).toBe(true);
		expect(mock.peakInFlight).toBe(2);
		expect(mock.inFlight).toBe(0);
		mock.reset();
		expect(mock.peakInFlight).toBe(0);
	});

	it("ends a request whose body is over maxRequestBodyBytes with a defect", async () => {
		const mock = mockHttpClient(empty(), { maxRequestBodyBytes: 4 });

		const defect = defectOf(await once(post(`${API}/x`, "hello"), mock.layer));

		expect(defect).toBeInstanceOf(RangeError);
		expect(defect).toMatchObject({
			message: "mockHttpClient(): the request body is over maxRequestBodyBytes (4)",
		});
		expect(mock.requests).toHaveLength(0);
	});
});

//#endregion

//#region Plain HttpClient use

describe("mockHttpClient: as a plain HttpClient", () => {
	const read = Effect.gen(function* () {
		const client = yield* HttpClient.HttpClient;
		const response = yield* client.get(`${API}/x`);
		const body = yield* response.text;
		const parsed = yield* response.json;
		const buffer = yield* response.arrayBuffer;
		return { status: response.status, url: response.url, body, parsed, size: buffer.byteLength };
	});

	it("reads text, json and arrayBuffer from memory, on the TestClock", async () => {
		const mock = mockHttpClient(json({ a: 1 }, { status: 202 }));

		expect(valueOf(await once(read, mock.layer))).toEqual({
			status: 202,
			url: `${API}/x`,
			body: '{"a":1}',
			parsed: { a: 1 },
			size: 7,
		});
	});

	it("gives a HEAD response no body, whatever the reply holds", async () => {
		const mock = mockHttpClient(json({ a: 1 }));
		const program = Effect.gen(function* () {
			const client = yield* HttpClient.HttpClient;
			const response = yield* client.head(`${API}/x`);
			return { type: response.headers["content-type"], body: yield* response.text };
		});

		expect(valueOf(await once(program, mock.layer))).toEqual({
			type: "application/json",
			body: "",
		});
		const viaHead = valueOf(await once(head(`${API}/x`), mock.layer));
		expect(viaHead.data).toBeUndefined();
		expect(viaHead.headers["content-type"]).toBe("application/json");
	});

	it("keeps the body in the web response toWeb returns", async () => {
		const mock = mockHttpClient(text("same bytes"));
		const program = Effect.gen(function* () {
			const client = yield* HttpClient.HttpClient;
			const response = yield* client.get(`${API}/x`);
			const web = HttpClientResponse.toWeb(response);
			return Option.isSome(web) ? yield* Effect.promise(() => web.value.text()) : undefined;
		});

		expect(valueOf(await real(program, mock.layer))).toBe("same bytes");
	});

	it("records an Effect stream body", async () => {
		const mock = mockHttpClient(empty());
		const program = Effect.gen(function* () {
			const client = yield* HttpClient.HttpClient;
			yield* client.execute(
				HttpClientRequest.post(`${API}/upload`).pipe(
					HttpClientRequest.bodyStream(Stream.make(encode("ab"), encode("cd"))),
				),
			);
		});

		await once(program, mock.layer);

		expect(mock.requests[0]?.text).toBe("abcd");
	});

	it("fails a request whose stream body fails, as an encode error", async () => {
		const mock = mockHttpClient(empty());
		const program = Effect.gen(function* () {
			const client = yield* HttpClient.HttpClient;
			yield* client.execute(
				HttpClientRequest.post(`${API}/upload`).pipe(
					HttpClientRequest.bodyStream(Stream.fail("nope")),
				),
			);
		});

		const failure = failureOf(await once(program, mock.layer));

		expect(failure).toMatchObject({ reason: { _tag: "EncodeError" } });
		expect(mock.requests).toHaveLength(0);
	});
});

//#endregion

//#region Request bodies

describe("mockHttpClient: request bodies", () => {
	/** POSTs `body` as a raw web body through the plain client. */
	const postRaw = (body: unknown) =>
		Effect.gen(function* () {
			const client = yield* HttpClient.HttpClient;
			yield* client.execute(
				HttpClientRequest.post(`${API}/upload`).pipe(HttpClientRequest.setBody(HttpBody.raw(body))),
			);
		});

	it("counts a form's names, values and files against maxRequestBodyBytes", async () => {
		const mock = mockHttpClient(empty(), { maxRequestBodyBytes: 8 });
		const fits = new FormData();
		fits.set("a", "1234567");
		const over = new FormData();
		over.set("a", new Blob(["12345678"]));

		await real(post(`${API}/form`, fits), mock.layer);
		const defect = defectOf(await real(post(`${API}/form`, over), mock.layer));

		expect(mock.requests).toHaveLength(1);
		expect(defect).toMatchObject({
			message: "mockHttpClient(): the request body is over maxRequestBodyBytes (8)",
		});
	});

	it("keeps its own copy of a form, and gives a fresh one on each read", async () => {
		const mock = mockHttpClient(empty());
		const form = new FormData();
		form.set("a", "1");

		await real(post(`${API}/form`, form), mock.layer);
		form.set("a", "changed");
		mock.requests[0]?.formData?.set("a", "changed too");

		expect(mock.requests[0]?.formData?.get("a")).toBe("1");
	});

	it("reports a web stream over the limit even when its cancel() never settles", async () => {
		const mock = mockHttpClient(empty(), { maxRequestBodyBytes: 4 });
		let cancelled = false;
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(encode("hello"));
			},
			cancel() {
				cancelled = true;
				return new Promise<void>(() => {});
			},
		});

		const defect = defectOf(await real(postRaw(stream), mock.layer));

		expect(defect).toMatchObject({
			message: "mockHttpClient(): the request body is over maxRequestBodyBytes (4)",
		});
		expect(cancelled).toBe(true);
	});

	it("cancels the reader of a web stream body when the call is interrupted", async () => {
		const mock = mockHttpClient(empty());
		let cancelled = false;
		let pulled!: () => void;
		const reading = new Promise<void>((resolve) => {
			pulled = resolve;
		});
		// A high-water mark of 0: `pull` runs only once the mock asks to read.
		const stream = new ReadableStream<Uint8Array>(
			{
				pull() {
					pulled();
					return new Promise<void>(() => {});
				},
				cancel() {
					cancelled = true;
				},
			},
			{ highWaterMark: 0 },
		);

		await Effect.runPromise(
			Effect.gen(function* () {
				const fiber = yield* Effect.forkChild(postRaw(stream));
				yield* Effect.promise(() => reading);
				yield* Fiber.interrupt(fiber);
			}).pipe(Effect.provide(mock.layer)),
		);

		expect(cancelled).toBe(true);
		expect(mock.requests).toHaveLength(0);
	});

	it("records headers in a record with no prototype", async () => {
		const mock = mockHttpClient(empty());

		await once(get(`${API}/x`), mock.layer);

		const headers = mock.requests[0]?.headers;
		const absent: string = "constructor";
		expect(headers === undefined ? "missing" : Object.getPrototypeOf(headers)).toBeNull();
		expect(headers?.[absent]).toBeUndefined();
	});
});

//#endregion

//#region Checks

describe("mockHttpClient: checks", () => {
	it.each([
		[42, "mockHttpClient(): expected a handler function, a reply or a list of replies, got 42"],
		[
			"json",
			"mockHttpClient(): expected a handler function, a reply or a list of replies, got string",
		],
		[[], "mockHttpClient(): expected at least one reply in the list"],
		[
			[json(1), { kind: "hang" }],
			"mockHttpClient(): reply 1 in the list is object, not a reply from json(), text(), bytes(), empty(), redirect(), networkError() or hang()",
		],
	])("refuses %j as its answer", (answer, message) => {
		expect(() => mockHttpClient(answer as never)).toThrow(new TypeError(message));
	});

	it("refuses an invalid maxRequestBodyBytes, and an unknown option", () => {
		for (const max of [0, -1, 1.5, Number.NaN]) {
			expect(() => mockHttpClient(json(1), { maxRequestBodyBytes: max })).toThrow(
				`mockHttpClient(): invalid option "maxRequestBodyBytes": expected a positive integer or Infinity, got ${max}`,
			);
		}
		expect(() =>
			mockHttpClient(json(1), { maxRequestBodyBytes: Number.POSITIVE_INFINITY }),
		).not.toThrow();
		expect(() => mockHttpClient(json(1), { max: 1 } as never)).toThrow(
			'mockHttpClient(): unknown option "max": expected "maxRequestBodyBytes"',
		);
	});
});

//#endregion
