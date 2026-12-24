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

/**
 * Compile-time checks for `@resq-systems/http/testing`: what each helper takes
 * and returns, what a handler may answer with, and that what a test reads back
 * is read-only.
 */

import type { Effect, Layer, Scope } from "effect";
import type { HttpClient } from "effect/http";
import { describe, expectTypeOf, it } from "vitest";
import {
	bytes,
	empty,
	hang,
	json,
	type LoopbackServer,
	loopbackServer,
	type MockAnswer,
	type MockBodyEnding,
	type MockHang,
	type MockHttpClient,
	type MockNetworkError,
	type MockReply,
	type MockResponse,
	mockHttpClient,
	networkError,
	type RecordedRequest,
	redirect,
	startLoopbackServer,
	text,
} from "../src/testing/index.js";

describe("reply helpers", () => {
	it("return the reply kind each one builds", () => {
		expectTypeOf(json({ a: 1 })).toEqualTypeOf<MockResponse>();
		expectTypeOf(text("x")).toEqualTypeOf<MockResponse>();
		expectTypeOf(bytes(new Uint8Array(1))).toEqualTypeOf<MockResponse>();
		expectTypeOf(empty()).toEqualTypeOf<MockResponse>();
		expectTypeOf(redirect("/next")).toEqualTypeOf<MockResponse>();
		expectTypeOf(networkError()).toEqualTypeOf<MockNetworkError>();
		expectTypeOf(hang()).toEqualTypeOf<MockHang>();
		expectTypeOf<MockReply>().toEqualTypeOf<MockResponse | MockNetworkError | MockHang>();
		expectTypeOf<MockBodyEnding>().toEqualTypeOf<"complete" | "hang" | "reset">();
	});

	it("refuses options of the wrong type, and changes to a reply", () => {
		// @ts-expect-error: a status is a number.
		json(1, { status: "200" });
		// @ts-expect-error: an ending is one of three names.
		json(1, { ending: "abort" });
		// @ts-expect-error: an unknown option is refused.
		text("x", { colour: "red" });
		// @ts-expect-error: text() takes a string.
		text(42);
		// @ts-expect-error: bytes() takes bytes.
		bytes("abc");
		// @ts-expect-error: a network error has no status.
		networkError({ status: 500 });
		const reply = json(1);
		// @ts-expect-error: a reply is read-only.
		reply.status = 500;
	});
});

describe("mockHttpClient", () => {
	it("gives a client, a layer to provide it, and what it has seen", () => {
		const mock = mockHttpClient(json(1));

		expectTypeOf(mock).toEqualTypeOf<MockHttpClient>();
		expectTypeOf(mock.client).toEqualTypeOf<HttpClient.HttpClient>();
		expectTypeOf(mock.layer).toEqualTypeOf<Layer.Layer<HttpClient.HttpClient>>();
		expectTypeOf(mock.requests).toEqualTypeOf<ReadonlyArray<RecordedRequest>>();
		expectTypeOf(mock.reset).toEqualTypeOf<() => void>();
	});

	it("takes a reply, a list of replies, or a handler answering in any of its forms", () => {
		expectTypeOf(mockHttpClient).parameter(0).toEqualTypeOf<MockAnswer>();
		mockHttpClient([json(1), networkError(), hang()]);
		mockHttpClient((request) => json({ path: request.path }));
		mockHttpClient(async () => text("later"));
		mockHttpClient(() => new Response("web"));
		const viaEffect = {} as () => Effect.Effect<MockReply | Response>;
		const failing = {} as () => Effect.Effect<MockReply, Error>;
		const needingService = {} as () => Effect.Effect<MockReply, never, HttpClient.HttpClient>;
		mockHttpClient(viaEffect);
		// @ts-expect-error: a handler's Effect cannot fail; a failure is a mistake in the test.
		mockHttpClient(failing);
		// @ts-expect-error: nor can it need a service.
		mockHttpClient(needingService);
		// @ts-expect-error: a handler answers with a reply or a Response.
		mockHttpClient(() => 42);
		// @ts-expect-error: a list holds replies only.
		mockHttpClient([json(1), "two"]);
		// @ts-expect-error: an unknown option is refused.
		mockHttpClient(json(1), { maxBody: 1 });
	});

	it("records requests as read-only values", () => {
		const [request] = mockHttpClient(json(1)).requests;
		if (request === undefined) return;

		expectTypeOf(request.body).toEqualTypeOf<Uint8Array | undefined>();
		expectTypeOf(request.text).toEqualTypeOf<string | undefined>();
		expectTypeOf(request.formData).toEqualTypeOf<FormData | undefined>();
		expectTypeOf(request.headers).toEqualTypeOf<Readonly<Record<string, string>>>();
		expectTypeOf(request.json).toEqualTypeOf<() => unknown>();
		// @ts-expect-error: a recorded request is read-only.
		request.method = "POST";
		// @ts-expect-error: so are its headers.
		request.headers["x-a"] = "1";
	});
});

describe("loopback server", () => {
	it("starts as a promise, or as a scoped Effect that cannot fail", () => {
		expectTypeOf(startLoopbackServer(json(1))).toEqualTypeOf<Promise<LoopbackServer>>();
		expectTypeOf(loopbackServer(json(1))).toEqualTypeOf<
			Effect.Effect<LoopbackServer, never, Scope.Scope>
		>();
	});

	it("shows what it has seen, read-only", () => {
		expectTypeOf<LoopbackServer["url"]>().toEqualTypeOf<string>();
		expectTypeOf<LoopbackServer["requests"]>().toEqualTypeOf<ReadonlyArray<RecordedRequest>>();
		expectTypeOf<LoopbackServer["errors"]>().toEqualTypeOf<ReadonlyArray<unknown>>();
		expectTypeOf<LoopbackServer["close"]>().toEqualTypeOf<() => Promise<void>>();
		const server = {} as LoopbackServer;
		// @ts-expect-error: its URL is read-only.
		server.url = "http://elsewhere.test";
	});
});
