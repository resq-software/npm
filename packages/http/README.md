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

# @resq-systems/http

[![npm](https://img.shields.io/npm/v/%40resq-systems%2Fhttp?style=flat-square)](https://www.npmjs.com/package/@resq-systems/http)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue?style=flat-square)](../../LICENSE)

> Effect-based HTTP client with retry, timeout, schema validation, and security middleware.

Upgrading from 3.x? The [migration guide](https://github.com/resq-software/npm/blob/master/packages/http/MIGRATING.md) lists what 4.0 changes and what to do about each change.

## Installation

```bash
bun add @resq-systems/http effect
```

Peer dependencies: `effect` (`^4.2.1`) and, optionally, `@effect/platform-bun` (`^4.2.1`) when you run on Bun and want `BunHttpClient.layer`.

## Quick Start

```ts
import { get, post } from "@resq-systems/http";
import { Effect } from "effect";
import { FetchHttpClient } from "effect/http";

const program = Effect.gen(function* () {
  const users = yield* get<User[]>("/api/users");
  const created = yield* post<User>("/api/users", { name: "Alice" });
  return { users, created };
});

// Run with the default Fetch HTTP client
Effect.runPromise(program.pipe(Effect.provide(FetchHttpClient.layer)));
```

## API Reference

### `fetcher(url, method?, options?, params?, body?)`

Core HTTP function. All convenience methods delegate to this.

| Parameter | Type | Default | Description |
|-----------|------|---------|-------------|
| `url` | `string` | required | URL path or absolute URL |
| `method` | `HttpMethod` | `"GET"` | HTTP method |
| `options` | `FetcherOptions<T>` | `{}` | Request options |
| `params` | `QueryParams` | -- | Query parameters |
| `body` | `RequestBody` (`RawBody` with `bodyType: "raw"`, `UrlEncodedBody` with `"urlencoded"`) | -- | Request body, for any method but GET and HEAD (see [Request bodies](#request-bodies)) |

Returns `Effect.Effect<T, FetcherFailure, HttpClient.HttpClient>` (see [Error Types](#error-types)).

URL resolution: absolute URLs are used as-is; relative paths are joined to `options.baseUrl` or, by default, to `VITE_SITE_URL`, `SITE_URL`, or `http://localhost:5173` (the page's origin in a browser page or web worker; see below). `params` are appended to the query string: before any `#fragment`, and joined with `&` when the URL already has a query (`/items?sort=asc` + `{ page: 2 }` → `/items?sort=asc&page=2`).

In a browser page or web worker with no `baseUrl`, a relative path is joined to the page's origin, as it is to the base URL on a server. On a page at `/app/settings`, `api/users` and `/api/users` both request `/api/users`, and `./x` and `../x` both request `/x`. `//cdn.example/x` and `/\cdn.example/x` are paths on the page's origin, so a relative path never reaches another host: pass an absolute URL for that. The origin is read on every run, so a `makeFetcher` client follows the page.

- **`baseUrl: ""` keeps a path relative.** The browser then resolves it against the page, as before 4.0 (`api/users` on `/app/settings` requests `/app/api/users`), or a custom client completes it (`HttpClient.mapRequest` with `prependUrl`, a gateway client). Host lists then check a relative path that resolves to another origin, as they check an absolute URL.
- **There is no origin to join on an opaque origin** (`location.origin` is `"null"`, on `file:` pages and in sandboxed frames) or on one that is not http(s) (an extension page), so the path stays relative there. Effect's client resolves it against `location.origin` plus the page's path, which on an opaque origin is no URL, so the call fails as a `client-error` rejection before anything is sent: pass an absolute URL or a `baseUrl` on such pages.

Nothing is read when the effect is built. The base URL, the environment and any `baseUrl` function are resolved each time the effect runs, so the effect is safe to build at module load and in runtimes without `process` (edge, workers, browsers).

Each run reads every option once, before it calls a `baseUrl` function (an invalid option ends pre-flight sooner, and the options after it are not read), and the whole run uses what it read: every attempt, every redirect hop's host check and the `onError` of a rejected call. A getter or a `baseUrl` function that changes the options affects the next run, not the current one. A getter that throws is not called again in the same run: a later read of that option throws what it threw. An array or object an option holds is not copied.

### FetcherOptions

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `retries` | `number` | `0` | Retry count on failure (integer, or `Infinity`, which needs a finite `deadline`) |
| `retryDelay` | `number` | `1000` | Base delay between retries (exponential backoff); must be finite |
| `maxRetryDelay` | `number` | `30000` | Most milliseconds the computed backoff may reach (`Infinity` for no cap); never applied to `Retry-After` |
| `retryJitter` | `"none" \| "full"` | `"full"` | `"full"` waits a random share of the capped backoff, drawn from Effect's `Random`; `"none"` waits all of it |
| `retryBudget` | `RetryBudget` | -- | A token bucket from `retryBudget()`, shared by every call given it: each retry takes a token, and a retry with none left is vetoed (see [Retry budget](#retry-budget)) |
| `originLimit` | `OriginLimit` | -- | A limit from `originLimit()`, shared by every call given it: at most its `concurrency` attempts in flight to one origin, and at most `maxQueue` calls waiting for a permit (see [Per-origin limit](#per-origin-limit)) |
| `retryOn` | `(context: RetryContext) => boolean` | -- | Replaces the built-in retry rule; receives its verdict as `retryableByDefault` (see [Retry Behavior](#retry-behavior)) |
| `timeout` | `number` | `10000` | Per-attempt timeout in ms, covering response headers, body and redirects; `Infinity` for none |
| `deadline` | `number` | -- | Optional end-to-end deadline in ms spanning all retries and backoff waits |
| `respectRetryAfter` | `boolean` | `true` | Honours `Retry-After` headers (seconds or HTTP-date) on every status the built-in rule retries (`DEFAULT_RETRY_STATUSES`) |
| `maxRetryAfter` | `number` | `60000` | Longest `Retry-After` (ms) that is waited out; a longer one fails fast instead of sleeping |
| `maxErrorBodyChars` | `number` | `2000` | Most characters of an upstream body kept in `bodyExcerpt`; no `message` holds body text (`Infinity` keeps all) |
| `maxResponseBytes` | `number` | 10 MiB | Most bytes of a `2xx` body read (`Infinity` for no limit); a larger body is cancelled and fails as `too-large` (see [Response size limits](#response-size-limits)) |
| `maxErrorBodyBytes` | `number` | 64 KiB | Most bytes of a non-2xx body read for the error (`Infinity` reads it all); the rest is cancelled and the call still fails as the status (see [Response size limits](#response-size-limits)) |
| `redactedQueryParams` | `readonly (string \| RegExp)[]` | -- | Extra query/fragment parameter names (strings: exact, case-insensitive) or patterns redacted in errors and span attributes, on top of the defaults. Anything but an array of names and `RegExp`s fails the call as `invalid-option`, before anything is sent. Each `RegExp` is copied from its source and flags, so one that only looks like a `RegExp` (a `Proxy`) is refused, and one whose `exec` was replaced matches as a plain `RegExp` |
| `headers` | `Record<string, string>` | `{}` | Additional request headers |
| `originHeaders` | `OriginHeaders` | -- | Headers sent only to one exact origin, e.g. `{ "https://app.example.com": { "x-bypass": token } }` (see [Origin-scoped headers](#origin-scoped-headers)) |
| `idempotencyKey` | `string \| true` | -- | Sends an `Idempotency-Key` header, the same on every retry and kept to the first request's origin; `true` makes a v4 UUID (see [Idempotency keys](#idempotency-keys)) |
| `baseUrl` | `string \| (() => string \| undefined)` | -- | Base for relative paths: an absolute `http(s)` URL with no query or fragment (paths are joined after it as text). A function is called on every run; returning `undefined` falls back to the default. `""` adds no prefix, leaving the path for the browser or a custom client to resolve |
| `maxRedirects` | `number` | `20` | Most redirects followed; outside browser pages the fetcher follows and checks every redirect itself (see [Redirects](#redirects)) |
| `schema` | `Schema.Schema<T>` | -- | Effect Schema for response validation |
| `validation` | `{ errors?: "first" \| "all" }` | `{ errors: "first" }` | `"all"` collects every schema issue instead of the first (see [Validation issues](#validation-issues)) |
| `tracing` | `boolean \| { clientSpan?: boolean }` | `true` | `false` turns tracing off for the call: no package span, no Effect `HttpClient` span and no trace headers. `clientSpan: false` turns off only Effect's own `HttpClient` span, whose exit holds the raw response, and sends the trace headers from the package's span; a client that sets its own `TracerDisabledWhen` keeps it (see [Observability & Redaction](#observability--redaction-resq-systemshttpobservability)) |
| `future` | `FutureOptions` (each flag `true`) | -- | **Deprecated**, and changes nothing: 4.0 always applies the 3.x opt-ins. A flag set to `false` is refused (see [The deprecated `future` option](#the-deprecated-future-option)) |
| `onError` | `(error: unknown) => void` | -- | Fires once per failed call, with the failure it ends with, pre-flight failures included (invalid option, base URL or URL, host filter rejection, body encoding). Follows the [hook rules](#retry-hooks): what it returns is waited for, and a throw is recorded and dropped (see [Error callback](#error-callback-onerror)) |
| `onAttemptError` | `(error, { attempt, retriesLeft, willRetry }) => FetcherHookResult` | -- | Observes every attempt that fails (see [Retry hooks](#retry-hooks)) |
| `onRetry` | `({ attempt, nextAttempt, delayMs, error }) => FetcherHookResult` | -- | Observes every retry, before its wait (see [Retry hooks](#retry-hooks)) |
| `onAttempt` | `({ attempt, method, url }) => FetcherHookResult` | -- | Observes every attempt, before its send (see [Call hooks](#call-hooks)) |
| `onSettled` | `({ outcome, attempts, durationMs, status?, error? }) => FetcherHookResult` | -- | Observes how the call ended, once (see [Call hooks](#call-hooks)) |
| `signal` | `AbortSignal` | -- | Cancels the call when it fires (see [Cancellation](#cancellation)) |
| `bodyType` | `"json" \| "text" \| "form" \| "raw" \| "urlencoded"` | `"json"` | Request body encoding (see [Request bodies](#request-bodies)). A body the type does not send fails fast |
| `responseType` | `"json" \| "text" \| "bytes" \| "void"` | `"json"` | How a `2xx` body is read: parsed as JSON, decoded as text, kept as bytes, or not read (see [Response types](#response-types)) |
| `allowedHosts` | `readonly HostPattern[]` | -- | SSRF allow-list. When set, requests (and, outside browsers, redirect hops) to any other host fail with `FetcherError` |
| `blockedHosts` | `readonly HostPattern[]` | -- | SSRF block-list. Requests (and, outside browsers, redirect hops) to a matching host fail with `FetcherError` |

Numeric options are validated when the effect runs. `NaN`, negative numbers, a fraction where a whole number is needed (`retries`, `maxErrorBodyChars`, `maxResponseBytes`, `maxErrorBodyBytes`, `maxRedirects`) and `Infinity` where it cannot work (`retryDelay`, `maxRedirects`) fail the call with a `FetcherError` naming the option, before anything is sent. So does a `retryJitter` other than `"none"` or `"full"`, `retries: Infinity` without a finite `deadline`, or an `onAttempt`, `onAttemptError`, `onRetry`, `onSettled`, `onError` or `retryOn` that is not a function. So does an `idempotencyKey` that is neither `true` nor a usable string, or that differs from an `Idempotency-Key` set by hand (see [Idempotency keys](#idempotency-keys)). So does a `validation` that is not an object whose `errors`, if set, is `"first"` or `"all"`, and a `tracing` that is neither a boolean nor an object whose only key, `clientSpan`, is a boolean when set (an unknown key is refused, own or inherited, enumerable or not, so a misspelt `clientspan: false`, or a misspelt getter on a settings class, cannot leave Effect's span on; a settings class may hold nothing but `clientSpan`).

The exported `HostPattern` type (`` Lowercase<string> | `*.${string}` ``) documents the two supported shapes: an exact hostname (`"api.example.com"`) or a wildcard-subdomain pattern (`` `*.example.com` ``, which matches the apex and any subdomain). Matching is case-insensitive at runtime, ignores IPv6 brackets and treats a trailing-dot FQDN spelling (`localhost.`) the same as `localhost`. These filters apply to absolute URLs and to relative paths that resolve to another origin than the base (in a browser, `//evil.com/x`, `/\evil.com/x` or `" https://evil.com"` all do). A plain relative path on the base origin is not checked, so `fetcher("/api/...")` is never blocked. The check is repeated on the URL the client actually sends, so a custom client that rewrites requests (`prependUrl`, a gateway) cannot move one past the lists. Outside browsers, every redirect hop is checked too (see [Redirects](#redirects)).

An input that names a scheme other than `http` or `https` (`file:`, `data:`, `blob:`, `javascript:`, `ftp:`, ...) fails pre-flight as `rejected` with reason `scheme-not-allowed`, before anything is sent, on every runtime (Bun's `fetch` reads `file:` URLs, a page's `fetch` serves `data:` and `blob:` URLs, and an empty `file:` hostname would pass a block-list):

- **The scheme is read as the URL parser reads it.** Leading and trailing spaces and control characters, and any tab or newline, are ignored, and case does not matter: `" FILE:///x"` and `"fi\tle:///x"` both name `file:`.
- **A colon in the first path segment names a scheme.** `users:search` and `localhost:8080/x` are refused, as `fetch` and `new URL` would read them; write `./users:search` or `/users:search`. `v1/items:batchGet` names none and is sent.
- **An http(s) URL behind whitespace or a control character is refused as `invalid-url`.** `" https://other.test/x"` and `"ht\ttps://other.test/x"` name `https:` to the URL parser (and so to a page's `fetch`), but they are not read as absolute here, and a server would join them onto the base as a path. Trim the input.
- **The options are checked first,** so an invalid option is still reported as `invalid-option`.

This is basic hostname filtering, not full SSRF defence against DNS rebinding or alternate IP encodings.

### Origin-scoped headers

`originHeaders` attaches headers only when the request's origin matches a key exactly, for values such as a deployment protection bypass token that must never reach another host:

```ts
get("/api/data", {
  originHeaders: { "https://preview.example.com": { "x-bypass-token": token } },
});
```

Keys are bare origins compared as WHATWG origins. Scheme and host case, IDN spelling and default ports are normalised, so `"HTTPS://Preview.Example.com:443/"` is the same key. A different scheme, port or subdomain, or a trailing-dot host, never matches. A key with a path, query, fragment or credentials fails the call before anything is sent; the key is checked as written, so a path that the URL parser would collapse (`/admin/..`, `/%2e/`, a backslash) is rejected too. Origin headers are applied after `headers` and win on a clash, and their values never appear in error messages.

### Idempotency keys

`idempotencyKey` sends an `Idempotency-Key` header, so a server that supports it can tell a retried request from a new one and apply it once:

```ts
post("https://api.example.com/payments", payment, { retries: 3, idempotencyKey: true });
```

- **One key per call.** A string is sent as given; `true` makes a new v4 UUID (from `crypto.randomUUID`, or `crypto.getRandomValues` where that is missing, as on a page served over plain HTTP). The key is made when the effect runs, and every retry sends the same one. Running the same effect again makes a new key for `true`, and sends the same string again for a string.
- **Kept to one origin.** The key goes on the first request and on redirect hops to that request's origin (the one the client actually sends to, after any rewrite), never on a hop to another origin. A same-origin hop keeps it whatever its method, a `GET` after a `303` included. Outside browsers the fetcher follows redirects itself to do this, so a keyed call gets `maxRedirects` and the `redirect-*` failures described in [Redirects](#redirects). In a browser page or worker the browser follows them, and the key, which is not a credential, goes with every hop rather than make redirects fail (a call that also has `originHeaders` still refuses redirects there, as without a key). With the option set, it is the call's only key: an `Idempotency-Key` from `FetchHttpClient.RequestInit` or added by a custom client is replaced on the first origin and removed from hops to any other.
- **A key set in `headers` is the call's key too.** Without the option, an `Idempotency-Key` in `headers` (its name in any case; set twice, the value sent) is handled as the option's is: sent on the first request and on hops to that request's origin, never on a hop to another origin, and in place of any key from `FetchHttpClient.RequestInit` or a custom client. An origin's own `Idempotency-Key` in `originHeaders` overrides it on that origin, as origin headers override the call's. Until 4.0 it went with every hop. A value that is not a string, which only untyped code can pass, is left on the request as it is.
- **Checked before sending.** A value other than `true` or a non-empty string of printable ASCII with no space at either end fails the call with `invalid-option`, as does `true` with no source of randomness. So does a key that differs from an `Idempotency-Key` set by hand in `headers` or `originHeaders` (`true` always would): a call has one key. A matching key in `headers` is sent once, scoped like the option's; a matching one in `originHeaders` still goes to the origin it names, as `originHeaders` always do. Messages never quote the key.
- **It lets a `POST` or `PATCH` be retried.** The built-in rule retries them only when every request the failed attempt sent with them carried a usable key (see [Retry Behavior](#retry-behavior)); the key is what makes that safe on a server that supports it. Servers that follow the IETF draft (`draft-ietf-httpapi-idempotency-key-header`) expect the value as a structured-field string: in double quotes, with any `\` or `"` inside escaped by a backslash, e.g. `` idempotencyKey: `"${orderId}"` `` for an id of letters, digits and dashes. A string key is sent exactly as given, so it can carry that form; the UUID made for `true` is sent unquoted.

### Request bodies

A body is sent as written, or the call fails before anything is sent (`rejected`, `attempt: 1`, passed to `onError`, never retried). The positional overloads already keep a body off `GET`, `HEAD`, `DELETE` and `OPTIONS`, so these rules matter for JavaScript callers, for methods chosen at run time, and for a body given to `request()`, or to `del()` and `options()` as `options.body` (see [One-object calls](#one-object-calls-request)):

- **Only `undefined` means "no body".** `null` is sent as the JSON document `null` (the text `null` with `bodyType: "text"`). `"form"`, `"raw"` and `"urlencoded"` refuse it as `body-type-mismatch`.
- **A `GET` or `HEAD` body is refused** with `body-not-allowed`, a `null` body included: `fetch` itself refuses one.
- **A `DELETE` or `OPTIONS` body is sent,** encoded as for any other method.
- **A body that would not be sent as written is refused.** With `bodyType` `"json"` or `"text"`, a function, a symbol, or an object that is not a plain object (of this realm, of any other realm whose `Object.prototype.constructor` is intact, or with no prototype), an array or a `FormData` of this realm fails with `body-type-mismatch`. That covers a `Blob`, `ArrayBuffer`, typed array, `URLSearchParams`, `ReadableStream`, `Date`, `Map` or class instance, which JSON would turn into `{}`, a date string or its own fields, and a `FormData` from another realm or a polyfill. Send those with `bodyType: "raw"` or `"urlencoded"`, or convert them first. Only the body itself is checked, not the values inside it. A body whose prototype cannot be read (a revoked `Proxy`, or a throwing `getPrototypeOf` trap) fails with `body-encoding`, its `cause` the thrown error.

- `bodyType: "json"` (the default) sends `JSON.stringify(body)` as `application/json`.
- `bodyType: "text"` sends `JSON.stringify` of an object or array, or `String(...)` of a primitive, as `text/plain`.
- `bodyType: "raw"` sends a `RawBody` as it is. A string goes as `text/plain`. An `ArrayBuffer`, typed array or `DataView` goes as `application/octet-stream`, and only the bytes a view covers are sent. A `Blob` or `File` goes with its own type, or `application/octet-stream` when it has none. Bytes are copied when the call runs, so every attempt sends the same ones even if the buffer changes later. A `Blob` is handed to the HTTP client as it is: `FetchHttpClient` and `BunHttpClient` stream it, while a client that cannot send a `Blob` needs the bytes instead.
- `bodyType: "urlencoded"` sends a `UrlEncodedBody` as `application/x-www-form-urlencoded`. A `URLSearchParams` is sent as its own text. A flat record follows the `params` rules: `null` and `undefined` values are left out, an array repeats its key for each item it holds (holes and non-index properties are skipped, and the array is read by index, never through its iterator), and other values go through `String(...)`. It must be a plain object (or have a `null` prototype), and its values strings, numbers, booleans or arrays of them. The form is encoded when the call runs, so later changes are not sent.
- `post`, `put`, `patch` and `fetcher` take a `RawBody` or `UrlEncodedBody` only with the `bodyType` that sends it, so in TypeScript bytes, a `Blob` or a `URLSearchParams` cannot reach the JSON encoder by mistake. A JSON-shaped value that the chosen type cannot send still type-checks and fails at run time, as a `bodyType: "form"` call without a `FormData` always has.
- A `FormData` body is sent as multipart whatever `bodyType` says. Any `Content-Type` from `headers` or `originHeaders` is dropped for it: only the runtime knows the multipart boundary, and it adds `multipart/form-data; boundary=…` only when no content type is set. For every other body, a `Content-Type` in `headers` replaces the one the body type sets.
- A body that cannot be serialised or read fails the call before anything is sent: a cycle, a `BigInt`, a value with no JSON form, a detached `ArrayBuffer`, or a record whose getter throws. The `FetcherError` has a fixed message, such as `Failed to serialize request body as JSON` (or `as text`), `Failed to read request body bytes` or `Failed to encode request body as a URL-encoded form`, and its `cause` is the original error. The message never quotes the body. The failure is `rejected` (reason `body-encoding`), so it is never retried, reports `attempt: 1` and is passed to `onError`. The same holds for a body that the `bodyType` does not send (reason `body-type-mismatch`), such as `"form"` without a `FormData`, or `"raw"` with a plain object. Any other `bodyType` value fails pre-flight with `invalid-option`, on every call (a `GET` too), including a getter that throws. The option is read once.

### Redirects

`fetch` follows redirects on its own and forwards custom headers to wherever they lead (the fetch standard drops only `Authorization` across origins; Node's `fetch` also drops `Proxy-Authorization` and `Cookie`). So outside browser pages and workers the fetcher follows every redirect itself:

- The transport is told not to follow (`redirect: "manual"`), and the fetcher follows each hop itself, up to `maxRedirects` (default `20`, as in `fetch`). Only `301`, `302`, `303`, `307` and `308` are followed, as in `fetch`; another `3xx` (`300`, `304`, ...) is an ordinary response even with a `Location`.
- Every hop is checked against the host lists before it is requested. A hop to the trusted origin (the base URL's, or the page's) of an unchecked relative request remains exempt, as that request was. With `baseUrl: ""` on a server there is no trusted origin, so every request is checked, the first one included.
- Origin headers are added only to hops on a matching origin. `Authorization`, `Proxy-Authorization`, `Cookie` and `baggage` are dropped once a hop leaves the origin, as Effect's redirect follower does, and `303` (or `301`/`302` after a `POST`) switches to `GET` without the body, as `fetch` does. Headers in a provided `FetchHttpClient.RequestInit` are moved onto the first request (its own headers win on a clash), because the transport would otherwise add them to every hop; they are then dropped across origins like the rest, and their names are redacted wherever request headers are reported (a span attribute under a `TracerHeaderFilter`, say), as only the transport saw them before.
- A hop to a scheme other than `http`/`https` is refused as `redirect-refused`, before it is sent.
- A refused hop, or one past `maxRedirects`, fails the call with a `rejected` `FetcherError` that is never retried; its `reason` says why (`redirect-refused`, `redirect-unfollowable`, `redirect-invalid-location` or `redirect-limit`). An empty `Location` is an invalid one, not a redirect to the same URL. The body of a redirect that is not followed is released at once, so its connection is not held. Whatever happens, every response an attempt received is released when the attempt ends, on any `HttpClient` backend.

What else that means:

- **Redirects are followed whatever the client:** one that does not follow them itself (a Node `http` client, a test mock) has them followed too. `maxRedirects: 0` keeps redirects for handling by hand.
- **A `redirect-limit` failure carries `location`:** where the redirect it did not follow pointed, absolute and redacted like the request URL (userinfo, sensitive and `redactedQueryParams` values). It is in `toSafeJSON()` too. The server chose it, and a token in its path or nested inside a parameter's value is not redacted, so treat it as sensitive in logs. A redirect whose target a hop could not go to (another scheme, a host the host lists refuse) fails as `redirect-refused` instead, without a `location`.
- **A `FetchHttpClient.RequestInit` with `redirect: "error"` or `"manual"` keeps its meaning,** on every call: the request is left to `fetch`, and no hop is followed, by `fetch` or the fetcher. The first request is still checked and prepared (host lists, origin-scoped headers, `idempotencyKey`), but `maxRedirects` and the hop checks have nothing to apply to. With `"manual"` the call fails as a `status` failure for the 3xx; with `"error"` `fetch` fails it as a `transport` failure, which is retried like any other. This holds with host lists, origin-scoped headers or an `idempotencyKey` too.
- **A client that fails non-2xx responses (`HttpClient.filterStatusOk`) fails on every redirect,** which reaches it before the fetcher can follow it.
- **Effect opens one client span per hop.**

Browsers and workers hide where a manual redirect leads, so there the browser follows redirects and sets the limit. A request with `originHeaders` fails on any redirect there rather than follow it blind; a request with only host lists or an `idempotencyKey` leaves redirects to the browser.

Each retry starts the redirect chain again from the original URL. The hop limit (`maxRedirects`, or the browser's own in a page) applies per attempt, so a call can send up to `(retries + 1) × (hops + 1)` requests.

### Retry Behavior

- Uses exponential backoff starting from `retryDelay`: `retryDelay × 2ⁿ` before retry `n + 1`.
- **Shaping the backoff.** `maxRetryDelay` (30 s by default) caps it, and `retryJitter: "full"` (the default) then waits a random share of the capped value, from `0` up to it, so clients that failed together do not retry together. The wait before retry `n + 1` is `share × min(maxRetryDelay, retryDelay × 2ⁿ)`, with `share` from `[0, 1)` (or `1` with `retryJitter: "none"`). Capping first keeps late retries spread out below the cap. The share comes from Effect's `Random` service, so tests can seed it with `Random.withSeed` or provide their own (a share outside `[0, 1]` is clamped into it, and one that is not a finite number counts as `1`), and one is drawn only when a retry's wait is computed (not for a failure that will not be retried).
- Honours server `Retry-After` headers (delta-seconds or HTTP-date) on every status the built-in rule retries, by default: the wait before a retry is `max(backoff, Retry-After)`, where `backoff` is the shaped value. `Retry-After` itself is never capped or jittered. One on a status that only `retryOn` retries is not read.
- **Long `Retry-After` fails fast.** When the server asks for longer than `maxRetryAfter` (default 60 s), the fetcher does not sleep and does not truncate the wait: it stops retrying immediately and fails with the real HTTP error (`status`, `responseData` and `retryAfterMs` intact). Opt out of `Retry-After` entirely with `respectRetryAfter: false` (pure exponential backoff).
- **Retried by default:** `408`, `429`, `500`, `502`, `503` and `504` (`DEFAULT_RETRY_STATUSES`); transport failures, a `2xx` body that could not be read included; and timeouts that carry no status or one of those statuses.
- **Not retried by default:** any other status (`501`, `505`, `511`, a `3xx`, another `4xx`), a `2xx` body that is not valid JSON, and a schema failure. `retryOn` still sees them, told `retryableByDefault: false`, and can retry them.
- **`POST` and `PATCH`** are retried by default only when every request the failed attempt sent with them carried a usable `Idempotency-Key` (printable ASCII, no space at either end). That is judged on each request as it is sent, after `idempotencyKey`, `headers`, the target's `originHeaders` and the client's own request step (`mapRequest`, through `asHttpClient` too) have applied, so a key set twice counts as the value sent, and a client that sends the request to another origin leaves it without one. The call's own key, from `idempotencyKey` or `headers`, goes on as each request is sent, after the client's step, so that step cannot remove it; a key the client adds itself counts unless a later step removes it. A redirect hop to another origin drops the key and counts against it; a hop that becomes a `GET` (after a `303`) needs none. The method judged is the one each request is sent with, so a `GET` that a client's request step sends as a `POST` is held to the key too, and a `POST` it sends as a `GET` is not; an attempt that fails before any request is prepared is judged by the call's own method. Without a key, `retryOn` is told `retryableByDefault: false`, after a connection failure too, since a failed connection does not say whether the request arrived. `GET`, `HEAD`, `OPTIONS`, `PUT` and `DELETE` keep the rule above. Methods are compared in any case. A method only a JavaScript caller can pass (`"PURGE"`, say) is held to the key like `POST`, except `TRACE`, which RFC 9110 also calls idempotent.
- **A failure of the client itself is final.** It ends the call at once with `kind: "rejected"` and the reason it had (`circuit-open`, `rate-limited` or `client-error`), and `retryOn` is not asked: an open circuit or an exhausted limit fails the same way on the next attempt, and a client's own error (a combinator's error from a client provided with a cast, an `HttpClientError` other than a transport failure, such as `filterStatusOk`'s) is not a network failure. A circuit breaker that opens part-way through a call stops its retries there. A refusal Effect wraps in a transport failure on a client provided with a cast (`withRateLimiter` under `failsWith: "HttpClientError"`) cannot be told apart from one and is retried as `network`; provide such a client through `provideHttpClient` or `asHttpClient`.
  - A value the client fails with that throws when the fetcher reads it (a `Proxy` whose traps throw, a getter that throws, a `toString` that throws) ends the call the same way, as `client-error` with the fixed message `The client failed with a value that could not be read`, not as a defect. A value Effect's own `HttpClient` cannot test (a revoked `Proxy`, a `Proxy` whose `has` trap throws) still dies inside Effect, before the fetcher sees it, as any defect a client raises does.
- **A `3xx` is not retried.** It reaches the error path only when it was not followed (a `304` or another `3xx` that is not a redirect, a redirect with no `Location`, or any `3xx` from a client that does not follow), and asking again returns the same answer. A redirect the fetcher refuses or cannot follow (past `maxRedirects`, an invalid `Location`, a refused host) is final and never reaches `retryOn`.
- **`retryOn` replaces that rule.** It receives `{ error, status, method, attempt, retryableByDefault, isBrowser }` and returns whether to retry, so it can narrow the default (`(c) => c.retryableByDefault && !(c.isBrowser && c.status === 429)` stops retrying `429` in the browser) or widen it. It runs only while retries remain and cannot override `deadline`, `maxRetryAfter`, a `retryBudget` or failures that are final by nature (a refused redirect). If it throws, the attempt is not retried and the call fails with that attempt's own error; the span records `retryOn` by name only.
- **`DEFAULT_RETRY_STATUSES`** lists the statuses the built-in rule retries: `408`, `429`, `500`, `502`, `503` and `504` (it is frozen). Use it in `retryOn` to extend them without copying, as for a CDN that answers `521`: `const statuses = [...DEFAULT_RETRY_STATUSES, 521];` then `retryOn: ({ status, retryableByDefault }) => status === undefined || status < 400 ? retryableByDefault : statuses.includes(status)`. Checking `status < 400` keeps the built-in verdict for failures that are not error statuses: a network error or timeout with no status, and a `2xx` body that could not be read (status `200`).
- A timeout that fires while an error body is still arriving keeps the response's `status` and `Retry-After`, so the next wait still honours it.
- An aborted call (`signal`) is final: it is never retried and never reaches `retryOn`.
- **A retry budget limits retries across calls.** `retryBudget` can veto a retry the rules above allow, never add one (see [Retry budget](#retry-budget)).
- A `2xx` body over `maxResponseBytes` (`too-large`) is final too. A non-2xx body cut at `maxErrorBodyBytes` is still the status failure, retried by the rules above.
- Set `deadline` to bound total wall-clock time across all attempts and retry waits. When the next wait (backoff or `Retry-After`) would end at or after the deadline, the fetcher fails right away rather than sleeping until it. The resulting `FetcherError` has the message `Request exceeded deadline`, carries the **last real failure's** `status`, `responseData`, `bodyExcerpt` and `retryAfterMs`, and exposes that failure as `error.cause`. A first attempt that hangs is cut off at the deadline (`status` is then absent).

### Retry hooks

`onAttemptError` and `onRetry` show each attempt as it happens, for logging and metrics:

```ts
import { Effect } from "effect";
import { get } from "@resq-systems/http";

const program = get("https://api.example.com/items", {
  retries: 3,
  onAttemptError: (error, { attempt, retriesLeft, willRetry }) =>
    Effect.logWarning(`attempt ${attempt} failed (${error.kind})`, { retriesLeft, willRetry }),
  onRetry: ({ nextAttempt, delayMs }) =>
    Effect.logInfo(`retrying as attempt ${nextAttempt} in ${delayMs} ms`),
});
```

- **`onAttemptError(error, context)`** fires once for every attempt that fails, after the retry decision (`retryOn` included), which it reports as `willRetry`. `false` is final: the failure is not retried, no retries are left, a `Retry-After` exceeds `maxRetryAfter`, or the wait would end past the `deadline`. `true` means the fetcher waits and retries, unless the deadline passes or the signal fires first (the hooks' own time counts toward the deadline). `retriesLeft` is `retries` minus the retries already made (`0` on the last attempt it allows, `Infinity` when `retries` is). The call fails with the last attempt's error, except when the next wait would pass the `deadline`: it then fails with a `deadline` error that keeps that error as its `cause`.
- **`onRetry(event)`** fires before each wait, with the attempt that failed, the next one, the wait in milliseconds (the shaped backoff or a longer `Retry-After`) and the failure. The wait starts once it has finished.
- **Order.** After an attempt fails: the retry decision, `onAttemptError`, then `onRetry` and the wait when the fetcher retries, or `onError` when the call fails. Across the call: `onAttempt`, then `onAttemptError`, then `onRetry` or `onError`, then `onSettled` (see [Call hooks](#call-hooks)).
- **When they do not fire.** A call rejected before its first attempt (a pre-flight rejection or a body that cannot be encoded) reaches neither hook. Nor does an attempt that the `deadline` or the `signal` cuts off, since it did not fail on its own. `onError` still reports those calls. An attempt that the host lists refuse at the send step (a custom client that retargets the request to a blocked host, or a refused redirect) has begun, so it does reach `onAttemptError`, with a `rejected` error, though nothing was sent. If `retryOn` throws, `onAttemptError` sees the attempt's failure (`willRetry: false`), and the throw is isolated like a hook's: the call fails with that attempt's own error.
- **They observe only.** They cannot change the request, the retries or the outcome. Each may return nothing, a promise or an Effect that needs no services (`FetcherHookResult`), and the call waits for it before going on. `onError` follows these rules too (see [Error callback](#error-callback-onerror)). Any other return value is a type error, so a one-expression hook whose expression has a value (`() => counter++`) needs braces: `() => { counter++; }`. Their time counts against `deadline`, not `timeout`: once they finish, a wait that no longer fits fails at once with the `deadline` error. The deadline and the signal still end them, and the call does not wait for a hook it ends: the hook is interrupted in the background, where an Effect marked uninterruptible runs on until it finishes. If a hook throws, rejects or fails, the call carries on as if it had returned. The package span records the hook's name under `resq.http.hook_failed` (the last one to fail) and in one `resq.http.hook_failed` event per failure (attribute `resq.http.hook`), never the failure itself. An interruption inside a hook still ends the call.
- The errors they receive have redacted URLs, and their messages and serialised form hold no response body; `responseData` and `bodyExcerpt` still do (see [Logging errors](#logging-errors)).

### Retry budget

Retries carry one call through a blip, but when a service is struggling, every client retrying at once multiplies its load. A retry budget caps the retries of every call that shares it: a token bucket that each retry draws from and that calls the service answered properly refill.

```typescript
import { makeFetcher, retryBudget } from "@resq-systems/http";

const budget = retryBudget({ ratio: 0.1, initial: 10, max: 100 }); // the defaults
const api = makeFetcher({ retries: 3, retryBudget: budget });
```

- **A retry takes one token.** The budget is asked after the retry decision (`retryOn`, `maxRetryAfter` and the deadline check), before `onAttemptError`. With less than one token left, the retry is vetoed: `onAttemptError` sees `willRetry: false`, `onRetry` does not run, the call fails with that attempt's own error, and the span gets `resq.http.retry_budget_exhausted: true`. A budget only removes retries: `retries` still bounds every call, and `retryOn` cannot override a veto.
- **A call earns `ratio` tokens**, up to `max`, when it succeeds or fails with an answer the service gave properly: a status the built-in rule does not retry (a `404`, say), or a `2xx` body that was not JSON or did not match the schema (an endpoint's declared body that its schema rejects earns as its status does). A call that ends with a status in `DEFAULT_RETRY_STATUSES`, with no answer, refused (at a redirect hop, say), at the deadline, by the signal or by an interruption earns nothing. The earning is settled once the call has its outcome and its `onError` has run, before `onSettled`, so a call interrupted while that hook runs earns nothing. With the defaults, that allows one retry per ten such calls, on top of the 10 tokens a budget starts with. Fractions are kept exactly, and a count within a billionth of a whole token pays for a retry, so ten earnings of `0.1` make one.
- **A token comes back when its retry never sends**: when the deadline or the signal ends the call, or the caller interrupts it, during the hooks or the wait before the retry or during the retry's own `onAttempt`, or when the hooks took so long that the wait no longer fits in the deadline. Once the retry's attempt starts its send, its token is spent.
- In a test, 40 concurrent calls with `retries: 3` against a service that always answers `503` sent 160 requests without a budget, 45 with `retryBudget({ initial: 5, max: 10 })` and 50 with the defaults.
- `budget.tokens` reads the tokens left, for metrics. A budget's state lives in this process, in an Effect `Ref`; separate processes do not share it.
- `retryBudget()` throws a `TypeError` naming the field for a field it does not know, a value that cannot be read or is not a finite, non-negative number, or an `initial` above `max`. As an option, anything but a budget `retryBudget()` made fails pre-flight as `rejected` with reason `invalid-option`, a copy such as `{ ...budget }` included, and `makeFetcher` refuses it as a default.

### Per-origin limit

A per-origin limit caps how many attempts the calls that share it have in flight to each origin, so a burst of calls cannot open more connections to a service than it can take. It keeps one `Semaphore` per origin.

```typescript
import { makeFetcher, originLimit } from "@resq-systems/http";

const limit = originLimit({ concurrency: 8 }); // maxQueue defaults to 1,000
const api = makeFetcher({ originLimit: limit });
```

- **A permit covers one attempt.** It is taken before `onAttempt` and held through the send, every redirect hop and the body read, so a slow body holds it too. It is released when the attempt ends, before `onAttemptError`, `onRetry` and the backoff sleep, so a call waiting to retry holds nothing. Each retry takes a permit again.
- **It is keyed by the first request's origin**, as the fetcher resolves it: a relative URL by the base URL's origin, or the page's in a browser. The key is taken before a custom client's request step (`prependUrl`, a rewrite) runs, so a client that changes the host is keyed by the URL it was given. A relative URL nothing resolves, left for a custom client to complete, is keyed by one shared placeholder origin. Redirect hops to other origins are not limited: the hop runs under the first origin's permit.
- **Waiting counts against `deadline`, not `timeout`.** `timeout` starts with the send. The signal and an interruption end a wait like the rest of the call, and the call leaves the queue.
- **Waiting is bounded.** Once `concurrency + maxQueue` calls hold or wait for a permit to one origin, the next call to it fails at once as `rejected` with reason `concurrency-limited`, without sending. That refusal is final and is never retried. It fires only `onError` and `onSettled`, with the attempt that was about to start (`1` for a first attempt), and a retry it refuses gives back its `retryBudget` token. `maxQueue: 0` refuses rather than waits; `maxQueue: Infinity` waits without bound.
- **A retry is admitted when its attempt starts.** That comes after `onAttemptError` has reported `willRetry: true` and `onRetry` has announced the retry, so a retry the limit refuses, or that ends while it waits for its permit, was announced but never sent. `onSettled`'s `attempts` counts it, as the attempt that was about to start.
- **Keep calls that `onAttempt` awaits off the limit.** The hook runs while the attempt holds its permit, so a call it awaits to the same origin through the same limit needs a second permit. With every permit held that way, it never gets one, and only the deadline, the signal or an interruption ends the wait. Give such calls their own limit, or none.
- Waiters are woken as permits free up, roughly in the order they arrived; Effect's `Semaphore` does not promise strict FIFO.
- A limit's state lives in this process; separate processes do not share it. An origin is forgotten once no call holds or waits for its permit, so a limit used with many origins does not grow without bound.
- `originLimit()` throws a `TypeError` naming the field for a field it does not know, a value that cannot be read, a `concurrency` that is not a positive integer, or a `maxQueue` that is neither a non-negative integer nor `Infinity`. As an option, anything but a limit `originLimit()` made fails pre-flight as `rejected` with reason `invalid-option`, a copy such as `{ ...limit }` included, and `makeFetcher` refuses it as a default.

### Call hooks

`onAttempt` sees each attempt before it is sent, and `onSettled` sees how the call ended, once, for metrics and tracing of your own:

```ts
import { Effect } from "effect";
import { get } from "@resq-systems/http";

const program = get("https://api.example.com/items", {
  retries: 3,
  onAttempt: ({ attempt, method, url }) => Effect.logDebug(`${method} ${url} (attempt ${attempt})`),
  onSettled: ({ outcome, attempts, durationMs, status }) =>
    Effect.logInfo(`${outcome} after ${attempts} attempt(s) in ${durationMs} ms`, { status }),
});
```

- **`onAttempt(event)`** fires before every attempt's send, with the attempt (from `1`), the method and the URL, redacted as `FetcherError.url` is. The send starts once it has finished, so its time counts against `deadline`, not `timeout`. Redirect hops are part of their attempt. It does not fire for a call rejected before its first attempt.
- **`onSettled(event)`** fires exactly once per call, after `onError`, before the call resolves or fails. `outcome` is `"success"`, `"failure"` (pre-flight rejections included; the `signal` fails a call as `aborted`, so it is a failure too) or `"interrupted"`. `attempts` counts this call's attempts, up to the one a failure or an interruption ended (`1` for a call rejected before its first attempt, as its error's `attempt` is; a nested fetcher's error that a custom client passes on keeps its own `attempt`). `durationMs` runs from when the call starts, before pre-flight, so it can be a little longer than `FetcherResponse.durationMs`. `status` is the final response's, on success and on a failure that has one. `error` is the failure, absent only for a call that died of a defect (in legacy mode, an `onError` that throws), which is never passed on.
- **They observe only,** with the rules of the [retry hooks](#retry-hooks): what they return (nothing, a promise or an Effect that needs no services) is waited for, and a throw, rejection or failure leaves the call as it was. A signal that `onAttempt` fires itself fails the call as `aborted` before that attempt's send.
- **`onSettled`'s wait** ends when the `deadline` passes (for a call that ended before its first attempt, the `deadline` counted from the start of the call) or the `signal` fires, keeping the outcome it reported; with neither, it has no bound. An interrupted call starts it and does not wait. A hook that interrupts itself leaves the outcome as it was. The event reports the call's own outcome: if the caller interrupts the call during the wait, the caller sees the interruption, and the event already given is not replaced.
- A failure of `onAttempt` is recorded on the package's span; one of `onSettled` is not, since that span has ended by then.
- A `makeFetcher` client composes both with the call's, the default's first. Its `onSettled` still reports a call whose own `onSettled` is refused (not a function) or cannot be read.

### Cancellation

Pass an `AbortSignal` as `signal` to cancel a call from outside Effect, as with `fetch`:

```ts
const controller = new AbortController();
const users = Effect.runPromise(
  get<User[]>("/api/users", { signal: controller.signal }).pipe(Effect.provide(FetchHttpClient.layer)),
);
controller.abort("user left the page"); // users rejects with a FetcherError of kind "aborted"
```

- Aborting ends the call wherever it is: the request's headers pending, its body still arriving, or a wait before a retry. The transport request is cancelled and every response the attempt received is released.
- A signal that has already fired when the call runs sends nothing. Pre-flight checks still come first, as `fetch` validates a request before it checks the signal, so an invalid option or a blocked host is reported as such.
- The call fails with a `FetcherError` of kind `aborted`, message `Request aborted`, and the signal's `reason` as `abortReason` (by default the runtime's `AbortError`, otherwise whatever was passed to `abort()`). It is final, never retried, and passed to `onError` like any other final failure. `timeout` and `deadline` failures keep their own kinds.
- The listener is removed when the call ends, however it ends, so a long-lived signal can serve many calls without leaking. Running the same effect again after the signal fired fails at once.
- Interrupting the fiber still cancels the call as an interruption, with or without a signal.
- A `signal` that is not an `AbortSignal` (checked by shape, so a signal from another realm works) fails pre-flight as `rejected` with reason `invalid-option`.

### Response size limits

By default the fetcher reads at most 10 MiB of a `2xx` body and 64 KiB of an error body. Two options set those bounds, counting bytes as they arrive:

```ts
const report = fetcher<Report>("https://api.example.com/report", "GET", {
  maxResponseBytes: 5 * 1024 * 1024, // a 2xx body over 5 MiB fails as too-large
  maxErrorBodyBytes: 64 * 1024, // read at most 64 KiB of an error body
}).pipe(Effect.provide(FetchHttpClient.layer));
```

- `maxResponseBytes` applies to `2xx` bodies. Going over it cancels the body, which releases the connection, and fails the call with a `FetcherError` of kind `too-large`. Its `limit` is the option, and `received` is the declared `Content-Length` (`source: "content-length"`, no byte read) or the bytes read when reading stopped (`source: "stream"`: the limit plus at most the chunk that crossed it). It is final: never retried, and `retryOn` is not asked.
- `maxErrorBodyBytes` applies to every other status and only truncates. The reader stops at the limit and cancels the rest, and the call still fails as the status failure, with its status, `Retry-After` and retry rules unchanged. `bodyExcerpt` holds the text read, ending in `...` (a character the cut split is dropped). A body cut short is not parsed, so `responseData` is absent. `maxErrorBodyChars` still caps the text kept.
- Bytes are counted after any decompression the `HttpClient` does, so a small compressed download cannot expand past the limit. A `Content-Length` above `maxResponseBytes` fails before a byte is read, unless the body is compressed (the header then counts encoded bytes) or the header is not one plain number.
- A response with no body (a `HEAD` response, `204`, `205`, `304`) reads as empty under any limit, `0` included.
- Both accept a non-negative integer, or `Infinity` to read a body whole, whatever its size. Anything else fails pre-flight as `rejected` with reason `invalid-option`.
- Left unset, they are 10 MiB and 64 KiB.

### Response types

`responseType` says how a `2xx` body is read. A status failure's body is read as before, whatever it says.

```ts
const csv = get("https://api.example.com/export.csv", { responseType: "text" }); // Effect<string, ...>
const image = get("https://cdn.example.com/a.png", { responseType: "bytes" }); // Effect<Uint8Array, ...>
const ack = post("https://api.example.com/events", event, { responseType: "void" }); // Effect<void, ...>
```

| Value | Result | Empty body |
| --- | --- | --- |
| `"json"` (default) | The parsed JSON; a body that is not JSON fails as `parse` | `null` |
| `"text"` | A string, decoded with the `Content-Type`'s `charset` when `TextDecoder` knows the label, as UTF-8 otherwise | `""` |
| `"bytes"` | A `Uint8Array` of its own, exactly the body's length | an empty array |
| `"void"` | `undefined`; the body is not read | `undefined` |

- `"json"`, `"text"` and `"bytes"` read within `maxResponseBytes`, and a larger body fails as `too-large` as before. `"void"` reads nothing, so the limit does not apply: a fetch body is cancelled at once, and on any other `HttpClient` backend the body goes when the attempt ends, as every response does.
- `"text"` reads the `charset` parameter as the WHATWG MIME type parser does (a `;` inside a quoted value does not end it, escapes are undone, an empty value is skipped), drops a leading byte-order mark and replaces malformed bytes. An unknown, empty or `replacement` label falls back to UTF-8.
- A `schema` validates the value read: the parsed JSON, the string, the bytes or `undefined`. A schema's type is the call's type, so `get(url, { responseType: "text", schema: Schema.NumberFromString })` is an `Effect<number, ...>`.
- With a literal `responseType` and no schema, every verb, `fetcher()` (its method given or left `undefined`) and the `*Response` verbs type the result as the type reads it. With a schema, the schema's own output type is kept, literal or branded. An explicit type argument (`get<User>(url, { responseType: "text" })`, even `get<"text">(...)`) is kept as the result type, an unchecked assertion as without the option. `head()`'s and `headResponse()`'s `data` stays `undefined`.
- Any other value fails pre-flight as `rejected` with reason `invalid-option`, before anything is sent.

### Error callback (`onError`)

`onError` reports how a failed call ended, once:

- **Once per failed call.** For a call that fails with a `FetcherError` or `FetcherValidationError`, it fires exactly once, with the failure the call ends with: a status, transport or schema failure after the retries, a `deadline` or `aborted` error, or a rejection before anything was sent. It fires after the last `onAttemptError`, and never for a call that succeeds. Each attempt's failure is `onAttemptError`'s to see. A call that ends as a defect (a custom client's, say) or is interrupted gets no `onError` call, though one may already have started for a failure the call was reporting when it was interrupted.
- **The hook rules.** It follows the [rules of the retry hooks](#retry-hooks). A promise it returns is awaited and an Effect run, within the call and inside the package span; like the hooks' Effects, one it returns must need no services (one that does dies for the missing service, which counts as a failure of it). If it throws, rejects or fails, the call still fails with its own error, and the span records `onError` under `resq.http.hook_failed`, never the failure itself.
- **Bounded by the deadline and the signal.** Its wait counts against `deadline` and ends with `signal`, so the call never outlives its deadline for it. Once the deadline passes or the signal fires, the call stops waiting, interrupts the hook in the background and fails with its own error: at once, if either already has. A `deadline` failure decided early, because the next wait would not fit, leaves `onError` the time up to the deadline. The hook's synchronous part has always run by then. A call rejected before its first attempt (in pre-flight, or for a body that cannot be encoded) has neither running yet, so it waits for `onError` however long that takes. A pre-flight rejection has no package span either, so a failure of `onError` there is dropped without a record, rather than marked on a span of yours.
- **A throwing `retryOn` is isolated.** The attempt is not retried, `onAttemptError` sees its failure with `willRetry: false`, the call fails with that attempt's own error, and the span records `retryOn`.
- **`onError` and `retryOn` must be functions** when set, as the other hooks must. Anything else fails pre-flight with `invalid-option`.

### The deprecated `future` option

`future` held the 3.x opt-ins to 4.0 behaviour (`strictRetry`, `terminalOnError`, `bodyFreeMessages`, `strictBody`, `boundedDefaults`, `checkedRedirects` and `strictUrls`). 4.0 always applies every flag, so the option changes nothing: remove it (see the [migration guide](https://github.com/resq-software/npm/blob/master/packages/http/MIGRATING.md)). Until you do, code written for 3.x keeps working. The option is still checked and read once in pre-flight, and `{}` and flags set to `true` (or `undefined`) are accepted. A flag set to `false` asks for behaviour that is gone, so it fails the call with `invalid-option` before anything is sent (`future.strictRetry cannot be turned off; 4.0 always applies it, so remove the option`), as do an unknown flag, a value that is not an object, and a getter that throws. TypeScript accepts only `true` for each flag and marks the option deprecated.

### Composing with Effect

The fetcher runs on whatever `HttpClient` you provide, so Effect's client combinators apply to every attempt. Some combinations need care:

- **Let one layer own retries.** `Effect.retry` around the fetcher, or `HttpClient.retryTransient` on the client, multiplies with `retries`: `retries: 2` inside a three-try `retryTransient` sends up to 9 requests.
- **Combinator clients.** A client built with `HttpClient.withCircuitBreaker`, or with `HttpClient.withRateLimiter` without `failsWith: "HttpClientError"`, carries the combinator's error in its type, so it does not satisfy the `HttpClient` service. Provide it with `provideHttpClient` instead of a cast, or turn it into the service with `asHttpClient`, for a layer:

  ```ts
  import { asHttpClient, get, provideHttpClient } from "@resq-systems/http";
  import { Effect } from "effect";
  import { HttpClient } from "effect/http";
  import { CircuitBreaker } from "effect/persistence";

  const program = Effect.gen(function* () {
    const breaker = yield* CircuitBreaker.make({ tripPolicy: CircuitBreaker.consecutive(5), openDuration: "30 seconds" });
    const client = (yield* HttpClient.HttpClient).pipe(HttpClient.withCircuitBreaker({ breaker }));
    return yield* get<User>("/api/users/1").pipe(provideHttpClient(client));
  }).pipe(Effect.scoped, Effect.provide(CircuitBreaker.layerStoreMemory()));

  // Or, once for the whole app: Layer.succeed(HttpClient.HttpClient, asHttpClient(client))
  ```

  What the client refuses then reaches you as a `FetcherError` of kind `rejected` whose `reason` names it: `circuit-open` (an open circuit, or a half-open one with its probe in flight), `rate-limited` (an exceeded limit, from a limiter consumed with `onExceeded: "fail"`; `withRateLimiter` itself waits instead), or `client-error` (anything else, a breaker's or limiter's store failure included). A combinator's error that Effect wraps in a `TransportError` (`withRateLimiter`'s `failsWith: "HttpClientError"`) is named the same way. A combinator's error is described in fixed words, since its own message can name a key or a store's address; any other error keeps its message, scrubbed of URLs as any transport message is; the error itself is never kept (`cause` stays unset). The client runs as it would if provided directly: its request step (`mapRequest`, `mapRequestEffect`) runs inside its send step, so what it wraps around its requests (`transformResponse`, `retryTransient`, a timeout, a fallback) covers that step too. The client must need no other services (provide those first) and its error type must admit `HttpClientError`, as one built on Effect's clients does unless it catches every error, since the package's own refusals pass through its send step. A function generic over the client's error spells that out: `<E>(client: HttpClient.HttpClient.With<E | HttpClientError.HttpClientError>) => ...`. Effect's own transport failures stay `network`; the package's own refusals, timeouts, cancellations and defects are untouched; and a `FetcherError` from a fetcher call the client makes itself is handed on as a body-free copy. The client gets no span of its own, and a combinator applied on top of an `asHttpClient` client (`withCircuitBreaker` again, say) sees only `HttpClientError`s.
  - They are final, as `kind: "rejected"` with that `reason`, and `retryOn` is not asked (see [Retry Behavior](#retry-behavior)): against an open circuit or an exhausted limit, asking again fails the same way.
  - A client provided with a cast keeps the older reasons: `client-error` for a combinator's error, final like the others, and `network` for one wrapped in a `TransportError` (`withRateLimiter`'s `failsWith: "HttpClientError"`), which no `retryOn` or classifier can tell from a real network failure, so it is retried and counts as an outage. Provide such a client through `provideHttpClient` or `asHttpClient` wherever a combinator's refusal must be told apart from the network.
  - Code that uses the `HttpClient` service directly under `provideHttpClient` gets an `HttpClientError`; for a refusal its `TransportError`'s `cause` holds the original error as its own `cause`.
- **Circuit breakers belong around the call.** A client-level breaker sees only the response headers, so a body that stalls never counts against it. Wrap the whole call in `breaker.execute` from `effect/persistence` (experimental in Effect 4.2) with a classifier over the fetcher's errors:

  ```ts
  import { type FetcherFailure, get } from "@resq-systems/http";
  import { Cause, Effect, Exit, Option } from "effect";
  import { CircuitBreaker } from "effect/persistence";

  // Count outages; ignore other 4xx, validation failures, calls refused before a
  // send (`rejected`), client-side refusals and errors, and interruptions. A
  // combinator's refusal is told apart only from a client provided through
  // `provideHttpClient` or `asHttpClient` (above).
  const isOutage = (error: FetcherFailure): boolean => {
    switch (error.kind) {
      case "timeout":
      case "deadline":
        return true;
      case "transport":
        return error.reason === "network" || error.reason === "body-read";
      case "status":
        return error.status !== undefined && (error.status >= 500 || error.status === 408 || error.status === 429);
      default:
        return false;
    }
  };

  const program = Effect.gen(function* () {
    const breaker = yield* CircuitBreaker.make({ tripPolicy: CircuitBreaker.consecutive(5) });
    return yield* get<User>("/api/users/1").pipe(
      breaker.execute({
        key: "users-api",
        classify: (exit) => {
          if (Exit.isSuccess(exit)) return CircuitBreaker.success;
          const error = Cause.findErrorOption(exit.cause);
          return Option.isSome(error) && isOutage(error.value) ? CircuitBreaker.failure() : CircuitBreaker.ignored;
        },
      }),
    );
  }).pipe(Effect.provide(CircuitBreaker.layerStoreMemory()));
  ```

  An open circuit fails the call with a `CircuitBreakerError`, so the call's error type gains it. Classifying by `kind` keeps a misconfigured call (an invalid option or URL, a refused host or redirect, an unserialisable body: all `rejected`) from counting as an outage.
- **Rate limiters.** `withRateLimiter` retries `429` itself, without limit unless `times` is set. Set `times: 0` and leave `429` to the fetcher's `Retry-After` rules. A limiter's wait counts against the per-attempt `timeout`.
- **Request rewrites.** A client-level `mapRequest` that rewrites the URL is checked against `allowedHosts` / `blockedHosts` only when host lists are set.
- **Cross-origin headers.** On a cross-origin redirect, `fetch` drops `Authorization` (Node's also `Proxy-Authorization` and `Cookie`) and Effect's redirect follower drops `Authorization`, `Proxy-Authorization`, `Cookie` and `baggage`. Any other header, whether from `headers` or from a client-level `mapRequest` (an `x-api-key`, say), goes to every hop. Per-origin credentials belong in `originHeaders`.

### Convenience Methods

All but `head` return `Effect.Effect<T, FetcherFailure, HttpClient.HttpClient>`, resolving to the data; `head` resolves to the response (below). Each has a `*Response` twin (`getResponse`, ..., `headResponse`) that resolves to the response with its metadata (see [Response metadata](#response-metadata)). To share options across calls, make a client with `makeFetcher` (see [Clients with defaults](#clients-with-defaults-makefetcher)).

| Function | Signature |
|----------|-----------|
| `get` | `(url, options?, params?) => Effect` |
| `post` | `(url, body?, options?, params?) => Effect` |
| `put` | `(url, body?, options?, params?) => Effect` |
| `patch` | `(url, body?, options?, params?) => Effect` |
| `del` | `(url, options?, params?) => Effect` |
| `options` | `(url, options?, params?) => Effect` |
| `head` | `(url, options?, params?) => Effect` |
| `request` | `({ url, method?, params?, body?, ...options }) => Effect` |

`del` and `options` take a body as `options.body`, typed by `options.bodyType` (see [One-object calls](#one-object-calls-request)).

A response with an empty body resolves to `null`: a `204`, and any other `2xx` without a body (with a `schema`, `null` is what gets validated).

`head()` resolves to the response with no `data`, as `headResponse()` does: its `status`, `headers` (`Content-Length`, `ETag`, ...), URLs, attempts and trace ID (see [Response metadata](#response-metadata)). A non-2xx status fails with a `FetcherStatusError`.

```ts
const { headers } = yield* head("/files/report.pdf");
const size = Number(headers["content-length"]);
```

- **It takes no `schema`.** A `HEAD` response has no body to validate, so the type leaves `schema` out, and one passed anyway (from untyped code, or through a cast) fails the call before anything is sent, as a `rejected` failure with `reason: "invalid-option"`.
- **For the old result**, `null` on any `2xx`, call `fetcher(url, "HEAD")` or `request({ url, method: "HEAD" })`, which resolve a `HEAD` call to its data.

All methods support schema overloads for compile-time type safety:

```ts
import { Schema } from "effect";

const UserSchema = Schema.Struct({ id: Schema.Number, name: Schema.String });

const user = get("/api/users/1", { schema: UserSchema });
// Type: Effect<{ id: number; name: string }, ...>
```

### One-object calls (`request`)

`request(init)` takes the whole call as one object: `url`, `method` (`"GET"` when left out), `params` and `body`, beside any option. `requestResponse(init)` is its `*Response` twin. Both run the verbs' path, so a call resolves and fails as the verb for its method does, with the same pre-flight, retries, redirects and hooks. A `HEAD` call made with `requestResponse()` resolves as `head()` and `headResponse()` do, without `data`; one made with `request()` resolves to `null`, as `fetcher(url, "HEAD")` does.

```ts
import { request } from "@resq-systems/http";

const user = yield* request<User>({
	method: "PATCH",
	url: "/api/users/7",
	body: { name: "Ada" },
	retries: 2,
});
yield* request({ method: "DELETE", url: "/api/sessions", body: { ids: [1, 2] } });
```

- **The body follows the [body rules](#request-bodies):** only `undefined` means no body, `null` is sent as the JSON document `null`, a `GET` or `HEAD` body fails with `body-not-allowed`, a `DELETE` or `OPTIONS` body is sent, and `"json"` and `"text"` refuse a body JSON would mangle (`body-type-mismatch`).
- **The types follow the method.** A `GET` or `HEAD` call takes no `body`, a `HEAD` call takes no `schema`, and a body is typed by `bodyType` as `post`'s is. The object's type is exported as `FetcherRequest`, and the body pairing as `BodyOptions`.
- **The object is read when the effect runs,** each field once per run and before the options are checked, so the same effect can run again, and replacing a field (in a `baseUrl` function, say) changes the next run, not this one. The `body` and `params` objects themselves are not copied, as the verbs' are not, so changing what is inside them can still change what is sent, up to the point each is read: `params` becomes the query string in pre-flight, just after a `baseUrl` function runs, and `body` is encoded once, after pre-flight and before the first attempt. Later changes do not reach the call, and a retry sends the same body. A call fails as `rejected`, before anything is sent, when it gets anything but an object, a `url` that is not a string (`invalid-url`), a `method` the package does not send, `params` that are not an object, or a field whose getter throws (`invalid-option`). Methods are upper case: `"get"` is refused, not converted. The failure is passed to `onError`, a client's included. Its message names the field and the type of the value, and quotes a method only when it is a short word, so a URL passed there by mistake is never shown.

`del()` and `options()`, and their `*Response` twins, take a body the same way, as `options.body`, under the same rules: `del("/api/sessions", { body: { ids: [1, 2] } })`. The other verbs never read `options.body`: `post`, `put` and `patch` take their body as an argument, and `get` and `head` send none.

### Response metadata

Each verb has a `*Response` twin that sends the same request and resolves to a `FetcherResponse` instead of the data alone: `getResponse`, `postResponse`, `putResponse`, `patchResponse`, `delResponse`, `optionsResponse` and `headResponse`. They take the same arguments and overloads, `schema` and `bodyType` included, and fail the same way. Every verb runs through one path, and the plain verbs resolve to its `data`.

```ts
import { getResponse, headResponse } from "@resq-systems/http";

const { data, status, headers, finalUrl, attempts } = yield* getResponse("/api/users", {
	schema: UserListSchema,
});
const etag = headers.etag;

const { headers: file } = yield* headResponse("/files/report.pdf");
const size = Number(file["content-length"]);
```

| Field | What it is |
|-------|------------|
| `data` | The decoded body, validated against `schema` when one is set. `head` and `headResponse` have none (`undefined`) and take no `schema` |
| `status` | The final response's status, after any redirect |
| `headers` | The final response's headers, as Effect's `Headers`: every value is readable, and inspecting the object (logging it, `toJSON`) masks the names Effect redacts |
| `url` | The request URL, redacted as `FetcherError.url` is, fragment included |
| `finalUrl` | The URL the data came from, redacted the same way, without a fragment: the last hop's when a redirect was followed, otherwise the request URL (or the one your client rewrote it to) |
| `redirected` | Whether a redirect was followed on the way, by the fetcher, by `fetch` or by your client. A client's rewrite of the URL is not a redirect |
| `durationMs` | How long the whole call took, from the first attempt to the decoded body, backoff included, read from Effect's `Clock` |
| `attempts` | The attempts the call made, the successful one included |
| `traceId` | From the response's `traceparent` when it has one, otherwise the current span's, as on `FetcherError.traceId` |

A redirect's target was chosen by the server: `finalUrl` redacts userinfo, sensitive and `redactedQueryParams` values, but a token in its path or nested inside a parameter's value is not redacted, so treat it as sensitive in logs, as `FetcherError.location` is.

### Lazy and streamed bodies (`withResponse`, `getStream`)

`withResponse` and `getStream` send a request as the verbs do and hand the response over at the headers, before the body is read. Use them for a body too large to buffer, one whose reading depends on its headers (a `Content-Type` or an `ETag`), or one you pass on as it arrives.

```ts
import { getStream, withResponse } from "@resq-systems/http";
import { Effect, Stream } from "effect";

// The callback gets the response; the connection is released when it ends.
const report = withResponse("/api/report", { deadline: 60_000 }, (res) =>
	res.header("content-type")?.startsWith("text/csv")
		? res.stream.pipe(Stream.decodeText(), Stream.splitLines, Stream.runCollect)
		: Effect.map(res.valid(ReportSchema), (report) => report.rows),
);

// The body as a stream, owned by the caller's Scope.
const copied = Effect.scoped(
	Effect.flatMap(getStream("/files/big.bin"), (body) => Stream.runForEach(body, write)),
);
```

- **The headers phase is the verbs'.** The same options (except `schema` and `responseType`, which are refused as `invalid-option`), retries, redirects, host lists and `originLimit`. A non-2xx status fails the call as a status failure before the body is handed over, so a callback or stream only ever sees a `2xx`. Once it is handed over, the call is never retried, and a retry budget has already earned its tokens.
- **The readers** (`bytes()`, `text()`, `json()`, `valid(schema)`) read the body once and share it: each `bytes()` is a copy, `text()` decodes with the `Content-Type` charset, `json()` fails as `parse` and `valid()` as `validation`, as the verbs do. `stream` hands the chunks out as they arrive instead, and runs once. Mixing it with the readers, or running it twice, is rejected as `body-consumed`. Any read after the callback ended, or after `getStream`'s scope closed, is rejected as `response-closed`, and so is one still running then that finishes later (a read your callback left running, say): nothing is handed out once the response has closed. Only the run of `stream` that has the body can end it: a second run, rejected as `body-consumed`, leaves the first one and its watcher alone.
- **`maxResponseBytes` bounds the body once**, as it is read: a buffered read and a stream both fail as `too-large` past it, a stream after the chunks within it, and before a byte when `Content-Length` declares more. A transport that fails partway fails as `transport` with reason `body-read`, and so does every read after one that was interrupted partway.
- **Time.** `timeout` bounds each attempt's wait for the headers only. `deadline` and `signal` bound the whole call, with the call's `deadline` or `aborted` failure. They interrupt `withResponse`'s callback. For `getStream` they are watched until the stream has ended, even while nothing pulls it (it was not run yet, or your code is busy between pulls): when one fires, the connection is released and `onError` runs at once, and the stream's next pull fails with the same failure. Your own code between pulls is not interrupted. Without either, nothing bounds the time between a stream's chunks: use `Stream.timeout`, or close the scope.
- **`originLimit`.** `withResponse` holds its permit until the callback ends. A failure that ends the callback, or the stream, gives the connection and the permit back before `onError` runs, as a verb's attempt does, so a slow `onError` holds nothing up. `getStream` releases it when the headers arrive, so a long-lived stream does not hold up other calls to its origin.
- **Hooks and the span.** `onError` runs once, for the call's own failures: one before the headers, the deadline, the signal, and a reader's or the stream's failure that reaches the caller. A failure the callback handles or raises itself never reaches it. `onSettled` runs when the callback ends, or when `getStream`'s scope closes: `"failure"` with the call's own error when it surfaced one, otherwise the outcome of the callback or the scope's exit, without an `error`. A close waiting on a slow `onSettled` can still be interrupted, as a verb's can. The call's span stays open until then, and ends with nothing from the body, the callback's result or its failure. The callback runs in your context, not under the call's span.
- **Clients.** `makeFetcher` clients have both, with their defaults merged in as for the verbs.

### Clients with defaults (`makeFetcher`)

`makeFetcher(defaults)` returns the verbs above, `fetcher`, `request`, every `*Response` twin, `withResponse` and `getStream` included, with `defaults` merged into each call's options. The merge happens before pre-flight, so a client's host lists, origin headers and redirect checks apply to every call it makes, and its verbs take the same arguments and overloads as the package's.

```ts
import { makeFetcher } from "@resq-systems/http";

const api = makeFetcher({
	baseUrl: "https://api.example.com",
	allowedHosts: ["api.example.com"],
	originHeaders: { "https://api.example.com": { authorization: `Bearer ${token}` } },
	headers: { "x-client": "dashboard" },
	retries: 2,
});

const users = yield* api.get("/users", { schema: UserListSchema });
const created = yield* api.post("/users", { name: "Ada" }, { retries: 0 });
```

Each option merges in its own way, and a call cannot take away a default's protection:

| Option | How a call's value meets the default |
|--------|--------------------------------------|
| `allowedHosts`, `blockedHosts` | Both sides' lists apply: a host either side blocks is refused, and when both sides set `allowedHosts`, a host must be on both. An empty list, or a value that is not a list, does not lift the defaults' checks, on the first request or on any redirect hop |
| `redactedQueryParams` | Both sides' names are redacted |
| `headers` | Merged, with names compared ignoring case; the call wins a clash |
| `originHeaders` | Merged per origin, then per header as `headers` are; the call wins a clash |
| `onAttempt`, `onAttemptError`, `onRetry`, `onSettled` | Both run, the default's first, and one failing does not stop the other. A failure of either is recorded on the span as that hook's failure, without its message, except for `onSettled`, which runs after the span has ended and is never recorded. Passing the default's own function runs it once |
| `onError` | Composes: the default's runs first, then the call's, both under the hook rules |
| `future` | Deprecated: checked on either side as on a call, and changes nothing |
| `signal` | Either one aborts the call, with its own reason |
| `idempotencyKey` | A default can only be `true`, which makes a new key for every call. A call can still pass its own key |
| Everything else, `retryOn`, `retryBudget` and `originLimit` included | The call's value replaces the default's; leaving it unset or `undefined` keeps the default |

`schema`, `responseType` and `bodyType` type one call's result or body, and `url`, `method`, `params` and `body` are one call's request, so they are set on the call: `makeFetcher` refuses them as defaults, at compile time and at run time. It also refuses every other mistake in the defaults when the client is made: an unknown or misspelt option, a value of the wrong type, a header name that is not a token, a header value with a line break, an `Idempotency-Key` header (every call would share it), or a header name set twice in different cases. It throws a `TypeError` that names the option and never quotes a header value. The defaults are copied when the client is made, so changing the object afterwards changes nothing.

`headers` go to every host a call reaches, a redirect's target included: across origins only `Authorization`, `Proxy-Authorization` and `Cookie` are dropped (see [Redirects](#redirects)). Put credentials in `originHeaders`, keyed by the origin that should see them.

### Hot paths

For a call made thousands of times a second, most of the cost is setup that need not be repeated:

```ts
import { Agent } from "undici";
import { Layer, ManagedRuntime } from "effect";
import { FetchHttpClient } from "effect/http";
import { makeFetcher } from "@resq-systems/http";

// One runtime for the process, one connection pool for every call it runs.
const runtime = ManagedRuntime.make(
	Layer.mergeAll(
		FetchHttpClient.layer,
		Layer.succeed(
			FetchHttpClient.RequestInit,
			// The DOM `RequestInit` type has no `dispatcher`.
			Object.assign({ keepalive: true }, { dispatcher: new Agent({ connections: 64 }) }),
		),
	),
);

const telemetry = makeFetcher({
	baseUrl: "https://ingest.example.com",
	tracing: false, // no spans and no trace headers for these calls
	timeout: Number.POSITIVE_INFINITY, // no per-attempt timer; bound the call with `deadline` if it needs one
});

await runtime.runPromise(telemetry.post("/samples", batch));
```

- **One runtime.** `ManagedRuntime.make` builds the layer once; `Effect.runPromise(Effect.provide(call, FetchHttpClient.layer))` builds it on every call. Dispose of it on shutdown.
- **One pool.** `FetchHttpClient.RequestInit` reaches `fetch` on every attempt and every redirect hop. The request sets `method`, `body` and `signal` itself; wherever the fetcher follows redirects, `redirect` becomes `"manual"` and `headers` move onto the request, under its own, so that the redirect rules apply to them. Every other field, a `dispatcher` included, is passed as it is, so connections stay open across calls. `dispatcher` is Node's (undici's); a `fetch` that does not know it ignores it.
- **`tracing: false`** skips the package's span, Effect's `HttpClient` span and the trace headers (see [Observability & Redaction](#observability--redaction-resq-systemshttpobservability)).
- **Timers.** `retries` is `0` by default, so a failure is not sent again, and a call with no `deadline` arms no deadline timer. `timeout` (10 s by default) arms one per attempt; `timeout: Infinity` arms none.

### Schema Helpers

#### `createPaginatedSchema(itemSchema)`

Creates a schema for paginated API responses. Accepts any schema; a service-free codec (such as `Schema.Struct`) yields a result usable with `Schema.decodeUnknown*` and the fetcher `schema` option.

```ts
const PagedUsers = createPaginatedSchema(UserSchema);
// { data: User[], pagination: { page, pageSize, total, totalPages } }
```

#### `createApiResponseSchema(dataSchema)`

Creates a schema for standard API responses.

```ts
const ApiUser = createApiResponseSchema(UserSchema);
// { success: boolean, data: User, message?: string, errors?: string[] }
```

### Error Types

Every failure is a `FetcherError`, and the fetcher reports one subclass per kind of failure, each with its own `_tag` for `Effect.catchTag` and `Effect.catchTags`. A call's error type is `FetcherFailure`, the union of the nine:

```ts
import { get } from "@resq-systems/http";
import { Effect } from "effect";

const user = get<User>("/users/1").pipe(
  Effect.catchTag("FetcherStatusError", (error) =>
    error.status === 404 ? Effect.succeed(undefined) : Effect.fail(error),
  ),
  Effect.catchTags({
    FetcherTimeoutError: () => Effect.succeed(undefined),
    FetcherValidationError: (error) => Effect.die(new Error(`bad user: ${error.issues.length} issues`)),
  }),
);
```

| Class and `_tag` | `kind` | When | `reason` | Retried by default |
|---|---|---|---|---|
| `FetcherStatusError` | `status` | a non-2xx response | -- | only `408`, `429`, `500`, `502`, `503` and `504` (`DEFAULT_RETRY_STATUSES`) |
| `FetcherTimeoutError` | `timeout` | an attempt's `timeout` elapsed; `status` is set when a non-2xx response's body stalled | -- | with no status, or a status in `DEFAULT_RETRY_STATUSES` |
| `FetcherDeadlineError` | `deadline` | the call's `deadline` elapsed; `lastFailure` is the last attempt's failure | -- | no (it ends the call) |
| `FetcherTransportError` | `transport` | the request or its body did not complete | `network` (Effect's `TransportError`), `body-read` (a `2xx` body could not be read) | yes |
| `FetcherParseError` | `parse` | a `2xx` body arrived and is not valid JSON; the body is on `bodyExcerpt` | -- | no |
| `FetcherTooLargeError` | `too-large` | a `2xx` body went over `maxResponseBytes`; see `limit`, `received` and `source` | -- | never, and `retryOn` is not asked |
| `FetcherAbortedError` | `aborted` | the call's `signal` fired; the signal's `reason` is on `abortReason` | -- | never, and `retryOn` is not asked |
| `FetcherRejectedError` | `rejected` | refused before a send, while waiting to send, at a redirect hop, or by the client itself (`client-error`: anything else the `HttpClient` failed with, such as a combinator's error; `circuit-open` and `rate-limited`: what a client provided through `asHttpClient` or `provideHttpClient` refused, see [Composing with Effect](#composing-with-effect)) | `invalid-option`, `invalid-url`, `invalid-base-url`, `host-blocked`, `host-not-allowed`, `scheme-not-allowed`, `body-encoding`, `body-type-mismatch`, `concurrency-limited` (see [Per-origin limit](#per-origin-limit)), `redirect-refused`, `redirect-unfollowable`, `redirect-invalid-location`, `redirect-limit`, `body-not-allowed`, `client-error`, `circuit-open`, `rate-limited` | never, and `retryOn` is not asked |
| `FetcherValidationError` | `validation` | the schema rejected a `2xx` body (see [below](#fetchervalidationerror)) | -- | no |

More reasons may be added in minor releases. The last column is the built-in rule (see [Retry Behavior](#retry-behavior)), which `retryOn` replaces where the column does not say otherwise. For a `POST` or `PATCH`, a failure the column retries is retried only when every request the attempt sent carried an `Idempotency-Key` (see [Idempotency keys](#idempotency-keys)); otherwise `retryOn` is told `retryableByDefault: false`.

- **`instanceof FetcherError` and `isFetcherError(value)` match every class**, `FetcherValidationError` included; `kind` names the class too, so one `switch` on `kind` covers them all. `isFetcherError` never throws, even for a revoked `Proxy`. Message text is not a stable interface.
- **`FetcherFailure`** is the union of the nine classes and **`FetcherRequestFailure`** the eight other than `FetcherValidationError`. `FetcherErrorTag` lists every `_tag`.
- **The tags are prefixed with `Fetcher`** so that `Effect.catchTag("FetcherTimeoutError")` never catches Effect's own `TimeoutError` (what `Effect.timeout` fails with) in the same pipeline.
- **A `FetcherError` built with the base class keeps `_tag: "FetcherError"`.** The fetcher never reports one: a `FetcherError` a custom `HttpClient` raises itself (one that calls the fetcher, say) reaches you as a body-free copy of the class for its `kind` (a `FetcherValidationError` stays one), and the built-in rule classifies it by that `kind`: a nested `deadline` or `rejected` failure is not retried. An error you construct without a `kind` gets the default below, so it is retried or not by its status. A subclass you construct directly always has its own `kind`.

#### Properties

Every class has these properties; each is set only on the kinds its description names.

| Property | Type | Description |
|----------|------|-------------|
| `_tag` | `FetcherErrorTag` | The class's name, for `Effect.catchTag` / `Effect.catchTags` |
| `message` | `string` | Error description, without the response body: `HTTP 503` for a status failure, `Response is not valid JSON (status 200, content-type text/html)` for a parse failure. The body stays on `bodyExcerpt` and `responseData` (see [Logging errors](#logging-errors)) |
| `url` | `string` | The **redacted** request URL: userinfo, sensitive query values and sensitive fragment values are replaced with `REDACTED`. The real URL is only ever sent on the wire |
| `status` | `number?` | HTTP status code (on a deadline error: the last failed attempt's status) |
| `responseData` | `unknown?` | On a status failure, the body parsed as JSON, when it is JSON and was read whole (`bodyExcerpt` holds it as text either way). On a validation failure, the value the schema rejected. A parse failure has none (its body is on `bodyExcerpt`). **May contain sensitive upstream data and is not redacted** |
| `cause` | `unknown?` | On a deadline error, the last attempt's failure (as `lastFailure`); on a request-body serialisation failure, the serialisation error |
| `lastFailure` | `FetcherFailure?` | On a deadline error, the last attempt's failure, as its own class; absent when the deadline ended the first attempt |
| `attempt` | `number?` | Attempt number, from `1`. Pre-flight and body-encoding failures report `1` |
| `traceId` | `string?` | Active Effect span trace ID, or upstream `traceparent` trace ID |
| `retryAfterMs` | `number?` | Parsed `Retry-After` delay in ms on a response whose status is in `DEFAULT_RETRY_STATUSES` |
| `kind` | `FetcherErrorKind` | What failed (table above). An error you construct yourself defaults to `status` when given a status and to `transport` otherwise |
| `reason` | `FetcherErrorReason?` | Why a `rejected` or `transport` failure happened (table above) |
| `timeoutMs` | `number?` | On a `timeout` failure, the `timeout` that elapsed |
| `deadlineMs` | `number?` | On a `deadline` failure, the `deadline` that elapsed |
| `abortReason` | `unknown` | On an `aborted` failure, the signal's `reason`, as given |
| `contentType` | `string?` | On a `parse` failure, the response's `Content-Type` (cleaned and capped), when it had one |
| `bodyExcerpt` | `string?` | On a `status` or `parse` failure, the body as text, cleaned of control characters and capped at `maxErrorBodyChars`, for JSON and non-JSON bodies alike, `429` included. A body cut at `maxErrorBodyBytes` ends in `...`. Absent when the body could not be read, and on other kinds except `deadline`, which carries the last failure's. **Upstream content, not redacted** |
| `limit` | `number?` | On a `too-large` failure, the `maxResponseBytes` the body went over |
| `received` | `number?` | On a `too-large` failure, the declared `Content-Length` (`source: "content-length"`), or the bytes read when reading stopped (`source: "stream"`) |
| `source` | `FetcherErrorSizeSource?` | On a `too-large` failure, where `received` came from: `"content-length"` or `"stream"` |
| `location` | `string?` | On a `redirect-limit` failure the fetcher reached following redirects itself: where the redirect not followed pointed, absolute and redacted like `url` |
| `headers` | `FetcherErrorHeaders?` | On a `status` failure (and a `deadline` error after one): the response's headers named in `STATUS_ERROR_HEADERS`, frozen, with the URLs in `location` and `link` redacted like `url` (see [Headers on a status failure](#headers-on-a-status-failure)) |

| Method | Returns | Description |
|--------|---------|-------------|
| `toSafeJSON()` | `FetcherErrorSafeJSON` | The failure without body text, for logging (see [Logging errors](#logging-errors)) |
| `toString()` | `string` | One line with the class name, message, URL, status, attempt and trace ID. The message never quotes the body |

#### `FetcherValidationError`

A `FetcherError` subclass, reported when response data fails schema validation. It has the properties above (`kind` is always `validation`, `status` is absent) and these:

| Property | Type | Description |
|----------|------|-------------|
| `issues` | `readonly ValidationIssue[]` | What the schema rejected, safe to log (see [Validation issues](#validation-issues)) |
| `issuesTruncated` | `boolean` | Whether `issues` stopped at a limit and left part of the schema's report out |
| `problems` | `string` | **Deprecated**: Effect's own text for the failure. It can quote keys from the body and custom filter messages, so log `issues` instead. Capped at 8,192 characters with `validation: { errors: "all" }` |
| `responseData` | `unknown` | The decoded value the schema rejected |

`toSafeJSON()` returns a `FetcherValidationErrorSafeJSON`: the failure with `issues` and `issuesTruncated`, and without `problems` or `responseData`.

#### Validation issues

`issues` lists what the schema rejected in a form that is safe to log. It never holds an input value or a message a custom filter built, and any key the schema does not declare (a record key, an excess key, a key a custom check built from a value) shows as `"[key]"`. So does every number in a custom check's own path: a check can build one from the value (an id, a count), and nothing tells it apart from a position. Each issue is a `ValidationIssue`:

| Field | Description |
|-------|-------------|
| `path` | The declared property names, and the indexes the decoder reported into array and tuple schemas, that lead to the problem; `[]` for the body itself. At most 64 segments |
| `code` | `invalid_type`, `invalid_value`, `check_failed`, `missing_key`, `unexpected_key`, `forbidden`, `one_of` or `truncated` (`ValidationIssueCode`) |
| `expected` | What the schema expected, taken from the schema: its `identifier` annotation, a type such as `number`, a union's members, or a check's own description (`a value with a length of at least 3`). At most 200 characters; left out when the schema gives none |
| `summary` | A fixed sentence for the code |

```ts
import { get } from "@resq-systems/http";
import { Effect, Schema } from "effect";

const Order = Schema.Struct({ id: Schema.Number, lines: Schema.Array(Schema.Struct({ qty: Schema.Number })) });

const program = get("/api/orders/7", { schema: Order, validation: { errors: "all" } }).pipe(
  Effect.tapErrorTag("FetcherValidationError", (error) =>
    // [{ path: ["lines", 2, "qty"], code: "invalid_type", expected: "number", summary: "The value has the wrong type" }]
    Effect.logWarning("order rejected", error.issues),
  ),
);
```

By default (`validation: { errors: "first" }`) decoding stops at the first problem, so a large failing body costs little. `issues` then holds what Effect reports for that problem: usually one issue, or one per member when no member of a union accepts the value. `"all"` collects every issue. Effect builds all of them before the package keeps 64, so the cost grows with the body (50,000 issues for a 50,000-element array), and `problems` is capped at 8,192 characters. With an upstream you do not trust, set `maxResponseBytes` too, so the body (and the work `"all"` does on it) has a bound.

Building `issues` is bounded however large or deep the failure: at most 64 issues, no node deeper than 32 in Effect's issue tree (about two per level of nesting), and at most 8,192 nodes visited. `issuesTruncated` is `true` when one of these limits stopped it. If none of the other issues was reached by then, `issues` holds a single `truncated` issue at the path where the walk was first cut.

`issues` is empty when the schema throws instead of reporting a problem (a filter or transformation that throws). `problems` then holds what it threw, so check `issues.length` before reading `issues[0]`.

#### Headers on a status failure

A `status` failure keeps a short list of the response's headers, so a conditional request answered `304 Not Modified` can read its validators:

```ts
// `cached` holds the users and the `etag` read last time.
const fresh = getResponse<User[]>("/users", { headers: { "if-none-match": cached.etag } }).pipe(
  Effect.map((response) => ({ users: response.data, etag: response.headers.etag ?? cached.etag })),
  Effect.catchTag("FetcherStatusError", (error) =>
    error.status === 304
      ? Effect.succeed({ users: cached.users, etag: error.headers?.etag ?? cached.etag })
      : Effect.fail(error),
  ),
);
```

- **The names** are `STATUS_ERROR_HEADERS`: `cache-control`, `content-type`, `etag`, `last-modified`, `link`, `location` and `retry-after`, matched ignoring case and keyed in lowercase. Any other header (`set-cookie`, `www-authenticate` and the rest) is dropped.
- **`headers` is always set on a `status` failure the fetcher builds**: a frozen object, empty when the response carried none of the names. Other kinds have none, except a `deadline` error, which carries its last failure's.
- **`location` and `link` are redacted** like `url` (userinfo, sensitive and `redactedQueryParams` values). `location` is kept as the server sent it, relative or absolute. In `link`, every `<...>` target, every quoted value (an `anchor` holds a URL) and the text between them is redacted word by word, so a URL is redacted wherever a malformed header puts it. A token in a URL's path, or nested inside a parameter's value, is not redacted.
- **`retry-after` is the value as sent**, beside the parsed `retryAfterMs`. The other names are kept as received.
- **`toSafeJSON()` leaves `headers` out**, and so does `JSON.stringify(error)`. `util.inspect` shows it, as it shows `url`.
- **A `FetcherError` you construct** keeps a frozen copy of `metadata.headers`: only the names above whose value is a string (a getter that throws is skipped). It does not redact them, so redact a URL before you pass it.

#### Logging errors

An error's `responseData` and `bodyExcerpt`, and a validation error's `problems`, can carry upstream body text: personal data, tokens or stack traces. Its `message`, `toString()` and `JSON.stringify(error)` never do:

- **Messages name what happened.** A non-2xx response's message is `HTTP 503` (a `429` included), and a `2xx` body that is not JSON gives `Response is not valid JSON (status 200, content-type text/html)`. Every error's `message` is then the one its `toSafeJSON()` reports, so `String(error)`, the stack and `Cause.pretty` hold no body text either, a deadline error's cause included.
- **Errors serialise as `toSafeJSON()`.** `JSON.stringify(error)` gives what `toSafeJSON()` returns, without `responseData`, `bodyExcerpt` or a validation error's `problems`. That holds for the call's own failure and for every error handed to a hook. The `toJSON` that does it is an own property that is not enumerable, so `Object.keys` and spreads do not see it, and it is not part of the class's type.
- **The body stays where you read it on purpose:** `responseData` (the parsed body, or the value a schema rejected), `bodyExcerpt`, and a validation error's `problems` (Effect's text, which can quote values). Anything that lists an error's fields instead of calling `toJSON`, such as Node's `util.inspect` (which `console` printing uses), still shows them, so log `JSON.stringify(error)` or `toSafeJSON()`.
- **A `FetcherError` a custom client raises** (from a nested call, or one it builds itself) is handed on as a body-free copy built the same way, as the class for its `kind`, a `FetcherError` in its `cause` or `lastFailure` included, rather than as the client's own object. A failure the chain reaches twice is copied once, and a chain that loops back is cut there. The client's object is left as it was, even when frozen. Any other `cause` it carries is kept as it is.
  - **Its URLs are redacted as this call redacts its own.** The copy's `url`, `location` and the URLs its message quotes go through this call's `redactedQueryParams` (and the defaults), whatever the call that built it redacted, nested copies included. A nested fetcher call made inside the client's send step already inherits those names; an error built by hand, or by a call that resets them, is redacted on the way out.
  - **The retry rule and the retry budget read its `kind`**, as for this call's own failures: a nested `status` `503` is retried, a nested `deadline` or `rejected` failure is final. A `FetcherValidationError` the client raises is one too: not retried by default, offered to `retryOn`, and counted as an answer by a shared `retryBudget`, as this call's own schema failure is. In 3.x, where it was not a `FetcherError`, it became a `rejected` failure.
- Errors you build yourself are never changed.

Log `toSafeJSON()` (or `JSON.stringify(error)`, which gives the same object). It returns a new plain object with no body text:

```ts
program.pipe(
  Effect.tapError((error) => Effect.logError("request failed", error.toSafeJSON())),
);
```

- A `FetcherError` gives `_tag` (its class's name), `kind`, `message`, the redacted `url`, and whichever of `status`, `attempt`, `traceId`, `retryAfterMs`, `reason`, `timeoutMs`, `deadlineMs`, `contentType`, `limit`, `received`, `source` and `location` it has. The `message` of a `status` failure becomes `HTTP <status>`, and that of a `parse` failure becomes `Response is not valid JSON (status <status>, content-type <type>)`. Every other kind keeps its message, which the fetcher builds without body text. `responseData`, `bodyExcerpt`, `cause`, `lastFailure`, `abortReason` and `headers` are left out.
- A `FetcherValidationError` gives `_tag`, `kind`, the fixed message `Response validation failed`, the redacted `url`, `attempt`, `traceId`, `issues` and `issuesTruncated`.
- Fields an error does not have are left out rather than set to `undefined`.
- A `FetcherError` that a custom client constructs keeps its own message for kinds other than `status` and `parse`.

### Typed endpoints (`@resq-systems/http/endpoint`)

`endpoint()` declares a route once: its method, a path template, the schemas of its path parameters, query and body, and every status the caller handles, each with its own body schema. `call()` runs it. The input is typed from the declaration, and the result is a union with one member per declared status, so `response.status` narrows `response.data`.

```ts
import { call, empty, endpoint, json } from "@resq-systems/http/endpoint";
import { Effect, Schema } from "effect";

const getIncident = endpoint({
	method: "GET",
	path: "/incidents/:id",
	params: { id: Schema.String },
	query: { includeAssets: Schema.optionalKey(Schema.Boolean) },
	responses: {
		200: json(Incident),
		304: empty(),
		404: json(Schema.Struct({ error: Schema.String })),
	},
});

const incident = call(
	getIncident,
	{ params: { id: "INC-7" } },
	{ baseUrl: "https://api.example.com", headers: { "if-none-match": etag } },
).pipe(
	Effect.map((response) => {
		switch (response.status) {
			case 200: return response.data; // Incident
			case 304: return cached; // data is null
			case 404: return undefined; // data is { error: string }
		}
	}),
);
```

- **A declared status is the result.** It resolves the call, a `404` or a `503` as much as a `200`: `onError` does not run, and `onSettled` reports `"success"` with that status. Its body is read in full, within `maxResponseBytes` (a declared non-2xx status is not cut to `maxErrorBodyBytes`), and decoded by its own schema: a body that is not JSON fails as `parse`, one the schema rejects as `validation` (its `status` the status whose schema rejected it, which a verb's `validation` failure does not carry), and a non-empty body on a status declared `empty()` as `parse`. Statuses may be keyed `200` or `"200"`.
- **Everything else stays in the error channel**, as for the verbs: an undeclared status fails as a `status` failure (an undeclared `2xx` with the message "Response status N is not declared by the endpoint"), and transport, timeout, redirect and size failures keep their kinds.
- **Declaring a status does not change retries.** A declared retryable status (a `503`, say, with `retries` set) is retried as the verbs retry it, and the response the last attempt gets is the result. `retryOn`, `retryBudget`, `Retry-After` and `deadline` decide as they do for the verbs: a retry whose wait cannot end before the `deadline` fails the call with the `deadline` failure (the status failure its `lastFailure`) at once, as for the verbs, rather than resolving with that response. The body of a response that is retried is read no further than `maxErrorBodyBytes`, and once no retry can follow, a declared status whose `Content-Length` is past `maxResponseBytes` fails as `too-large` before a byte is read. A declared status the built-in rule retries (a `503`, say) earns a retry budget nothing, its body rejected by the schema or not.
- **Input.** Each path parameter is encoded by its schema, then percent-encoded. One that does not encode to a non-empty string, encodes to `.` or `..`, or holds `/`, `\` or a control character is refused before anything is sent, as `rejected` with reason `invalid-url`, the template as its `url` and never the value in the message. The query is encoded by its fields' schemas, each field to a string, number or boolean or an array of them (repeated in the URL); a field left out is not sent. The body is encoded by its schema and sent as JSON; one the schema rejects is refused as `body-encoding`. A query or body the endpoint does not declare is refused too (`invalid-option`, `body-encoding`), and so is input whose getters throw.
- **Options.** `call()` takes the verbs' options, except those the endpoint sets: `method`, `params`, `body`, `bodyType`, `schema` and `responseType` are refused, at compile time and as `invalid-option` at run time. Pass `baseUrl` for an endpoint whose path is relative. `call()` runs only an endpoint `endpoint()` made, so every contract it runs was checked.
- **Redaction.** Mark a parameter `{ schema, redact: true }` and its value is sent as it is but shown as `REDACTED` wherever the call reports a URL: the response's `url` and `finalUrl`, every error's `url`, `location` and message (a body reader's message and a `parse` failure's content type included), a status failure's `Location` and `Link` headers (on a failure a custom client raised too, and the failures nested in it), pre-flight refusals and the span's `url.full`. The value is masked wherever it appears as a whole token, whatever the server did to it: raw or percent-encoded (in part or in full, either case of hex, once or twice), `+` for a space, letters in any case, and in a relative `Location`, a query value such as a login redirect's `?next=` or before an extension. A token is bounded by anything but a letter, digit, `-`, `_` or `~`, so with a value of `1` the `1` in `/v1/` stays, but other text equal to the value is masked too: keep `redact` for values that are not short, common words. Effect's own client span, which would record the URL as sent, is skipped for such an endpoint.
- **Spans.** The package span records the template as `http.route`.
- **Definitions.** `endpoint()` throws a `TypeError` for a contract that cannot be right, and the types catch most of them first: a path that does not start with a single `/` or holds whitespace, a control character, `\`, `?` or `#`; an empty, `.` or `..` segment (a dot percent-encoded as `%2e` too); a parameter not named like an identifier, declared twice, missing from `params` or declared there without being in the path; a body on a `GET` or `HEAD`; no statuses; a status outside 100–599; a redirect status that is followed (`301`, `302`, `303`, `307`, `308`); and anything but `empty()` on a `HEAD` response. The endpoint it returns is frozen, and so is each parameter wrapper and status it keeps: they are copies, read once, so a later change to the definition's objects changes nothing.

### Observability & Redaction (`@resq-systems/http/observability`)

- Every `fetcher` call emits a client span following the [OpenTelemetry HTTP client conventions](https://opentelemetry.io/docs/specs/semconv/http/http-spans/#http-client). The span name is the HTTP method (e.g. `GET`). Attributes: `http.request.method`, `url.full` (redacted), `url.scheme`, `server.address`, `server.port` (absolute URLs), `http.response.status_code`, `http.request.resend_count` (only once a retry happened) and, on failure, `error.type` (the status code as a string, otherwise the error tag, e.g. `FetcherError`). Package-specific markers live under `resq.http.*`: `resq.http.timeout`, `resq.http.aborted`, `resq.http.too_large`, `resq.http.deadline_exceeded`, `resq.http.deadline_ms`, `resq.http.validation_failed`, `resq.http.retry_after_ms`, and `resq.http.hook_failed` (the name of a [hook](#retry-hooks) that failed, `onError` and `retryOn` included, with one `resq.http.hook_failed` span event per failure).
- The span's exit never carries anything from the response. A successful call ends it with no value (the decoded body is handed to the caller only after the span has ended). A failed call ends it with a body-free failure (`HTTP <status>` or a fixed phrase), including when `onError` or `retryOn` throws, while the caller still receives the real error or exception. An interrupted call is recorded as an interruption.
- By default Effect's own `HttpClient` also opens a child span for each request it sends (each redirect hop the fetcher follows included); the fetcher gives it the same URL and header redaction rules for its attributes. Effect ends that span with the raw `HttpClientResponse` (or a `StatusCodeError` holding it), whose request carries the unredacted wire URL and headers, so a tracer that records span exits sees them. Effect also writes the `traceparent` and `b3` headers from that span.
- `tracing: { clientSpan: false }` turns that span off: the call is traced only by the package's span, whose exit holds nothing from the response. The fetcher then writes `traceparent` and `b3` from its own span onto every request it sends, each retry and each redirect hop it follows included, so the trace still reaches the server. It writes them when Effect would have written its own: not when the tracer is disabled, `Tracer.DisablePropagation` is set, `HttpClient.TracerPropagationEnabled` is `false`, or your `HttpClient.TracerDisabledWhen` skips the request (your predicate is still honoured per request and is back in place after the call). Like Effect, it replaces a `traceparent` or `b3` the request already carries. In a browser page or worker, where the browser follows the redirects, it forwards the headers to each hop.
  - The setting covers everything the client runs while it sends. An `HttpClient` request a custom client makes from inside its send step (fetching a token, say) also gets no Effect span and no trace headers, so a client that sends through another client cannot bring the span back. A fetcher call made there is its own call: it follows its own `tracing` option, and your `TracerDisabledWhen` still applies to it.
  - One case is the client's to decide: a client that provides `HttpClient.TracerDisabledWhen` itself, inside its own send step, replaces the fetcher's setting. Effect makes its span (and writes its headers over the fetcher's) for the requests that predicate does not skip. A request it skips still carries the fetcher's headers when the client provides the predicate after the request is prepared (as `HttpClient.transform` does), but not when it provides it around the whole send (as `HttpClient.transformResponse` does). Calls made inside that step follow the client's predicate as written: one built on the predicate it found there (the fetcher's, which skips every request) skips their spans and trace headers too.
- `tracing: false` turns tracing off for the call, for a hot path where spans cost more than they tell you. The fetcher turns Effect's tracer off (`References.TracerEnabled`) for the call's own work, so no span is made for it at all:
  - No package span, no Effect `HttpClient` span and no `traceparent` or `b3` written, on any attempt or redirect hop. A `traceparent` or `b3` you set in `headers` is sent as it is.
  - The package records nothing on any span: no attributes, no `resq.http.hook_failed` events, and nothing on the span you made the call in.
  - It covers everything the client runs while it sends, as `clientSpan: false` does: an `HttpClient` request a custom client makes from its send step gets no span or trace headers either.
  - Your own code keeps your setting. Hooks (`onAttempt`, `onAttemptError`, `onRetry`, `onError`, `onSettled`) run with the tracer as you had it, so a span a hook makes is recorded, under the span the call was made in. A fetcher call made from a client's send step follows its own `tracing`: with the default it is traced as usual.
  - Errors still carry `traceId`: the response's `traceparent` trace ID when it has one, otherwise the trace ID of the span the call was made in (never Effect's no-op `"noop"`, whatever turned the tracer off).
  - `tracing: true` is the default spelled out. As a `makeFetcher` default, a call's own `tracing` replaces it.
- **Default URL redaction** (error `url`/`message`, `url.full`, `httpRedactionLayer`) is case-insensitive and pattern-based, not a fixed name list. It covers any parameter whose name contains `token`, `secret`, `passw`, `pwd`, `apikey`/`api_key`/`api-key`, `auth` (`auth`, `authorization`, `oauth_*`), `credential`, `session`, `jwt`, `bearer`, `signature` or `private`, any name ending in `key` (`apiKey`, `licenseKey`, `signing_key`), plus the exact names `sig`, `code`, `sid`, `otp`, `state` and `challenge`. Only names are matched: a secret nested inside another value (a callback URL in `?next=`), a path parameter (`;jsessionid=`) or a pair with no name is not redacted, so add a pattern of your own for those. It is deliberately broad (an unrelated `?author=` is redacted too) because it only affects what is logged, traced or reported, never the request. Harmless parameters such as `page`, `sort` and `q` stay visible. Add your own with `redactedQueryParams` (strings match exactly, case-insensitively; `RegExp`s are tested against the name).
- **Fragments**: `key=value` pairs in the URL fragment are redacted with the same rules (so an OAuth implicit-flow `#access_token=...` never leaks), including hash-routed `#/path?token=...`; a plain anchor such as `#section` is left as is. The fragment is never sent on the wire, so the fetcher leaves it out of the request it hands to the `HttpClient`, which also keeps it out of that client's own span. `redactAllUrlParams` redacts every fragment value as well.
- **`responseData` and `bodyExcerpt` can contain the upstream response body.** `responseData` holds the parsed or raw body, and `bodyExcerpt` its first characters. Error messages and serialised errors never do (`HTTP 500`). These fields are not redacted; treat them as sensitive and avoid forwarding them to untrusted sinks. Log `error.toSafeJSON()` instead (see [Logging errors](#logging-errors)), and set `maxErrorBodyBytes` to bound how much of an error body is read at all. Error `url`s and transport-error messages are redacted.
- `httpRedactionLayer` / `createHttpRedactionLayer(options?)`: Effect `Layer` extending `Headers.CurrentRedactedNames` and `UrlParams.CurrentRedactedNames` with common secret patterns. The fetcher reads `UrlParams.CurrentRedactedNames` once per call and adds the defaults and `redactedQueryParams`; that one list redacts the URL everywhere the call reports it: pre-flight rejections, attempt errors, transport messages and both spans.
- `redactUrl(url, extraPatterns?)` / `redactAllUrlParams(url)` / `redactingEveryUrlParam(effect)`: Helpers to scrub credentials and query parameters from logs, spans, and errors without altering wire requests.

### Test doubles (`@resq-systems/http/testing`)

Helpers for testing code that calls the fetcher, or any Effect `HttpClient`, without the network.

```ts
import { Effect } from "effect";
import { get } from "@resq-systems/http";
import { json, mockHttpClient, text } from "@resq-systems/http/testing";

const mock = mockHttpClient([text("busy", { status: 503 }), json({ id: 1 })]);

const user = await Effect.runPromise(
  get("https://api.test/users/1", { retries: 1 }).pipe(Effect.provide(mock.layer)),
);
// user is { id: 1 }, and mock.requests holds both attempts.
```

- **Replies**: `json(value, init?)`, `text(string, init?)`, `bytes(Uint8Array | ArrayBuffer, init?)`, `empty(init?)` (a `204` by default), `redirect(location, init?)` (a `302` by default), `networkError({ message?, delayMs? })` and `hang()`, which never answers. `init` takes a `status` (an integer from 200 to 599), `headers` (a record, a list of pairs or a `Headers`; a repeated name such as `set-cookie` keeps every value), a `delayMs` before the headers, and an `ending`: `"complete"`, `"hang"` (the body never ends) or `"reset"` (the connection drops after the body's bytes, which the fetcher reports as `kind: "transport"`, `reason: "body-read"`). With `"hang"` or `"reset"`, a declared `content-length` must be larger than the body, or the reader would finish before the ending. A `redirect` location is sent as given, but it must be a valid header value. Each helper checks what it is given when it is called and throws a `TypeError` or `RangeError` naming itself. A reply is frozen, and its bytes are copied in and out.
- **Answers**: a test double takes one reply, for every request; a list of replies, used in order (a request past the end is a mistake in the test); or a handler, `(request) => reply`, that may also return a web `Response`, a promise or an `Effect`, and is given the recorded request. A request is recorded, and takes its `index` and its reply from a list, once its body has been read in full, so a request with a slow body can come after one sent later.
- **`mockHttpClient(answer, options?)`** returns `{ client, layer, requests, inFlight, peakInFlight, reset() }`. Each request is recorded with its `method`, `url` (without the fragment), `path`, `headers` (in a record with no prototype), `body`, `text`, `formData` (a copy, taken when the request is recorded) and `json()`. Response bodies are kept in memory, so with a plain reply or an `Effect` handler the whole call runs on `TestClock`: delays, retry backoff, timeouts and the body read. Anything read through a promise resumes outside it: a request body that is a `Blob` or a web stream, and a handler that returns a promise or a `Response`. A handler that throws, an answer that is not a reply and a request past the end of a list end the call as a defect, so the test fails with the real cause. `maxRequestBodyBytes` (16 MiB by default) caps how much of a request body it reads; a form counts its names, values and file sizes. Interrupting a call cancels the reading of a web stream body.
- **`startLoopbackServer(answer, options?)`** and **`loopbackServer(answer, options?)`** (the same as a scoped `Effect`, closed with its scope) run a real HTTP server on `127.0.0.1`, on a port the system picks, for tests that need a real socket: a real transport, redirects over the wire, a connection dropped mid-body. A server records the same `requests`. It answers a handler failure with a `500` and keeps the error in `errors`, and answers a body over `maxRequestBodyBytes` with a `413`. A target such as `//other.test/x` is recorded as a path on this server. `reset()` forgets the requests and errors; an error from a request recorded before it is not kept. `close()` interrupts handlers still running, cancels reply delays and drops open connections, so nothing it started outlives it. It can be called more than once. It runs in real time, so `TestClock` does not apply. It imports `node:http` only when a server starts, so the rest of the subpath loads in runtimes without it.

### Security Utilities

#### `shouldRedirectToHttps(protocol, url, headers, nodeEnv?): string | null`

Checks if a request should be redirected to HTTPS. Handles proxy headers (`x-forwarded-proto`, `x-forwarded-ssl`); protocol and header values are matched case-insensitively and `"https:"` is accepted. Returns the HTTPS URL or `null`.

- Skipped in `development` and `test` environments.

```ts
const redirect = shouldRedirectToHttps("http", req.url, req.headers);
if (redirect) return Response.redirect(redirect, 301);
```

#### `getRequestId(existingId?): RequestId`

Resolves the per-request correlation ID: sanitizes a caller-supplied value (via `sanitizeRequestId`) or mints a fresh UUID v4. Returns a branded `RequestId` — a plain `string` is not assignable, so an unsanitized header value cannot be logged as a request ID by accident.

```ts
const reqId = getRequestId(headers["x-request-id"]);
res.headers.set("x-request-id", reqId);
```

#### `sanitizeRequestId(raw): RequestId`

The only safe minting path for an untrusted correlation ID. Strips every character outside `[A-Za-z0-9_-]` (defeating CRLF/log injection and header smuggling) and truncates to 200 chars. When no usable characters remain, mints a fresh UUID v4 instead.

#### `isRequestId(value): value is RequestId`

Type guard that narrows a `string` to `RequestId` when it already consists solely of the safe charset and is within the length bound.

The `RequestId` type is exported for annotating values threaded through logs, response headers, and downstream hops.

## Prerequisites

- **Runtime**: Bun 1.1+ or Node.js 20+
- **Peer Dependencies**: `effect` (`^4.2.1`); `@effect/platform-bun` (`^4.2.1`, optional)

## Configuration

- **Effect Configuration**: Client instances are constructed through standard Effect Layers.

## Testing

```sh
bun --filter @resq-systems/http test
```

To test your own code against the fetcher, see [Test doubles](#test-doubles-resq-systemshttptesting).

## Troubleshooting

- **Effect Version Mismatch**: Ensure your root project resolves to `effect@^4.2.1` (e.g. `4.2.1`) using overrides to prevent duplicate effect typings.


## License

Apache-2.0
