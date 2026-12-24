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

// Each run reads every option once, and every part of the run (pre-flight, the
// attempts, each redirect hop, the rejection path) uses what it read. Options are
// read before a `baseUrl` function is called, so a function that changes them
// affects the next run, not the current one, and cannot undo what pre-flight
// checked (the host lists for later hops, a validated hook or signal).

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Effect, Exit, Layer, Schema } from "effect";
import {
	FetchHttpClient,
	HttpClient,
	type HttpClientRequest,
	HttpClientResponse,
} from "effect/http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	type FetcherError,
	type FetcherOptions,
	type FetcherValidationError,
	type FutureOptions,
	fetcher,
	originLimit,
	retryBudget,
} from "../src/index.js";

//#region Helpers

const ORIGIN = "https://api.test";
const MIB = 1024 * 1024;
const KIB = 1024;

/** Options a test can change after building them, as a `baseUrl` function might. */
type MutableOptions = {
	-readonly [K in keyof FetcherOptions<unknown>]: FetcherOptions<unknown>[K];
};

/** A client that answers each request with the next of `replies` (then `200 {}`), recording it. */
const scripted = (replies: ReadonlyArray<() => Response> = []) => {
	const requests: HttpClientRequest.HttpClientRequest[] = [];
	const layer = Layer.succeed(
		HttpClient.HttpClient,
		HttpClient.make((request) => {
			requests.push(request);
			const reply = replies[requests.length - 1];
			return Effect.succeed(
				HttpClientResponse.fromWeb(
					request,
					reply === undefined
						? new Response(JSON.stringify({ ok: true }), {
								status: 200,
								headers: { "content-type": "application/json" },
							})
						: reply(),
				),
			);
		}),
	);
	return { requests, layer };
};

const unavailable = (): Response => new Response(null, { status: 503 });

type Exited = Exit.Exit<unknown, FetcherError | FetcherValidationError>;

/** Runs a `GET` of `input` with `options` against `client`. */
const run = (
	input: string,
	options: FetcherOptions<unknown>,
	client: ReturnType<typeof scripted>,
): Promise<Exited> =>
	Effect.runPromise(Effect.exit(fetcher(input, "GET", options)).pipe(Effect.provide(client.layer)));

const failureOf = (exit: Exited): FetcherError | FetcherValidationError => {
	if (!Exit.isFailure(exit)) throw new Error("expected the call to fail");
	const reason = exit.cause.reasons.find((candidate) => candidate._tag === "Fail");
	if (reason?._tag !== "Fail") throw new Error("expected a typed failure");
	return reason.error;
};

const valueOf = (exit: Exited): unknown => {
	if (!Exit.isSuccess(exit)) throw new Error(`expected the call to succeed: ${exit.cause}`);
	return exit.value;
};

/** Every flag of `future`, on. */
const ALL_FLAGS = {
	strictRetry: true,
	terminalOnError: true,
	bodyFreeMessages: true,
	strictBody: true,
	boundedDefaults: true,
	checkedRedirects: true,
	strictUrls: true,
} as const;

/** A valid value for every option, so a call with all of them set succeeds. */
const everyOption = (future: FutureOptions): Required<MutableOptions> => ({
	retries: 1,
	retryDelay: 1,
	retryJitter: "none",
	maxRetryDelay: 10,
	retryOn: () => true,
	onError: () => undefined,
	onAttemptError: () => undefined,
	onRetry: () => undefined,
	onAttempt: () => undefined,
	onSettled: () => undefined,
	retryBudget: retryBudget(),
	originLimit: originLimit({ concurrency: 4 }),
	timeout: 1_000,
	deadline: 60_000,
	respectRetryAfter: true,
	maxRetryAfter: 1_000,
	maxErrorBodyChars: 100,
	maxResponseBytes: MIB,
	maxErrorBodyBytes: KIB,
	redactedQueryParams: ["token"],
	headers: { "x-test": "1" },
	originHeaders: { "https://api.test": { "x-origin": "1" } },
	idempotencyKey: "key-1",
	baseUrl: ORIGIN,
	maxRedirects: 3,
	schema: Schema.Struct({ ok: Schema.Boolean }),
	validation: { errors: "first" },
	tracing: { clientSpan: true },
	future,
	signal: new AbortController().signal,
	bodyType: "json",
	responseType: "json",
	allowedHosts: ["api.test"],
	blockedHosts: ["evil.test"],
});

/**
 * `options` with every property behind a getter that counts its reads in
 * `reads`, and logs each read (and each call of a `baseUrl` function) in `log`.
 */
const counted = (options: Required<MutableOptions>) => {
	const reads = new Map<string, number>();
	const log: string[] = [];
	const watched = {} as MutableOptions;
	for (const [name, value] of Object.entries(options)) {
		Object.defineProperty(watched, name, {
			enumerable: true,
			get: () => {
				reads.set(name, (reads.get(name) ?? 0) + 1);
				log.push(name);
				if (name === "baseUrl" && typeof value === "string") {
					return () => {
						log.push("baseUrl()");
						return value;
					};
				}
				return value;
			},
		});
	}
	return { options: watched as FetcherOptions<unknown>, reads, log };
};

const once = (names: ReadonlyArray<string>, times = 1): Record<string, number> =>
	Object.fromEntries(names.map((name) => [name, times]));

//#endregion

//#region Read once

describe("options are read once per run", () => {
	it("reads every option exactly once, the deprecated future empty or full", async () => {
		for (const future of [{}, ALL_FLAGS]) {
			const { options, reads } = counted(everyOption(future));
			const client = scripted([unavailable]);

			const exit = await run("/items", options, client);

			expect(valueOf(exit)).toEqual({ ok: true });
			expect(client.requests).toHaveLength(2);
			expect(Object.fromEntries(reads)).toEqual(once(Object.keys(everyOption(future))));
		}
	});

	it("reads them once per run when the same effect runs twice", async () => {
		const { options, reads } = counted(everyOption({}));
		const client = scripted();
		const effect = fetcher("/items", "GET", options).pipe(Effect.provide(client.layer));

		await Effect.runPromise(effect);
		await Effect.runPromise(effect);

		expect(Object.fromEntries(reads)).toEqual(once(Object.keys(everyOption({})), 2));
	});

	it("reads onError once when pre-flight refuses the call after reading it", async () => {
		for (const future of [{}, ALL_FLAGS]) {
			const notified: unknown[] = [];
			const { options, reads } = counted({
				...everyOption(future),
				onError: (error: unknown) => {
					notified.push(error);
				},
			});
			const client = scripted();

			const exit = await run("https://evil.test/items", options, client);

			const error = failureOf(exit);
			expect(error).toMatchObject({ kind: "rejected", reason: "host-not-allowed" });
			expect(notified).toEqual([error]);
			expect(reads.get("onError")).toBe(1);
			expect(client.requests).toHaveLength(0);
		}
	});

	it("reads every option before it calls a baseUrl function", async () => {
		const { options, log } = counted(everyOption(ALL_FLAGS));

		await run("/items", options, scripted());

		const called = log.indexOf("baseUrl()");
		expect(called).toBeGreaterThan(-1);
		expect(new Set(log.slice(0, called))).toEqual(new Set(Object.keys(everyOption(ALL_FLAGS))));
		expect(log.slice(called + 1)).toEqual([]);
	});

	it("still stops at the first invalid option, reading nothing after it", async () => {
		const read: string[] = [];
		const notified: unknown[] = [];
		const options = {
			bodyType: "yaml",
			get schema() {
				read.push("schema");
				throw new Error("unavailable");
			},
			get baseUrl() {
				read.push("baseUrl");
				return ORIGIN;
			},
			onError: (error: unknown) => {
				notified.push(error);
			},
		} as unknown as FetcherOptions<unknown>;

		const exit = await run("/items", options, scripted());

		const error = failureOf(exit);
		expect(error).toMatchObject({ kind: "rejected", reason: "invalid-option" });
		expect(notified).toEqual([error]);
		expect(read).toEqual([]);
	});
});

//#endregion

//#region A baseUrl function that changes the options

describe("a baseUrl function that changes the options", () => {
	it("keeps the signal pre-flight checked", async () => {
		const controller = new AbortController();
		controller.abort("stop");
		const options: MutableOptions = { signal: controller.signal };
		options.baseUrl = () => {
			options.signal = new AbortController().signal;
			return ORIGIN;
		};
		const client = scripted();

		const exit = await run("/items", options, client);

		expect(failureOf(exit)).toMatchObject({ kind: "aborted" });
		expect(client.requests).toHaveLength(0);
	});

	it("keeps the hooks pre-flight checked", async () => {
		for (const future of [{}, { terminalOnError: true }] as const) {
			const calls: string[] = [];
			const options: MutableOptions = {
				future,
				retries: 1,
				retryDelay: 1,
				retryJitter: "none",
				retryOn: () => {
					calls.push("retryOn");
					return true;
				},
				onAttemptError: () => {
					calls.push("onAttemptError");
				},
				onRetry: () => {
					calls.push("onRetry");
				},
				onError: () => {
					calls.push("onError");
				},
			};
			options.baseUrl = () => {
				options.retryOn = () => false;
				options.onAttemptError = () => {
					calls.push("replaced");
				};
				options.onRetry = () => {
					calls.push("replaced");
				};
				options.onError = () => {
					calls.push("replaced");
				};
				return ORIGIN;
			};
			const client = scripted([unavailable, unavailable]);

			const exit = await run("/items", options, client);

			expect(failureOf(exit)).toMatchObject({ kind: "status", status: 503 });
			expect(client.requests).toHaveLength(2);
			expect(calls).not.toContain("replaced");
			expect(calls).toContain("onRetry");
			expect(calls.filter((call) => call === "onError").length).toBeGreaterThan(0);
		}
	});

	it("sends the headers pre-flight saw", async () => {
		const options: MutableOptions = { headers: { "x-test": "before" } };
		options.baseUrl = () => {
			options.headers = { "x-test": "after" };
			return ORIGIN;
		};
		const client = scripted();

		await run("/items", options, client);

		expect(client.requests[0]?.headers["x-test"]).toBe("before");
	});

	it("validates with the schema read before it ran", async () => {
		const options: MutableOptions = { schema: Schema.Struct({ ok: Schema.Boolean }) };
		options.baseUrl = () => {
			options.schema = Schema.Struct({ ok: Schema.String });
			return ORIGIN;
		};

		const exit = await run("/items", options, scripted());

		expect(valueOf(exit)).toEqual({ ok: true });
	});
});

//#endregion

//#region Redirect hops

describe("a baseUrl function that clears the host lists", () => {
	let server: Server;
	let port = 0;
	const paths: string[] = [];

	beforeAll(async () => {
		server = createServer((request, response) => {
			paths.push(request.url ?? "");
			if (request.url === "/start") {
				response.writeHead(302, { location: `http://localhost:${port}/landing` }).end();
				return;
			}
			response
				.writeHead(200, { "content-type": "application/json" })
				.end(JSON.stringify({ ok: true }));
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		port = (server.address() as AddressInfo).port;
	});

	afterAll(async () => {
		await new Promise<void>((resolve) => server.close(() => resolve()));
	});

	it("still checks each redirect hop against the lists pre-flight read", async () => {
		paths.length = 0;
		const options: MutableOptions = { blockedHosts: ["localhost"] };
		options.baseUrl = () => {
			options.blockedHosts = undefined;
			return `http://127.0.0.1:${port}`;
		};

		const exit = await Effect.runPromise(
			Effect.exit(fetcher("/start", "GET", options)).pipe(Effect.provide(FetchHttpClient.layer)),
		);

		const error = failureOf(exit);
		expect(error).toMatchObject({ kind: "rejected", reason: "redirect-refused" });
		expect(error.message).toContain("Redirect to host 'localhost' is blocked");
		expect(paths).toEqual(["/start"]);
	});
});

//#endregion
