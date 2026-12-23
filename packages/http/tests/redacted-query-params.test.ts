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

// `redactedQueryParams` is read before anything else a run redacts, so a
// mistaken list used to die as a defect in every verb. It is now checked like
// any other option: refused as `invalid-option`, before anything is sent, with
// the refusal still redacted by every other name and passed to `onError`. The
// rejection path also reads `onError` inside a guard, so an `onError` getter
// that throws cannot turn a rejection into a defect.

import { Effect, Exit, Layer } from "effect";
import { HttpClient, type HttpClientRequest, HttpClientResponse } from "effect/http";
import { describe, expect, it } from "vitest";
import {
	del,
	FetcherError,
	type FetcherValidationError,
	fetcher,
	get,
	getResponse,
	head,
	makeFetcher,
	post,
	request,
} from "../src/index.js";

//#region Helpers

const URL_ = "https://api.test/resource";
/** Text that stands in for a secret, so tests can show it is not quoted. */
const MARKER = "PRIVATE-QUERY-TEXT";

type AnyEffect = Effect.Effect<
	unknown,
	FetcherError | FetcherValidationError,
	HttpClient.HttpClient
>;

/** Runs `effect` against a client that records every request and answers `status`. */
const run = async (effect: AnyEffect, status = 200) => {
	const sent: HttpClientRequest.HttpClientRequest[] = [];
	const client = HttpClient.make((sending) => {
		sent.push(sending);
		return Effect.succeed(
			HttpClientResponse.fromWeb(
				sending,
				new Response("{}", { status, headers: { "content-type": "application/json" } }),
			),
		);
	});
	const exit = await Effect.runPromise(
		Effect.exit(effect.pipe(Effect.provide(Layer.succeed(HttpClient.HttpClient, client)))),
	);
	return { exit, sent };
};

/** The typed `FetcherError` of `exit`; throws when it succeeded or died. */
const failureOf = (exit: Exit.Exit<unknown, unknown>): FetcherError => {
	if (!Exit.isFailure(exit)) throw new Error("expected the call to fail");
	const reason = exit.cause.reasons.find((candidate) => candidate._tag === "Fail");
	if (reason?._tag !== "Fail") throw new Error(`expected a typed failure, not ${exit.cause}`);
	if (!(reason.error instanceof FetcherError)) throw new Error("expected a FetcherError");
	return reason.error;
};

/** Every entry point, given `url` and `options` as a JavaScript caller would. */
const CALLS: ReadonlyArray<readonly [string, (url: string, options: unknown) => AnyEffect]> = [
	["get", (url, options) => (get as (u: string, o: unknown) => AnyEffect)(url, options)],
	[
		"post",
		(url, options) =>
			(post as (u: string, b: unknown, o: unknown) => AnyEffect)(url, { a: 1 }, options),
	],
	["del", (url, options) => (del as (u: string, o: unknown) => AnyEffect)(url, options)],
	["head", (url, options) => (head as (u: string, o: unknown) => AnyEffect)(url, options)],
	[
		"fetcher",
		(url, options) =>
			(fetcher as (u: string, m: string, o: unknown) => AnyEffect)(url, "GET", options),
	],
	[
		"getResponse",
		(url, options) => (getResponse as (u: string, o: unknown) => AnyEffect)(url, options),
	],
	[
		"request",
		// Descriptors are copied, so a getter in `options` is read by the call, not here.
		(url, options) =>
			(request as (i: unknown) => AnyEffect)(
				Object.defineProperties({ url }, Object.getOwnPropertyDescriptors(options)),
			),
	],
	[
		"a client's get",
		(url, options) => (makeFetcher().get as (u: string, o: unknown) => AnyEffect)(url, options),
	],
];

/** An options object whose `key` throws when it is read. */
const throwingOn = (key: string, rest: Record<string, unknown> = {}) =>
	Object.defineProperty({ ...rest }, key, {
		enumerable: true,
		get: () => {
			throw new Error(MARKER);
		},
	});

const INVALID = 'Invalid option "redactedQueryParams"';

/**
 * Entries that pass for a `RegExp`, or cannot be asked, but that a URL could not
 * be matched against without throwing.
 */
const unmatchableEntries = (): unknown[] => {
	const revoked = Proxy.revocable(/token/, {});
	revoked.revoke();
	return [
		revoked.proxy,
		new Proxy(/token/, {}),
		Object.create(RegExp.prototype),
		new Proxy(
			{},
			{
				getPrototypeOf: () => {
					throw new Error(MARKER);
				},
			},
		),
	];
};

/** Real `RegExp`s whose own matching would throw, if it were used. */
const overriddenRegExps = (): RegExp[] => {
	const replacedExec = /^mine$/;
	Object.defineProperty(replacedExec, "exec", {
		value: () => {
			throw new Error(MARKER);
		},
	});
	class ThrowingSearch extends RegExp {
		override [Symbol.search](): number {
			throw new Error(MARKER);
		}
	}
	// `g` and `y` make a RegExp's own matching depend on `lastIndex`.
	const stateful = /^x-/giy;
	stateful.lastIndex = 3;
	return [replacedExec, new ThrowingSearch("^mine$"), stateful];
};

//#endregion

describe("redactedQueryParams is checked before anything is sent", () => {
	it.each(CALLS)("%s refuses a value that is not an array", async (_name, call) => {
		for (const [value, kind] of [
			[5, "number"],
			["token", "string"],
			[{ 0: "token", length: 1 }, "object"],
			[true, "boolean"],
		] as const) {
			const { exit, sent } = await run(call(URL_, { redactedQueryParams: value }));
			const error = failureOf(exit);
			expect(sent).toHaveLength(0);
			expect(error.kind).toBe("rejected");
			expect(error.reason).toBe("invalid-option");
			expect(error.attempt).toBe(1);
			expect(error.message).toBe(`${INVALID}: expected an array of names or RegExps, got ${kind}`);
		}
	});

	it.each(CALLS)("%s refuses an entry that is not a name or a RegExp", async (_name, call) => {
		for (const [entry, kind] of [
			[5, "number"],
			[null, "null"],
			[{}, "object"],
			[["token"], "array"],
		] as const) {
			const { exit, sent } = await run(call(URL_, { redactedQueryParams: ["token", entry] }));
			expect(sent).toHaveLength(0);
			expect(failureOf(exit).message).toBe(
				`${INVALID}: expected names or RegExps, got ${kind} in the list`,
			);
		}
	});

	it.each(CALLS)("%s refuses a value or an array that cannot be read", async (_name, call) => {
		const unreadable = await run(call(URL_, throwingOn("redactedQueryParams")));
		expect(unreadable.sent).toHaveLength(0);
		expect(failureOf(unreadable.exit).message).toBe(`${INVALID}: got a value that cannot be read`);

		const throwingEntry = new Proxy(["token"], {
			get: (target, key, receiver) => {
				if (key === "0") throw new Error(MARKER);
				return Reflect.get(target, key, receiver);
			},
		});
		const { exit, sent } = await run(call(URL_, { redactedQueryParams: throwingEntry }));
		expect(sent).toHaveLength(0);
		const error = failureOf(exit);
		expect(error.message).toBe(`${INVALID}: got an array that cannot be read`);
		expect(error.message).not.toContain(MARKER);
	});

	it.each(CALLS)("%s refuses an entry it cannot read or match with", async (_name, call) => {
		for (const entry of unmatchableEntries()) {
			const { exit, sent } = await run(call(URL_, { redactedQueryParams: ["mine", entry] }));
			expect(sent).toHaveLength(0);
			const error = failureOf(exit);
			expect(error.reason).toBe("invalid-option");
			expect(error.message).toBe(`${INVALID}: got an entry that cannot be read in the list`);
		}
		const { proxy, revoke } = Proxy.revocable(["token"], {});
		revoke();
		const { exit } = await run(call(URL_, { redactedQueryParams: proxy }));
		expect(failureOf(exit).message).toBe(`${INVALID}: got a value that cannot be read`);
	});

	it.each(CALLS)(
		"%s matches with a copy of each RegExp, whatever it overrides",
		async (_name, call) => {
			const { exit } = await run(
				call(`${URL_}?mine=${MARKER}&x-id=${MARKER}&page=2`, {
					retries: 0,
					redactedQueryParams: overriddenRegExps(),
				}),
				500,
			);
			const error = failureOf(exit);
			expect(error.status).toBe(500);
			expect(error.url).toBe(`${URL_}?mine=REDACTED&x-id=REDACTED&page=2`);
			expect(error.message).not.toContain(MARKER);
		},
	);

	it.each(CALLS)("%s still redacts the refusal with every other name", async (_name, call) => {
		const secretUrl = `${URL_}?token=${MARKER}&mine=visible`;
		const { exit } = await run(call(secretUrl, { redactedQueryParams: 5 }));
		const error = failureOf(exit);
		expect(error.url).toBe(`${URL_}?token=REDACTED&mine=visible`);
		expect(error.message).not.toContain(MARKER);
	});

	it.each(CALLS)("%s passes the refusal to onError, once", async (_name, call) => {
		for (const future of [undefined, { terminalOnError: true }]) {
			const seen: unknown[] = [];
			const { exit } = await run(
				call(URL_, {
					redactedQueryParams: 5,
					future,
					onError: (error: unknown) => seen.push(error),
				}),
			);
			expect(seen).toEqual([failureOf(exit)]);
		}
	});

	it("accepts null, an empty list and names with RegExps, as before", async () => {
		for (const redactedQueryParams of [null, [], ["mine", /^x-/i]]) {
			const { exit, sent } = await run(
				(get as (u: string, o: unknown) => AnyEffect)(URL_, { redactedQueryParams }),
			);
			expect(Exit.isSuccess(exit)).toBe(true);
			expect(sent).toHaveLength(1);
		}
	});

	it("redacts with a list it accepted, read once and by index", async () => {
		let reads = 0;
		const names = ["mine", /^x-/i];
		Object.defineProperty(names, Symbol.iterator, {
			value: () => {
				throw new Error("the list is read by index");
			},
		});
		const options = {
			retries: 0,
			get redactedQueryParams() {
				reads++;
				return names;
			},
		};
		const { exit } = await run(
			(get as (u: string, o: unknown) => AnyEffect)(
				`${URL_}?mine=${MARKER}&x-id=${MARKER}`,
				options,
			),
			500,
		);
		const error = failureOf(exit);
		expect(error.status).toBe(500);
		expect(error.url).toBe(`${URL_}?mine=REDACTED&x-id=REDACTED`);
		expect(reads).toBe(1);
	});

	it("a client refuses an entry it cannot read or match with, and copies its RegExps", async () => {
		for (const entry of unmatchableEntries()) {
			expect(() => makeFetcher({ redactedQueryParams: ["mine", entry as RegExp] })).toThrow(
				new TypeError(
					'makeFetcher: Invalid option "redactedQueryParams": got an entry that cannot be read in the list',
				),
			);
		}
		const api = makeFetcher({ redactedQueryParams: overriddenRegExps() });
		const { exit } = await run(
			(api.get as (u: string, o: unknown) => AnyEffect)(`${URL_}?mine=${MARKER}&x-id=${MARKER}`, {
				retries: 0,
			}),
			500,
		);
		expect(failureOf(exit).url).toBe(`${URL_}?mine=REDACTED&x-id=REDACTED`);
	});

	it("a client's names still redact a call whose own list is refused", async () => {
		const api = makeFetcher({ redactedQueryParams: ["mine"] });
		const { exit } = await run(
			(api.get as (u: string, o: unknown) => AnyEffect)(`${URL_}?mine=${MARKER}`, {
				redactedQueryParams: 5,
			}),
		);
		const error = failureOf(exit);
		expect(error.reason).toBe("invalid-option");
		expect(error.url).toBe(`${URL_}?mine=REDACTED`);
	});
});

// A rejection before every option is read (an invalid option, or `request()`'s
// own fields) reads `onError` on its own. Once pre-flight's checks pass, every
// option is read, and a getter that throws then propagates, as `readOnce` says.
describe("a rejection reads onError inside a guard", () => {
	const REJECTED: ReadonlyArray<readonly [string, (options: object) => AnyEffect]> = [
		[
			"an invalid option",
			(options) => (get as (u: string, o: unknown) => AnyEffect)(URL_, options),
		],
		[
			"request()'s url",
			(options) =>
				(request as (i: unknown) => AnyEffect)(
					Object.defineProperties({ url: 5 }, Object.getOwnPropertyDescriptors(options)),
				),
		],
	];

	it.each(REJECTED)(
		"an onError getter that throws leaves %s a FetcherError",
		async (_name, call) => {
			for (const future of [undefined, { terminalOnError: true }]) {
				const { exit, sent } = await run(call(throwingOn("onError", { future, retries: -1 })));
				expect(sent).toHaveLength(0);
				expect(failureOf(exit).kind).toBe("rejected");
			}
		},
	);

	it("runs the client's onError when the call's cannot be read", async () => {
		for (const future of [undefined, { terminalOnError: true }]) {
			const seen: unknown[] = [];
			const api = makeFetcher({ onError: (error) => seen.push(error) });
			const options = throwingOn("onError", { future, retries: -1 });
			const { exit } = await run((api.get as (u: string, o: unknown) => AnyEffect)(URL_, options));
			expect(seen).toEqual([failureOf(exit)]);
		}
	});
});
