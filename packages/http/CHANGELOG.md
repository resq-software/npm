# Changelog

<!--
  Copyright 2026 ResQ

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

## 4.1.0

### Minor Changes

- [#493](https://github.com/resq-software/npm/pull/493) [`0c3a3d8`](https://github.com/resq-software/npm/commit/0c3a3d81ca9e5364ef52ed894b5e1698e9705265) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Add withResponse and getStream, which hand a response over at its headers to read its body lazily, once and within maxResponseBytes, or as a stream

- [#494](https://github.com/resq-software/npm/pull/494) [`7b8dc79`](https://github.com/resq-software/npm/commit/7b8dc795153ac38d0cc9ed219276784b874b091c) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Add typed endpoint contracts under @resq-systems/http/endpoint: endpoint() declares a route with schemas per status and call() resolves with a status-narrowed union

- [#494](https://github.com/resq-software/npm/pull/494) [`7b8dc79`](https://github.com/resq-software/npm/commit/7b8dc795153ac38d0cc9ed219276784b874b091c) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Add an optional status to FetcherValidationError, kept by endpoint calls for the declared status whose schema rejected the body

## 4.0.1

### Patch Changes

- [#488](https://github.com/resq-software/npm/pull/488) [`dad827d`](https://github.com/resq-software/npm/commit/dad827d1f217c1bc3068b0c9c71f093e406fbcbe) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Fail a custom client's unreadable failure value as a client-error rejection instead of crashing the call with a defect

## 4.0.0

### Major Changes

- [#482](https://github.com/resq-software/npm/pull/482) [`865c7a9`](https://github.com/resq-software/npm/commit/865c7a99a953dec58082b2117d10c7d7b9b65bd7) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Report one error class per kind of failure: `FetcherStatusError`, `FetcherTimeoutError`, `FetcherDeadlineError`, `FetcherTransportError`, `FetcherParseError`, `FetcherTooLargeError`, `FetcherAbortedError` and `FetcherRejectedError`, each extending `FetcherError` with its own `_tag` and `name`, and `FetcherValidationError`, which now extends `FetcherError` too. A call's error type is the new `FetcherFailure` union, so `Effect.catchTag("FetcherError", …)` no longer matches: catch the class you mean (`Effect.catchTag("FetcherStatusError", …)`), or test `instanceof FetcherError` / the newly exported `isFetcherError`, which match every class. A deadline error's last attempt failure is on the new `lastFailure` (still on `cause` too), and a parse failure no longer has `responseData` (its body is on `bodyExcerpt`). `FetcherErrorKind` gains `validation`, so an exhaustive `switch` on a `FetcherError`'s `kind` needs that case. `FetcherValidationError.problems` and `getProblemsString()` are deprecated in favour of `issues`. A `FetcherValidationError` a custom client raises now passes on as one, as other nested fetcher errors do, instead of as a `client-error` rejection

- [#479](https://github.com/resq-software/npm/pull/479) [`82f9f00`](https://github.com/resq-software/npm/commit/82f9f00249eb61be2f860938d653a517dd95c5ab) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Make the 3.x `future` opt-ins the fetcher's behaviour and deprecate the `future` option
  
  - Retries: only `DEFAULT_RETRY_STATUSES` (`408`, `429`, `500`, `502`, `503`, `504`), transport failures and timeouts are retried by default; `POST` and `PATCH` only when every request sent carried an `Idempotency-Key`; `Retry-After` is read on every listed status; a client's own refusal (`client-error`, `circuit-open`, `rate-limited`) is a final `kind: "rejected"` failure that `retryOn` is not asked about
  - `onError` fires once per failed call, with the failure it ends with, and follows the hook rules (awaited, bounded by the deadline and signal, a throw recorded and dropped); a throwing `retryOn` no longer ends the call as a defect; `onError` and `retryOn` must be functions
  - Error messages never quote the response body (`HTTP 503`, `Response is not valid JSON (status 200, content-type text/html)`), and `JSON.stringify(error)` gives `toSafeJSON()`; the body stays on `responseData` and `bodyExcerpt`, and a `FetcherError` a custom client raises is handed on as a body-free copy
  - Bodies are sent as written or refused: only `undefined` means no body (`null` is sent as JSON), a `GET` or `HEAD` body fails with `body-not-allowed`, a `DELETE` or `OPTIONS` body is sent, and a body JSON would mangle fails with `body-type-mismatch`
  - Bounded defaults: `maxResponseBytes` 10 MiB, `maxErrorBodyBytes` 64 KiB, `retryJitter: "full"`, `maxRetryDelay` 30 s, and `retries: Infinity` needs a finite `deadline`
  - Outside browser pages the fetcher follows and checks every redirect itself: `maxRedirects` always applies, a loop fails as a final `redirect-limit` carrying the redacted `location`, and a hop to another scheme is refused
  - An input naming a scheme other than `http` or `https` fails pre-flight as `scheme-not-allowed` on every runtime
  - `future` still accepts flags set to `true`, which change nothing; a flag set to `false` is refused with `invalid-option`, and `FutureOptions` flags are typed `true`

- [#484](https://github.com/resq-software/npm/pull/484) [`3a21998`](https://github.com/resq-software/npm/commit/3a2199860ead18a07d618151566f90fb4d4714a8) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Make `head()` resolve to the response with no data, as `headResponse()` does, instead of `null`: its `status`, `headers`, URLs, attempts and trace ID. `head()` and a client's `head()` take no `schema`, and one passed anyway (from untyped code or a cast) now fails before anything is sent as an `invalid-option` rejection, as it does on `headResponse()`. `fetcher(url, "HEAD")` and `request({ url, method: "HEAD" })` still resolve a `HEAD` call to `null`

- [#486](https://github.com/resq-software/npm/pull/486) [`4d774b2`](https://github.com/resq-software/npm/commit/4d774b28a07f30f1313ee9ad61a8ed93396d6cfc) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Join relative paths to the page's origin in a browser page or web worker with no `baseUrl`, as they are joined to the base URL on a server; `baseUrl: ""` keeps them page-relative

- [#485](https://github.com/resq-software/npm/pull/485) [`4a86e5c`](https://github.com/resq-software/npm/commit/4a86e5c96884ab419755aa373ac836ea84fbbe2c) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Treat an `Idempotency-Key` set in `headers` as the call's key, sent only to the first request's origin as the `idempotencyKey` option's is, instead of with every redirect hop

### Minor Changes

- [#481](https://github.com/resq-software/npm/pull/481) [`a8ebec5`](https://github.com/resq-software/npm/commit/a8ebec59bf51314bc6fa928cb714511b2a9994d0) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Add `tracing: false`, which makes a call send no span and no trace headers: no fetcher span, no Effect `HttpClient` span and no `traceparent`/`b3`, with Effect's tracer turned off for the call alone. Hooks and calls nested in a custom client keep their own tracing, an error still carries the caller's real trace ID, and `tracing: true` is the default. The README gains a "Hot paths" section: one `ManagedRuntime`, a shared `dispatcher` through `FetchHttpClient.RequestInit`, `tracing: false` and `timeout: Infinity`

## 3.8.0

### Minor Changes

- [#475](https://github.com/resq-software/npm/pull/475) [`f4d6656`](https://github.com/resq-software/npm/commit/f4d6656e2bbd54db87794c9a053fea7880de3a29) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Add the @resq-systems/http/testing subpath with mockHttpClient, reply helpers and a loopback server for tests

## 3.7.0

### Minor Changes

- [#472](https://github.com/resq-software/npm/pull/472) [`8899236`](https://github.com/resq-software/npm/commit/8899236d780dcfa674072aa28c7679f351a8a8bd) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Add originLimit(), a per-origin cap on concurrent attempts shared across calls, with a bounded wait queue that fails past maxQueue as rejected/concurrency-limited

- [#471](https://github.com/resq-software/npm/pull/471) [`e322271`](https://github.com/resq-software/npm/commit/e3222712c9e9d1cc45c924db7522cec634aa9702) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Add retryBudget(): a token bucket shared across calls that vetoes retries once it runs dry and refills from calls the service answered properly, so many clients failing together cannot multiply the load on a struggling service

## 3.6.0

### Minor Changes

- [#468](https://github.com/resq-software/npm/pull/468) [`f7586a5`](https://github.com/resq-software/npm/commit/f7586a53cfff1d51982a3b59567a3713e174dc2a) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Add onAttempt and onSettled hooks: onAttempt observes each attempt before its send, and onSettled reports once how a call ended, with its attempts, duration, status and error

### Patch Changes

- [#468](https://github.com/resq-software/npm/pull/468) [`f7586a5`](https://github.com/resq-software/npm/commit/f7586a53cfff1d51982a3b59567a3713e174dc2a) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Read each option at most once per call even when its getter throws: later reads throw the same value instead of calling the getter again

## 3.5.0

### Minor Changes

- [#466](https://github.com/resq-software/npm/pull/466) [`c4a8377`](https://github.com/resq-software/npm/commit/c4a8377972fcfbac09f153872405d129e10235c2) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Add request() and requestResponse() for calls given as one options object, and options.body on del() and options(), both sending bodies under 4.0's rules

### Patch Changes

- [#466](https://github.com/resq-software/npm/pull/466) [`c4a8377`](https://github.com/resq-software/npm/commit/c4a8377972fcfbac09f153872405d129e10235c2) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Fix a redactedQueryParams that is not an array of names and RegExps, or holds an entry that cannot be read or matched with, failing as a defect instead of an invalid-option rejection

## 3.4.0

### Minor Changes

- [#461](https://github.com/resq-software/npm/pull/461) [`6882023`](https://github.com/resq-software/npm/commit/68820236f808f14dc165c624909df67604162b99) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Add `getResponse`, `postResponse`, `putResponse`, `patchResponse`, `delResponse`, `optionsResponse` and `headResponse`, which resolve to a `FetcherResponse` with the data, the final status and headers, the redacted request and final URLs, whether a redirect was followed, the call's duration, its attempts and its trace ID

- [#465](https://github.com/resq-software/npm/pull/465) [`f0bbb3d`](https://github.com/resq-software/npm/commit/f0bbb3d42c8d07c3115e8c8f24f9f783ecd0a25e) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Add makeFetcher, a client whose defaults merge into every call per option, so a call cannot lift the defaults' host lists, redaction names or future flags

- [#462](https://github.com/resq-software/npm/pull/462) [`4bede2c`](https://github.com/resq-software/npm/commit/4bede2c47292813172a134b697ed26f9e2d7a63b) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Add the responseType option to read a 2xx body as JSON, text, bytes or not at all, typed per literal on every verb

- [#463](https://github.com/resq-software/npm/pull/463) [`6bbcfca`](https://github.com/resq-software/npm/commit/6bbcfca37a23a835884b382cc8c3b66eb32e770e) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Add headers to status errors: an allow-list of response headers, such as etag and location, with the URLs in location and link redacted

### Patch Changes

- [#457](https://github.com/resq-software/npm/pull/457) [`37d63fe`](https://github.com/resq-software/npm/commit/37d63feeee43535a88e35e41f9cf800ba48dae7a) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Read every option once per run, before a `baseUrl` function is called, so a getter or a `baseUrl` function that changes the options can no longer swap the `signal`, a hook, the headers or the schema after pre-flight checked them, or clear the host lists before a redirect hop is checked

- [#458](https://github.com/resq-software/npm/pull/458) [`d28a61c`](https://github.com/resq-software/npm/commit/d28a61c9714c526df20966c50897f6048f2f246b) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Refuse under `future.strictUrls` an http(s) URL with whitespace or a control character before or inside its scheme as `invalid-url`, instead of joining it onto the base URL as a path

## 3.3.0

### Minor Changes

- [#440](https://github.com/resq-software/npm/pull/440) [`6809bae`](https://github.com/resq-software/npm/commit/6809baef988ff24ed17119b70fbf0d2ffcadee8a) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Add `maxRetryDelay` and `retryJitter` to shape the retry backoff
  
  `maxRetryDelay` caps the computed backoff (`retryDelay × 2ⁿ`). `retryJitter: "full"` then waits a random share of the capped value, drawn from Effect's `Random` service, so tests can seed it. A server's `Retry-After` is never capped or jittered, and `maxRetryAfter` keeps its meaning. The deadline check uses the shaped wait. The defaults (`Infinity` and `"none"`) keep today's backoff, except that a `retryDelay` of `0` no longer turns into `NaN` after more than 1023 retries.

- [#438](https://github.com/resq-software/npm/pull/438) [`05796b7`](https://github.com/resq-software/npm/commit/05796b79fd17e6b95344069f4c3ddc8b17cfb3c3) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Add `maxResponseBytes` and `maxErrorBodyBytes` to bound how much of a response body the fetcher reads
  
  Bodies are now read once by a counting reader over the body stream, which counts decoded bytes as they arrive. A `2xx` body over `maxResponseBytes` is cancelled and fails with a final `FetcherError` of kind `too-large`, carrying `limit`, `received` and `source`. A `Content-Length` above the limit fails before a byte is read, unless the body is compressed. A non-2xx body is read up to `maxErrorBodyBytes`, and the rest is cancelled. The call still fails as the status failure; its `bodyExcerpt` and message end in `...`, and a body cut short is not parsed. Responses with no body read as empty. Both options default to `Infinity`, so nothing changes unless they are set.

- [#447](https://github.com/resq-software/npm/pull/447) [`8dc46aa`](https://github.com/resq-software/npm/commit/8dc46aa25902951e816342a2b76e991211cae743) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Add `provideHttpClient` and `asHttpClient` to provide a combinator client as the `HttpClient` service without a cast
  
  A client built with `HttpClient.withCircuitBreaker`, or with `HttpClient.withRateLimiter` without `failsWith: "HttpClientError"`, carries the combinator's error in its type, so it could not be provided as the `HttpClient` service without a cast. `get(url).pipe(provideHttpClient(client))`, or `Layer.succeed(HttpClient.HttpClient, asHttpClient(client))`, provides any client whose requests need no other services and whose error type admits `HttpClientError`, as one built on Effect's clients does. What such a client refuses then reaches the caller as a `FetcherError` of kind `transport` with a new `reason`: `circuit-open` for an open circuit (or a half-open one with its probe in flight), `rate-limited` for an exceeded limit (a limiter consumed with `onExceeded: "fail"`), and `client-error` for anything else, store failures included. A combinator's error that Effect wraps in a `TransportError` (`failsWith: "HttpClientError"`) is named the same way. A combinator's error is described in fixed words, since its own message can name a key or a store's address; any other error keeps its message, scrubbed of URLs; the error itself is never kept. The client runs as it would if provided directly, its request step inside its send step, so what it wraps around its requests covers that step too. Effect's own transport failures stay `network`, the package's refusals, timeouts, cancellations and defects are untouched, a nested fetcher call's `FetcherError` is handed on unchanged, and the client gets no span of its own. These failures are retried like any transport failure unless `retryOn` refuses them. A client provided with a cast keeps today's reasons. `FetcherErrorReason` gains `circuit-open` and `rate-limited`.

- [#450](https://github.com/resq-software/npm/pull/450) [`08e15d6`](https://github.com/resq-software/npm/commit/08e15d6e71e25a9dd1bf76f64f0b0b43c6a64ca5) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Add `future.bodyFreeMessages`, which keeps upstream body text out of error messages and serialised errors, ahead of 4.0
  
  With `future: { bodyFreeMessages: true }`, the message of a non-2xx response names only its status (`HTTP 503`, a `429` included) and that of a `2xx` body that is not JSON only its status and content type (`Response is not valid JSON (status 200, content-type text/html)`), instead of quoting the body, so every error's `message` is the one its `toSafeJSON()` reports and `String(error)`, the stack and `Cause.pretty` hold no body text. Every error the call produces, the call's own failure and every error handed to a hook (`onAttemptError`, `onRetry`, `onError`), also serialises as its `toSafeJSON()`, so `JSON.stringify(error)` leaves out `responseData`, `bodyExcerpt` and a validation error's `problems`; the `toJSON` that does it is an own, non-enumerable property, not part of the class's type. The body stays on `responseData`, `bodyExcerpt` and a validation error's `problems`. A `FetcherError` a custom client raises is handed on as a body-free copy (a `FetcherError` in its `cause` chain included), leaving the client's own object as it was; errors built outside the fetcher are never changed. Without the flag nothing changes, except that the `invalid-option` message for `future` now lists the new flag.

- [#452](https://github.com/resq-software/npm/pull/452) [`5aa30b1`](https://github.com/resq-software/npm/commit/5aa30b1646115e896ba237d42aeaa1a175e614a1) Thanks [@resq-sw](https://github.com/resq-sw)! - Add `future.boundedDefaults`, which applies 4.0's bounded defaults ahead of time
  
  With `future: { boundedDefaults: true }`, an option left unset gets 4.0's default: `maxResponseBytes` 10 MiB (a larger `2xx` body fails as `too-large`), `maxErrorBodyBytes` 64 KiB (a longer error body is cut short and not parsed), `retryJitter: "full"` and `maxRetryDelay` 30 seconds (on the computed backoff only; `Retry-After` is still honoured up to `maxRetryAfter`). `retries: Infinity` without a finite `deadline` fails pre-flight with `invalid-option`. Any value the caller sets, `Infinity` included, is used as it is. With or without the flag, each numeric option (`retries`, `deadline`, `timeout`, ...) and `retryJitter` is now read once per run, before any `baseUrl` function is called, validated, and used as read, so a getter or a `baseUrl` function that changes the options cannot hand the call a value pre-flight did not check; a change a `baseUrl` function makes applies from the next run. Otherwise nothing changes without the flag, except that the `invalid-option` message for `future` now lists the new flag.

- [#455](https://github.com/resq-software/npm/pull/455) [`451082d`](https://github.com/resq-software/npm/commit/451082dbd7fc8608ba20fab8ce386c0847838a77) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Add `future.checkedRedirects`, which applies 4.0's redirect handling ahead of time
  
  With `future: { checkedRedirects: true }`, outside browser pages and workers the fetcher follows every redirect itself, as it already did with host lists, origin-scoped headers or an idempotency key. `maxRedirects` applies to every call and a redirect loop ends as one final `redirect-limit` failure instead of a retried transport error; a client that never followed redirects (a Node `http` client, a test mock) now follows them; a hop to a scheme other than `http(s)` is refused as `redirect-refused`; and a cross-origin hop drops `Authorization`, `Proxy-Authorization`, `Cookie` and `baggage`. A `redirect-limit` failure under the flag carries the new `FetcherError.location`: where the redirect not followed pointed, redacted like the request URL (also in `toSafeJSON()`). A redirect left unfollowed whose target a hop could not go to fails as `redirect-refused` instead, without a `location`. A `FetchHttpClient.RequestInit` with `redirect: "error"` or `"manual"` keeps its meaning. Browser pages keep the browser's own following. Without the flag the only changes are that the `invalid-option` message for `future` lists the new flag; that, wherever the fetcher follows redirects itself, an empty `Location` fails as `redirect-invalid-location` rather than `redirect-limit`; and that the `RequestInit` header names it moves onto the request are redacted wherever request headers are reported.

- [#451](https://github.com/resq-software/npm/pull/451) [`001ffa4`](https://github.com/resq-software/npm/commit/001ffa48844bbbc2c6b111eae6d6977aeb5a26e8) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Add `future.strictBody`, which sends a request body as written or refuses it before anything is sent, ahead of 4.0
  
  With `future: { strictBody: true }`, only `undefined` means "no body": `null` is sent as the JSON document `null`. A body with `GET` or `HEAD` fails with the new reason `body-not-allowed` instead of being dropped, and a body with `DELETE` or `OPTIONS` is sent instead of being dropped. With `bodyType` `"json"` or `"text"`, a function, a symbol, or an object body that is not a plain object, an array or a `FormData` (a `Blob`, buffer, `URLSearchParams`, `ReadableStream`, `Date`, `Map` or class instance) fails with `body-type-mismatch` instead of being encoded into something else; `"raw"` and `"urlencoded"` still send what they accept. These failures are `rejected`, report attempt 1, reach `onError` and are never retried. `FetcherErrorReason` gains `body-not-allowed`. Without the flag nothing changes, except that the `invalid-option` message for `future` now lists the new flag.

- [#448](https://github.com/resq-software/npm/pull/448) [`9e3451f`](https://github.com/resq-software/npm/commit/9e3451ff99650a9b2fba163244de13130df7376f) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Add the `future` option with `strictRetry`, which applies 4.0's retry rule ahead of 4.0
  
  `future` holds opt-ins to behaviour that becomes the default in 4.0, each off by default; the option is checked and read once before anything is sent, and an unknown flag, a getter that throws or a value that is not a boolean fails the call with `invalid-option`. `future: { strictRetry: true }` retries by default only `408`, `429`, `500`, `502`, `503` and `504`, transport failures (a `2xx` body that could not be read included) and timeouts that carry no other status, so `501`, `505`, other `4xx`, a `2xx` body that is not JSON and a schema failure fail on the first attempt unless `retryOn` retries them. `POST` and `PATCH` are retried by default only when every request that carried them also carried a usable `Idempotency-Key`, judged on the request as sent (from `idempotencyKey`, `headers`, `originHeaders` or the client), so a redirect to another origin that drops the key stops the retries. `Retry-After` is honoured on every status the rule retries. A failure of the client itself (an open circuit, an exceeded rate limit, a client's own error) ends the call at once as `kind: "rejected"` with the reason it had, without asking `retryOn`. `FutureOptions` is exported. Without the flag nothing changes.

- [#456](https://github.com/resq-software/npm/pull/456) [`447ea33`](https://github.com/resq-software/npm/commit/447ea333fc9ea7cf97e75510ebcea591354f530a) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Add `future.strictUrls`, which applies 4.0's input rule ahead of time
  
  With `future: { strictUrls: true }`, an input that names a scheme other than `http` or `https` (`file:`, `data:`, `blob:`, `javascript:`, ...) fails pre-flight as `scheme-not-allowed` on every runtime, before anything is sent, instead of being joined onto the base URL as a relative path on a server or sent as it is in a browser page. The scheme is read as the URL parser reads it, so `users:search` names one; write `./users:search` for a relative path. Without the flag nothing changes, except that the `invalid-option` message for `future` now lists the new flag.

- [#449](https://github.com/resq-software/npm/pull/449) [`9482dc9`](https://github.com/resq-software/npm/commit/9482dc92eb9ce9d69e870bb2ff34125dce1ea589) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Add `future.terminalOnError`, which makes `onError` fire once per failed call and follow the hook rules, ahead of 4.0
  
  With `future: { terminalOnError: true }`, `onError` fires exactly once for a call that fails with a `FetcherError` or `FetcherValidationError`, with the failure the call ends with (pre-flight rejections included), after the last `onAttemptError`; it no longer fires for each schema failure inside the retry cycle, so a final schema failure is not reported twice. It follows the rules of `onAttemptError` and `onRetry`: a promise it returns is awaited and an Effect run within the call, its wait counts against `deadline` (the call never outlives it) and ends with `signal`, and a throw, rejection or failure of it is recorded on the package span by name only (`resq.http.hook_failed`) instead of ending the call as a defect. A throw from `retryOn` is isolated the same way: the attempt is not retried and the call fails with that attempt's own error. Under the flag, `onError` and `retryOn` must be functions when set, or the call fails pre-flight with `invalid-option`. Without the flag nothing changes.

- [#442](https://github.com/resq-software/npm/pull/442) [`cd56207`](https://github.com/resq-software/npm/commit/cd56207267794f00c183f7ff764012305474177a) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Add an `idempotencyKey` option and export `DEFAULT_RETRY_STATUSES`
  
  `idempotencyKey` sends an `Idempotency-Key` header: a string as given, or a new v4 UUID for `true`. A call has one key, made when the effect runs, so every retry sends the same one. Outside browsers and workers it goes on the first request and on redirect hops to that request's origin, and the fetcher follows redirects itself so that a hop to another origin goes without it, even when `FetchHttpClient.RequestInit` or a custom client added an `Idempotency-Key` of its own. Two exceptions: in a browser page or worker the browser follows redirects and the key goes with every hop, and a matching `originHeaders` entry still sends the key to the origin it names. A value that is not a usable header value, or that differs from an `Idempotency-Key` set by hand in `headers` or `originHeaders`, fails pre-flight with `invalid-option`. `DEFAULT_RETRY_STATUSES` (`408`, `429`, `500`, `502`, `503`, `504`) is the list 4.0's built-in rule will retry, frozen, for use in `retryOn`.

- [#433](https://github.com/resq-software/npm/pull/433) [`6b7512d`](https://github.com/resq-software/npm/commit/6b7512df4fab8ef1769d2ee835a5e7ac6a3abb32) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Add `kind` to `FetcherError` and `FetcherValidationError` (`status`, `timeout`, `deadline`, `transport`, `parse`, `rejected`, `validation`), with `reason` for rejected and transport failures and `timeoutMs`, `deadlineMs` and `contentType` where they apply; the built-in retry rule now decides by `kind`, with unchanged results for every failure the fetcher produces (a `FetcherError` that a custom client raises is now classified by its own `kind`)

- [#445](https://github.com/resq-software/npm/pull/445) [`553ecee`](https://github.com/resq-software/npm/commit/553eceee659e4e78deb9f5ccd8ce1b759fe82140) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Add `bodyType: "raw"` and `bodyType: "urlencoded"` request bodies
  
  `"raw"` sends a string, `ArrayBuffer`, typed array, `DataView` or `Blob` as it is, with bytes copied when the call runs so every attempt sends the same ones. `"urlencoded"` sends a `URLSearchParams` or a flat record as `application/x-www-form-urlencoded`. New `RawBody` and `UrlEncodedBody` types and overloads on `fetcher`, `post`, `put` and `patch` accept bytes, a `Blob` or a `URLSearchParams` only with the `bodyType` that sends them, so they are never JSON-encoded by mistake. A body the type does not send fails before anything is sent (`body-type-mismatch`), and one that cannot be read fails as `body-encoding`. `bodyType` is now checked and read once in pre-flight, on every call: an unknown value, or a getter that throws, fails with `invalid-option`. Before, an unknown value was ignored on a call without a body and escaped as a defect on one with a body.

- [#441](https://github.com/resq-software/npm/pull/441) [`dca4c4e`](https://github.com/resq-software/npm/commit/dca4c4eecfb1bb75ea1fad7483da91070f3ac7e3) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Add `onAttemptError` and `onRetry` hooks that observe every failed attempt and every retry
  
  `onAttemptError(error, { attempt, retriesLeft, willRetry })` fires after each attempt that fails, once the retry decision is made, so `willRetry` is exact. `onRetry({ attempt, nextAttempt, delayMs, error })` fires before each wait. Both only observe: a hook may return nothing, a promise or an Effect that needs no services, and the call waits for it. If a hook throws, rejects or fails, the call's outcome does not change, and the package span records only the hook's name (`resq.http.hook_failed`). The deadline and the signal still end a hook, without waiting for it to stop, and a wait that no longer fits once the hooks finish fails at once with the `deadline` error. A hook that is not a function fails pre-flight with `invalid-option`. The new types `AttemptErrorContext`, `RetryEvent` and `FetcherHookResult` are exported.

- [#436](https://github.com/resq-software/npm/pull/436) [`c6ef784`](https://github.com/resq-software/npm/commit/c6ef7846f167d175722028c92ab03781cb2d7e04) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Add `bodyExcerpt` to status and parse failures and a body-free `toSafeJSON()` to both error classes for logging
  
  `bodyExcerpt` holds the body as text, cleaned of control characters and capped at `maxErrorBodyChars`, for JSON and non-JSON bodies alike. A `429` gets one too, although its message leaves the body out. A deadline error carries the last failure's. `toSafeJSON()` returns a plain object with the kind, a message without body text, the redacted URL and the failure's diagnostic fields. It never includes `responseData`, `bodyExcerpt`, `cause`, `abortReason` or `problems`. Error messages are unchanged.

- [#435](https://github.com/resq-software/npm/pull/435) [`0763050`](https://github.com/resq-software/npm/commit/0763050ceb87cb7a1afb57796d396449e716c08f) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Honour the `signal` option: an aborted signal cancels the call wherever it is and fails it with a final `FetcherError` of kind `aborted` whose new `abortReason` is the signal's reason
  
  **Behaviour change:** `signal` was accepted but ignored until now. A call whose signal has already fired, or fires while the call runs, now fails instead of completing. Before the first send, the call sends nothing. With the headers pending, a body arriving or a retry wait running, the transport request is cancelled and no further attempt is made. Pre-flight checks still come first. The listener is removed when the call ends. A `signal` that is not an `AbortSignal` now fails pre-flight as `rejected` with reason `invalid-option`.

- [#446](https://github.com/resq-software/npm/pull/446) [`24c2bd0`](https://github.com/resq-software/npm/commit/24c2bd0f6657d6c4280bcd971df6f44044772ef0) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Add `tracing: { clientSpan: false }` to turn off Effect's own HttpClient span
  
  Effect's client span ends with the raw `HttpClientResponse`, whose request carries the unredacted URL and headers, so a tracer that records span exits sees them. With `clientSpan: false` that span is not made, on any attempt or redirect hop (nor for an `HttpClient` request a custom client makes from inside its send step), and the call is traced only by the package's span, whose exit holds nothing from the response. A fetcher call made inside a client's send step follows its own `tracing` option. One exception keeps Effect's span: a client that provides `HttpClient.TracerDisabledWhen` itself, inside its own send step, replaces the package's setting for the requests that predicate does not skip. The package then writes `traceparent` and `b3` from its own span onto every request it sends, as Effect would have written them: not when the tracer is disabled, `Tracer.DisablePropagation` is set, `HttpClient.TracerPropagationEnabled` is `false` or the caller's `HttpClient.TracerDisabledWhen` skips the request. The option is checked and read once in pre-flight; any other value, an unknown key (own or inherited) or a getter that throws fails with `invalid-option`. The default keeps today's spans. `TracingOptions` is exported.

- [#443](https://github.com/resq-software/npm/pull/443) [`b5087cd`](https://github.com/resq-software/npm/commit/b5087cd93ebe798ee0c0e34be1dea06845ca76cf) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Add structured, log-safe `issues` to `FetcherValidationError` and a `validation: { errors }` option
  
  `FetcherValidationError` gains `issues` and `issuesTruncated`, and `toSafeJSON()` now includes both. Each issue is `{ path, code, expected?, summary }`:
  - `code` is one of `invalid_type`, `invalid_value`, `check_failed`, `missing_key`, `unexpected_key`, `forbidden`, `one_of` and `truncated`.
  - `expected` comes from the schema: its identifier, a type name, a union's members, or a check's description.
  - `summary` is a fixed sentence for the code.
  
  An issue never carries an input value or a custom filter message, and a key the schema does not declare (a record or excess key, or one a custom check built from a value) shows as `[key]`, as does every number in a custom check's own path. The list is bounded: at most 64 issues, 32 issue-tree nodes deep and 8,192 nodes visited. If those limits leave nothing else, a single `truncated` issue says so. The list is empty when the schema throws instead of reporting, and `problems` then holds what it threw. The exported `FetcherValidationErrorSafeJSON` type gains both as optional fields, so code that builds one keeps compiling; `toSafeJSON()` always sets them. Issues passed to the error's constructor are held to the same bounds: only their documented fields, a known code with its fixed summary, `expected` capped at 200 characters, at most 64 path segments and 64 issues, with `issuesTruncated` set when anything is cut or dropped.
  
  `validation: { errors: "all" }` collects every issue instead of the first (the default, `"first"`, is unchanged). In that mode `problems` is capped at 8,192 characters. Any other `validation` value fails pre-flight with `invalid-option`. `problems` and `responseData` are otherwise unchanged.

## 3.2.1

### Patch Changes

- [#425](https://github.com/resq-software/npm/pull/425) [`fdd159e`](https://github.com/resq-software/npm/commit/fdd159e59c1cfdaf511ceb14efac27f3fb8f3f93) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Fix the fetcher span ending with the decoded body or a throwing callback's exception, pre-flight errors ignoring `createHttpRedactionLayer` names, `3xx` responses being retried by default, `bodyType: "text"` serialisation failures escaping as defects, serialisation errors losing their cause, a caller `Content-Type` stripping the `FormData` multipart boundary, and body-encoding failures reporting attempt 0

## 3.2.0

### Minor Changes

- [#421](https://github.com/resq-software/npm/pull/421) [`58cb5a1`](https://github.com/resq-software/npm/commit/58cb5a1be106993ab0e7166b564648bf8c6db5cf) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Add `baseUrl`, `originHeaders`, `retryOn`, `maxRedirects` and `maxErrorBodyChars` options to the fetcher, so callers can set the base URL per call or per run, send headers to one exact origin only, and replace the retry rule

### Patch Changes

- [#421](https://github.com/resq-software/npm/pull/421) [`58cb5a1`](https://github.com/resq-software/npm/commit/58cb5a1be106993ab0e7166b564648bf8c6db5cf) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Fix `retries: NaN` retrying forever and `retryDelay: Infinity` hanging; `NaN`, negative, fractional-where-whole and unusable infinite numeric options now fail with a `FetcherError` before anything is sent

- [#421](https://github.com/resq-software/npm/pull/421) [`58cb5a1`](https://github.com/resq-software/npm/commit/58cb5a1be106993ab0e7166b564648bf8c6db5cf) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Fix `fetcher()` reading the environment when the effect is built, which threw where `process` is undefined and fixed the base URL at build time; it is now read each time the effect runs, keeps bundler `process.env.NAME` substitution working, and leaves relative paths to `location` in web workers as in browsers

- [#421](https://github.com/resq-software/npm/pull/421) [`58cb5a1`](https://github.com/resq-software/npm/commit/58cb5a1be106993ab0e7166b564648bf8c6db5cf) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Fix query parameters being appended with a second `?` to a URL that already has a query, and being lost inside a `#fragment`

- [#421](https://github.com/resq-software/npm/pull/421) [`58cb5a1`](https://github.com/resq-software/npm/commit/58cb5a1be106993ab0e7166b564648bf8c6db5cf) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Fix `Authorization` and other headers from a provided `FetchHttpClient.RequestInit` being sent to a cross-origin redirect target when the fetcher follows redirects itself

- [#421](https://github.com/resq-software/npm/pull/421) [`58cb5a1`](https://github.com/resq-software/npm/commit/58cb5a1be106993ab0e7166b564648bf8c6db5cf) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Fix host allow/block lists being bypassed by relative paths that resolve to another host in a browser (`//host`, `/\host`, leading whitespace), by `file:` and `data:` URLs, by custom clients that rewrite the URL, and, outside browsers, by redirects: requests with host lists or origin headers now follow `301`/`302`/`303`/`307`/`308` themselves, check every hop and release unfollowed redirect bodies

- [#421](https://github.com/resq-software/npm/pull/421) [`58cb5a1`](https://github.com/resq-software/npm/commit/58cb5a1be106993ab0e7166b564648bf8c6db5cf) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Reject a `baseUrl` with a query or fragment and an `originHeaders` key whose path the URL parser would collapse, release every response of an attempt when it ends on any HttpClient backend, and stop error-body caps from splitting surrogate pairs

- [#421](https://github.com/resq-software/npm/pull/421) [`58cb5a1`](https://github.com/resq-software/npm/commit/58cb5a1be106993ab0e7166b564648bf8c6db5cf) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Fix quadratic-time trimming of trailing dots in hostnames checked against `blockedHosts`, which let a URL with a long run of dots block the event loop

- [#421](https://github.com/resq-software/npm/pull/421) [`58cb5a1`](https://github.com/resq-software/npm/commit/58cb5a1be106993ab0e7166b564648bf8c6db5cf) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Cap upstream body text kept on fetcher errors at 2,000 characters, replace control characters in error messages, and keep `Retry-After` on a timeout error when a 429 or 503 body stalls

## 3.1.0

### Minor Changes

- [#416](https://github.com/resq-software/npm/pull/416) [`76f2b9f`](https://github.com/resq-software/npm/commit/76f2b9f0bccf9e37618fb64441e95f8cfba6d3dd) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Add an end-to-end request deadline, OpenTelemetry tracing spans and the `@resq-systems/http/observability` subpath with URL and header redaction to the fetcher

- [#416](https://github.com/resq-software/npm/pull/416) [`76f2b9f`](https://github.com/resq-software/npm/commit/76f2b9f0bccf9e37618fb64441e95f8cfba6d3dd) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Raise the peer dependency minimums to `effect` ^4.2.1 and `@effect/platform-bun` ^4.2.1

- [#416](https://github.com/resq-software/npm/pull/416) [`76f2b9f`](https://github.com/resq-software/npm/commit/76f2b9f0bccf9e37618fb64441e95f8cfba6d3dd) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Carry the redacted URL in `FetcherError.url` and error messages, and tag `FetcherError` and `FetcherValidationError` with literal `_tag` fields

- [#416](https://github.com/resq-software/npm/pull/416) [`76f2b9f`](https://github.com/resq-software/npm/commit/76f2b9f0bccf9e37618fb64441e95f8cfba6d3dd) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Honour Retry-After on 429 and 503 by default, waiting up to `maxRetryAfter` and failing fast when the server asks for longer (opt out with `respectRetryAfter: false`)

## 3.0.1

### Patch Changes

- [#406](https://github.com/resq-software/npm/pull/406) [`d4a3a11`](https://github.com/resq-software/npm/commit/d4a3a11b63794df7b405bc66eb0006ede747e2b6) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Fix fetcher per-attempt timeout to also cover the response body read (slow bodies now time out), onError skipping pre-flight failures, trailing-dot hosts bypassing blockedHosts, and shouldRedirectToHttps being case-sensitive

- [#406](https://github.com/resq-software/npm/pull/406) [`d4a3a11`](https://github.com/resq-software/npm/commit/d4a3a11b63794df7b405bc66eb0006ede747e2b6) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Fix createPaginatedSchema and createApiResponseSchema returning schemas that could not be passed to Schema.decodeUnknown or the fetcher schema option under effect 4 typing (any schema is still accepted, and the result is now typed from the argument)

- [#406](https://github.com/resq-software/npm/pull/406) [`d4a3a11`](https://github.com/resq-software/npm/commit/d4a3a11b63794df7b405bc66eb0006ede747e2b6) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Fix a stalled response body after a non-429 4xx status being retried instead of failing with the received status

- [#406](https://github.com/resq-software/npm/pull/406) [`d4a3a11`](https://github.com/resq-software/npm/commit/d4a3a11b63794df7b405bc66eb0006ede747e2b6) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Fix allow-list matching of hosts with repeated trailing dots, refuse non-upgradable schemes in shouldRedirectToHttps, and treat an all-https x-forwarded-proto chain as secure
- Updated dependencies [[`d4a3a11`](https://github.com/resq-software/npm/commit/d4a3a11b63794df7b405bc66eb0006ede747e2b6)]:
  - @resq-systems/types@0.2.1

## 3.0.0

### Major Changes

- [#359](https://github.com/resq-software/npm/pull/359) [`e3b7444`](https://github.com/resq-software/npm/commit/e3b7444f09d9fa14b48edbaf00ecee3b4bec9273) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Require effect ^4.0.0 stable and import the HTTP client from the flattened `effect/http` path

## 2.1.0

### Minor Changes

- [#347](https://github.com/resq-software/npm/pull/347) [`7b48c29`](https://github.com/resq-software/npm/commit/7b48c29093410e0e3e0af5e4bb3d5b614d657166) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Replace the `Schedule.both` retry cap removed in effect 4.0.0-rc.117 with `Schedule.upTo` and raise the effect peer range to `>=4.0.0-rc.117`, since `Schedule.upTo` does not exist below it

## 2.0.2

### Patch Changes

- Updated dependencies [[`b43014e`](https://github.com/resq-software/npm/commit/b43014e16296172959680150ad1a31d6cf346b04)]:
  - @resq-systems/types@0.2.0

## 2.0.1

### Patch Changes

- [#179](https://github.com/resq-software/npm/pull/179) [`4a8cf9a`](https://github.com/resq-software/npm/commit/4a8cf9a1d0b8d76e9c380067c446a209117032a2) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Replace `workspace:*` internal dependency ranges with concrete semver so published packages install cleanly outside the monorepo

## 2.0.0

### Major Changes

- [#171](https://github.com/resq-software/npm/pull/171) [`1f28d41`](https://github.com/resq-software/npm/commit/1f28d4141dbaf389f0096cb93fde02e2a553e3ca) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Type SSRF allowedHosts/blockedHosts as a template-literal HostPattern union so malformed host entries fail to compile, and make fetcher body-type handling exhaustive

### Patch Changes

- [#171](https://github.com/resq-software/npm/pull/171) [`1f28d41`](https://github.com/resq-software/npm/commit/1f28d4141dbaf389f0096cb93fde02e2a553e3ca) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Republish with corrected manifests. Earlier releases via the tag-triggered
  `release-package.yml` workflow used `bunx npm publish`, which does not rewrite
  Bun's `workspace:*` protocol, so these packages shipped with unresolvable
  `workspace:*` dependencies (`@resq-systems/types`, `@resq-systems/dsa`,
  `@resq-systems/constants`) that break `bun install` / `npm install` in
  downstream consumers. The workflow now uses `bun publish`, which resolves the
  protocol to concrete versions at pack time.

  `@resq-systems/rate-limiting` additionally re-adds a `@deprecated`
  `RateLimitCheckResult` type alias for the renamed `RateLimitDecision`, restoring
  backward compatibility for consumers written before the rename.

## 1.0.0

### Major Changes

- [#168](https://github.com/resq-software/npm/pull/168) [`1d0f73c`](https://github.com/resq-software/npm/commit/1d0f73c6b8dbb5a09e3260ad78ab1fd7ac5c4636) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Replace RequestBody `any` with a JSON/FormData union and brand request IDs as sanitized RequestId

### Minor Changes

- [#167](https://github.com/resq-software/npm/pull/167) [`c80c8b8`](https://github.com/resq-software/npm/commit/c80c8b8f0eecd3e12af3e74cdd26aac98337675b) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Rebrand to ResQ Systems: rename npm scope `@resq-sw/*` → `@resq-systems/*`

  **BREAKING (npm scope rename):** every package is republished under the new
  `@resq-systems` scope. Consumers must update imports and dependencies from
  `@resq-sw/<pkg>` to `@resq-systems/<pkg>`; the old `@resq-sw/*` packages will be
  deprecated on npm. Also updates the short brand name to "ResQ Systems", email
  copy and From-name to "ResQ Systems", and standardizes copyright/author metadata
  to "ResQ Systems, Inc." Domains (`resq.software`) and the product name
  ("ResQ Tactical OS") are unchanged.

### Patch Changes

- Updated dependencies [[`1d0f73c`](https://github.com/resq-software/npm/commit/1d0f73c6b8dbb5a09e3260ad78ab1fd7ac5c4636)]:
  - @resq-systems/types@0.1.0

## 0.2.0

### Minor Changes

- [#152](https://github.com/resq-software/npm/pull/152) [`23ce8e3`](https://github.com/resq-software/npm/commit/23ce8e3f59c54a010bff42b3b2a76b6df0b2dc99) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Resolve security, algorithmic consistency, and memory leak issues:
  - @resq-sw/security: Implement recursive prototype pollution protection in `sanitizeJson` and `sanitizeObject`. Integrate DOMPurify for HTML sanitization when `allowHtml` is enabled in `validateUserInput`.
  - @resq-sw/http: Add SSRF protection with optional `allowedHosts` and `blockedHosts` in `FetcherOptions` to restrict requests to internal or untrusted networks.
  - @resq-sw/rate-limiting: Address memory leaks in memory-based rate-limit stores, `KeyedThrottle`, and `KeyedDebounce` by using the LRU cache from `@resq-sw/dsa` with configurable capacity limits.
  - @resq-sw/dsa: Add an optional `onEvict` callback to `LRUCache` to support cleanup tasks like canceling active timers during eviction, and skip expired entries when calling keys(), values(), and entries() iterators.

### Patch Changes

- [#156](https://github.com/resq-software/npm/pull/156) [`52a18eb`](https://github.com/resq-software/npm/commit/52a18eba2e89d17aa6056c802b16fff53bdbfde1) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Correct the `effect` peer ranges to the versions these packages are actually built and tested against.

  Every package here declared `effect: ">=3.0.0"` while pinning `effect@4.0.0-beta.*` in
  devDependencies, so v3 was never exercised. Checked against effect `3.21.4` (the newest v3),
  these runtime symbols do not exist:

  - `@resq-sw/http` — `Schema.Literals`, `Schema.decodeUnknownExit`, `Effect.timeoutOrElse`,
    `Schedule.both`, `Schedule.while`
  - `@resq-sw/dsa` — `Schema.isGreaterThan`, `Schema.isGreaterThanOrEqualTo`, `Schema.isMinLength`
  - `@resq-sw/email-templates` — `Schema.decodeUnknownExit`, `Schema.isPattern`, `Schema.Literals`
  - `@resq-sw/security` — `Schema.decodeUnknownExit`, `Schema.isGreaterThan`, `Schema.isPattern`,
    `Schema.Literals`, `Schema.makeFilter`

  `@resq-sw/rate-limiting` has no such gap on 3.21.4, but `Schema` only entered effect core at
  3.10, so `>=3.0.0` was wrong there too; its range now matches what CI builds against.

  All five move to `effect: ">=4.0.0-beta.78"`.

  `@resq-sw/http` additionally drops its required `@effect/platform` peer. It imports only
  `effect` and `effect/unstable/http` — `@effect/platform` appears nowhere in `src/`, is not even
  a devDependency, and has no v4 release; its v3 line imports `effect/Either` and `effect/FiberRef`,
  which effect v4 removed, so installing it alongside effect v4 yields an unimportable module.
  The optional `@effect/platform-bun` peer moves from `>=0.40.0` to `>=4.0.0-beta.78`, because the
  old range resolved to `0.90.0` — the v3 line — steering Bun consumers into the same broken pairing.

  No runtime or API change in any package: exports, behavior, and types are untouched.

## 0.1.2

### Patch Changes

- [#141](https://github.com/resq-software/npm/pull/141) [`2a3c926`](https://github.com/resq-software/npm/commit/2a3c926fc6fb88cae74984f637f99cf37de5da71) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Adopt effect 4.0.0-beta.93: bump the pinned dev version and the root effect override from beta.50, validated against the full build and test suite

- [#145](https://github.com/resq-software/npm/pull/145) [`c6982a6`](https://github.com/resq-software/npm/commit/c6982a6474860ddc400c622c7b9d3e2dfafe58d8) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Add @total-typescript/ts-reset devDependency and reset.d.ts to improve global typing defaults during development, keeping it out of the published library output.

- [#145](https://github.com/resq-software/npm/pull/145) [`c6982a6`](https://github.com/resq-software/npm/commit/c6982a6474860ddc400c622c7b9d3e2dfafe58d8) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Update TypeScript to 7.0.2 across all packages

# @resq-sw/http

## 0.1.1

### Patch Changes

- [`43626e2`](https://github.com/resq-software/npm/commit/43626e2616195cf50df5b932054320e2db6c3373) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Initial release with tsdown builds, comprehensive tests, and package READMEs
