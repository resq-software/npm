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

// The `makeFetcher` merge rules carry the security policy, so they are checked
// for any defaults and any call, not only the cases the unit tests pick: no host
// the defaults refuse is reached, no redaction name in the defaults is lost, a
// call's headers win a clash without dropping a default's other headers, and the
// deprecated `future` option refuses a flag turned off on either side.

import { Effect, Exit, Layer } from "effect";
import { HttpClient, type HttpClientRequest, HttpClientResponse } from "effect/http";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { compileDefaults, mergeDefaults } from "../src/defaults.js";
import { FetcherError, type FutureOptions, type HostPattern, makeFetcher } from "../src/index.js";
import { checkFuture, FUTURE_FLAGS, readOnce } from "../src/options.js";

//#region Helpers

const RUNS = 300;

const recording = (status = 200) => {
	const sent: HttpClientRequest.HttpClientRequest[] = [];
	const client = HttpClient.make((request) => {
		sent.push(request);
		return Effect.succeed(
			HttpClientResponse.fromWeb(
				request,
				new Response("{}", { status, headers: { "content-type": "application/json" } }),
			),
		);
	});
	return { sent, layer: Layer.succeed(HttpClient.HttpClient, client) };
};

const exitOf = <A, E>(
	effect: Effect.Effect<A, E, HttpClient.HttpClient>,
	layer: Layer.Layer<HttpClient.HttpClient>,
) => Effect.runPromise(Effect.exit(effect.pipe(Effect.provide(layer))));

const failureOf = <A, E>(exit: Exit.Exit<A, E>): unknown =>
	Exit.isFailure(exit)
		? exit.cause.reasons.find((reason) => reason._tag === "Fail")?.error
		: undefined;

//#endregion

//#region Host lists

const HOSTS = ["a.test", "sub.a.test", "b.test", "c.test"] as const;
const PATTERNS: ReadonlyArray<HostPattern> = [
	"a.test",
	"*.a.test",
	"sub.a.test",
	"b.test",
	"c.test",
];

/** `matchHost`'s rule for these hosts: exact, or `*.domain` for the apex and its subdomains. */
const matches = (host: string, pattern: string): boolean =>
	pattern.startsWith("*.")
		? host === pattern.slice(2) || host.endsWith(`.${pattern.slice(2)}`)
		: host === pattern;

const refuses = (
	host: string,
	allowed: ReadonlyArray<string> | undefined,
	blocked: ReadonlyArray<string> | undefined,
): boolean =>
	((allowed?.length ?? 0) > 0 && !(allowed ?? []).some((pattern) => matches(host, pattern))) ||
	(blocked ?? []).some((pattern) => matches(host, pattern));

const hostList = fc.option(fc.subarray([...PATTERNS]), { nil: undefined });

describe("makeFetcher merge rules, for any defaults and call", () => {
	it("refuse a host exactly when the defaults' lists or the call's refuse it", async () => {
		await fc.assert(
			fc.asyncProperty(
				hostList,
				hostList,
				hostList,
				hostList,
				fc.constantFrom(...HOSTS),
				async (defaultAllowed, defaultBlocked, callAllowed, callBlocked, host) => {
					const client = makeFetcher({
						allowedHosts: defaultAllowed,
						blockedHosts: defaultBlocked,
					});
					const { sent, layer } = recording();
					const exit = await exitOf(
						client.get(`https://${host}/x`, {
							allowedHosts: callAllowed,
							blockedHosts: callBlocked,
						}),
						layer,
					);
					const refused =
						refuses(host, defaultAllowed, defaultBlocked) ||
						refuses(host, callAllowed, callBlocked);

					expect(Exit.isSuccess(exit)).toBe(!refused);
					expect(sent).toHaveLength(refused ? 0 : 1);
					if (refused) {
						expect(failureOf(exit)).toBeInstanceOf(FetcherError);
						expect((failureOf(exit) as FetcherError).reason).toMatch(
							/^host-(blocked|not-allowed)$/,
						);
					}
				},
			),
			{ numRuns: RUNS },
		);
	});

	it("keep a host the defaults refuse refused, whatever the call's lists hold", async () => {
		const anything = fc.oneof(
			hostList,
			fc.constantFrom<unknown>("a.test", 42, null, {}, [7], [""]),
		);
		await fc.assert(
			fc.asyncProperty(
				hostList,
				hostList,
				anything,
				anything,
				fc.constantFrom(...HOSTS),
				async (defaultAllowed, defaultBlocked, callAllowed, callBlocked, host) => {
					fc.pre(refuses(host, defaultAllowed, defaultBlocked));
					const client = makeFetcher({
						allowedHosts: defaultAllowed,
						blockedHosts: defaultBlocked,
					});
					const { sent, layer } = recording();
					const exit = await exitOf(
						client.get(`https://${host}/x`, {
							allowedHosts: callAllowed as never,
							blockedHosts: callBlocked as never,
						}),
						layer,
					);

					expect(sent).toHaveLength(0);
					expect((failureOf(exit) as FetcherError).reason).toMatch(/^host-(blocked|not-allowed)$/);
				},
			),
			{ numRuns: RUNS },
		);
	});
});

//#endregion

//#region Redaction

const NAMES = ["cursor", "page", "lang", "view"] as const;
const QUERY = NAMES.map((name, index) => `${name}=v${index}`).join("&");
/** The redaction entries a side can give: names, and a pattern matching `view`. */
const REDACTIONS: ReadonlyArray<string | RegExp> = [...NAMES, /^vi/];

const isRedacted = (name: string, entries: ReadonlyArray<string | RegExp>): boolean =>
	entries.some((entry) => (typeof entry === "string" ? entry === name : entry.test(name)));

describe("makeFetcher redaction, for any defaults and call", () => {
	it("redacts every name either side gives, and no other", async () => {
		const entries = fc.subarray([...REDACTIONS]);
		await fc.assert(
			fc.asyncProperty(entries, entries, async (fromDefaults, fromCall) => {
				const client = makeFetcher({ redactedQueryParams: fromDefaults });
				const { layer } = recording(404);
				const exit = await exitOf(
					client.get(`https://a.test/x?${QUERY}`, { redactedQueryParams: fromCall }),
					layer,
				);
				const url = (failureOf(exit) as FetcherError).url ?? "";

				NAMES.forEach((name, index) => {
					const redacted = isRedacted(name, fromDefaults) || isRedacted(name, fromCall);
					expect(url).toContain(redacted ? `${name}=REDACTED` : `${name}=v${index}`);
				});
			}),
			{ numRuns: RUNS },
		);
	});
});

//#endregion

//#region future

/** A `future` as a JavaScript caller can write it: any flag on, off or absent. */
type AnyFuture = { readonly [Flag in keyof FutureOptions]?: boolean };

const futureOptions: fc.Arbitrary<AnyFuture> = fc.record(
	Object.fromEntries(FUTURE_FLAGS.map((flag) => [flag, fc.boolean()])) as {
		readonly [Flag in keyof Required<FutureOptions>]: fc.Arbitrary<boolean>;
	},
	{ requiredKeys: [] },
);

/** Whether `future` turns a flag off, which 4.0 refuses. */
const turnsOff = (future: AnyFuture | undefined): boolean =>
	future !== undefined && FUTURE_FLAGS.some((flag) => future[flag] === false);

describe("makeFetcher future, for any defaults and call", () => {
	it("accepts flags turned on, which change nothing, and refuses one turned off on either side", () => {
		fc.assert(
			fc.property(
				fc.option(futureOptions, { nil: undefined }),
				fc.option(futureOptions, { nil: undefined }),
				(fromDefaults, fromCall) => {
					if (turnsOff(fromDefaults)) {
						expect(() => compileDefaults({ future: fromDefaults })).toThrow(
							/cannot be turned off; 4\.0 always applies it/,
						);
						return;
					}
					const client = compileDefaults({ future: fromDefaults });
					const { options } = mergeDefaults(readOnce({ future: fromCall }).options, client);
					const checked = checkFuture(options);

					expect(checked.ok).toBe(!turnsOff(fromCall));
					if (!checked.ok) expect(checked.message).toMatch(/cannot be turned off/);
				},
			),
			{ numRuns: RUNS },
		);
	});
});

//#endregion

//#region Headers

const HEADER_NAMES = ["x-a", "x-b", "x-c", "authorization"] as const;
/** A header name in a random case. */
const anyCase = fc
	.tuple(fc.constantFrom(...HEADER_NAMES), fc.array(fc.boolean(), { minLength: 13, maxLength: 13 }))
	.map(([name, upper]) =>
		[...name].map((char, index) => (upper[index] ? char.toUpperCase() : char)).join(""),
	);
const headerValue = fc.constantFrom("1", "2", "3");

describe("makeFetcher headers, for any defaults and call", () => {
	it("sends the call's value on a clash, ignoring case, and every other default", async () => {
		const defaults = fc
			.uniqueArray(fc.tuple(anyCase, headerValue), { selector: ([name]) => name.toLowerCase() })
			.map((entries) => Object.fromEntries(entries.map(([name, value]) => [name, `d${value}`])));
		const call = fc
			.array(fc.tuple(anyCase, headerValue))
			.map((entries) => Object.fromEntries(entries.map(([name, value]) => [name, `c${value}`])));
		await fc.assert(
			fc.asyncProperty(defaults, call, async (fromDefaults, fromCall) => {
				const client = makeFetcher({ headers: fromDefaults });
				const { sent, layer } = recording();
				await exitOf(client.get("https://a.test/x", { headers: fromCall }), layer);
				const expected = new Map<string, string>();
				for (const [name, value] of [
					...Object.entries(fromDefaults),
					...Object.entries(fromCall),
				]) {
					expected.set(name.toLowerCase(), value);
				}

				for (const name of HEADER_NAMES) {
					expect(sent[0]?.headers[name]).toBe(expected.get(name));
				}
			}),
			{ numRuns: RUNS },
		);
	});
});

//#endregion
