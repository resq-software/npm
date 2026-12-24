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

// Body-free errors: the message of a status or parse failure names only what
// happened, as `toSafeJSON()`'s does, where 3.x quoted the body, and every error
// the call produces, the ones handed to hooks included, serialises
// (`JSON.stringify`) as its `toSafeJSON()`. The body stays on the
// fields callers read on purpose: `bodyExcerpt`, `responseData` and a validation
// error's `problems`. A `FetcherError` a custom client raises passes on as a
// body-free copy, leaving the client's own object as it was.

import { Cause, Duration, Effect, Exit, Fiber, Layer, Schema } from "effect";
import { HttpClient, HttpClientError, HttpClientResponse, UrlParams } from "effect/http";
import { TestClock } from "effect/testing";
import { describe, expect, it } from "vitest";
import {
	asHttpClient,
	FetcherError,
	type FetcherOptions,
	FetcherStatusError,
	FetcherValidationError,
	fetcher,
	type RequestBody,
} from "../src/index.js";

//#region Helpers

const TARGET = "https://api.test/resource";
const SECRET = "SECRET-BODY-TEXT";
const JSON_HEADERS = { "content-type": "application/json" };
const NAMED = Schema.Struct({ name: Schema.String });

type Failure = FetcherError | FetcherValidationError;

type Reply = (
	req: Parameters<Parameters<typeof HttpClient.make>[0]>[0],
) => Effect.Effect<HttpClientResponse.HttpClientResponse, HttpClientError.HttpClientError>;

const respond =
	(body: BodyInit | null, init: ResponseInit = {}): Reply =>
	(req) =>
		Effect.succeed(HttpClientResponse.fromWeb(req, new Response(body, init)));

/** Answers with each reply in turn, the last one again once they are used up. */
const inTurn = (...replies: ReadonlyArray<Reply>): Reply => {
	let sent = 0;
	return (req) => {
		const reply = replies[Math.min(sent, replies.length - 1)] ?? respond(null);
		sent += 1;
		return reply(req);
	};
};

const never: Reply = () => Effect.never;

/** Fails as a custom client provided with a cast does: with `error` itself. */
const raising =
	(error: unknown): Reply =>
	() =>
		Effect.fail(error as HttpClientError.HttpClientError);

const brokenBody = (): ReadableStream<Uint8Array> =>
	new ReadableStream<Uint8Array>({
		start: (controller) => controller.error(new Error("connection reset")),
	});

const transportFailure: Reply = (request) =>
	Effect.fail(
		new HttpClientError.HttpClientError({
			reason: new HttpClientError.TransportError({ request, cause: new Error("socket closed") }),
		}),
	);

interface Send {
	readonly method?: "GET" | "POST";
	readonly body?: RequestBody;
}

/**
 * Runs a call through `client` on a `TestClock` for a day of test time, so
 * deadlines, timeouts and backoff waits pass at once, and returns how it ended.
 */
const exitOn = (
	client: HttpClient.HttpClient,
	options: FetcherOptions<unknown>,
	send: Send = {},
): Promise<Exit.Exit<unknown, Failure>> =>
	Effect.runPromise(
		Effect.gen(function* () {
			const call =
				send.method === "POST"
					? fetcher(TARGET, "POST", options, undefined, send.body)
					: fetcher(TARGET, "GET", options);
			const fiber = yield* Effect.forkChild(Effect.exit(call));
			yield* TestClock.adjust(Duration.hours(24));
			return yield* Fiber.join(fiber);
		}).pipe(
			Effect.provide(Layer.merge(Layer.succeed(HttpClient.HttpClient, client), TestClock.layer())),
		),
	);

/** {@link exitOn} with a client that answers every request with `reply`. */
const exitOf = (
	reply: Reply,
	options: FetcherOptions<unknown>,
	send: Send = {},
): Promise<Exit.Exit<unknown, Failure>> =>
	exitOn(
		HttpClient.make((req) => reply(req)),
		options,
		send,
	);

/** The typed failure a call ended with; throws when it succeeded or died. */
const failureOf = (exit: Exit.Exit<unknown, Failure>): Failure => {
	if (!Exit.isFailure(exit)) throw new Error("expected the call to fail");
	const reason = exit.cause.reasons.find((candidate) => candidate._tag === "Fail");
	if (reason === undefined)
		throw new Error(`expected a typed failure: ${Cause.pretty(exit.cause)}`);
	return reason.error;
};

const failure = async (
	reply: Reply,
	options: FetcherOptions<unknown>,
	send: Send = {},
): Promise<Failure> => failureOf(await exitOf(reply, options, send));

const fetcherFailure = async (
	reply: Reply,
	options: FetcherOptions<unknown>,
	send: Send = {},
): Promise<FetcherError> => {
	const error = await failure(reply, options, send);
	if (!(error instanceof FetcherError))
		throw new Error(`expected a FetcherError, got ${error._tag}`);
	return error;
};

/** `JSON.stringify` and back, so objects compare as a log line would hold them. */
// biome-ignore lint/plugin/no-json-clones: the round trip is what is under test, what JSON.stringify makes of an error, not a way to copy it.
const logged = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

/** Checks that `error` reads as 4.0 would print it, with `SECRET` nowhere in it. */
const expectBodyFree = (error: Failure): void => {
	expect(error.message).toBe(error.toSafeJSON().message);
	expect(logged(error)).toEqual(logged(error.toSafeJSON()));
	expect(JSON.stringify(error)).not.toContain(SECRET);
	expect(String(error)).not.toContain(SECRET);
	expect(error.stack ?? "").not.toContain(SECRET);
	// Not a field: it is how the error serialises, never part of what it holds.
	expect(Object.keys(error)).not.toContain("toJSON");
};

const circular: Record<string, unknown> = {};
circular.self = circular;

/** One call for each way a call can fail, each with `SECRET` in any body it reads. */
const KINDS: ReadonlyArray<
	readonly [string, Reply, FetcherOptions<unknown>, Send, Failure["kind"]]
> = [
	["status", respond(`oops ${SECRET}`, { status: 503 }), {}, {}, "status"],
	["status 429", respond(`slow down ${SECRET}`, { status: 429 }), {}, {}, "status"],
	[
		"status with a JSON body",
		respond(JSON.stringify({ error: SECRET }), { status: 400, headers: JSON_HEADERS }),
		{},
		{},
		"status",
	],
	[
		"parse",
		respond(`<html>${SECRET}</html>`, { status: 200, headers: { "content-type": "text/html" } }),
		{},
		{},
		"parse",
	],
	[
		"validation",
		respond(JSON.stringify({ name: 5, note: SECRET }), { status: 200, headers: JSON_HEADERS }),
		{ schema: NAMED },
		{},
		"validation",
	],
	[
		"too-large",
		respond(`${"x".repeat(64)}${SECRET}`, { status: 200 }),
		{ maxResponseBytes: 16 },
		{},
		"too-large",
	],
	["transport", transportFailure, {}, {}, "transport"],
	// A fresh stream per request: a read one cannot be read again.
	["body-read", (req) => respond(brokenBody(), { status: 200 })(req), {}, {}, "transport"],
	[
		"redirect refusal",
		respond(null, { status: 302, headers: { location: `https://blocked.test/${SECRET}` } }),
		{ blockedHosts: ["blocked.test"] },
		{},
		"rejected",
	],
	["timeout", never, { timeout: 1_000 }, {}, "timeout"],
	[
		"deadline",
		respond(`oops ${SECRET}`, { status: 503 }),
		{ retries: 3, retryDelay: 1_000, retryJitter: "none", deadline: 500 },
		{},
		"deadline",
	],
	["aborted", never, { signal: AbortSignal.abort("stop") }, {}, "aborted"],
	["rejected in pre-flight", never, { retries: -1 }, {}, "rejected"],
	[
		"rejected body",
		never,
		{},
		{ method: "POST", body: circular as unknown as RequestBody },
		"rejected",
	],
];

//#endregion

//#region Messages

describe("body-free errors: messages", () => {
	it("names only the status of a non-2xx response", async () => {
		const error = await fetcherFailure(respond(`oops ${SECRET}`, { status: 503 }), {});

		expect(error.message).toBe("HTTP 503");
	});

	it("names only the status of a 429, as toSafeJSON() does", async () => {
		const error = await fetcherFailure(respond(SECRET, { status: 429 }), {});

		expect(error.message).toBe("HTTP 429");
	});

	it("names the status and content type of a 2xx body that is not JSON", async () => {
		const reply = respond(`<html>${SECRET}</html>`, {
			status: 200,
			headers: { "content-type": "text/html" },
		});

		const error = await fetcherFailure(reply, {});

		expect(error.message).toBe("Response is not valid JSON (status 200, content-type text/html)");
	});

	it("names only the status when the body has no content type", async () => {
		const error = await fetcherFailure(
			respond(new TextEncoder().encode(`not json ${SECRET}`), { status: 200 }),
			{},
		);

		expect(error.message).toBe("Response is not valid JSON (status 200)");
	});

	it("names the capped content type, as toSafeJSON() does", async () => {
		const contentType = `text/plain; note=${"x".repeat(400)}`;

		const error = await fetcherFailure(
			respond(`not json ${SECRET}`, { status: 200, headers: { "content-type": contentType } }),
			{},
		);

		expect(error.contentType).not.toBe(contentType);
		expect(error.message).toBe(
			`Response is not valid JSON (status 200, content-type ${error.contentType})`,
		);
		expect(error.message).toBe(error.toSafeJSON().message);
	});

	it("names only the status when the content type is blank", async () => {
		const error = await fetcherFailure(
			respond(`not json ${SECRET}`, { status: 200, headers: { "content-type": "   " } }),
			{},
		);

		expect(error.message).toBe("Response is not valid JSON (status 200)");
		expect(error.message).toBe(error.toSafeJSON().message);
	});

	it.each(KINDS)(
		"matches toSafeJSON() for a %s failure",
		async (_label, reply, options, send, kind) => {
			const error = await failure(reply, { ...options }, send);

			expect(error.kind).toBe(kind);
			expect(error.message).toBe(error.toSafeJSON().message);
			expect(error.message).not.toContain(SECRET);
		},
	);

	it("keeps the body off String(error), the stack and Cause.pretty, causes included", async () => {
		const options = { retries: 3, retryDelay: 1_000, retryJitter: "none", deadline: 500 } as const;
		const reply = respond(`oops ${SECRET}`, { status: 503 });

		const exit = await exitOf(reply, options);

		// A deadline error keeps the last attempt's error as its cause.
		const error = failureOf(exit);
		expect(error.kind).toBe("deadline");
		expect(error instanceof FetcherError && error.cause).toBeInstanceOf(FetcherError);
		expect(Exit.isFailure(exit) && Cause.pretty(exit.cause)).not.toContain(SECRET);
		expect(String(error)).not.toContain(SECRET);
	});
});

//#endregion

//#region Serialisation

describe("body-free errors: serialisation", () => {
	it.each(KINDS)(
		"serialises a %s failure as its toSafeJSON()",
		async (_label, reply, options, send, kind) => {
			const error = await failure(reply, { ...options }, send);

			expect(error.kind).toBe(kind);
			expectBodyFree(error);
		},
	);

	it("keeps the body on bodyExcerpt and responseData", async () => {
		const body = JSON.stringify({ error: SECRET });

		const error = await fetcherFailure(respond(body, { status: 400, headers: JSON_HEADERS }), {});

		expect(error.bodyExcerpt).toBe(body);
		expect(error.responseData).toEqual({ error: SECRET });
	});

	it("keeps the decoded body on a validation failure's responseData", async () => {
		const error = await failure(
			respond(JSON.stringify({ name: 5, note: SECRET }), { status: 200, headers: JSON_HEADERS }),
			{ schema: NAMED },
		);

		expect(error).toBeInstanceOf(FetcherValidationError);
		expect(error instanceof FetcherValidationError && error.responseData).toEqual({
			name: 5,
			note: SECRET,
		});
		expect(logged(error)).not.toHaveProperty("responseData");
		expect(logged(error)).not.toHaveProperty("problems");
	});
});

//#endregion

//#region Hooks

/**
 * What a hook saw, read while the hook ran. A hook that logs at once sees the
 * error as it is then; marking the same object later must not count.
 */
interface Seen {
	readonly hook: string;
	readonly error: unknown;
	/** `JSON.stringify(error)` inside the hook. */
	readonly logged: string;
	/** `JSON.stringify(error.toSafeJSON())` inside the hook. */
	readonly safe: string | undefined;
	readonly message: string | undefined;
	readonly keys: ReadonlyArray<string>;
}

const observe =
	(hook: string, seen: Seen[]) =>
	(error: unknown): void => {
		const known = error instanceof FetcherError || error instanceof FetcherValidationError;
		seen.push({
			hook,
			error,
			logged: JSON.stringify(error),
			safe: known ? JSON.stringify(error.toSafeJSON()) : undefined,
			message: error instanceof Error ? error.message : undefined,
			keys: typeof error === "object" && error !== null ? Object.keys(error) : [],
		});
	};

/** Checks that every error a hook saw was body-free while the hook ran. */
const expectSeenBodyFree = (seen: ReadonlyArray<Seen>): void => {
	for (const entry of seen) {
		expect(entry.safe, entry.hook).toBeDefined();
		expect(entry.logged, entry.hook).toBe(entry.safe);
		expect(entry.logged, entry.hook).not.toContain(SECRET);
		expect(entry.message, entry.hook).not.toContain(SECRET);
		expect(entry.keys, entry.hook).not.toContain("toJSON");
	}
};

describe("body-free errors: errors handed to hooks", () => {
	it("hands body-free errors to onAttemptError, onRetry and onError", async () => {
		const seen: Seen[] = [];

		const exit = await exitOf(respond(`oops ${SECRET}`, { status: 503 }), {
			retries: 1,
			retryDelay: 10,
			retryJitter: "none",
			onAttemptError: observe("onAttemptError", seen),
			onRetry: ({ error }) => observe("onRetry", seen)(error),
			onError: observe("onError", seen),
		});

		expect(seen.map(({ hook }) => hook)).toEqual([
			"onAttemptError",
			"onRetry",
			"onAttemptError",
			"onError",
		]);
		expect(seen.at(-1)?.error).toBe(failureOf(exit));
		expectSeenBodyFree(seen);
	});

	it("hands a body-free error to onError once, after the last attempt", async () => {
		const seen: Seen[] = [];

		const exit = await exitOf(inTurn(respond(`oops ${SECRET}`, { status: 503 })), {
			retries: 2,
			retryDelay: 10,
			retryJitter: "none",
			onError: observe("onError", seen),
		});

		expect(seen.map(({ error }) => error)).toEqual([failureOf(exit)]);
		expectSeenBodyFree(seen);
	});

	it("hands a body-free schema failure to onError once", async () => {
		const seen: Seen[] = [];

		const exit = await exitOf(
			respond(JSON.stringify({ name: 5, note: SECRET }), { status: 200, headers: JSON_HEADERS }),
			{
				schema: NAMED,
				onError: observe("onError", seen),
			},
		);

		expect(seen.map(({ error }) => error)).toEqual([failureOf(exit)]);
		expectSeenBodyFree(seen);
	});

	it.each([
		["a pre-flight rejection", { retries: -1 }, {}],
		[
			"a body that cannot be encoded",
			{},
			{ method: "POST", body: circular as unknown as RequestBody },
		],
	] as const)("hands %s to onError body-free", async (_label, options, send) => {
		const seen: Seen[] = [];

		await exitOf(never, { ...options, onError: observe("onError", seen) }, send);

		expect(seen).toHaveLength(1);
		expectSeenBodyFree(seen);
	});

	it("hands a timeout, the deadline and an abort to the hooks body-free", async () => {
		const controller = new AbortController();
		const seen: Seen[] = [];

		await exitOf(never, {
			timeout: 1_000,
			retries: 1,
			retryDelay: 10,
			retryJitter: "none",
			onAttemptError: observe("onAttemptError", seen),
			onRetry: ({ error }) => observe("onRetry", seen)(error),
			onError: observe("onError", seen),
		});
		await exitOf(never, {
			timeout: 1_000,
			deadline: 500,
			onError: observe("onError", seen),
		});
		controller.abort("stop");
		await exitOf(never, {
			signal: controller.signal,
			onError: observe("onError", seen),
		});

		expect(seen.map(({ error }) => (error as Failure).kind)).toEqual([
			"timeout",
			"timeout",
			"timeout",
			"timeout",
			"deadline",
			"aborted",
		]);
		expectSeenBodyFree(seen);
	});
});

//#endregion

//#region Errors a custom client raises

/** A status failure as 3.x built it, quoting the body, as a custom client still may. */
const quoting = (): FetcherError =>
	new FetcherError(`HTTP 503: oops ${SECRET}`, "https://inner.test/", 503, { note: SECRET }, 2, {
		kind: "status",
		traceId: "inner-trace",
		retryAfterMs: 1_000,
		bodyExcerpt: `oops ${SECRET}`,
	});

/** Checks that the fetcher left `error`, the caller's own object, as it was. */
const expectUntouched = (error: FetcherError, message: string): void => {
	expect(error.message).toBe(message);
	expect(Object.hasOwn(error, "toJSON")).toBe(false);
	expect(JSON.stringify(error)).toContain(SECRET);
};

describe("body-free errors: errors a custom client raises", () => {
	it("hands on a body-free copy, keeping every field and leaving the client's error as it was", async () => {
		const inner = quoting();
		const seen: Seen[] = [];

		const error = await fetcherFailure(raising(inner), {
			onAttemptError: observe("onAttemptError", seen),
			onError: observe("onError", seen),
		});

		expect(error).not.toBe(inner);
		expect(error.message).toBe("HTTP 503");
		expectBodyFree(error);
		expect(error).toMatchObject({
			kind: "status",
			url: "https://inner.test/",
			status: 503,
			attempt: 2,
			traceId: "inner-trace",
			retryAfterMs: 1_000,
			responseData: { note: SECRET },
			bodyExcerpt: `oops ${SECRET}`,
		});
		expect(seen.map(({ hook }) => hook)).toEqual(["onAttemptError", "onError"]);
		for (const entry of seen) expect(entry.error).toBe(error);
		expectSeenBodyFree(seen);
		expectUntouched(inner, `HTTP 503: oops ${SECRET}`);
	});

	it("hands on a copy of a nested call's error through asHttpClient", async () => {
		const upstream = HttpClient.make((req) => respond(`oops ${SECRET}`, { status: 503 })(req));
		let nested: unknown;
		const client = asHttpClient(
			HttpClient.transform(upstream, () =>
				fetcher("https://inner.test/token", "GET", {}).pipe(
					Effect.tapError((error) =>
						Effect.sync(() => {
							nested = error;
						}),
					),
					Effect.provideService(HttpClient.HttpClient, upstream),
					Effect.flatMap(() => Effect.die("the nested call should fail")),
				),
			),
		);

		const exit = await exitOn(client, {});

		const error = failureOf(exit);
		expect(nested).toBeInstanceOf(FetcherError);
		expect(error).not.toBe(nested);
		expect(error).toMatchObject({ kind: "status", status: 503, message: "HTTP 503" });
		expectBodyFree(error);
		expect(Exit.isFailure(exit) && Cause.pretty(exit.cause)).not.toContain(SECRET);
		// The nested call's own error is body-free already, and left as it was.
		expect(nested instanceof FetcherError && nested.message).toBe("HTTP 503");
		expect(nested instanceof FetcherError && nested.toSafeJSON().message).toBe("HTTP 503");
	});

	it("hands on a frozen error as a typed failure, not a defect", async () => {
		const inner = Object.freeze(quoting());

		const error = await fetcherFailure(raising(inner), {});

		expect(error.message).toBe("HTTP 503");
		expectBodyFree(error);
		expect(Object.isFrozen(inner)).toBe(true);
		expectUntouched(inner, `HTTP 503: oops ${SECRET}`);
	});

	it("copies a FetcherError in the cause chain the same way", async () => {
		const cause = quoting();
		const inner = new FetcherError(
			"Request exceeded deadline",
			"https://inner.test/",
			503,
			undefined,
			3,
			{
				kind: "deadline",
				deadlineMs: 500,
				cause,
			},
		);

		const exit = await exitOf(raising(inner), {});

		const error = failureOf(exit);
		expect(error).toMatchObject({
			kind: "deadline",
			message: "Request exceeded deadline",
			deadlineMs: 500,
		});
		const copied = error instanceof FetcherError ? error.cause : undefined;
		expect(copied).toBeInstanceOf(FetcherError);
		expect(copied).not.toBe(cause);
		if (copied instanceof FetcherError) {
			expect(copied.message).toBe("HTTP 503");
			expect(copied.responseData).toEqual({ note: SECRET });
			expectBodyFree(copied);
		}
		expect(Exit.isFailure(exit) && Cause.pretty(exit.cause)).not.toContain(SECRET);
		expect(inner.cause).toBe(cause);
		expectUntouched(cause, `HTTP 503: oops ${SECRET}`);
	});

	it("keeps a cause that is not a FetcherError as it is", async () => {
		const cause = new Error("socket closed");
		const inner = new FetcherError(
			"connection failed",
			"https://inner.test/",
			undefined,
			undefined,
			1,
			{
				kind: "transport",
				cause,
			},
		);

		const error = await fetcherFailure(raising(inner), { retries: 0 });

		expect(error).not.toBe(inner);
		expect(error.cause).toBe(cause);
		expect(error.message).toBe("connection failed");
	});

	it("cuts a cause chain that loops back", async () => {
		const first = new FetcherError(`HTTP 503: ${SECRET}`, TARGET, 503, undefined, 1, {
			kind: "status",
		});
		const second = new FetcherError("Request exceeded deadline", TARGET, 503, undefined, 1, {
			kind: "deadline",
			cause: first,
		});
		Object.defineProperty(first, "cause", { value: second, configurable: true, writable: true });

		const error = await fetcherFailure(raising(second), {});

		expect(error.message).toBe("Request exceeded deadline");
		const copied = error.cause;
		expect(copied).toBeInstanceOf(FetcherError);
		expect(copied instanceof FetcherError && copied.message).toBe("HTTP 503");
		expect(copied instanceof FetcherError && copied.cause).toBeUndefined();
	});

	it("keeps a failure reached twice without a loop, as one copy", async () => {
		const last = new FetcherStatusError(`HTTP 503: ${SECRET}`, TARGET, 503, undefined, 2);
		const wrapper = new FetcherError(`HTTP 502: ${SECRET}`, TARGET, 502, undefined, 2, {
			kind: "status",
			cause: last,
		});
		const deadline = new FetcherError("Request exceeded deadline", TARGET, 503, undefined, 2, {
			kind: "deadline",
			deadlineMs: 500,
			cause: wrapper,
			lastFailure: last,
		});

		const error = await fetcherFailure(raising(deadline), {});

		const copiedWrapper = error.cause;
		expect(copiedWrapper).toBeInstanceOf(FetcherError);
		expect(copiedWrapper instanceof FetcherError && copiedWrapper.message).toBe("HTTP 502");
		const copiedLast = error.lastFailure;
		expect(copiedLast).toBeInstanceOf(FetcherError);
		expect(copiedLast?.message).toBe("HTTP 503");
		expect(copiedLast).not.toBe(last);
		expect(copiedWrapper instanceof FetcherError && copiedWrapper.cause).toBe(copiedLast);
		expect(JSON.stringify(error)).not.toContain(SECRET);
		expect(deadline.lastFailure).toBe(last);
		expect(wrapper.cause).toBe(last);
	});

	it("cuts a lastFailure that loops back", async () => {
		const first = new FetcherStatusError(`HTTP 503: ${SECRET}`, TARGET, 503, undefined, 1);
		const second = new FetcherError("Request exceeded deadline", TARGET, 503, undefined, 1, {
			kind: "deadline",
			cause: first,
			lastFailure: first,
		});
		Object.defineProperty(first, "lastFailure", {
			value: second,
			configurable: true,
			writable: true,
		});

		const error = await fetcherFailure(raising(second), {});

		const copied = error.lastFailure;
		expect(copied).toBeInstanceOf(FetcherError);
		expect(copied?.message).toBe("HTTP 503");
		expect(error.cause).toBe(copied);
		expect(copied?.lastFailure).toBeUndefined();
	});
});

describe("body-free errors: the URLs of errors a custom client raises", () => {
	const HIDDEN = "hidden-ref-value";
	const REDACTING: FetcherOptions<unknown> = { redactedQueryParams: ["tenant_ref"] };

	// A nested call made in this call's send step inherits the names this call
	// redacts (its fiber's `UrlParams.CurrentRedactedNames`); one that resets them,
	// or an error built elsewhere, does not, and is redacted on the way out.
	it("redacts a nested call's URL as this call redacts its own, through asHttpClient", async () => {
		const upstream = HttpClient.make((req) =>
			respond(JSON.stringify({ wrong: 1 }), { status: 200, headers: JSON_HEADERS })(req),
		);
		let nested: unknown;
		const client = asHttpClient(
			HttpClient.transform(upstream, () =>
				fetcher(`https://inner.test/x?tenant_ref=${HIDDEN}&keep=1`, "GET", {
					schema: NAMED,
				}).pipe(
					Effect.tapError((error) =>
						Effect.sync(() => {
							nested = error;
						}),
					),
					Effect.provideService(HttpClient.HttpClient, upstream),
					Effect.provideService(UrlParams.CurrentRedactedNames, []),
					Effect.flatMap(() => Effect.die("the nested call should fail")),
				),
			),
		);

		const error = failureOf(await exitOn(client, REDACTING));

		expect(error).toBeInstanceOf(FetcherValidationError);
		expect(error.url).toContain("keep=1");
		expect(error.url).not.toContain(HIDDEN);
		expect(JSON.stringify(error)).not.toContain(HIDDEN);
		// The nested call redacts only what it was told to: its own error keeps the value.
		expect(nested instanceof FetcherError && nested.url).toContain(HIDDEN);
	});

	it("redacts the url, location and message of the error and of each FetcherError it nests", async () => {
		const cause = new FetcherStatusError(
			"HTTP 503",
			`https://inner.test/a?tenant_ref=${HIDDEN}`,
			503,
			undefined,
			1,
		);
		const location = `https://elsewhere.test/b?tenant_ref=${HIDDEN}&keep=1`;
		const inner = new FetcherError(
			`Redirect to ${location} refused`,
			`https://inner.test/c?tenant_ref=${HIDDEN}`,
			302,
			undefined,
			1,
			{ kind: "rejected", reason: "redirect-refused", location, cause },
		);

		const error = await fetcherFailure(raising(inner), REDACTING);

		expect(error.kind).toBe("rejected");
		expect(error.url).not.toContain(HIDDEN);
		expect(error.location).toContain("keep=1");
		expect(error.location).not.toContain(HIDDEN);
		expect(error.message).toContain("https://elsewhere.test/b?");
		expect(error.message).not.toContain(HIDDEN);
		const copiedCause = error.cause;
		expect(copiedCause).toBeInstanceOf(FetcherStatusError);
		expect(copiedCause instanceof FetcherError && copiedCause.url).not.toContain(HIDDEN);
		expect(JSON.stringify(error)).not.toContain(HIDDEN);
		expect(inner.url).toContain(HIDDEN);
		expect(inner.location).toContain(HIDDEN);
		expect(cause.url).toContain(HIDDEN);
	});

	it("leaves a URL this call has no reason to redact as it is", async () => {
		const url = "https://inner.test/d?tenant_ref=visible&keep=1";
		const inner = new FetcherStatusError("HTTP 503", url, 503, undefined, 1);

		const error = await fetcherFailure(raising(inner), {});

		expect(error.url).toBe(url);
	});
});

//#endregion
