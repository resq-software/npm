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

# `@resq-systems/http` 4.0 — Plan

Status: **in progress**, updated 2026-12-22 (proposed 2026-12-21)
Applies to: `@resq-systems/http`

The 3.2.x fixes shipped in 3.2.1 (#425). 3.3 is under way on master and not yet
released: cancellation (#435), `bodyExcerpt` and `toSafeJSON` (#436), bounded
body reading (#438), backoff shaping (#440), the retry hooks (#441),
`idempotencyKey` with `DEFAULT_RETRY_STATUSES` (#442) and structured validation
issues (#443). Nothing from 3.4 on is implemented yet.
The plan covers the road from 3.2 to 4.0: fixes that can ship now, additions for
3.x minors, and the breaking changes that need a major release. Statements about
today's behaviour were checked against the code at `5cbd8fb`, most of them with
experiments against local servers; where 3.2.1 changed that behaviour, the text
says so.

## What the package is for

Effect's `HttpClient` already sends requests, follows redirects, retries and traces.
This package exists for what it adds on top: defaults that are safe to leave on,
failures callers can handle without reading messages, bounded use of memory and
time, and nothing private in logs or spans. Every safety or limits item below
serves one of those four aims; 3.4 to 3.6 also add ergonomics (typed calls, shared
defaults, test helpers) on the same internal path, so they inherit the same rules. Bounded applies across calls too: an opt-in retry budget and per-origin
limit (3.4) keep many clients from flooding a service that is struggling, which
matters for systems on intermittent connections. Features that Effect already
provides and that compose with the fetcher from outside (circuit breakers, rate
limiters, caches) stay in Effect; see [Not doing](#not-doing).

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
| `terminalOnError` | §7, including the isolation of a throw from `onError` or `retryOn` |
| `checkedRedirects` | §10 |
| `strictUrls` | §11 |

## 3.2.x — fixes

**Shipped in 3.2.1 (#425).** These change no documented behaviour, so they shipped
as a patch, each with its regression test. Two documentation points landed
differently from what is written below; the notes in item 9 say how.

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
8. **A throwing `onError` or `retryOn` puts its exception in the span exit.**
   `withSanitizedSpan` maps only typed failures, so a callback that throws an error
   quoting the upstream body (`HTTP 500: {…}`) ends the package span with that
   text. The span now ends with a fixed phrase for any cause other than an
   interruption; the caller still receives the original cause.
9. **Documentation.**
   - `head()`, `204` and empty `2xx` responses resolve to `null`. `head()`'s doc
     promises content-length probing, which the current API cannot do.
   - `null` and `undefined` both mean "no body".
   - An async `onError` is not awaited, so a rejection from it goes unhandled; the
     callback is typed `=> void`.
   - Each retry restarts the redirect chain, so the bound is attempts × hops.
   - A "Composing with Effect" section:
     - one layer owns retries, since an Effect retry around the fetcher multiplies
       attempts;
     - a client built with `withCircuitBreaker`, or with `withRateLimiter` without
       `failsWith: "HttpClientError"`, carries the combinator's error in its type,
       so it does not satisfy the `HttpClient` service without a cast (3.3 adds a
       typed helper). With `failsWith: "HttpClientError"` Effect fails with a
       `TransportError` whose `cause` is the `RateLimiterError`, but the fetcher
       reports every client failure, that one included, as a `FetcherError` with
       no `status` and no `cause`: a transport failure keeps only a scrubbed
       message, because the raw error's message holds the unredacted URL. So a
       combinator's error cannot be told apart from a network failure. Until
       `strictRetry` or 4.0 these errors are retried unless `retryOn` refuses
       them (3.2.1 documents it this way; an earlier draft of this plan said the
       `cause` survived, which it does not);
     - a client-level breaker sees only response headers, so a body that stalls
       never counts against it. The breaker recipe wraps the whole call in
       `breaker.execute` with a classifier over the fetcher's errors (failures:
       transport, timeout, deadline, `5xx`, `408`, `429`; ignored: other `4xx`,
       validation, aborted);
     - `withRateLimiter` retries `429` itself, without limit unless `times` is set,
       so the recipe sets `times: 0` and leaves `429` to the fetcher's `Retry-After`
       rules; a limiter's wait counts against `timeout`;
     - a client-level `mapRequest` that rewrites the URL is checked against host
       lists only when host lists are set;
     - on a cross-origin redirect hop, `fetch` and Effect's redirect follower drop
       `Authorization`, but other headers, whether from `headers` or from a
       client-level `mapRequest` (an `x-api-key`, say), go to every hop, so
       per-origin credentials belong in `originHeaders`.
   - Effect's own `HttpClient` span ends with the raw `HttpClientResponse`
     (unredacted URL and headers); see the 3.3 tracing option. 3.2.1 documents
     the warning; the pointer to the tracing option is added when 3.3 ships it.

## 3.3 — safety additions

Additive. Defaults do not change, with one exception that the changelog calls out:
`signal` starts working. Every other new behaviour is reached by setting the new
option or a `future` flag.

- **`kind` on `FetcherError`**, `bodyExcerpt`, and `toSafeJSON()` (§1, §2). `kind`
  is the 4.0 class name without `Fetcher` and `Error`, in kebab case: `status`,
  `timeout`, `deadline`, `transport`, `parse`, `too-large`, `aborted` or
  `rejected`, and `validation` on `FetcherValidationError`. The fields those
  classes add (`reason`, `limit`, `received`, `source`, `contentType`, `timeoutMs`,
  `deadlineMs`, `abortReason`) arrive on
  `FetcherError` at the same time, set for the kinds that use them, so code written
  against `kind` moves to the classes without new logic.
- **Structured validation issues.** `FetcherValidationError` gains `issues` and
  `issuesTruncated`, built from Effect's `SchemaIssue` tree with fixed limits (64
  issues, depth 32, 8,192 nodes). Depth counts issue-tree nodes, about two per
  nesting level, and a cut at the depth limit can leave no issues, so the
  traversal then emits one `truncated` issue. Each
  issue is `{ path, code, expected?, summary }`. `code` is a closed set
  (`invalid_type`, `invalid_value`, `check_failed`, `missing_key`,
  `unexpected_key`, `forbidden`, `one_of`, `truncated`), and `summary` is fixed
  text per code. Input values and custom filter messages never appear, and
  property keys the schema does not declare (record and excess keys) show as
  `[key]`. `problems` is unchanged: it carries no input values by default, but it
  can include input-derived keys and custom message text, so `issues` is the field
  to log. A `validation: { errors: "first" | "all" }` option (default `"first"`,
  as today) collects every issue instead of the first. With `"first"` a huge
  failing body costs bounded work. With `"all"`, Effect's decoder builds every
  issue before the package's limits apply (50,000 for a 50,000-element array), so
  the cost grows with the number of issues, and `problems`, which would otherwise
  grow to megabytes, is capped at 8 KiB.

  **Shipped in 3.3 (#443)**, with these refinements of the rules above:
  - `[key]` also replaces any key a custom check builds from a value, and every
    number in a check's own report (below a `Filter` node): a check can build one
    from the value, and nothing tells it apart from a position. A number is kept
    only as an index the decoder reported where the schema has a place for it: a
    declared tuple element, or any index under a rest (every array schema has one).
  - A path holds at most 64 segments, checked before any key is resolved. A longer
    one is a cut like the depth limit. Nodes cut at the depth limit count against
    the 8,192-node budget. The `truncated` issue sits at the path where the walk was
    first cut.
  - `expected` comes only from the schema: an identifier, a type name, a union's or
    enum's members (the first 16, then `...`) or a check's `expected` annotation.
    It is capped at 200 characters including the `...`, with control characters
    replaced.
  - A node kind the package does not know (a newer Effect) is reported as
    `invalid_value` without reading inside it.
  - With `"first"`, a union none of whose members accepts the value still reports
    one issue per member.
  - `issues` is empty when the schema throws instead of reporting (a throwing
    filter or transformation); `problems` then holds what it threw.
  - The 8 KiB cap on `problems` is 8,192 characters including the `...`.
  - `validation` is checked and read once in pre-flight, before anything is sent.
    Any other value fails with `invalid-option`, including a getter that throws
    (on `validation` or on `errors`) and a revoked `Proxy`.
  - The exported `FetcherValidationErrorSafeJSON` type gains both fields as
    optional, so 3.x code that builds one keeps compiling; `toSafeJSON()` always
    sets them. Issues passed to the error's constructor are held to the same
    bounds: only their documented fields, a known code with its fixed summary,
    `expected` capped at 200 characters, at most 64 path segments (an index must be
    a non-negative safe integer) and 64 issues. Anything cut or dropped sets
    `issuesTruncated`.
  - The `toJSON()` that drops `responseData` and `problems`, and deprecating
    `problems`, stay in 4.0 (§1): both change what existing code sees.
- **`idempotencyKey`** and **`DEFAULT_RETRY_STATUSES`** (§3, §4).
- **Cancellation.** `signal` is accepted today but documented as not wired:
  aborting it cancels nothing, whether headers are pending, the body is stalled or a
  retry is sleeping. Fiber interruption cancels all three. Wiring it means:
  - racing the whole run against the signal, inside the span, so it covers
    attempts, sleeps and body reads;
  - checking `signal.aborted` before the first attempt, so nothing is sent;
  - failing with a typed, final `kind: "aborted"` carrying `signal.reason` as
    `abortReason`, which is distinct from a timeout;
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
  - The counting reader becomes the only body reader. It reads the body once,
    caches the bytes or the failure (a `too-large` failure included), and derives
    text and JSON from those bytes. Effect's own readers are not used: they are
    unbounded, and they cannot be mixed with the stream (reading `.stream` after
    `.text` is a defect, not a typed failure).
  - Both are unbounded by default in 3.x; §8 sets 4.0 defaults.
- **Backoff shaping.** Today the delay is `retryDelay × 2ⁿ`, raised to `Retry-After`,
  with no jitter and no cap; at large `n` it overflows to `Infinity`. New options:
  `retryJitter` (`"none"` by default, or `"full"`) and `maxRetryDelay` (default
  `Infinity`). The randomness comes from Effect's `Random`, so tests can seed it.
  The wait becomes `max(retryAfter, jitter(min(maxRetryDelay, retryDelay × 2ⁿ)))`,
  where full jitter takes a random share in `[0, 1)` of its argument. The cap comes
  first: jittering first would put almost every late wait exactly on the cap, so
  clients that failed together would retry together again. Overflow stays bounded
  by the cap, and a `retryDelay` of `0` stays `0` instead of `0 × ∞ = NaN`. The cap
  and the jitter apply to the computed backoff only, never to a server's
  `Retry-After`, and `maxRetryAfter` keeps its meaning (a longer `Retry-After`
  ends the retries).
- **Callbacks.** `onAttemptError(error, { attempt, retriesLeft, willRetry })` fires
  once per failed attempt of any kind. It runs after the retry decision (`retryOn`
  included), the deadline check and the retry budget (3.4), so `willRetry: false`
  is final; `willRetry: true` can still be cut short by the deadline or the signal
  during the hooks or the sleep. `onRetry({ attempt, nextAttempt, delayMs,
  error })` fires before each backoff sleep. Neither fires for a call that never
  sends (a pre-flight rejection or a refused body), nor for an attempt that the
  deadline or the signal cuts off. Rules for these and every later hook:
  - hooks observe; they cannot change the request, URL, method, body or headers. A
    rewrite after pre-flight could slip past the host lists, and a header added by
    a hook would go to every hop, cross-origin ones included. Request shaping stays
    with `headers`, `originHeaders`, `baseUrl` and a client-level `mapRequest`;
  - a hook may return nothing, a promise, or an Effect that needs no services
    (`FetcherHookResult`), and the call waits for it. Services are captured when
    the hook is created, so the call's requirement stays `HttpClient`. A promise is
    awaited and its rejection isolated like a throw, because an `async` callback's
    rejection would otherwise go unhandled (today's `onError` footgun). Any other
    return value is a type error, so a one-expression hook whose expression has a
    value needs braces;
  - hooks run inside the package span and count against `deadline`, not `timeout`;
  - a failure, defect or exception in a new hook is caught, recorded on the span by
    hook name only (attribute `resq.http.hook_failed`, the last hook to fail, plus
    one `resq.http.hook_failed` event per failure), and never changes the call's
    outcome; a tracer that throws while recording is ignored too; interruption always
    propagates. `onError` and `retryOn` keep today's behaviour, where a throw
    propagates, until 4.0 or `future.terminalOnError` (§7);
  - errors handed to hooks have redacted URLs, but until 4.0, or until
    `future.bodyFreeMessages` is set, their messages and `responseData` still
    carry body text, as `onError`'s do today.
- **Request body types.** `bodyType: "raw"` sends a string, `Uint8Array`,
  `ArrayBuffer` or `Blob` as it is: these can be sent again on a retry, unlike a
  stream. `bodyType: "urlencoded"` sends `URLSearchParams` or a plain record.
- **Tracing option.** `tracing: { clientSpan: false }` turns off Effect's
  `HttpClient` span, whose exit holds the raw response. Effect writes `traceparent`
  only from that span, so with it off the package writes the header from its own
  span, honouring `TracerPropagationEnabled`; otherwise distributed traces would
  break at every call.
- **A typed helper for combinator clients.** A client built with
  `withCircuitBreaker`, or with `withRateLimiter` without `failsWith`, carries the
  combinator's error in its type, so it cannot be provided as the `HttpClient`
  service without a cast. The helper provides it and keeps the combinator's error
  recognisable (§4), including a `RateLimiterError` that arrives as the `cause` of
  a `TransportError` under `failsWith: "HttpClientError"`. Today the fetcher drops
  that `cause` with the rest of the raw error (3.2.x item 9), so the
  classification happens before the transport message is scrubbed, and only the
  classification is kept, never the raw error.
- **The `future` flags** in the table above.

## 3.4 — responses and clients

Additive.

- **Response metadata.** `getResponse`, `postResponse`, … and `headResponse` resolve
  to a `FetcherResponse<T, S extends number = number>`; the verbs use the default
  `S`, and 3.6 sets it to the declared status:

  | Field | Meaning |
  |---|---|
  | `data` | the decoded body |
  | `status` | the final status, typed `S` |
  | `headers` | Effect's `Headers`: values stay readable, and Effect's `Redactable` masks the redacted names when the value is inspected |
  | `url` | the redacted request URL |
  | `finalUrl`, `redirected` | the redacted URL of the last hop, and whether a redirect was followed: from the last hop's request when the package follows, from the Web response when the transport follows, and otherwise the request URL with `redirected: false`; the raw response URL is never exposed |
  | `durationMs` | the whole call, backoff included |
  | `attempts` | attempts made |
  | `traceId` | when one was resolved |

  Every verb runs through one internal path that produces the response; the
  existing verbs return its `data`, so their results do not change.
- **`responseType`**: `"json"` (default), `"text"`, `"bytes"` or `"void"`. Today a
  text or binary `2xx` body fails with a JSON parse error, so there is no way to
  fetch one. `"void"` skips reading and releases the connection. Every type honours
  `maxResponseBytes`. `"text"` honours a valid `charset` label and falls back to
  UTF-8; Effect's own reader decodes every body as UTF-8.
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
  - observer hooks compose: the default's runs first, then the call's. `onError`
    joins them from the release in which it follows the hook rules (4.0, or
    `future.terminalOnError`); until then it is replaced;
  - resilience policies (below) stack, and a call cannot remove the default's;
  - `future` merges per flag: a call can turn a flag on, not off;
  - signals combine, so either one aborts the call;
  - `idempotencyKey: true` makes a new key for every call; a key is never shared;
  - every other option, `retryOn` included, is replaced by the call's value.
- **Hooks.** `onAttempt({ attempt, method, url })` fires before each send, with the
  redacted URL. `onSettled({ outcome, attempts, durationMs, status?, error? })`
  fires exactly once per call, with `outcome` `"success"`, `"failure"` or
  `"interrupted"`. Both follow the 3.3 hook rules.
- **Retry budget.** `retryBudget({ ratio, initial, max })` builds a token bucket
  shared by every call given it. Each successful call adds `ratio` tokens and each
  retry takes one. An empty bucket vetoes the retry, and the call fails with its
  last error, noted on the span. The check runs after the retry decision and
  before the sleep, so a budget can only remove retries, never add one, and
  `retryOn` cannot override it. A budget inside `retryOn` does not work: `retryOn`
  runs before the `maxRetryAfter` and deadline checks and never sees a success. In
  a test, 40 concurrent calls with `retries: 3` against a service that always
  returned `503` sent 160 requests without a budget, 45 with `initial: 5, max: 10`,
  and 50 with the proposed defaults. A call earns tokens only when its final status
  is not one the package would retry, so a `503` returned as a 3.6 result after the
  retries run out earns nothing.
- **Per-origin limit.** `originLimit({ concurrency, maxQueue })` caps concurrent
  attempts per origin with one `Semaphore` per origin. A permit covers one attempt,
  redirect hops and the body read included, and is released before the backoff
  sleep. It is keyed by the first request's origin; hops to other origins are not
  limited. Waiting for a permit counts against `deadline`, not `timeout`.
  `maxQueue` defaults to 1,000, so waiting is bounded even without a deadline; past
  it the call fails as `kind: "rejected"`, `reason: "concurrency-limited"`.
  A semaphore around the whole call would hold permits through backoff, and one on
  the client releases when the headers arrive, before the body is read.
- Both policies use only Effect's stable `Ref` and `Semaphore`, so they ship from
  the root export. Their state lives in one process.
- **`request({ method, url, body, params, ...options })`**: the options-object entry
  point, with the same result as the verbs. `del()` and `options()` keep their
  signatures and take a body as `options.body`. A `DELETE` or `OPTIONS` body given
  either way is sent; `request()` is new, so it refuses a `GET` or `HEAD` body from
  the start.
- **`@resq-systems/http/testing`**: a mock-client `Layer`, response helpers and a
  loopback-server helper, for consumers' tests and the package's own.

## 3.5 — streaming and lazy bodies

Additive. `withResponse(url, options, (res) => effect)` runs the headers phase as
the verbs do, retries included, then hands `res` to the callback and closes the
connection when the callback ends, however it ends. `res` has `status`, `headers`,
`url`, `finalUrl`, `redirected`, `header(name)`, and the readers `bytes()`,
`text()`, `json()`, `valid(schema)` and `stream`. The readers share the 3.3
counting reader, so the body is read once and `maxResponseBytes` applies once.
`stream` cannot be mixed with the others: a read after it fails as
`kind: "rejected"`, `reason: "body-consumed"`. Effect does not stop a handle from
being used after its scope closes, so the handle holds a closed flag that the scope
finalizer sets, and every reader checks it before touching the cache: a read after
the callback has ended fails as `kind: "rejected"`, `reason: "response-closed"`.
Both are final. A non-2xx status still fails in the headers phase, so the retry
rules are unchanged. The callback's result is held outside the package span, as
the 3.2.x fix does for the decoded body, so it never reaches a span exit.

`getStream` resolves to `Stream<Uint8Array>` and needs a `Scope`, so the caller owns
the connection; it shares `withResponse`'s internal path. Returning a stream from
today's per-attempt scope fails once that scope closes, which is why the caller has
to hold it. Rules for both:

- `timeout` covers the response headers only; `deadline` and the package span cover
  the headers and the callback or stream;
- the call is not retried once the body has been handed over;
- `onError` fires only for failures the call itself surfaces, not for errors the
  callback handles;
- `onSettled` fires when the callback ends or the stream's scope closes, with the
  outcome of that exit;
- `withResponse` holds its `originLimit` permit until the callback ends.
  `getStream` releases it when the headers arrive, so a long-lived stream does not
  starve the origin; streamed bodies are outside the limit;
- `maxResponseBytes` is enforced as the stream is read;
- a read failure partway through fails the stream as a transport failure with
  `reason: "body-read"`;
- nothing bounds the time between chunks, so callers bound a stalled stream with
  Effect's `Stream` timeout operators or by closing the scope.

## 3.6 — typed endpoint contracts

Additive, in a new `@resq-systems/http/endpoint` subpath. It uses Effect's `Schema`,
already a peer dependency, so it adds no dependency.

```ts
const getIncident = endpoint({
  method: "GET",
  path: "/incidents/:id",
  params: { id: Schema.String },
  query: { includeAssets: Schema.optionalKey(Schema.Boolean) },
  responses: { 200: json(Incident), 304: empty(), 404: json(NotFound) },
});

const result = yield* call(getIncident, { params: { id: "INC-123" } });
switch (result.status) {
  case 200: return result.data; // Incident
  case 304: return cached;      // result.headers carries the etag
  case 404: return undefined;   // result.data is NotFound
}
```

`call(endpoint, input, options?)` resolves to a union with one member per declared
status, each a `FetcherResponse<Data, Status>`, so the 3.4 metadata comes with it.
TypeScript infers the path parameters from the template and narrows `data` by
`status`; a prototype type-checks on TypeScript 7.0.2 and 5.6. `query` may be left
out of the input when every query field is optional, as in the example. Undeclared
statuses, transport failures and malformed bodies stay in the error channel.
Rules:

- **Declaring a status does not change retries.** §3 and §4, `retryOn`,
  `Retry-After`, `maxRetryAfter`, the deadline and the idempotency key apply as for
  the verbs. A declared status that is retryable is retried while retries remain,
  its body discarded; on the last attempt, or when it is not retryable, it becomes
  the result.
- **A declared status is a result, not a failure**, so `onError` does not fire for
  it, and `onSettled` reports `outcome: "success"` with the status. A declared body
  that fails its schema fails as `kind: "validation"`, and one that is not JSON as
  `kind: "parse"`. Declared bodies go through the bounded reader under
  `maxResponseBytes`, not `maxErrorBodyBytes`, so a large declared `404` is read in
  full or fails as `too-large`, never truncated into a parse failure.
- **Path parameters are encoded, never spliced.** Each value is encoded by its
  schema to a non-empty string, then with `encodeURIComponent`. `.`, `..`, and
  values containing `/`, `\` or a control character are refused before sending
  (`kind: "rejected"`, `reason: "invalid-url"`, without the value), so a path
  cannot climb out of its template. Templates are checked when `endpoint()` runs:
  they start with a single `/`, contain no `?`, `#` or `..` segment, and every
  `:name` is a whole segment. The resulting URL then goes through normal
  pre-flight: base URL, host lists, scheme rules.
- **Query values are encoded by their schema**, then serialised by the same code
  as the verbs. Booleans become `true` or `false`, arrays repeat the key, and
  anything else (an object, an unencoded `Date`) is refused as `invalid-option`.
- **Request bodies** are encoded by their schema to JSON and then follow §6 and the
  `POST`/`PATCH` retry rule. A failure is `body-encoding`, without the value.
- **The followed redirect statuses (`301`, `302`, `303`, `307`, `308`) cannot be
  declared**; the redirect policy always applies. Other `3xx` statuses, such as
  `304`, can. `empty()` resolves `data` to `null` in both the type and the
  runtime, as an empty `2xx` does today, and a non-empty body on an `empty()`
  status is a parse failure.
- **Observability.** A parameter can be marked `redact: true`, which masks its
  value wherever the URL appears. The package span gains an `http.route` attribute
  holding the template, which has low cardinality where the URL does not.
- **Not in the first release:** status classes such as `"2xx"`, optional or
  wildcard path segments, and streaming, multipart or event-stream responses.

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
enumerable `responseData`, gets the same `toJSON()`, with `issues` (3.3) and without
`responseData` or `problems`. `problems` carries no input values by default but can
include input-derived keys and custom message text; it stays on the error,
deprecated in favour of `issues`.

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
| `FetcherTimeoutError` | an attempt's `timeout` elapsed | `timeoutMs`; `status` and `retryAfterMs` when a non-2xx response's body stalled; none for a header timeout or a stalled `2xx` |
| `FetcherDeadlineError` | the `deadline` elapsed | `deadlineMs`; `status`, `responseData` and `retryAfterMs` of the last failure, as today; `lastFailure` (today's `cause`), absent when the deadline ends the first attempt |
| `FetcherTransportError` | the request or its body did not complete: a network failure, a reset or truncated body, a decompression failure | `reason`: `"network"` (Effect's `TransportError`, which does not say whether DNS, the connection or TLS failed) or `"body-read"`; a scrubbed description |
| `FetcherParseError` | a `2xx` body arrived and is not valid JSON | `status`, `contentType`, `bodyExcerpt` |
| `FetcherTooLargeError` | a `2xx` body, or a 3.6 declared-status body, went over `maxResponseBytes` (`maxErrorBodyBytes` only truncates; see 3.3) | `limit`, `received`, `source` (`"content-length"` or `"stream"`) |
| `FetcherAbortedError` | the caller's `signal` fired | `abortReason` (the signal's reason, of any type; `reason` stays a string union on every class) |
| `FetcherRejectedError` | refused before a send, at a redirect hop, or by a client combinator | `reason` (below); for redirect reasons, `status` (the `3xx`, or `0` for an opaque redirect) |
| `FetcherValidationError` | the schema rejected the body | as today, plus `issues` and `issuesTruncated` (3.3); name and tag unchanged, and it now extends `FetcherError` |

`FetcherRejectedError.reason` is one of:

- **Pre-flight:** `invalid-option`, `invalid-url`, `invalid-base-url`,
  `host-blocked`, `host-not-allowed`, `scheme-not-allowed`, `body-encoding`,
  `body-type-mismatch`, `body-not-allowed`.
- **Redirects:** `redirect-refused` (a hop's scheme or host was rejected),
  `redirect-unfollowable` (an opaque redirect, or one that cannot be checked while
  origin-scoped headers are set), `redirect-invalid-location`, `redirect-limit`.
- **Client combinators:** `circuit-open` (a `CircuitBreakerError` whose
  `reason._tag` is `CircuitOpen` or `CircuitHalfOpen`), `rate-limited` (a
  `RateLimiterError` whose reason is `RateLimitExceeded`; `withRateLimiter` always
  waits, so this comes only from a custom client or a limiter used directly with
  `onExceeded: "fail"`), and `client-error` for anything else that is not an
  `HttpClientError`, store failures of either included; see §4.
- **Resilience policies (3.4):** `concurrency-limited`.
- **Response handles (3.5):** `body-consumed`, `response-closed`.

Effect's other `HttpClientError` reasons map onto these: `EncodeError` is
`body-encoding`, `InvalidUrlError` is `invalid-url`, and `EmptyBodyError` means an
empty body, which is not a failure.

Rejected, too-large and aborted failures are final: they are never retried.

Four rules come with the table:

- **The `Fetcher` prefix is required.** Effect already uses `_tag: "TimeoutError"`
  (`Cause.TimeoutError`, what `Effect.timeout` fails with), and `"TransportError"`
  and `"DecodeError"` (`HttpClientError` reasons). Unprefixed tags would let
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

**Shipped in 3.3 (#442).** The option and `DEFAULT_RETRY_STATUSES` are on master,
with these refinements of the rules above:

- "The first origin" is the origin the client actually sends to, after a custom
  client's rewrite. Effect applies a client's preprocessing once, to the first
  request, so with a client that rewrites only that request a hop back to the
  original host goes without the key.
- Outside browsers and workers a keyed call has the fetcher follow redirects
  itself, so `maxRedirects` and the `redirect-*` failures apply to it. In a page or
  worker the browser follows them and the key goes with every hop; a call that
  also has `originHeaders` still refuses redirects there.
- A same-origin hop keeps the key whatever its method, a `GET` after a `303`
  included.
- With the option set it is the call's only key. A matching key in `headers` is
  removed from the request and sent scoped like the option's. A key from
  `FetchHttpClient.RequestInit` or a custom client's preprocessing is removed from
  every request, or hops built from that request would carry it to any origin.
  A matching key in `originHeaders` still goes to the origin it names.
- In 3.x a key set only in `headers`, without the option, is unchanged and reaches
  every hop. Scoping it is the 4.0 change listed under breaking changes.
- A string key must be non-empty printable ASCII with no space at either end, so
  no line break can inject a header. Inner spaces and quotes are allowed for the
  IETF draft's quoted form, and the key is sent verbatim. `false` and other types
  fail pre-flight, and so does `true` with a hand-set key.
- The README's `retryOn` example for `DEFAULT_RETRY_STATUSES` checks
  `status === undefined || status < 400` first, so failures that are not error
  statuses (no status, or an unreadable `2xx` body) keep today's verdict, as in
  4.0.

### 4. Retry only failures that can recover

**Today.** The built-in rule retries everything except a `3xx` (since 3.2.1), a
non-`429` `4xx` (so `408` is not retried) and a schema failure. That includes `501 Not Implemented`, `505`, `511`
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
`onRetry` (3.3). The order is fixed: `onAttempt`, then `onAttemptError`, then
`onRetry` or `onError`, then `onSettled`. Within one attempt the order is: the
`originLimit` permit, `onAttempt`, the send, the retry decision, the deadline and
budget checks, `onAttemptError`, `onRetry`, the sleep. The decision comes before
`onAttemptError` so that `willRetry` is exact (shipped this way in 3.3). A rejection before any send
(pre-flight, `concurrency-limited`) fires only `onError` and `onSettled`, with the
attempt that was about to start (`1` for pre-flight).

A throw from `onError` no longer propagates; it is handled like any other hook
failure (3.3). A throw from `retryOn` is isolated the same way: the attempt is not
retried, the call fails with that attempt's own error, and the throw is recorded on
the span by name only.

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
  attributes (3.2.x item 2). Done in 3.2.1: one name list
  (`currentQueryRedactionNames`) feeds one redactor (`redactUrlWithPatterns`) at
  every site.
- **One internal response path** that every verb maps over (3.4), so the metadata
  APIs, `withResponse`, endpoints and the plain verbs cannot diverge.
- **Retry decisions from `kind`.** Replace the `finalFailures` `WeakSet`, which marks
  refused and unfollowable redirects, with an exhaustive switch over `kind`,
  `reason`, status and method. An experiment over 80 cases found today's decision
  is already a pure function of those. Status alone is not enough: a refused `302`
  hop and a plain `302` status failure carry the same status but are decided
  differently. It lands with the `executeFetch` split, checked case by case against
  the old `decideRetry`.
- **Effect stability.** All of `effect/http` is marked unstable in 4.2.1; the
  package accepts that for `HttpClient` and `Headers`, which it already exposes. No
  public signature names an `HttpApi*` type, and the root export uses no
  experimental Effect API.
- **Target layout.** Keep today's modules. Split `execute.ts` into orchestration,
  `request-body.ts` and `attempt.ts`, and move the retry loop into `retry.ts`. Add
  `body.ts` (the counting reader), `hooks.ts` (hook invocation and isolation),
  `request.ts` (the internal response path), `client.ts` and `defaults.ts`
  (`makeFetcher` and its merge rules, property-tested because they carry the
  security policy), `resilience.ts`, and the `testing` and `endpoint` subpaths.
  Not adopted: a separate `codec.ts`, and renaming `error-text.ts`.

## Testing

- **Privacy conformance matrix.** For every failure kind and for success, with
  custom redaction names: no body text and no unredacted URL in `message`,
  `String(error)`, `Cause.pretty`, `toSafeJSON()`, `JSON.stringify(error)`,
  `error.url`, the URL-valued `headers`, span attributes or the package's span
  exits (recorded with a custom tracer). The suite runs twice: with
  `tracing: { clientSpan: false }` Effect's client span must not exist and
  `traceparent` must still reach the server; with it on, the suite records that
  Effect's span exit carries the raw response, as documented (3.2.x item 9).
- **Retry decision table** as a property test, using `fast-check` as a dev
  dependency: method × status × timeout with status × idempotency key × `retryOn`
  × retry budget.
- **`makeFetcher` merge rules** as a property test: for any defaults and call, no
  host block, redaction name, resilience policy or `future` flag in the defaults is
  lost.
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
- **Validation issues** on a 50,000-element failing array: one issue with
  `errors: "first"`; with `"all"`, 64 issues, `issuesTruncated`, `problems` at its
  cap, and no input value or undeclared key in the output. Hand-built issue trees
  pin each limit exactly (depth 32 kept and 33 cut, the 8,192nd node visited and
  the next not, 64 path segments, 64 issues). Shipped with these tests in 3.3
  (#443).
- **Hooks**: the firing order; a throwing or failing hook never changes the outcome
  and never reaches a span exit.
- **Resilience**: the retry budget and the origin limit under concurrent load
  against a loopback server, including permits released during backoff.
- **Endpoints**: type tests for status narrowing and parameter inference, the
  path-traversal table, and declared statuses against a real socket server (a
  declared `503` with and without retries left, `404`, a `304` with an `etag`, a
  malformed declared body).
- Benchmarks wait until there is a performance claim to test.

## Not doing

These stay out of the package. Where Effect 4.2.1 provides the feature, it composes
with the fetcher, because the fetcher takes `HttpClient` from the context, so the
README gets a recipe instead of new code:

| Proposal | Instead |
|---|---|
| Circuit breakers | a call-level `breaker.execute` with a classifier over the fetcher's errors (3.2.x documentation). Effect's `CircuitBreaker` is experimental in 4.2.1, so the package does not ship one |
| Rate limiters | `HttpClient.withRateLimiter` with `times: 0` |
| Deduplicating identical reads | `Cache` keyed on the full request, auth headers included |
| Conditional-request caching | a cache layer using the `304` result or error and its `etag` and `last-modified` headers (3.4) |
| Request prioritisation | not needed by any current caller |
| Offline queues, store-and-forward | application state: a persisted queue in the application, with `idempotencyKey` so a replay is safe |
| Hooks that change the request | the 3.3 hook rules explain why hooks only observe |
| `HttpApiEndpoint` input, `HttpApiClient` for sending | `HttpApiClient` sends requests itself, past every check in this package, reads bodies without a bound, and is unstable; an adapter can be revisited once it is stable |
| OpenAPI generation | out of scope |
| A `/streaming` subpath | `getStream` and `withResponse` (3.5) |
| Integration with `@resq-systems/rate-limiting` or `@resq-systems/dsa` | `HttpClient.withRateLimiter`; no new dependencies (ground rule 4) |

Also unchanged in 4.0:

- Positional arguments stay. `request()` (3.4) is the options-object form; moving
  every call to it can be a later major.
- Effect's `HttpClient` span stays on by default; 3.3 adds the option to turn it off.

## Sequencing

| Release | Contents |
|---|---|
| 3.2.x | shipped in 3.2.1 (#425): the fixes above in place, each with its regression test; no code moved |
| 3.3 | first the behaviour-preserving `executeFetch` split and the `kind`-based retry decision, guarded by those tests; then the safety additions and the `future` flags |
| 3.4 | `FetcherResponse`, `responseType`, headers on status errors, `makeFetcher`, `request()`, `onAttempt` and `onSettled`, the retry budget and origin limit, `/testing` |
| 3.5 | `withResponse` and `getStream` |
| 3.6 | `/endpoint` |
| 4.0 | flip every default above, replace the single tag with the classes in §2, remove `future`, publish the migration guide |

Every new public subpath gets an entry in the package's exports map and a smoke test
that imports it from the packed tarball.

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
  `bodyExcerpt`. `FetcherValidationError.problems` is deprecated in favour of
  `issues`.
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
  - An `Idempotency-Key` set in `headers` is no longer sent to other origins.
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
  `onAttemptError`. A throw in `onError` no longer fails the call, and a throw in
  `retryOn` stops the retries instead of failing the call with the thrown error.
  In `makeFetcher`, a default `onError` and a call's `onError` both run.
- **Limits.** `2xx` bodies over 10 MiB fail unless `maxResponseBytes` is raised.
  Error bodies over 64 KiB are truncated, so a large JSON error body has no
  `responseData`.
- **`head()`** resolves to a response object.
- **Redirects.** On servers the package follows every redirect. `maxRedirects`
  applies to every call; clients that never followed now do, and `maxRedirects: 0`
  keeps redirects for handling by hand; cross-origin hops drop `Cookie`,
  `Proxy-Authorization` and `baggage` as well as `Authorization`. A redirect loop
  fails at once as `redirect-limit` and is not retried, and Effect opens one client
  span per hop.

## Values to confirm at review

The plan proposes these; each is a single constant.

- `maxResponseBytes` 10 MiB, `maxErrorBodyBytes` 64 KiB.
- `maxRetryDelay` 30 seconds, with full jitter.
- The allow-list of headers kept on status errors (3.4).
- Validation-issue limits: 64 issues, depth 32, 8,192 nodes, 64 path segments,
  and the 8,192-character cap on `problems` with `errors: "all"`, as shipped in
  3.3 (#443).
- Retry budget defaults: `ratio` 0.1, `initial` 10, `max` 100 (3.4).
- `originLimit` `maxQueue` default 1,000 (3.4).
