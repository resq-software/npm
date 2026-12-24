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

// A shared connection pool (an undici `dispatcher`, say) given through
// `FetchHttpClient.RequestInit` reaches `fetch` on every request the fetcher
// sends: each attempt and each redirect hop it follows, whatever it does to the
// rest of that `RequestInit`. Runs through Effect's real `FetchHttpClient`,
// with `fetch` replaced by a recorder.

import { Effect, Exit, Layer, ManagedRuntime } from "effect";
import { FetchHttpClient } from "effect/http";
import { describe, expect, it } from "vitest";
import { get, makeFetcher } from "../src/index.js";

//#region Helpers

const BASE = "https://api.test";

/** Stands in for an undici `Agent`: `fetch` must receive this very object. */
const POOL = Object.freeze({ name: "shared-pool" });

/**
 * The `RequestInit` a caller provides. The DOM `RequestInit` type has no
 * `dispatcher`, so it is added beside a field it does have.
 */
const pooledInit = (): RequestInit => Object.assign({ keepalive: true }, { dispatcher: POOL });

interface Sent {
	readonly url: string;
	readonly init: RequestInit | undefined;
}

/** A `fetch` that records each call and answers with the next reply. */
const recordingFetch = (replies: ReadonlyArray<() => Response>) => {
	const sent: Sent[] = [];
	const fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
		sent.push({ url: String(input), init });
		const reply = replies[sent.length - 1] ?? replies[replies.length - 1];
		return Promise.resolve(reply === undefined ? new Response(null, { status: 500 }) : reply());
	}) as typeof globalThis.fetch;
	return { sent, fetch };
};

const json = () =>
	new Response(JSON.stringify({ ok: true }), {
		status: 200,
		headers: { "content-type": "application/json" },
	});

const dispatcherOf = (entry: Sent | undefined): unknown =>
	entry?.init === undefined ? undefined : Reflect.get(entry.init, "dispatcher");

//#endregion

describe("FetchHttpClient.RequestInit: a shared dispatcher", () => {
	it("reaches fetch on every attempt and every redirect hop the fetcher follows", async () => {
		const { sent, fetch } = recordingFetch([
			() => new Response("busy", { status: 503 }),
			() => new Response(null, { status: 302, headers: { location: "/next" } }),
			json,
		]);

		const exit = await Effect.runPromiseExit(
			get(`${BASE}/orders`, { retries: 1, retryDelay: 0 }).pipe(
				Effect.provide(FetchHttpClient.layer),
				Effect.provideService(FetchHttpClient.RequestInit, pooledInit()),
				Effect.provideService(FetchHttpClient.Fetch, fetch),
			),
		);

		expect(Exit.isSuccess(exit)).toBe(true);
		expect(sent.map((entry) => entry.url)).toEqual([
			`${BASE}/orders`,
			`${BASE}/orders`,
			`${BASE}/next`,
		]);
		for (const entry of sent) {
			expect(dispatcherOf(entry)).toBe(POOL);
			expect(entry.init?.keepalive).toBe(true);
			// The fetcher follows redirects itself, so it asks fetch not to.
			expect(entry.init?.redirect).toBe("manual");
		}
	});

	it("reaches fetch from one runtime shared by a client's calls, with tracing off", async () => {
		const { sent, fetch } = recordingFetch([json]);
		const runtime = ManagedRuntime.make(
			Layer.mergeAll(
				FetchHttpClient.layer,
				Layer.succeed(FetchHttpClient.RequestInit, pooledInit()),
				Layer.succeed(FetchHttpClient.Fetch, fetch),
			),
		);
		const api = makeFetcher({ baseUrl: BASE, tracing: false, timeout: Number.POSITIVE_INFINITY });

		try {
			await runtime.runPromise(api.get("/a"));
			await runtime.runPromise(api.get("/b"));
		} finally {
			await runtime.dispose();
		}

		expect(sent.map((entry) => entry.url)).toEqual([`${BASE}/a`, `${BASE}/b`]);
		expect(sent.map(dispatcherOf)).toEqual([POOL, POOL]);
	});
});
