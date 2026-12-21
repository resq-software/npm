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

# `@resq-systems/http` 4.0 — Plan

Status: **proposed**, 2026-12-21
Applies to: `@resq-systems/http`

Nothing here is implemented. The plan covers the road from 3.2 to 4.0: fixes that
can ship now, additions for 3.x minors, and the breaking changes that need a major
release. Statements about today's behaviour were checked against the code at
`5cbd8fb`, most of them with experiments against local servers.

## What the package is for

Effect's `HttpClient` already sends requests, follows redirects, retries and traces.
This package exists for what it adds on top: defaults that are safe to leave on,
failures callers can handle without reading messages, bounded use of memory and
time, and nothing private in logs or spans. Everything below serves one of those
four aims. Features that Effect already provides and that compose with the fetcher
(circuit breakers, rate limiters, semaphores, caches) stay in Effect; see
[Not doing](#not-doing).

## Decisions taken

The maintainer settled these on 2026-12-21:

1. **Opt-ins.** The temporary 3.x opt-ins live under one `future` option, are
   grouped, and are removed together in 4.0.
2. **Error classes.** A hand-written base class `FetcherError`, which every error
   class extends, each with its own `_tag`. `instanceof FetcherError` keeps working.
3. **`500`** stays in the default retry list.
4. **`POST` and `PATCH` are never retried automatically without an idempotency key**,
   not even after a connection failure. A transport error does not reliably say
   whether the request was sent. A test server that read a `POST` and then dropped
   the connection received the same body three times with `retries: 2`. `retryOn`
   remains the explicit way to retry them, for example on `429`.
5. **Bodies on `OPTIONS` and `DELETE` are sent.** RFC 9110 allows content on both,
   and some APIs require a `DELETE` body.
6. **Body text leaves error messages entirely** in 4.0, with no opt-out. It stays on
   `bodyExcerpt` and `responseData`, and a body-free `toSafeJSON()` serves logging.

## Ground rules

1. **Opt in early.** Every new default that can be switched on in place gets a 3.x
   opt-in, so callers can switch early and test; 4.0 flips the defaults. Changes
   that alter a type cannot be switched in place, so their lead-in is an addition:
   the error classes (§2) get a `kind` field with the same names, `head()` (§9)
   gets `headResponse`, and the URL rule (§5) has a one-line recipe.
2. **One migration guide**, in the README and the 4.0 CHANGELOG entry, with a
   before/after for each change.
   [What it must cover](#what-the-migration-guide-must-cover) is listed below.
3. **Tests first.** Each change starts with a test of today's behaviour, which flips
   to the new expectation in the same PR.
4. **No new runtime dependencies.** `@resq-systems/types` stays the only one; a
   subpath that needs more uses optional peers.

The `future` flags, all removed in 4.0:

| Flag | Applies early |
|---|---|
| `bodyFreeMessages` | §1 |
| `strictRetry` | §3, §4 |
| `strictBody` | §6 |
| `boundedDefaults` | §8 |
| `terminalOnError` | §7 |
| `checkedRedirects` | §10 |
| `strictUrls` | §11 |

## 3.2.x — fixes

These change no documented behaviour, so they ship as patches.

1. **The package's span ends with the decoded body.** `withSanitizedSpan` sanitises
   only the error channel, so a custom tracer's `span.end` receives an
   `Exit.Success` holding the decoded response. The span instead wraps an effect
   that succeeds with nothing; the value is kept in a per-run closure and returned
   after the span ends.
2. **Pre-flight rejections ignore the redaction layer.** They redact with the
   built-in defaults and the per-call `redactedQueryParams` only, not with
   `UrlParams.CurrentRedactedNames`. So names configured through
   `createHttpRedactionLayer` leak in `error.url` for every rejection (blocked or
   disallowed host, invalid option, invalid URL, invalid base URL), and in the
   message of the invalid-URL rejection. One shared redaction helper replaces the separate code in pre-flight,
   execution, transport scrubbing and span attributes, so the sites cannot drift.
3. **`304` and any other `3xx` that reaches the error path are retried.** Retrying a
   `3xx` never helps. It is now never retried by default; `retryOn` still sees it.
4. **A `bodyType: "text"` serialisation failure escapes as a defect** (a circular
   object, a `BigInt`) and skips `onError`. It becomes the same typed, final
   failure as a JSON serialisation failure.
5. **The serialisation-failure message has no detail** (`Failed to serialize request
   body: ` and nothing after it) and drops the cause. It gets a fixed phrase and
   keeps the original error as `cause`, without echoing the body.
6. **A caller `Content-Type` on a `FormData` body strips the multipart boundary.**
   For `FormData` the caller's header is dropped, so the runtime's boundary stays.
7. **Body-encoding failures report attempt `0`**: the form-mismatch error and the
   serialisation failure. They report `1`, like every other pre-flight failure.
8. **Documentation.**
   - `head()`, `204` and empty `2xx` responses resolve to `null`. `head()`'s doc
     promises content-length probing, which the current API cannot do.
   - `null` and `undefined` both mean "no body".
   - Each retry restarts the redirect chain, so the bound is attempts × hops.
   - A "Composing with Effect" section:
     - one layer owns retries, since an Effect retry around the fetcher multiplies
       attempts;
     - a client built with `withCircuitBreaker` or `withRateLimiter` carries the
       combinator's error in its type, so it does not satisfy the `HttpClient`
       service without a cast (3.3 adds a typed helper), and until `strictRetry` or
       4.0 its errors are retried unless `retryOn` refuses them;
     - on a cross-origin redirect hop, `fetch` and Effect's redirect follower drop
       `Authorization`, but other headers, whether from `headers` or from a
       client-level `mapRequest` (an `x-api-key`, say), go to every hop, so
       per-origin credentials belong in `originHeaders`.
   - Effect's own `HttpClient` span ends with the raw `HttpClientResponse`
     (unredacted URL and headers); see the 3.3 tracing option.

## 3.3 — safety additions

Additive. Defaults do not change, with one exception that the changelog calls out:
`signal` starts working. Every other new behaviour is reached by setting the new
option or a `future` flag.

- **`kind` on `FetcherError`**, `bodyExcerpt`, and `toSafeJSON()` (§1, §2). `kind`
  is the 4.0 class name without `Fetcher` and `Error`, in kebab case: `status`,
  `timeout`, `deadline`, `transport`, `parse`, `too-large`, `aborted` or
  `rejected`, and `validation` on `FetcherValidationError`. The fields those
  classes add (`reason`, `limit`, `received`, `source`, `contentType`) arrive on
  `FetcherError` at the same time, set for the kinds that use them, so code written
  against `kind` moves to the classes without new logic.
- **`idempotencyKey`** and **`DEFAULT_RETRY_STATUSES`** (§3, §4).
- **Cancellation.** `signal` is accepted today but documented as not wired:
  aborting it cancels nothing, whether headers are pending, the body is stalled or a
  retry is sleeping. Fiber interruption cancels all three. Wiring it means:
  - racing the whole run against the signal, inside the span, so it covers
    attempts, sleeps and body reads;
  - checking `signal.aborted` before the first attempt, so nothing is sent;
  - failing with a typed, final `kind: "aborted"` carrying `signal.reason`, which is
    distinct from a timeout;
  - removing the listener on completion, so long-lived signals do not leak;
  - saying so in the changelog: the option is documented as inert today, so a call
    whose signal is already aborted, or fires, now fails where it used to
    succeed.
- **Bounded reading.** The whole body is buffered before `maxErrorBodyChars`
  applies: a 50 MB error body was read in full to keep 2,000 characters, and
  success bodies have no limit at all. New options `maxResponseBytes` and
  `maxErrorBodyBytes` are enforced by a counting reader over the body stream.
  - `Content-Length` serves only as a fast reject, and decoded bytes are what count.
  - `maxResponseBytes` applies to `2xx` bodies. Going over it cancels the body, so
    the connection is released, and fails with `kind: "too-large"`.
  - `maxErrorBodyBytes` only truncates. The reader stops at the limit and cancels
    the rest, and the call still fails as the status failure, with its status,
    `Retry-After` and retry rules unchanged. `bodyExcerpt` holds the text read; a
    JSON body cut short is not parsed, so `responseData` is absent.
  - A response with no body (`204`, `205`, `HEAD`, `Content-Length: 0`) is read as
    empty. Effect's body stream fails with `EmptyBodyError` when there is no body,
    so the reader must not treat that as a read failure.
  - Both are unbounded by default in 3.x; §8 sets 4.0 defaults.
- **Backoff shaping.** Today the delay is `retryDelay × 2ⁿ`, raised to `Retry-After`,
  with no jitter and no cap; at large `n` it overflows to `Infinity`. New options:
  `retryJitter` (`"none"` by default, or `"full"`) and `maxRetryDelay` (default
  `Infinity`). The randomness comes from Effect's `Random`, so tests can seed it.
  The wait becomes `max(retryAfter, min(maxRetryDelay, jitter(retryDelay × 2ⁿ)))`:
  the cap and the jitter apply to the computed backoff only, never to a server's
  `Retry-After`, and `maxRetryAfter` keeps its meaning (a longer `Retry-After`
  ends the retries).
- **Callbacks.** `onAttemptError(error, { attempt, retriesLeft, willRetry })` fires
  once per failed attempt of any kind. `onRetry({ attempt, nextAttempt, delayMs,
  error })` fires before each backoff sleep. Both run inside the sanitised span and
  receive redacted errors.
- **Request body types.** `bodyType: "raw"` sends a string, `Uint8Array`,
  `ArrayBuffer` or `Blob` as it is: these can be sent again on a retry, unlike a
  stream. `bodyType: "urlencoded"` sends `URLSearchParams` or a plain record.
- **Tracing option.** `tracing: { clientSpan: false }` turns off Effect's
  `HttpClient` span, whose exit holds the raw response. Effect writes `traceparent`
  only from that span, so with it off the package writes the header from its own
  span, honouring `TracerPropagationEnabled`; otherwise distributed traces would
  break at every call.
- **A typed helper for combinator clients.** A client built with
  `withCircuitBreaker` or `withRateLimiter` carries the combinator's error in its
  type, so it cannot be provided as the `HttpClient` service without a cast. The
  helper provides it and keeps the combinator's error recognisable (§4).
- **The `future` flags** in the table above.

## 3.4 — responses and clients

Additive.

- **Response metadata.** `getResponse`, `postResponse`, … and `headResponse` resolve
  to a `FetcherResponse<T>`:

  | Field | Meaning |
  |---|---|
  | `data` | the decoded body |
  | `status` | the final status |
  | `headers` | Effect's `Headers`: values stay readable, and Effect's `Redactable` masks the redacted names when the value is inspected |
  | `url` | the redacted request URL |
  | `durationMs` | the whole call, backoff included |
  | `attempts` | attempts made |
  | `traceId` | when one was resolved |

  Every verb runs through one internal path that produces the response; the
  existing verbs return its `data`, so their results do not change.
- **`responseType`**: `"json"` (default), `"text"`, `"bytes"` or `"void"`. Today a
  text or binary `2xx` body fails with a JSON parse error, so there is no way to
  fetch one. `"void"` skips reading and releases the connection. Every type honours
  `maxResponseBytes`.
- **Headers on status errors.** A status error carries an allow-list of response
  headers (`etag`, `last-modified`, `location`, `retry-after`, `link`,
  `cache-control`, `content-type`; matched exactly, ignoring case). `location` and
  `link` hold URLs, so they go through the same query redaction as `error.url`.
  `toSafeJSON()` leaves `headers` out. Today a `304` fails with no headers, so a
  conditional `GET` cannot read its validator.
- **`makeFetcher(defaults)`** returns the verbs with defaults merged into
  `FetcherOptions` before pre-flight, so host lists, origin-scoped headers and
  redirect checks still apply to every call. The merge is per option, so a call
  cannot remove a default's protection:
  - `blockedHosts` and `redactedQueryParams` are combined;
  - when both set `allowedHosts`, a host must be on both lists;
  - `headers` merge with names compared ignoring case, and `originHeaders` merge
    per origin; the call wins on a clash;
  - every other option, callbacks included, is replaced by the call's value.
- **`request({ method, url, body, params, ...options })`**: the options-object entry
  point, with the same result as the verbs. `del()` and `options()` keep their
  signatures and take a body as `options.body`. A `DELETE` or `OPTIONS` body given
  either way is sent; `request()` is new, so it refuses a `GET` or `HEAD` body from
  the start.
- **`@resq-systems/http/testing`**: a mock-client `Layer`, response helpers and a
  loopback-server helper, for consumers' tests and the package's own.

## 3.5 — streaming

Additive. `getStream` resolves to `Stream<Uint8Array>` and needs a `Scope`, so the
caller owns the connection. Returning a stream from the current per-attempt scope
fails once that scope closes, so the type has to make the caller hold it. Rules:

- `timeout` covers the response headers only;
- the call is not retried once the first byte has arrived;
- `maxResponseBytes` is enforced as the stream is read;
- a read failure partway through fails the stream as a transport failure with
  `reason: "body-read"`;
- nothing bounds the time between chunks, so callers bound a stalled stream with
  Effect's `Stream` timeout operators or by closing the scope.

## 4.0 — the breaking changes

### 1. Error messages without upstream body text

**Today.** `parseResponse` builds `HTTP 503: <body excerpt>` for a non-2xx response
(`429` has its own message, without the body), and
`Failed to parse JSON response. Status: …, Content-Type: …, Body: <excerpt>` for a
`2xx` body that is not JSON. The excerpts are capped (at `maxErrorBodyChars`, and at
200 characters for the parse message) and cleaned of control characters, but they are
still upstream content. They can hold personal data, tokens or internal stack traces,
and they reach every log line that prints the error (`String(error)`,
`Cause.pretty`, error trackers). For a non-2xx response whose body is not JSON,
`responseData` is `undefined`, so the message is today the only place that text
survives.

**4.0.** The message names only what happened: `HTTP 503`, or
`Response is not valid JSON (status 200, content-type text/html)`. The body stays
on fields callers read on purpose: `responseData` (the parsed body, as today) and
`bodyExcerpt` (the cleaned text, capped at `maxErrorBodyChars`, for JSON and
non-JSON bodies alike). `toJSON()` returns the same object as `toSafeJSON()`
(3.3): kind, tag, message, status, redacted URL, attempt, trace ID and
`retryAfterMs`, with no body fields. Today `JSON.stringify(error)` includes
`responseData`. `FetcherValidationError`, which keeps the whole decoded body in an
enumerable `responseData`, gets the same `toJSON()`; it omits `responseData` and
`problems`, whose schema messages can quote values from the body.

### 2. Tagged error classes

**Today.** `FetcherError` (`_tag: "FetcherError"`) covers timeouts, deadlines,
transport failures, non-2xx statuses, malformed bodies, refused redirects, host-list
rejections, invalid options and body-encoding failures. Callers tell them apart by
`status`, `retryAfterMs`, `cause` and message text. Only schema failures have their
own class, `FetcherValidationError`. The README documents
`Effect.catchTag("FetcherError")` as the way to handle failures.

**4.0.** One class per kind of failure, each extending the `FetcherError` base class
and each with its own `_tag` for `Effect.catchTag`. Every class keeps `url`
(redacted), `attempt` and `traceId`, and a newly exported `isFetcherError` guard
matches all of them.

| Class and `_tag` | When | Fields beyond the common ones |
|---|---|---|
| `FetcherStatusError` | a non-2xx response | `status`, `responseData`, `bodyExcerpt`, `retryAfterMs`, `headers` (allow-listed) |
| `FetcherTimeoutError` | an attempt's `timeout` elapsed | `status` and `retryAfterMs` when a non-2xx response's body stalled; none for a header timeout or a stalled `2xx` |
| `FetcherDeadlineError` | the `deadline` elapsed | `status`, `responseData` and `retryAfterMs` of the last failure, as today; `lastFailure` (today's `cause`), absent when the deadline ends the first attempt |
| `FetcherTransportError` | the request or its body did not complete: a network failure, a reset or truncated body, a decompression failure | `reason`: `"network"` (Effect's `TransportError`, which does not say whether DNS, the connection or TLS failed) or `"body-read"`; a scrubbed description |
| `FetcherParseError` | a `2xx` body arrived and is not valid JSON | `status`, `contentType`, `bodyExcerpt` |
| `FetcherTooLargeError` | a `2xx` body went over `maxResponseBytes` (`maxErrorBodyBytes` only truncates; see 3.3) | `limit`, `received`, `source` (`"content-length"` or `"stream"`) |
| `FetcherAbortedError` | the caller's `signal` fired | `reason` (the signal's reason) |
| `FetcherRejectedError` | refused before a send, at a redirect hop, or by a client combinator | `reason` (below); for redirect reasons, `status` (the `3xx`, or `0` for an opaque redirect) |
| `FetcherValidationError` | the schema rejected the body | as today; name and tag unchanged, and it now extends `FetcherError` |

`FetcherRejectedError.reason` is one of:

- **Pre-flight:** `invalid-option`, `invalid-url`, `invalid-base-url`,
  `host-blocked`, `host-not-allowed`, `scheme-not-allowed`, `body-encoding`,
  `body-type-mismatch`, `body-not-allowed`.
- **Redirects:** `redirect-refused` (a hop's scheme or host was rejected),
  `redirect-unfollowable` (an opaque redirect, or one that cannot be checked while
  origin-scoped headers are set), `redirect-invalid-location`, `redirect-limit`.
- **Client combinators:** `circuit-open` (Effect's `CircuitBreakerError`) and
  `rate-limited` (`RateLimiterError`), recognised by `_tag`, and `client-error` for
  any other error that is not an `HttpClientError`; see §4.

Effect's other `HttpClientError` reasons map onto these: `EncodeError` is
`body-encoding`, `InvalidUrlError` is `invalid-url`, and `EmptyBodyError` means an
empty body, which is not a failure.

Rejected, too-large and aborted failures are final: they are never retried.

Four rules come with the table:

- **The `Fetcher` prefix is required.** Effect already uses `_tag: "TimeoutError"`
  (`Cause.TimeoutError`, what `Effect.timeout` fails with) and `"TransportError"` (an
  `HttpClientError` reason). Unprefixed tags would let
  `Effect.catchTag("TimeoutError")` catch an unrelated `Effect.timeout` in the same
  pipeline. The prefix also lets `FetcherValidationError` keep its name and tag.
- **The base constructor must not pin the prototype.** Today's constructors end
  with `Object.setPrototypeOf(this, FetcherError.prototype)`, which would turn
  every subclass instance back into a plain `FetcherError`: `instanceof
  FetcherStatusError` would be false and subclass methods would vanish. The call
  goes (the build targets ES2022, which needs no workaround), each subclass sets
  its own `_tag` and `name`, and a test checks `instanceof` for every class.
- **`FetcherTransportError` never carries the raw Effect error.** Its message embeds
  the unredacted request URL, which is why today's transport failure keeps only a
  scrubbed message and no `cause`.
- **An unreadable `2xx` body is a transport failure**, retryable, and not a
  `FetcherParseError`. Only a body that arrived and is not JSON is a parse error. An
  empty `2xx` body is not a failure at all; it resolves to `null`, as today.

### 3. No automatic retry of `POST` or `PATCH` without an idempotency key

**Today.** `retries` defaults to `0`. Once it is set, the built-in rule ignores the
method: the method reaches `retryOn` in its context, but a `POST` is sent again after
a timeout, a reset, a `503` or a `201` whose body did not parse. The side effect can
happen twice.

**4.0.** `POST` and `PATCH` are not idempotent (RFC 9110 §9.2.2; RFC 5789 for
`PATCH`), so the built-in rule never retries them, whatever `retries` says (decision
4). They are retried only when one of these holds:

- the call has an idempotency key;
- `retryOn` returns `true`. For these methods its `retryableByDefault` is `false`,
  so retrying is an explicit choice.

`GET`, `HEAD`, `OPTIONS`, `PUT` and `DELETE` are idempotent and retry as today. got
makes the same split: its default retry methods leave out `POST` and `PATCH`.

The idempotency key works like this:

- `idempotencyKey` takes a string, or `true` to generate one. It is sent as the
  `Idempotency-Key` header.
- A call has one key, created when the effect runs: once per run, never when the
  effect is built, so running the same effect again gets a new key. It is reused
  on every retry and on same-origin redirect hops (`307` and `308` send the body
  again).
- On a cross-origin hop the key is dropped. The package attaches it as an
  origin-scoped header for the first origin, which works wherever the package
  follows redirects itself (every call on a server in 4.0; see §10). In a browser
  page the browser follows redirects and the package cannot edit a hop, so the key
  goes with every hop. It is not a credential, so it does not make redirects
  unfollowable the way other origin-scoped headers do.
- An `Idempotency-Key` the caller sets in `headers` or `originHeaders` counts as the
  key and is handled the same way, so a key in `headers` stops reaching other
  origins. Setting `idempotencyKey` as well, with a different value, fails
  pre-flight (`invalid-option`).
- `true` uses `crypto.randomUUID`, or a v4 UUID built from `crypto.getRandomValues`
  where `randomUUID` is missing (browser pages served over plain HTTP). With neither,
  pre-flight fails (`invalid-option`).
- `PUT` and `DELETE` calls may pass a key too; it is sent, and their retry rule is
  unchanged.

### 4. Retry only failures that can recover

**Today.** The built-in rule retries everything except a non-`429` `4xx` (so `408` is
not retried) and a schema failure. That includes `501 Not Implemented`, `505`, `511`
and a malformed `2xx` body, which fails the same way on every attempt. A timeout
that carries a non-`429` `4xx` status (an error body that stalled) is deliberately
not retried. `Retry-After` is read on `429` and `503` only, and the wait is the
larger of the backoff and the header. Errors that a client combinator raises
instead of sending (`CircuitBreakerError` from `withCircuitBreaker`,
`RateLimiterError`, or a custom client's own error) look like transport failures:
no status, so they are retried.

**4.0.** By default, only these are retried:

- transport failures, including a `2xx` body that could not be read;
- timeouts, unless they carry a status outside the list below;
- `408`, `429`, `500`, `502`, `503` and `504`.

Everything else fails on the first attempt unless `retryOn` says otherwise.
`DEFAULT_RETRY_STATUSES` lets callers extend the list instead of copying it.
`Retry-After` is honoured on every retryable status. Errors from client combinators
become final `FetcherRejectedError`s (`circuit-open`, `rate-limited`,
`client-error`). In 3.x, `future.strictRetry` makes them final with
`kind: "rejected"` and the same `reason` values.

This narrows the defaults in most places and widens them in two: `408` is retried,
and `Retry-After` is honoured on `408`, `500`, `502` and `504`. The list is a subset
of got's defaults, which also include `413`, `521`, `522` and `524`. Callers behind a
CDN that returns those statuses add them with `retryOn` or `DEFAULT_RETRY_STATUSES`.

### 5. One relative-URL rule in browsers and on servers

**Today.** Two rules, depending on the runtime:

- **On a server**, `joinBaseUrl` joins every relative path to the base as text, with
  exactly one `/`. `api/users` and `/api/users` both mean `<base>/api/users`, and
  `//cdn.example/x` means `<base>//cdn.example/x`, a path on the same origin.
- **In a browser page or worker** (wherever `window` or `location` exists) with no
  `baseUrl`, the path goes to the transport unchanged, and the transport resolves it
  against the page URL. On `/app/settings`, `api/users` requests `/app/api/users`;
  `/api/users` requests `/api/users`; `//cdn.example/x` requests another host, which
  the host lists then check.

**4.0.** In a browser page or worker with no `baseUrl`, the base is the page's
origin, joined as on a server. What that changes:

- On a page below the root, paths without a leading slash (`api/users`, `./x`,
  `../x`) resolve from the origin root. Root-relative paths resolve as before.
- `//host/x` and `/\host/x` become paths on the page's origin, as on a server. A
  relative input can no longer reach another host. Callers that use
  protocol-relative URLs to reach another host pass an absolute URL instead.
- A custom `HttpClient` that completes relative URLs itself (`HttpClient.mapRequest`
  with `prependUrl`, a gateway client) now receives absolute URLs in the browser.
  Such callers set `baseUrl: ""`.
- `baseUrl: ""` keeps its meaning, "no prefix": the URL stays relative for the
  transport or a custom client, so it is also the way to keep today's page-relative
  resolution.
- On an opaque origin (`location.origin` is `"null"`, for `file:` pages and
  sandboxed frames) there is no origin to join, so resolution stays page-relative.

No `future` flag is needed: setting `baseUrl` to the page's origin already gives the
4.0 behaviour in 3.x, and the guide says so. The recipe skips opaque origins, where
`location.origin` is the string `"null"`: with
`const origin = globalThis.location?.origin`, pass
`baseUrl: origin !== undefined && origin !== "null" ? origin : undefined`.

### 6. Request bodies are sent as written, or refused

**Today.**

- A body is encoded only for `POST`, `PUT` and `PATCH`; for any other method it is
  dropped. The overloads stop this in TypeScript, but JavaScript callers, and
  callers whose method is a runtime value, lose the body silently.
- The test is `body != null`, so a JSON `null` body is never sent, although `null`
  is a valid `JsonValue`.
- A `Blob`, `ArrayBuffer`, typed array, `URLSearchParams`, `ReadableStream` or class
  instance passes the runtime unchecked and is JSON-encoded into something the
  caller did not mean.

**4.0.**

- Only `undefined` means "no body"; `null` is sent as the JSON document `null`.
- A body with `GET` or `HEAD` fails pre-flight (`body-not-allowed`). The `fetch`
  standard itself refuses a `GET` or `HEAD` body.
- A body with `OPTIONS` or `DELETE` is sent (decision 5), wherever it comes from:
  `fetcher()`'s body argument, `options.body` on `del()` and `options()`, or
  `request()`. The last two send it from 3.4; `fetcher()` sends it under
  `future.strictBody`. No positional signature changes.
- An object body that is not a plain object, an array or a `FormData` fails
  pre-flight (`body-type-mismatch`) unless `bodyType` says how to send it
  (`"raw"`, `"urlencoded"`, from 3.3).

### 7. `onError` fires once, for the terminal failure

**Today.** `onError` fires once per rejected schema decode inside the retry cycle,
and again when the effect finally fails. A final schema failure with the default
`retries` therefore reports the same error twice. Retried HTTP and transport
failures never reach it.

**4.0.** `onError` fires exactly once per failed call, for the terminal failure,
pre-flight rejections included. Per-attempt visibility is `onAttemptError` and
`onRetry` (3.3). The order is fixed: `onAttemptError`, then `onRetry` or `onError`.

### 8. Bounded by default

**Today.** No limit on response size (see 3.3), no jitter, no backoff cap, and
`retries: Infinity` with no `deadline` can retry forever.

**4.0.**

- `maxResponseBytes` defaults to 10 MiB, so a larger `2xx` body fails as too
  large. Callers that download larger bodies raise the limit or use `getStream`.
  `maxErrorBodyBytes` defaults to 64 KiB, which only truncates the excerpt.
- Backoff uses full jitter, and `maxRetryDelay` defaults to 30 seconds. Both apply
  to the computed backoff only (3.3); a server's `Retry-After` is still honoured up
  to `maxRetryAfter`.
- `retries: Infinity` without a finite `deadline` fails pre-flight
  (`invalid-option`); `deadline: Infinity` does not count.

`future.boundedDefaults` applies these defaults in 3.x.

### 9. `head()` returns metadata

**Today.** `head()` resolves to `null`, and the headers it exists to fetch are
unreachable.

**4.0.** `head()` resolves to a `FetcherResponse<void>`, as `headResponse` does from
3.4. The other verbs keep returning their data.

### 10. Redirect limits always apply

**Today.** With no host lists and no origin-scoped headers, the package leaves
redirects to the transport. The `fetch` client follows them itself and
`maxRedirects` is not applied: a redirect loop ends as a status-less transport
failure, which is retried, and one test with `maxRedirects: 2` and `retries: 1`
produced 254 server hits. Other clients do not follow at all, so the `3xx` comes
back as a status error.

**4.0.** On servers the package follows every redirect itself, as it already does
whenever host lists or origin-scoped headers are set. `maxRedirects` always applies,
and a loop ends as a final `redirect-limit` failure. What else changes:

- Clients that never followed redirects (a Node `http` client, a test mock) now
  follow them. `maxRedirects: 0` is the way to handle redirects by hand; the
  `redirect-limit` failure then carries the redacted `location`, as
  `redirect-refused` does.
- Cross-origin header handling becomes that of Effect's follower, which drops
  `Authorization`, `Proxy-Authorization`, `Cookie` and `baggage`; the fetch
  standard drops only `Authorization`. Other headers still go to every hop.
- Effect opens one client span per hop.

Browser pages keep the browser's own following, where a manual redirect is opaque
and the browser sets the limit.

### 11. Inputs with other schemes are refused

**Today.** An input such as `file:///etc/passwd`, `data:…` or `ftp://host/x` is not
an absolute `http(s)` URL, so on a server it is treated as a relative path and joined
onto the base (`<base>/file:///etc/passwd`).

**4.0.** Any input that names a scheme other than `http` or `https` fails pre-flight
(`scheme-not-allowed`) on every runtime.

## Architecture

- **Split `executeFetch` by responsibility**: body encoding, one attempt, the retry
  loop, finalisation. This is a behaviour-preserving refactor. It lands after the
  characterisation tests below and before the §2 error work, which touches the same
  sites.
- **One redaction helper** for pre-flight, execution, transport scrubbing and span
  attributes (3.2.x item 2).
- **One internal response path** that every verb maps over (3.4), so the metadata
  APIs and the plain verbs cannot diverge.

## Testing

- **Privacy conformance matrix.** For every failure kind and for success, with
  custom redaction names: no body text and no unredacted URL in `message`,
  `String(error)`, `Cause.pretty`, `toSafeJSON()`, `JSON.stringify(error)`,
  `error.url`, the URL-valued `headers`, span attributes or any span's exit
  (recorded with a custom tracer). The same suite checks that `traceparent` still
  reaches the server with the client span off.
- **Retry decision table** as a property test, using `fast-check` as a dev
  dependency: method × status × timeout with status × idempotency key × `retryOn`.
- **Cancellation** in every phase: before the first attempt, headers pending, body
  stalled, retry sleep, stream read.
- **Real sockets.** Partial and reset bodies, a 50 MB body against the byte limits
  (asserting the server sees the cancel), a 100 KB `503` page (still a retried
  status failure), `204` and `Content-Length: 0` under the limits, redirect loops
  in both redirect modes, and a server that drops a `POST` after reading it.
- **URL resolution** in a page, a worker and a server side by side, pinning
  relative, root-relative, `./` and `../`, protocol-relative, backslash and
  other-scheme inputs, `baseUrl: ""` and an opaque origin.
- **Idempotency key**: the same on every retry and same-origin `307`/`308` hop,
  absent after a cross-origin hop.
- **Type tests** (`*.test-d.ts`, as in `@resq-systems/types`): `catchTag` narrowing
  for every class, also in a pipeline that uses `Effect.timeout`; what
  `catchIf(isFetcherError, …)` leaves in the error type; response types per
  `responseType`.
- **Composition**: `withCircuitBreaker` and `withRateLimiter` on a loopback client,
  provided through the 3.3 helper, with their errors recognised.
- Benchmarks wait until there is a performance claim to test.

## Not doing

Effect 4.2.1 already provides these. They compose with the fetcher, because it takes
`HttpClient` from the context, so the README gets recipes instead of new code:

| Proposal | Instead |
|---|---|
| Circuit breakers | `HttpClient.withCircuitBreaker`; its errors become final failures (§4) |
| Per-origin concurrency limits | `Semaphore` or `PartitionedSemaphore` around the whole call, which also covers the body read |
| Deduplicating identical reads | `Cache` keyed on the full request, auth headers included |
| Retry budgets | a `Ref`-based budget in `retryOn`; a shared budget is application state |
| Conditional-request caching | a cache layer using the `304` status error and its headers (3.4) |
| Request prioritisation | not needed by any current caller |
| `/resilience` and `/streaming` subpaths | recipes; streaming is `getStream` (3.5) |
| Integration with `@resq-systems/rate-limiting` or `@resq-systems/dsa` | `HttpClient.withRateLimiter`; no new dependencies (ground rule 4) |

Also unchanged in 4.0:

- Positional arguments stay. `request()` (3.4) is the options-object form; moving
  every call to it can be a later major.
- Effect's `HttpClient` span stays on by default; 3.3 adds the option to turn it off.

## Sequencing

| Release | Contents |
|---|---|
| 3.2.x | the fixes above, with their regression tests, and the characterisation tests |
| 3.3 | safety additions, the `future` flags, the `executeFetch` split |
| 3.4 | `FetcherResponse`, `responseType`, headers on status errors, `makeFetcher`, `/testing`, the `request()` entry point |
| 3.5 | `getStream` |
| 4.0 | flip every default above, replace the single tag with the classes in §2, remove `future`, publish the migration guide |

## What the migration guide must cover

- **Error handling.**
  - `Effect.catchTag("FetcherError")` and `_tag === "FetcherError"` no longer match,
    because each kind has its own tag. Replace them with `Effect.catchTags`, which
    narrows the error type. `Effect.catchIf(isFetcherError, …)` handles all of
    them at run time but leaves the error type unchanged.
    `catchTag("FetcherValidationError")` keeps working.
  - `FetcherValidationError` now extends `FetcherError`, so an
    `instanceof FetcherError` check placed before an
    `instanceof FetcherValidationError` check now catches validation failures.
  - Tests that construct `new FetcherError(...)` construct the specific class.
- **Messages.** Every error message changes (§1). Log parsers, alerts and snapshot
  tests that match message text move to the class or `kind`, and to `status`.
  `JSON.stringify(error)` no longer includes body fields.
- **Field changes.** The deadline error's `cause` becomes `lastFailure`. A parse
  error's `responseData` (`{ originalError, responseText }` today) is replaced by
  `bodyExcerpt`.
- **Retries.**
  - `POST` and `PATCH` calls that rely on `retries` need an idempotency key, or a
    `retryOn` that accepts them.
  - No longer retried by default: `501`, `505`, `511`, other `5xx` outside the list
    (including CDN statuses such as `520`–`527`), malformed `2xx` bodies, and
    circuit-breaker or rate-limiter rejections.
  - Newly retried: `408`. `Retry-After` is now honoured on `408`, `500`, `502` and
    `504`.
  - Computed backoff is jittered and capped at 30 seconds; `Retry-After` is still
    honoured up to `maxRetryAfter`. `retries: Infinity` needs a finite
    `deadline`.
- **URLs.**
  - Browser and worker callers with relative paths on pages below the root, with
    protocol-relative URLs, or with a custom client that completes relative URLs
    (§5).
  - Inputs with a scheme other than `http(s)` (§11).
- **Bodies.**
  - `null` is sent as JSON.
  - `GET` and `HEAD` bodies are refused; `OPTIONS` and `DELETE` bodies are sent.
  - Non-plain object bodies need a `bodyType`.
- **Callbacks.** `onError` fires once; per-attempt handling moves to
  `onAttemptError`.
- **Limits.** `2xx` bodies over 10 MiB fail unless `maxResponseBytes` is raised.
  Error bodies over 64 KiB are truncated, so a large JSON error body has no
  `responseData`.
- **`head()`** resolves to a response object.
- **Redirects.** On servers the package follows every redirect. `maxRedirects`
  applies to every call; clients that never followed now do, and `maxRedirects: 0`
  keeps redirects for handling by hand; cross-origin hops drop `Cookie`,
  `Proxy-Authorization` and `baggage` as well as `Authorization`.

## Values to confirm at review

The plan proposes these; each is a single constant.

- `maxResponseBytes` 10 MiB, `maxErrorBodyBytes` 64 KiB.
- `maxRetryDelay` 30 seconds, with full jitter.
- The allow-list of headers kept on status errors (3.4).
