<!--
  Copyright 2026 ResQ Systems, Inc.

  Licensed under the Apache License, Version 2.0 (the "License");
  you may not use this file except in compliance with the License.
  You may obtain a copy of the License at

      http://www.apache.org/licenses/LICENSE-2.0

  Unless required by applicable law or agreed to in writing, software
  distributed under the License is distributed on an "AS IS" BASIS,
  WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
  See the License for the specific language governing permissions and
  limitations under the License.
-->

---
"@resq-systems/http": minor
---

Add `provideHttpClient` and `asHttpClient` to provide a combinator client as the `HttpClient` service without a cast

A client built with `HttpClient.withCircuitBreaker`, or with `HttpClient.withRateLimiter` without `failsWith: "HttpClientError"`, carries the combinator's error in its type, so it could not be provided as the `HttpClient` service without a cast. `get(url).pipe(provideHttpClient(client))`, or `Layer.succeed(HttpClient.HttpClient, asHttpClient(client))`, provides any client whose requests need no other services and whose error type admits `HttpClientError`, as one built on Effect's clients does. What such a client refuses then reaches the caller as a `FetcherError` of kind `transport` with a new `reason`: `circuit-open` for an open circuit (or a half-open one with its probe in flight), `rate-limited` for an exceeded limit (a limiter consumed with `onExceeded: "fail"`), and `client-error` for anything else, store failures included. A combinator's error that Effect wraps in a `TransportError` (`failsWith: "HttpClientError"`) is named the same way. A combinator's error is described in fixed words, since its own message can name a key or a store's address; any other error keeps its message, scrubbed of URLs; the error itself is never kept. The client runs as it would if provided directly, its request step inside its send step, so what it wraps around its requests covers that step too. Effect's own transport failures stay `network`, the package's refusals, timeouts, cancellations and defects are untouched, a nested fetcher call's `FetcherError` is handed on unchanged, and the client gets no span of its own. These failures are retried like any transport failure unless `retryOn` refuses them. A client provided with a cast keeps today's reasons. `FetcherErrorReason` gains `circuit-open` and `rate-limited`.
