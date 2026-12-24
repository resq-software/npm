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

// The deprecated `future` option. Every flag it held is what 4.0 always does, so
// leaving it in a 3.x call changes nothing: an absent option, an empty object and
// flags set to `true` are accepted. A flag set to `false` asks for 3.x behaviour
// that is gone, so it is refused before anything is sent, as is any value 3.x
// refused. The behaviour each flag named is tested under its own name:
// `retry-rule`, `on-error-hook`, `body-free-messages`, `body-rules`,
// `bounded-defaults`, `checked-redirects` and `url-schemes`.

import { Effect, Exit, Layer } from "effect";
import { HttpClient, type HttpClientRequest, HttpClientResponse } from "effect/http";
import { describe, expect, it } from "vitest";
import { FetcherError, type FetcherOptions, type FutureOptions, get } from "../src/index.js";
import { FUTURE_FLAGS } from "../src/options.js";

//#region Helpers

const TARGET = "https://api.test/orders";

const EXPECTED =
	'Invalid option "future": expected { strictRetry?: true; terminalOnError?: true; bodyFreeMessages?: true; strictBody?: true; boundedDefaults?: true; checkedRedirects?: true; strictUrls?: true }';

const turnedOff = (flag: string): string =>
	`Invalid option "future": future.${flag} cannot be turned off; 4.0 always applies it, so remove the option`;

/** A client that records each request and answers `status`, a 503 by default. */
const recording = (status = 503) => {
	const sent: HttpClientRequest.HttpClientRequest[] = [];
	const client = HttpClient.make((request) => {
		sent.push(request);
		return Effect.succeed(
			HttpClientResponse.fromWeb(
				request,
				new Response(JSON.stringify({ note: "PRIVATE-BODY-TEXT" }), {
					status,
					headers: { "content-type": "application/json" },
				}),
			),
		);
	});
	return { sent, layer: Layer.succeed(HttpClient.HttpClient, client) };
};

/** Runs a `GET` with `options` as given (never spread, so getters run inside the call). */
const run = async (options: FetcherOptions<unknown>, status?: number) => {
	const { sent, layer } = recording(status);
	const exit = await Effect.runPromise(
		Effect.exit(get(TARGET, options).pipe(Effect.provide(layer))),
	);
	return { exit, sent };
};

const failureOf = (exit: Exit.Exit<unknown, unknown>): FetcherError => {
	if (!Exit.isFailure(exit)) throw new Error("expected the call to fail");
	const error = exit.cause.reasons
		.map((reason) => (reason._tag === "Fail" ? reason.error : undefined))
		.find((value) => value !== undefined);
	if (!(error instanceof FetcherError)) throw new Error(`expected a FetcherError, got ${error}`);
	return error;
};

/** `future` as a JavaScript caller can write it, past the `true`-only types. */
const loose = (future: unknown): FetcherOptions<unknown> =>
	({ future }) as unknown as FetcherOptions<unknown>;

//#endregion

//#region Accepted

describe("future: what changes nothing", () => {
	const everyFlag = Object.fromEntries(FUTURE_FLAGS.map((flag) => [flag, true])) as FutureOptions;

	it.each([
		["left out", undefined],
		["an empty object", {}],
		["every flag set to true", everyFlag],
		[
			"every flag set to undefined",
			Object.fromEntries(FUTURE_FLAGS.map((flag) => [flag, undefined])),
		],
	] as const)("sends the call as 4.0 does with future %s", async (_label, future) => {
		const { exit, sent } = await run({
			retries: 2,
			retryDelay: 0,
			...(future === undefined ? {} : loose(future)),
		});

		// 4.0's rules: a 503 retried twice, a message without the body.
		const error = failureOf(exit);
		expect(error).toMatchObject({ kind: "status", status: 503, message: "HTTP 503" });
		expect(sent).toHaveLength(3);
	});

	it.each(FUTURE_FLAGS)("accepts %s: true on its own", async (flag) => {
		const { exit, sent } = await run({ ...loose({ [flag]: true }), retries: 0 }, 200);

		expect(Exit.isSuccess(exit)).toBe(true);
		expect(sent).toHaveLength(1);
	});
});

//#endregion

//#region Refused

describe("future: what is refused before anything is sent", () => {
	it.each(FUTURE_FLAGS)("refuses %s: false, naming the flag", async (flag) => {
		const seen: unknown[] = [];

		const { exit, sent } = await run({
			...loose({ [flag]: false }),
			onError: (error) => seen.push(error),
		});

		const error = failureOf(exit);
		expect(error).toMatchObject({ kind: "rejected", reason: "invalid-option", attempt: 1 });
		expect(error.message).toBe(turnedOff(flag));
		expect(sent).toHaveLength(0);
		expect(seen).toEqual([error]);
	});

	it("names the first flag turned off when several are", async () => {
		const { exit } = await run(loose({ strictRetry: true, strictBody: false, strictUrls: false }));

		expect(failureOf(exit).message).toBe(turnedOff("strictBody"));
	});

	class Inherited {
		get strictRetries(): boolean {
			return true;
		}
	}

	const revoked = Proxy.revocable({}, {});
	revoked.revoke();

	/** Each refused value, and how the message names what it got. */
	const invalid: ReadonlyArray<readonly [string, unknown, string]> = [
		["true", true, "boolean"],
		["a string", "strict", "string"],
		["null", null, "null"],
		["an array", [], "array"],
		["a number", 1, "number"],
		["strictRetry as a string", { strictRetry: "yes" }, "{ strictRetry: string }"],
		["strictRetry as a number", { strictRetry: 1 }, "{ strictRetry: number }"],
		["strictRetry as null", { strictRetry: null }, "{ strictRetry: null }"],
		["strictUrls as an object", { strictUrls: {} }, "{ strictUrls: object }"],
		["an unknown key", { strictRetries: true }, 'an object with the unknown key "strictRetries"'],
		[
			"an unknown key in another case",
			{ strictretry: true },
			'an object with the unknown key "strictretry"',
		],
		["an inherited unknown key", new Inherited(), 'an object with the unknown key "strictRetries"'],
		[
			"a non-enumerable unknown key",
			Object.defineProperty({}, "strictRetrys", { value: true }),
			'an object with the unknown key "strictRetrys"',
		],
		["a revoked Proxy", revoked.proxy, "an object whose keys cannot be read"],
		[
			"a strictRetry getter that throws",
			Object.defineProperty({}, "strictRetry", {
				get: () => {
					throw new Error("boom");
				},
				enumerable: true,
			}),
			"an object whose strictRetry cannot be read",
		],
	];

	it.each(invalid)("refuses %s", async (_label, future, got) => {
		const { exit, sent } = await run(loose(future));

		const error = failureOf(exit);
		expect(error).toMatchObject({ kind: "rejected", reason: "invalid-option", attempt: 1 });
		expect(error.message).toBe(`${EXPECTED}, got ${got}`);
		expect(sent).toHaveLength(0);
	});

	it("refuses an options object whose future getter throws", async () => {
		const options = Object.defineProperty({ retries: 2 }, "future", {
			get: () => {
				throw new Error("boom");
			},
			enumerable: true,
		}) as FetcherOptions<unknown>;

		const { exit, sent } = await run(options);

		const error = failureOf(exit);
		expect(error).toMatchObject({ kind: "rejected", reason: "invalid-option" });
		expect(error.message).toBe(`${EXPECTED}, got a value that cannot be read`);
		expect(sent).toHaveLength(0);
	});

	it("does not echo a string it refuses", async () => {
		const { exit } = await run(loose({ strictRetry: "secret-token" }));

		expect(failureOf(exit).message).not.toContain("secret-token");
	});

	it("makes its refusal body-free, as every 4.0 error is", async () => {
		const { exit } = await run(loose({ bodyFreeMessages: false }));

		const error = failureOf(exit);
		expect(JSON.stringify(error)).toBe(JSON.stringify(error.toSafeJSON()));
	});

	it("is reported once to onError, and retryOn is never asked", async () => {
		const seen: unknown[] = [];
		let asked = 0;
		const options = {
			future: { terminalOnError: "yes" },
			retries: 2,
			retryOn: () => {
				asked += 1;
				return true;
			},
			onError: (error: unknown) => seen.push(error),
		} as unknown as FetcherOptions<unknown>;

		const { exit } = await run(options);

		const error = failureOf(exit);
		expect(error.message).toBe(`${EXPECTED}, got { terminalOnError: string }`);
		expect(seen).toEqual([error]);
		expect(asked).toBe(0);
	});
});

//#endregion

//#region Read once

describe("future: read once", () => {
	it("reads each flag once per call", async () => {
		const reads = new Map<string, number>();
		const future = Object.defineProperties(
			{},
			Object.fromEntries(
				FUTURE_FLAGS.map((flag) => [
					flag,
					{
						get: () => {
							reads.set(flag, (reads.get(flag) ?? 0) + 1);
							return true;
						},
						enumerable: true,
					},
				]),
			),
		);

		const { exit } = await run({ ...loose(future), retries: 0 }, 200);

		expect(Exit.isSuccess(exit)).toBe(true);
		expect(Object.fromEntries(reads)).toEqual(
			Object.fromEntries(FUTURE_FLAGS.map((flag) => [flag, 1])),
		);
	});
});

//#endregion
