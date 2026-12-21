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
| `body` | `RequestBody` | -- | Request body (POST/PUT/PATCH only) |

Returns `Effect.Effect<T, FetcherError | FetcherValidationError, HttpClient.HttpClient>`.

URL resolution: absolute URLs are used as-is; relative paths are prefixed with `VITE_SITE_URL`, `SITE_URL`, or `http://localhost:5173`.

### FetcherOptions

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `retries` | `number` | `0` | Retry count on failure |
| `retryDelay` | `number` | `1000` | Base delay between retries (exponential backoff) |
| `timeout` | `number` | `10000` | Per-attempt timeout in ms, covering response headers and body |
| `deadline` | `number` | -- | Optional end-to-end deadline in ms spanning all retries and backoff waits |
| `respectRetryAfter` | `boolean` | `true` | Honours `Retry-After` headers (seconds or HTTP-date) on `429`/`503` responses |
| `maxRetryAfter` | `number` | `60000` | Longest `Retry-After` (ms) that is waited out; a longer one fails fast instead of sleeping |
| `redactedQueryParams` | `readonly (string \| RegExp)[]` | -- | Extra query/fragment parameter names (strings: exact, case-insensitive) or patterns redacted in errors and span attributes, on top of the defaults |
| `headers` | `Record<string, string>` | `{}` | Additional request headers |
| `schema` | `Schema.Schema<T>` | -- | Effect Schema for response validation |
| `onError` | `(error: unknown) => void` | -- | Error callback, also fired for pre-flight failures (invalid URL, host filter rejection, body encoding) |
| `signal` | `AbortSignal` | -- | Abort signal |
| `bodyType` | `"json" \| "text" \| "form"` | `"json"` | Request body encoding. `"form"` requires a `FormData` body (fails fast otherwise) |
| `allowedHosts` | `readonly HostPattern[]` | -- | SSRF allow-list. When set, absolute-URL requests to any other host fail with `FetcherError` |
| `blockedHosts` | `readonly HostPattern[]` | -- | SSRF block-list. Absolute-URL requests to a matching host fail with `FetcherError` |

The exported `HostPattern` type (`` Lowercase<string> | `*.${string}` ``) documents the two supported shapes: an exact hostname (`"api.example.com"`) or a wildcard-subdomain pattern (`` `*.example.com` ``, which matches the apex and any subdomain). Matching is case-insensitive at runtime, ignores IPv6 brackets and treats a trailing-dot FQDN spelling (`localhost.`) the same as `localhost`. These filters apply only to **absolute** URLs — relative paths join to the trusted base URL, so `fetcher("/api/...")` is never blocked. This is basic hostname filtering, not full SSRF defence against DNS rebinding or alternate IP encodings.

### Retry Behavior

- Uses exponential backoff starting from `retryDelay`.
- Honours server `Retry-After` headers (delta-seconds or HTTP-date) on `429` and `503` responses by default: the wait before a retry is `max(backoff, Retry-After)`.
- **Long `Retry-After` fails fast.** When the server asks for longer than `maxRetryAfter` (default 60 s), the fetcher does not sleep and does not truncate the wait: it stops retrying immediately and fails with the real HTTP error (`status`, `responseData` and `retryAfterMs` intact). Opt out of `Retry-After` entirely with `respectRetryAfter: false` (pure exponential backoff).
- **Always retries**: 429 (rate limit), 5xx, network errors, timeouts.
- **Never retries**: validation errors, 4xx (except 429).
- Set `deadline` to bound total wall-clock time across all attempts and retry waits. When the next wait (backoff or `Retry-After`) would end at or after the deadline, the fetcher fails right away rather than sleeping until it. The resulting `FetcherError` has the message `Request exceeded deadline`, carries the **last real failure's** `status`, `responseData` and `retryAfterMs`, and exposes that failure as `error.cause`. A first attempt that hangs is cut off at the deadline (`status` is then absent).

### Convenience Methods

All return `Effect.Effect<T, FetcherError | FetcherValidationError, HttpClient.HttpClient>`.

| Function | Signature |
|----------|-----------|
| `get` | `(url, options?, params?) => Effect` |
| `post` | `(url, body?, options?, params?) => Effect` |
| `put` | `(url, body?, options?, params?) => Effect` |
| `patch` | `(url, body?, options?, params?) => Effect` |
| `del` | `(url, options?, params?) => Effect` |
| `options` | `(url, options?, params?) => Effect` |
| `head` | `(url, options?, params?) => Effect` |

All methods support schema overloads for compile-time type safety:

```ts
import { Schema } from "effect";

const UserSchema = Schema.Struct({ id: Schema.Number, name: Schema.String });

const user = get("/api/users/1", { schema: UserSchema });
// Type: Effect<{ id: number; name: string }, ...>
```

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

Both error classes carry a literal `_tag` discriminant (`"FetcherError"` / `"FetcherValidationError"`) so callers can handle them with `Effect.catchTag` and `Effect.catchTags`.

#### `FetcherError`

Thrown on network errors, timeouts, deadlines, and non-2xx responses.

| Property | Type | Description |
|----------|------|-------------|
| `_tag` | `"FetcherError"` | Discriminant for `Effect.catchTag` / `Effect.catchTags` |
| `message` | `string` | Error description |
| `url` | `string` | The **redacted** request URL: userinfo, sensitive query values and sensitive fragment values are replaced with `REDACTED`. The real URL is only ever sent on the wire |
| `status` | `number?` | HTTP status code (on a deadline error: the last failed attempt's status) |
| `responseData` | `unknown?` | Response body if available. **May contain sensitive upstream data and is not redacted** |
| `cause` | `unknown?` | On a deadline error, the last attempt's failure |
| `attempt` | `number?` | Retry attempt number |
| `traceId` | `string?` | Active Effect span trace ID, or upstream `traceparent` trace ID |
| `retryAfterMs` | `number?` | Parsed `Retry-After` delay in ms on `429`/`503` responses |

#### `FetcherValidationError`

Thrown when response data fails schema validation.

| Property | Type | Description |
|----------|------|-------------|
| `_tag` | `"FetcherValidationError"` | Discriminant for `Effect.catchTag` / `Effect.catchTags` |
| `message` | `string` | Error description |
| `url` | `string` | Request URL (redacted) |
| `problems` | `string` | Schema validation errors |
| `responseData` | `unknown` | Raw response data |
| `attempt` | `number?` | Retry attempt number |
| `traceId` | `string?` | Active Effect span trace ID, or upstream `traceparent` trace ID |

### Observability & Redaction (`@resq-systems/http/observability`)

- Every `fetcher` call emits a client span following the [OpenTelemetry HTTP client conventions](https://opentelemetry.io/docs/specs/semconv/http/http-spans/#http-client). The span name is the HTTP method (e.g. `GET`). Attributes: `http.request.method`, `url.full` (redacted), `url.scheme`, `server.address`, `server.port` (absolute URLs), `http.response.status_code`, `http.request.resend_count` (only once a retry happened) and, on failure, `error.type` (the status code as a string, otherwise the error tag, e.g. `FetcherError`). Package-specific markers live under `resq.http.*`: `resq.http.timeout`, `resq.http.deadline_exceeded`, `resq.http.deadline_ms`, `resq.http.validation_failed`, `resq.http.retry_after_ms`.
- The span never carries a response body: when a call fails, the span ends with a body-free failure (`HTTP <status>` or a fixed phrase) while the caller still receives the real `FetcherError`. Effect's own `HttpClient` also opens a child span for the exchange; the fetcher gives it the same URL and header redaction rules.
- **Default URL redaction** (error `url`/`message`, `url.full`, `httpRedactionLayer`) is case-insensitive and pattern-based, not a fixed name list. It covers any parameter whose name contains `token`, `secret`, `passw`, `pwd`, `apikey`/`api_key`/`api-key`, `auth` (`auth`, `authorization`, `oauth_*`), `credential`, `session`, `jwt`, `bearer`, `signature` or `private`, any name ending in `key` (`apiKey`, `licenseKey`, `signing_key`), plus the exact names `sig`, `code`, `sid`, `otp`, `state` and `challenge`. Only names are matched: a secret nested inside another value (a callback URL in `?next=`), a path parameter (`;jsessionid=`) or a pair with no name is not redacted, so add a pattern of your own for those. It is deliberately broad (an unrelated `?author=` is redacted too) because it only affects what is logged, traced or reported, never the request. Harmless parameters such as `page`, `sort` and `q` stay visible. Add your own with `redactedQueryParams` (strings match exactly, case-insensitively; `RegExp`s are tested against the name).
- **Fragments**: `key=value` pairs in the URL fragment are redacted with the same rules (so an OAuth implicit-flow `#access_token=...` never leaks), including hash-routed `#/path?token=...`; a plain anchor such as `#section` is left as is. The fragment is never sent on the wire, so the fetcher leaves it out of the request it hands to the `HttpClient`, which also keeps it out of that client's own span. `redactAllUrlParams` redacts every fragment value as well.
- **Error messages and `responseData` can contain the upstream response body.** For non-2xx responses the `FetcherError.message` embeds the response text (`HTTP 500: <body>`), JSON parse failures embed up to 200 characters of it, and `responseData` holds the parsed or raw body. These are not redacted; treat them as sensitive and avoid forwarding them to untrusted sinks. Error `url`s and transport-error messages are redacted.
- `httpRedactionLayer` / `createHttpRedactionLayer(options?)`: Effect `Layer` extending `Headers.CurrentRedactedNames` and `UrlParams.CurrentRedactedNames` with common secret patterns.
- `redactUrl(url, extraPatterns?)` / `redactAllUrlParams(url)` / `redactingEveryUrlParam(effect)`: Helpers to scrub credentials and query parameters from logs, spans, and errors without altering wire requests.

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

## Troubleshooting

- **Effect Version Mismatch**: Ensure your root project resolves to `effect@^4.2.1` (e.g. `4.2.1`) using overrides to prevent duplicate effect typings.


## License

Apache-2.0
