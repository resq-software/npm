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

Nothing here is implemented. Each change says what happens today, what 4.0 does
instead, and what can ship early in a 3.x minor. The decisions the maintainer needs
to make are collected at the end, after the list of what the migration guide must
cover.

## Why a major release

3.2 closed the security holes. What remains are defaults that are unsafe or
surprising, and fixing them changes what existing calls do:

- an error's `message` carries upstream response text into logs;
- every failure except a schema mismatch is one `FetcherError`, so callers branch on
  `status === undefined` and on message text;
- with `retries` set, a `POST` is sent again after a timeout, which can repeat a
  payment or an email;
- failures that will not recover on their own (`501`, a malformed `2xx` body) use up
  retries;
- the same relative path reaches different endpoints in a browser and on a server;
- a body passed with `GET` is dropped without a word.

Each of these breaks existing calls, so they ship together in one major release with
one migration guide.

## Ground rules

1. **Opt in early.** Every new default that can be switched on in place gets a 3.x
   opt-in, so callers can switch early and test; 4.0 flips the defaults. The error
   classes cannot be switched in place: their lead-in is a `kind` field with the same
   names, so code can be written against the kinds before 4.0.
2. **One migration guide**, in the README and the 4.0 CHANGELOG entry, with a
   before/after for each change. [What it must cover](#what-the-migration-guide-must-cover)
   is listed below.
3. **Tests first.** Each change starts with a test of today's behaviour, which flips
   to the new expectation in the same PR.

The 3.x opt-ins are temporary, so they are grouped under one `future` option (for
example `future: { strictRetry: true }`) and removed in 4.0. Decision 1 covers the
alternative.

## The changes

### 1. Error messages without upstream body text

**Today.** `parseResponse` builds `HTTP 503: <body excerpt>` for a non-2xx response
(`429` has its own message, without the body), and
`Failed to parse JSON response. Status: …, Content-Type: …, Body: <excerpt>` for a
`2xx` body that is not JSON. The excerpts are capped (at `maxErrorBodyChars`, and at
200 characters for the parse message) and cleaned of control characters, but they are
still upstream content. They can hold personal data, tokens or internal stack traces,
and they reach every log line that prints the error (`String(error)`,
`Cause.pretty`, error trackers). Spans are already body-free, so the `message` is the
remaining place where body text reaches logs without the caller asking for it.

For a non-2xx response whose body is not JSON, `responseData` is `undefined`, so the
message is today the only place that body text survives.

**4.0.** The message names only what happened: `HTTP 503`, or
`Response is not valid JSON (status 200, content-type text/html)`. The body stays
available on fields that callers read on purpose:

- `responseData`: the parsed body, as today, uncapped;
- `bodyExcerpt` (new): the cleaned text, capped at `maxErrorBodyChars`, for JSON and
  non-JSON bodies alike.

**3.x lead-in.** Add `bodyExcerpt` (additive) and `future.bodyFreeMessages`.

### 2. Tagged error classes

**Today.** `FetcherError` (`_tag: "FetcherError"`) covers timeouts, deadlines,
transport failures, non-2xx statuses, malformed bodies, refused redirects, host-list
rejections, invalid options and body-encoding failures. Callers tell them apart by
`status`, `retryAfterMs`, `cause` and message text. Only schema failures have their
own class, `FetcherValidationError`. The README documents
`Effect.catchTag("FetcherError")` as the way to handle failures.

**4.0.** One class per kind of failure, each with its own `_tag` for
`Effect.catchTag`. Every class keeps `url` (redacted), `attempt` and `traceId`. A
newly exported `isFetcherError` guard matches all of them, `FetcherValidationError`
included.

| Class and `_tag` | When | Fields beyond the common ones |
|---|---|---|
| `FetcherStatusError` | a non-2xx response | `status`, `responseData`, `bodyExcerpt`, `retryAfterMs` |
| `FetcherTimeoutError` | an attempt's `timeout` elapsed | `status` and `retryAfterMs` when a non-2xx response's body stalled; none for a header timeout or a stalled `2xx` |
| `FetcherDeadlineError` | the `deadline` elapsed | `status`, `responseData` and `retryAfterMs` of the last failure, as today; `lastFailure` (today's `cause`), absent when the deadline ends the first attempt |
| `FetcherTransportError` | the request or its body did not complete: DNS, connection, TLS, a reset or truncated body, a decompression failure | `reason` (Effect's transport reason tag) and a scrubbed description |
| `FetcherParseError` | a `2xx` body arrived and is not valid JSON | `status`, `contentType`, `bodyExcerpt` |
| `FetcherRejectedError` | refused before a send, or at a redirect hop | `reason` (below); for redirect reasons, `status` (the `3xx`, or `0` for an opaque redirect) |
| `FetcherValidationError` | the schema rejected the body | as today; name and tag unchanged |

`FetcherRejectedError.reason` is one of `invalid-option`, `invalid-url`,
`invalid-base-url`, `host-blocked`, `host-not-allowed`, `scheme-not-allowed`,
`redirect-refused` (a hop's scheme or host was rejected), `redirect-unfollowable`
(an opaque redirect, or one that cannot be checked while origin-scoped headers are
set), `redirect-invalid-location`, `redirect-limit`, `body-encoding`,
`body-type-mismatch` and `body-not-allowed`. All of them are final: they are never
retried, as refused redirects are today.

Three rules come with the table:

- **The `Fetcher` prefix is required.** Effect already uses `_tag: "TimeoutError"`
  (`Cause.TimeoutError`, what `Effect.timeout` fails with) and `"TransportError"` (an
  `HttpClientError` reason). Unprefixed tags would let
  `Effect.catchTag("TimeoutError")` catch an unrelated `Effect.timeout` in the same
  pipeline. The prefix also lets `FetcherValidationError` keep its name and tag.
- **`FetcherTransportError` never carries the raw Effect error.** Its message embeds
  the unredacted request URL, which is why today's transport failure keeps only a
  scrubbed message and no `cause`.
- **An unreadable `2xx` body is a transport failure**, retryable, and not a
  `FetcherParseError`. Only a body that arrived and is not JSON is a parse error.

**3.x lead-in.** A `kind` field on today's `FetcherError` with the same names as the
classes (`"status"`, `"timeout"`, `"deadline"`, `"transport"`, `"parse"`,
`"rejected"`). It is part of the additive work already planned for 3.x minors.

### 3. No automatic retry of `POST` or `PATCH` without an idempotency key

**Today.** `retries` defaults to `0`. Once it is set, the built-in rule ignores the
method: the method reaches `retryOn` in its context, but a `POST` that timed out
after the server acted is sent again by default, and the side effect can happen
twice.

**4.0.** `POST` and `PATCH` are not idempotent (RFC 9110 §9.2.2; RFC 5789 for
`PATCH`), so the built-in rule never retries them, whatever `retries` says. They are
retried only when one of these holds:

- the call has an idempotency key;
- `retryOn` returns `true`. For these methods its `retryableByDefault` is `false`,
  so retrying is an explicit choice.

`GET`, `HEAD`, `OPTIONS`, `PUT` and `DELETE` are idempotent and retry as today. got
makes the same split: its default retry methods leave out `POST` and `PATCH`.

The idempotency key works like this:

- `idempotencyKey` takes a string, or `true` to generate one. It is sent as the
  `Idempotency-Key` header.
- A call has one key. It is reused on every retry and on same-origin redirect hops
  (`307` and `308` send the body again), and dropped on cross-origin hops, like
  other origin-scoped headers.
- An `Idempotency-Key` the caller sets in `headers` or `originHeaders` counts as the
  key. Setting `idempotencyKey` as well, with a different value, fails pre-flight
  (`invalid-option`).
- `true` uses `crypto.randomUUID`, or a v4 UUID built from `crypto.getRandomValues`
  where `randomUUID` is missing (browser pages served over plain HTTP). With neither,
  pre-flight fails (`invalid-option`).
- `PUT` and `DELETE` calls may pass a key too; it is sent, and their retry rule is
  unchanged.

**3.x lead-in.** `idempotencyKey` (additive), and `future.strictRetry`, which applies
this rule and the one in §4.

### 4. Retry only failures that can recover

**Today.** The built-in rule retries everything except a non-`429` `4xx` (so `408` is
not retried) and a schema failure. That includes `501 Not Implemented`, `505`, `511`
and a malformed `2xx` body, which fails the same way on every attempt. A timeout
that carries a non-`429` `4xx` status (an error body that stalled) is deliberately
not retried. Refused and unfollowable redirects are final.

**4.0.** By default, only these are retried:

- transport failures, including a `2xx` body that could not be read;
- timeouts, unless they carry a status outside the list below;
- `408`, `429`, `500`, `502`, `503` and `504`.

Everything else fails on the first attempt unless `retryOn` says otherwise. A new
`DEFAULT_RETRY_STATUSES` export lets callers extend the list instead of copying it.
`Retry-After` handling does not change.

This narrows the defaults in most places and widens them in one: `408` is retried in
4.0 and is not today. The list is a subset of got's defaults, which also include
`413`, `521`, `522` and `524`. Callers behind a CDN that returns those statuses add
them with `retryOn` or `DEFAULT_RETRY_STATUSES`.

**3.x lead-in.** `DEFAULT_RETRY_STATUSES` (additive) and `future.strictRetry`.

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

**3.x lead-in.** None is needed: `baseUrl: globalThis.location?.origin` already gives
the 4.0 behaviour in 3.x, and the guide says so.

### 6. A body on `GET` or `HEAD` is an error

**Today.** A body is encoded only for `POST`, `PUT` and `PATCH`; for any other method
it is dropped. The overloads stop this in TypeScript, but JavaScript callers, and
callers whose method is a runtime value, lose the body silently.

**4.0.** A body (`body != null`, the test used today) with `GET` or `HEAD` fails
pre-flight with `FetcherRejectedError` (`reason: "body-not-allowed"`) before anything
is sent. The `fetch` standard itself refuses a `GET` or `HEAD` body.

`OPTIONS` and `DELETE` are different: RFC 9110 allows content on both but gives it
no defined meaning, and some APIs require a `DELETE` body. Decision 5 settles them;
until then they keep today's behaviour.

**3.x lead-in.** `future.strictBody`.

## Sequencing

| Release | Contents |
|---|---|
| 3.3 (minor) | `kind` on errors, `bodyExcerpt`, `idempotencyKey`, `DEFAULT_RETRY_STATUSES`; `future.bodyFreeMessages`, `future.strictRetry`, `future.strictBody`; the `baseUrl` lead-in documented |
| later 3.x minors | the rest of the additive work planned for 3.x: `signal` wiring, the `request()` options-object entry point, a retry options object, `maxResponseBytes` |
| 4.0 (major) | flip the defaults, replace `FetcherError`'s single tag with the classes in §2, remove `future`, publish the migration guide |

## Testing

- A decision table for the retry rule, written as a property test so new statuses
  cannot slip past it: method × status × timeout-with-status × idempotency key ×
  `retryOn`.
- URL resolution in a page, a worker and a server side by side, using the existing
  `window` and `location` stubs. It pins the outcome for relative, root-relative,
  `./` and `../`, protocol-relative and backslash paths, `baseUrl: ""` and an opaque
  origin.
- The idempotency key is the same on every retry and on same-origin `307`/`308`
  hops, and absent after a cross-origin hop.
- Every error class produced by a real failure, including an unreadable `2xx` body,
  redirects and the deadline, with `catchTag` narrowing checked by a type test, also
  in a pipeline that uses `Effect.timeout`.
- No body text in `message`, `String(error)` or the span, for every failure kind.

## Not in this major

- Positional arguments stay. The `request()` options-object entry point arrives as
  an addition in 3.x; moving every call to it can be a later major.
- `onError` keeps its current call pattern: once per rejected schema decode inside
  the retry cycle, and once when the effect finally fails.

## What the migration guide must cover

- `Effect.catchTag("FetcherError")` and `_tag === "FetcherError"` no longer match:
  each kind has its own tag. Replace them with `Effect.catchTags` for the kinds
  handled, or `Effect.catchIf(isFetcherError, …)` for all of them.
  `catchTag("FetcherValidationError")` keeps working.
- `instanceof FetcherError` and `new FetcherError(...)` in callers' code and tests,
  depending on decision 2.
- Every error message changes (§1). Log parsers, alerts and snapshot tests that match
  message text move to `kind` or the class, and to `status`.
- The deadline error's `cause` becomes `lastFailure`. A parse error's `responseData`
  (`{ originalError, responseText }` today) is replaced by `bodyExcerpt`.
- `POST` and `PATCH` calls that rely on `retries` need an idempotency key, or a
  `retryOn` that accepts them.
- Statuses no longer retried by default: `501`, `505`, `511`, other `5xx` outside the
  list (including CDN statuses such as `520`–`527`), and malformed `2xx` bodies.
  Newly retried: `408`.
- Browser and worker callers with relative paths on pages below the root, with
  protocol-relative URLs, or with a custom client that completes relative URLs (§5).
- `GET` and `HEAD` calls that pass a body.

## Decisions for the maintainer

1. **Opt-in shape.** One `future` object for the temporary 3.x opt-ins (recommended:
   they are grouped, easy to search for and removed together in 4.0), or separate
   top-level options.
2. **Error classes.** Three options:
   - a hand-written base class `FetcherError` that each class extends, with a
     per-class `_tag` (recommended). `instanceof FetcherError` keeps working.
   - a type-only union named `FetcherError`. This is the idiomatic Effect shape, but
     it breaks `instanceof` and `new FetcherError(...)`.
   - keep the single tag and make `kind` the documented discriminator. Nothing breaks
     in error handling, but there is no per-kind `catchTag`.
3. **`500` in the default retry list.** It is often a bug rather than a blip, but
   retrying it is the convention (got does). Recommended: keep it.
4. **`POST` that provably never left.** Allow a retry when the failure happened
   before any byte was sent (connection refused, DNS failure), or never. Allowing it
   needs Effect's transport reason to say so reliably; the fetcher would keep only
   that fact, never the raw error.
5. **Bodies on `OPTIONS` and `DELETE`.** Send them (new overloads, which can ship in
   3.x), or reject them like `GET`.
6. **Body text in messages after 4.0.** Remove it entirely, or keep an
   `errorMessageBody: "include"` option as an explicit opt-out for one major.
