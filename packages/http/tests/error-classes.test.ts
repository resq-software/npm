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

// 4.0 reports one class per kind of failure, each a subclass of FetcherError
// with its own `_tag`. These tests drive the fetcher into every kind and check
// the class it reports, the tag `Effect.catchTag` matches on, how an error a
// custom client raises is passed on, and the deadline's `lastFailure`.

import { Cause, Duration, Effect, Exit, Fiber, Layer, Schema } from "effect";
import { HttpClient, HttpClientError, HttpClientResponse } from "effect/http";
import { TestClock } from "effect/testing";
import { describe, expect, it } from "vitest";
import { createFetcherError } from "../src/errors.js";
import {
	FetcherAbortedError,
	FetcherDeadlineError,
	FetcherError,
	type FetcherErrorKind,
	type FetcherFailure,
	type FetcherOptions,
	FetcherParseError,
	FetcherRejectedError,
	FetcherStatusError,
	FetcherTimeoutError,
	FetcherTooLargeError,
	FetcherTransportError,
	FetcherValidationError,
	fetcher,
	get,
	isFetcherError,
} from "../src/index.js";

//#region Helpers

const TARGET = "https://api.test/items";

type Reply = (
	request: Parameters<Parameters<typeof HttpClient.make>[0]>[0],
) => Effect.Effect<HttpClientResponse.HttpClientResponse, HttpClientError.HttpClientError>;

const respond =
	(body: BodyInit | null, init: ResponseInit = {}): Reply =>
	(request) =>
		Effect.succeed(HttpClientResponse.fromWeb(request, new Response(body, init)));

const json = (value: unknown, status = 200): Reply =>
	respond(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

const never: Reply = () => Effect.never;

const transportFailure: Reply = (request) =>
	Effect.fail(
		new HttpClientError.HttpClientError({
			reason: new HttpClientError.TransportError({ request, description: "socket closed" }),
		}),
	);

/** A client that fails with `error` itself, as a custom client that calls the fetcher can. */
const raising =
	(error: unknown): Reply =>
	() =>
		Effect.fail(error as HttpClientError.HttpClientError);

/** A client answering from `replies` in turn, the last one repeated, counting requests. */
const scripted = (replies: ReadonlyArray<Reply>) => {
	let sent = 0;
	const client = HttpClient.make((request) => {
		const reply = replies[Math.min(sent, replies.length - 1)];
		sent++;
		return reply === undefined ? Effect.never : reply(request);
	});
	return { layer: Layer.succeed(HttpClient.HttpClient, client), sent: () => sent };
};

/** Runs `call` on a `TestClock` advanced a day, so timers fire without real waits. */
const exitOn = <A>(
	call: Effect.Effect<A, FetcherFailure, HttpClient.HttpClient>,
	layer: Layer.Layer<HttpClient.HttpClient>,
): Promise<Exit.Exit<A, FetcherFailure>> =>
	Effect.runPromise(
		Effect.gen(function* () {
			const fiber = yield* Effect.forkChild(Effect.exit(call));
			yield* TestClock.adjust(Duration.hours(24));
			return yield* Fiber.join(fiber);
		}).pipe(Effect.provide(Layer.mergeAll(layer, TestClock.layer()))),
	);

const failureOf = <A>(exit: Exit.Exit<A, FetcherFailure>): FetcherFailure => {
	if (!Exit.isFailure(exit)) throw new Error("expected the call to fail");
	const reason = exit.cause.reasons.find((candidate) => candidate._tag === "Fail");
	if (reason === undefined)
		throw new Error(`expected a typed failure: ${Cause.pretty(exit.cause)}`);
	return reason.error;
};

const failWith = async (
	replies: ReadonlyArray<Reply>,
	options: FetcherOptions<unknown> = {},
	url = TARGET,
): Promise<FetcherFailure> =>
	failureOf(await exitOn(fetcher(url, "GET", options), scripted(replies).layer));

const SUBCLASSES = [
	FetcherStatusError,
	FetcherTimeoutError,
	FetcherDeadlineError,
	FetcherTransportError,
	FetcherParseError,
	FetcherTooLargeError,
	FetcherAbortedError,
	FetcherRejectedError,
	FetcherValidationError,
] as const;

type Subclass = (typeof SUBCLASSES)[number];

interface KindCase {
	readonly kind: FetcherErrorKind;
	readonly Class: Subclass;
	readonly fail: () => Promise<FetcherFailure>;
}

const CASES: ReadonlyArray<KindCase> = [
	{
		kind: "status",
		Class: FetcherStatusError,
		fail: () => failWith([respond("gone", { status: 404 })]),
	},
	{ kind: "timeout", Class: FetcherTimeoutError, fail: () => failWith([never], { timeout: 50 }) },
	{
		kind: "deadline",
		Class: FetcherDeadlineError,
		fail: () => failWith([never], { deadline: 100, timeout: Number.POSITIVE_INFINITY }),
	},
	{ kind: "transport", Class: FetcherTransportError, fail: () => failWith([transportFailure]) },
	{
		kind: "parse",
		Class: FetcherParseError,
		fail: () =>
			failWith([
				respond("<html>", { status: 200, headers: { "content-type": "application/json" } }),
			]),
	},
	{
		kind: "too-large",
		Class: FetcherTooLargeError,
		fail: () => failWith([respond("x".repeat(100), { status: 200 })], { maxResponseBytes: 4 }),
	},
	{
		kind: "aborted",
		Class: FetcherAbortedError,
		fail: () => failWith([json({ ok: true })], { signal: AbortSignal.abort("stop") }),
	},
	{
		kind: "rejected",
		Class: FetcherRejectedError,
		fail: () => failWith([json({ ok: true })], {}, "ftp://files.test/x"),
	},
	{
		kind: "validation",
		Class: FetcherValidationError,
		fail: async () =>
			failureOf(
				await exitOn(
					get(TARGET, { schema: Schema.Struct({ id: Schema.Number }) }),
					scripted([json({ id: "one" })]).layer,
				),
			),
	},
];

//#endregion

describe("one class per kind of failure", () => {
	describe.each(CASES)("a $kind failure", ({ kind, Class, fail }) => {
		const tag = Class.name;

		it(`is a ${tag}, and a FetcherError`, async () => {
			const error = await fail();

			expect(error).toBeInstanceOf(Class);
			expect(error).toBeInstanceOf(FetcherError);
			expect(isFetcherError(error)).toBe(true);
			for (const Other of SUBCLASSES) {
				if (Other !== Class) expect(error).not.toBeInstanceOf(Other);
			}
			expect(error.kind).toBe(kind);
		});

		it(`is tagged and named ${tag} wherever it is printed`, async () => {
			const error = await fail();

			expect(error._tag).toBe(tag);
			expect(error.name).toBe(tag);
			expect(Object.prototype.toString.call(error)).toBe(`[object ${tag}]`);
			expect(error.toString().startsWith(`${tag}: `)).toBe(true);
			expect(error.toSafeJSON()._tag).toBe(tag);
			expect(JSON.stringify(error)).toContain(`"_tag":"${tag}"`);
		});

		it(`is caught by Effect.catchTag("${tag}") and by no other tag`, async () => {
			const error = await fail();
			const failing = Effect.fail(error);

			const caught = await Effect.runPromise(
				Effect.catchIf(
					failing,
					(failure) => failure._tag === tag,
					() => Effect.succeed("caught"),
				),
			);
			expect(caught).toBe("caught");
			const byTag = await Effect.runPromise(
				// The tag is a runtime value here; each class's own tag is checked.
				Effect.catchTag(failing as Effect.Effect<never, FetcherFailure>, tag as never, () =>
					Effect.succeed("caught"),
				),
			);
			expect(byTag).toBe("caught");
			const other = SUBCLASSES.find((candidate) => candidate !== Class)?.name;
			const missed = await Effect.runPromise(
				Effect.exit(
					Effect.catchTag(failing as Effect.Effect<never, FetcherFailure>, other as never, () =>
						Effect.succeed("caught"),
					),
				),
			);
			expect(Exit.isFailure(missed)).toBe(true);
		});
	});

	it("keeps each subclass's own methods: nothing pins instances to the base prototype", async () => {
		const validation = await CASES[CASES.length - 1]?.fail();

		expect(validation).toBeInstanceOf(FetcherValidationError);
		if (validation instanceof FetcherValidationError) {
			expect(validation.getProblemsString()).toBe(validation.problems);
			expect(validation.toSafeJSON()).toMatchObject({
				kind: "validation",
				issues: validation.issues,
			});
		}
	});
});

describe("the classes built directly", () => {
	it("keeps _tag FetcherError on an error built with the base class", () => {
		const error = new FetcherError("boom", TARGET, 500);

		expect(error._tag).toBe("FetcherError");
		expect(error.name).toBe("FetcherError");
		expect(error.kind).toBe("status");
		for (const Class of SUBCLASSES) expect(error).not.toBeInstanceOf(Class);
	});

	it("fixes a subclass's kind, whatever kind its metadata names", () => {
		const error = new FetcherStatusError("HTTP 500", TARGET, 500, undefined, 1, {
			kind: "timeout",
		});

		expect(error.kind).toBe("status");
		expect(error._tag).toBe("FetcherStatusError");
	});

	it("builds the class for each kind, defaulting by status as the base class does", () => {
		expect(createFetcherError("x", TARGET, 503)).toBeInstanceOf(FetcherStatusError);
		expect(createFetcherError("x", TARGET)).toBeInstanceOf(FetcherTransportError);
		expect(
			createFetcherError("x", TARGET, undefined, undefined, 1, { kind: "aborted" }),
		).toBeInstanceOf(FetcherAbortedError);
		// A kind that is not one of the eight, from code that is not type-checked.
		const unknownKind = { kind: "bogus" } as unknown as { kind: "status" };
		expect(createFetcherError("x", TARGET, 418, undefined, 1, unknownKind)).toBeInstanceOf(
			FetcherStatusError,
		);
		expect(createFetcherError("x", TARGET, undefined, undefined, 1, unknownKind)).toBeInstanceOf(
			FetcherTransportError,
		);
	});

	it("never throws from isFetcherError, a revoked Proxy included", () => {
		const { proxy, revoke } = Proxy.revocable({}, {});
		revoke();

		expect(isFetcherError(proxy)).toBe(false);
		expect(isFetcherError({ _tag: "FetcherStatusError", kind: "status" })).toBe(false);
		expect(isFetcherError(new Error("boom"))).toBe(false);
		expect(isFetcherError(undefined)).toBe(false);
	});
});

describe("an error a custom client raises", () => {
	it("passes on as the class for its kind, as a copy", async () => {
		const inner = new FetcherError(
			"Request timed out",
			"https://inner.test/",
			undefined,
			undefined,
			2,
			{
				kind: "timeout",
				timeoutMs: 5,
			},
		);

		const error = await failWith([raising(inner)]);

		expect(error).toBeInstanceOf(FetcherTimeoutError);
		expect(error).not.toBe(inner);
		expect(error).toMatchObject({
			_tag: "FetcherTimeoutError",
			timeoutMs: 5,
			url: "https://inner.test/",
		});
	});

	it("passes a schema rejection on as a FetcherValidationError, not retried by default", async () => {
		const inner = new FetcherValidationError(
			"Response validation failed",
			"https://inner.test/",
			"id: expected number",
			{
				id: "one",
			},
		);
		const { layer, sent } = scripted([raising(inner)]);

		const error = failureOf(await exitOn(fetcher(TARGET, "GET", { retries: 2 }), layer));

		expect(error).toBeInstanceOf(FetcherValidationError);
		expect(error).not.toBe(inner);
		expect(error).toMatchObject({ kind: "validation", message: "Response validation failed" });
		expect(sent()).toBe(1);
	});

	it("copies a deadline's lastFailure once, shared with its cause", async () => {
		const last = new FetcherStatusError("HTTP 503", "https://inner.test/", 503, undefined, 2);
		const inner = new FetcherError(
			"Request exceeded deadline",
			"https://inner.test/",
			503,
			undefined,
			2,
			{
				kind: "deadline",
				deadlineMs: 500,
				cause: last,
				lastFailure: last,
			},
		);

		const error = await failWith([raising(inner)]);

		expect(error).toBeInstanceOf(FetcherDeadlineError);
		expect(error.lastFailure).toBeInstanceOf(FetcherStatusError);
		expect(error.lastFailure).not.toBe(last);
		expect(error.lastFailure).toBe(error.cause);
	});
});

describe("the deadline's lastFailure", () => {
	it("is the last attempt's failure, as its own class, and the deadline's cause", async () => {
		const error = await failWith([respond("busy", { status: 503 })], {
			deadline: 1_000,
			retries: 5,
			retryDelay: 400,
			retryJitter: "none",
		});

		expect(error).toBeInstanceOf(FetcherDeadlineError);
		expect(error.lastFailure).toBeInstanceOf(FetcherStatusError);
		expect(error.lastFailure?.status).toBe(503);
		expect(error.cause).toBe(error.lastFailure);
		expect(error.status).toBe(503);
		expect(error.toSafeJSON()).not.toHaveProperty("lastFailure");
	});

	it("is absent when the deadline ends the first attempt", async () => {
		const error = await failWith([never], { deadline: 100, timeout: Number.POSITIVE_INFINITY });

		expect(error).toBeInstanceOf(FetcherDeadlineError);
		expect(error.lastFailure).toBeUndefined();
	});

	it("is a schema rejection without lending the deadline its decoded body", async () => {
		const exit = await exitOn(
			get(TARGET, {
				schema: Schema.Struct({ id: Schema.Number }),
				deadline: 1_000,
				retries: 5,
				retryDelay: 400,
				retryJitter: "none",
				retryOn: () => true,
			}),
			scripted([json({ id: "one" })]).layer,
		);
		const error = failureOf(exit);

		expect(error).toBeInstanceOf(FetcherDeadlineError);
		expect(error.lastFailure).toBeInstanceOf(FetcherValidationError);
		expect(error.responseData).toBeUndefined();
		expect(error.status).toBeUndefined();
	});
});
