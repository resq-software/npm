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
 * Test doubles for code that calls the fetcher, or any `HttpClient`:
 *
 * - {@link mockHttpClient}: an in-process client whose `layer` stands in for
 *   the `HttpClient` service. It records every request and runs under
 *   `TestClock`, delays and body reads included.
 * - {@link startLoopbackServer} and {@link loopbackServer}: a real server on
 *   `127.0.0.1`, for a real transport.
 * - The replies both answer with: {@link json}, {@link text}, {@link bytes},
 *   {@link empty}, {@link redirect}, {@link networkError} and {@link hang}.
 *
 * ```ts
 * import { get } from "@resq-systems/http";
 * import { json, mockHttpClient } from "@resq-systems/http/testing";
 *
 * const mock = mockHttpClient(json({ id: 1, name: "Ada" }));
 * const user = await Effect.runPromise(get("https://api.test/users/1").pipe(Effect.provide(mock.layer)));
 * ```
 *
 * Nothing here is needed at run time: import it from tests only.
 *
 * @module @resq-systems/http/testing
 */

export type { MockAnswer, MockHandler, RecordedRequest, TestDoubleOptions } from "./handler.js";
export { type LoopbackServer, loopbackServer, startLoopbackServer } from "./loopback.js";
export { type MockHttpClient, mockHttpClient } from "./mock-client.js";
export {
	bytes,
	empty,
	hang,
	json,
	type MockBodyEnding,
	type MockHang,
	type MockHeadersInit,
	type MockNetworkError,
	type MockNetworkErrorInit,
	type MockReply,
	type MockReplyInit,
	type MockResponse,
	networkError,
	redirect,
	text,
} from "./reply.js";
