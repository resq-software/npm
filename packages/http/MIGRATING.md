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

# Migrating to `@resq-systems/http` 4.0

4.0 makes the seven 3.x `future` opt-ins the fetcher's behaviour, and adds four changes of its own: one error class per kind of failure, a `head()` that resolves to the response, an `Idempotency-Key` in `headers` kept to one origin, and one relative-URL rule in browsers. It also adds `tracing: false`, which breaks nothing.

If your 3.x code already set every `future` flag to `true`, only these sections apply to you: [Error classes](#error-classes), [`head()`](#head), [Idempotency keys in `headers`](#idempotency-keys-in-headers) and [Relative URLs in browsers](#relative-urls-in-browsers). Then [remove `future`](#the-future-option).

## Checklist

| If your code has | Then |
|---|---|
| `Effect.catchTag("FetcherError", …)` or `_tag === "FetcherError"` | Catch the classes you mean with `Effect.catchTags`, or test `isFetcherError` ([Error classes](#error-classes)) |
| `instanceof FetcherError` before `instanceof FetcherValidationError` | Test `FetcherValidationError` first, or switch on `kind` |
| `new FetcherError(…)` in tests | Build the class you mean, such as `new FetcherStatusError(…)`, with the same arguments |
| A deadline error's `cause`, a parse error's `responseData`, or `problems` | Read `lastFailure`, `bodyExcerpt` or `issues` ([Fields](#fields)) |
| Code, alerts or snapshots that match error message text, or logs of `JSON.stringify(error)` that expect the body | Match `kind`, `reason` and `status`, and read the body from `responseData` or `bodyExcerpt` ([Messages](#messages)) |
| `post` or `patch` with `retries` | Add an `idempotencyKey`, or accept them in `retryOn` ([Retries](#retries)) |
| `retries: Infinity` | Add a finite `deadline` |
| `2xx` bodies over 10 MiB, or error bodies over 64 KiB that you read | Raise `maxResponseBytes` or `maxErrorBodyBytes` ([Limits](#limits)) |
| A `null` body, a body on `GET`, `HEAD`, `DELETE` or `OPTIONS`, or a `Blob`, buffer, `URLSearchParams`, `Date` or class instance as a JSON body | See [Request bodies](#request-bodies) |
| An `onError` used per attempt, or one that throws, or a `makeFetcher` default `onError` alongside a call's own | See [Callbacks](#callbacks) |
| `head(…)` | It resolves to the response; `fetcher(url, "HEAD")` still resolves to `null` ([`head()`](#head)) |
| Code that expects redirects not to be followed, or a client that never followed them | Set `maxRedirects: 0` ([Redirects](#redirects)) |
| An `Idempotency-Key` in `headers` on a call that is redirected to another origin | See [Idempotency keys in `headers`](#idempotency-keys-in-headers) |
| Relative paths in a browser page or worker below the root, protocol-relative paths, or a custom client that completes relative URLs | See [Relative URLs in browsers](#relative-urls-in-browsers) |
| Inputs like `users:search`, or `file:`, `data:` and `blob:` URLs | Write `./users:search`; other schemes are refused ([Schemes](#schemes)) |
| `future: { … }` | Remove it ([The `future` option](#the-future-option)) |

## Error classes

In 3.x every failure but a schema rejection was a `FetcherError` tagged `"FetcherError"`. 4.0 reports one subclass per kind of failure, each with its own `_tag` and `name`, and a call's error type is their union, `FetcherFailure`:

| `kind` | Class and `_tag` |
|---|---|
| `status` | `FetcherStatusError` |
| `timeout` | `FetcherTimeoutError` |
| `deadline` | `FetcherDeadlineError` |
| `transport` | `FetcherTransportError` |
| `parse` | `FetcherParseError` |
| `too-large` | `FetcherTooLargeError` |
| `aborted` | `FetcherAbortedError` |
| `rejected` | `FetcherRejectedError` |
| `validation` | `FetcherValidationError` |

- **`Effect.catchTag("FetcherError", …)` no longer matches any failure.** Handle the classes you mean, which also narrows the error type:

  ```ts
  // 3.x
  get<User>("/users/1").pipe(
    Effect.catchTag("FetcherError", (error) =>
      error.status === 404 ? Effect.succeed(undefined) : Effect.fail(error),
    ),
  );

  // 4.0
  get<User>("/users/1").pipe(
    Effect.catchTags({
      FetcherStatusError: (error) =>
        error.status === 404 ? Effect.succeed(undefined) : Effect.fail(error),
      FetcherTimeoutError: () => Effect.succeed(undefined),
    }),
  );
  ```

  `Effect.catchTag("FetcherValidationError", …)` keeps working. To handle every failure at once, use `Effect.catch`. Note that it also catches schema rejections, which `catchTag("FetcherError")` did not.
- **Replace `_tag === "FetcherError"` checks.** Use `isFetcherError(value)` or `instanceof FetcherError`; both match every class. `isFetcherError` never throws, even for a revoked `Proxy`. Or switch on `kind`. `FetcherErrorKind` gains `"validation"`, so an exhaustive `switch` needs that case.
- **`FetcherValidationError` now extends `FetcherError`.** An `instanceof FetcherError` branch placed before an `instanceof FetcherValidationError` branch now takes validation failures too, so test the subclass first.
- **Tests that build errors.** Build the class you mean, with the same arguments: `new FetcherStatusError("HTTP 500", url, 500, undefined, 1)`. `new FetcherError(…)` still compiles, but its `_tag` is `"FetcherError"`, which no failure of the fetcher has, so `Effect.catchTags` over the fetcher's tags does not see it.
- **Custom clients.** A `FetcherValidationError` that a custom client raises is passed on as one, as other nested fetcher errors are. In 3.x it became a `client-error` rejection. Like the call's own schema failure, it is not retried by default, `retryOn` is asked about it, and a shared `retryBudget` counts it as an answer.

### Fields

- **A deadline error's last attempt failure** is on `lastFailure`. It is still on `cause` too.
- **A parse error no longer has `responseData`.** That field held `{ originalError, responseText }`. The body is on `bodyExcerpt`, as text cleaned of control characters and capped at `maxErrorBodyChars`.
- **`FetcherValidationError.problems` and `getProblemsString()` are deprecated.** They can quote keys from the body. Log `issues` instead, a list that is safe to log.

## Messages

- **No error message quotes the response body.** A status failure reads `HTTP 503`. A `2xx` body that is not JSON reads `Response is not valid JSON (status 200, content-type text/html)`. So `String(error)`, the stack and `Cause.pretty` hold no body text.
- **Every message changed.** Log parsers, alerts and snapshot tests that match message text should match the class or `kind`, `reason` and `status` instead. Message text is not a stable interface.
- **`JSON.stringify(error)` gives `toSafeJSON()`.** It leaves out `responseData`, `bodyExcerpt` and a validation error's `problems`. The body is still on those properties.
- **A `FetcherError` that a custom client raises** is passed on as a body-free copy, and the client's own object is left as it was. The copy's `url`, `location` and the URLs its message quotes are redacted with the call's own `redactedQueryParams`, whatever the call that built it redacted.

## Retries

The built-in retry rule is narrower, and `retryOn` still overrides it.

- **Retried by default:** the statuses in `DEFAULT_RETRY_STATUSES` (`408`, `429`, `500`, `502`, `503`, `504`), transport failures (including a `2xx` body that could not be read), and timeouts that carry no other status. `408` is newly retried.
- **No longer retried by default:**
  - `501`, `505`, `511`, and any other `5xx` outside the list (including CDN statuses such as `520` to `527`);
  - a `2xx` body that is not JSON;
  - a refusal by the client itself (`client-error`, `circuit-open`, `rate-limited`). This ends the call at once as `kind: "rejected"`, without asking `retryOn`.
- **`POST` and `PATCH` need an idempotency key.** They are retried by default only when every request the failed attempt sent carried a usable `Idempotency-Key`. Otherwise `retryOn` is told `retryableByDefault: false`. Add `idempotencyKey: true`, or accept them in `retryOn` if the server makes repeats safe:

  ```ts
  post("/orders", order, { retries: 3, idempotencyKey: true });
  ```

- **`Retry-After` is honoured on every status the rule retries.** Before, that was only `429` and `503`; `408`, `500`, `502` and `504` are new.
- **Backoff is jittered and capped.** The computed backoff now uses full jitter (`retryJitter: "full"`) and is capped at 30 seconds (`maxRetryDelay: 30_000`). `Retry-After` is still honoured up to `maxRetryAfter`. Set `retryJitter: "none"` and `maxRetryDelay: Infinity` for the 3.x backoff.
- **`retries: Infinity` needs a finite `deadline`.** Without one the call fails with `invalid-option` before anything is sent.

To keep retrying something the rule no longer retries, say so in `retryOn`:

```ts
fetcher(url, "GET", {
  retries: 2,
  retryOn: (context) => context.retryableByDefault || context.status === 501,
});
```

### Idempotency keys in `headers`

In 3.x, an `Idempotency-Key` set in `headers` without the `idempotencyKey` option went with every redirect hop, to any origin. In 4.0 it is the call's key and is handled as the option's is:

- it goes on the first request and on hops to that request's origin, never on a hop to another origin;
- it replaces any key from `FetchHttpClient.RequestInit` or a custom client.

A `POST` that a `307` sends on to another origin now goes there without the key, so the built-in rule does not retry it. To send a key to that origin as well, set it in that origin's `originHeaders`. An origin's own key there overrides the call's key on that origin.

## Request bodies

A body is now sent as written, or the call fails before anything is sent. Such a failure is `rejected` with `attempt: 1`, reaches `onError`, and is never retried.

- **Only `undefined` means "no body".** `null` is sent as the JSON document `null` (the text `null` with `bodyType: "text"`). Pass `undefined` to send no body.
- **A body on `GET` or `HEAD` fails** as `body-not-allowed`. In 3.x it was dropped without a word.
- **A body on `DELETE` or `OPTIONS` is sent.** In 3.x it was dropped.
- **A JSON or text body must be plain data.** With `bodyType` `"json"` or `"text"`, the following fail as `body-type-mismatch`: a function, a symbol, or an object that is not a plain object, an array or a `FormData`. JSON would have turned such an object into `{}` or a string. Instead:
  - send a `Blob`, `File`, `ArrayBuffer`, typed array or `DataView` with `bodyType: "raw"`;
  - send a `URLSearchParams` with `bodyType: "urlencoded"`;
  - turn a `Date`, `Map` or class instance into plain data first.

## Callbacks

- **`onError` fires once per failed call,** with the failure the call ends with, pre-flight rejections included, after the last `onAttemptError`. In 3.x it also fired for each schema failure inside the retry cycle, so a final schema failure was reported twice. Move per-attempt handling to `onAttemptError`.
- **`onError` follows the hook rules.**
  - A promise it returns is awaited, and an Effect is run within the call.
  - Its wait counts against `deadline` and ends with `signal`.
  - A throw, rejection or failure of it is recorded on the package span (`resq.http.hook_failed`) and dropped: it no longer ends the call. In 3.x it was called synchronously and never awaited.
- **A throw from `retryOn`** no longer ends the call as a defect. The attempt is not retried, and the call fails with that attempt's own error.
- **`onError` and `retryOn` must be functions** when set; anything else fails the call with `invalid-option`.
- **In `makeFetcher`, both `onError`s run:** the default's first, then the call's. In 3.x the call's replaced the default's.

## Limits

- **`maxResponseBytes` defaults to 10 MiB.** A larger `2xx` body is cancelled, and the call fails as `FetcherTooLargeError` (`kind: "too-large"`), never retried. Raise it for large downloads; `Infinity` restores the 3.x default.
- **`maxErrorBodyBytes` defaults to 64 KiB.** A longer error body is cut short and not parsed, so the error has no `responseData`. The call still fails as the status. Raise it if you read large JSON error bodies.

## `head()`

`head()` resolves to the response with no data, as `headResponse()` does: its `status`, `headers`, URLs, attempts and trace ID. In 3.x it resolved to `null`.

```ts
const { headers } = yield* head("/files/report.pdf");
const size = Number(headers["content-length"]);
```

`head()` no longer takes a `schema`, and its result no longer depends on `responseType`. A schema passed anyway (from untyped code, or through a cast) fails as `invalid-option` before anything is sent. For the old `null`, call `fetcher(url, "HEAD")` or `request({ url, method: "HEAD" })`.

## Redirects

Outside browser pages and workers, the fetcher now follows every redirect itself. In 3.x it did so only for calls with host lists, origin-scoped headers or an idempotency key.

- **`maxRedirects` (default `20`) applies to every call.** A redirect loop ends as one final `redirect-limit` rejection carrying the redacted `location`. In 3.x it was a transport error that was retried.
- **A client that never followed redirects follows them now,** such as a Node `http` client or a test mock. For redirects you handle by hand, set `maxRedirects: 0`: the call then fails as a `redirect-limit` rejection whose `status` is the `3xx` and whose `location` is where it pointed.
- **A cross-origin hop drops credentials:** `Authorization`, `Proxy-Authorization`, `Cookie` and `baggage`.
- **A hop to a scheme other than `http(s)`** is refused as `redirect-refused`.
- **`FetchHttpClient.RequestInit` with `redirect: "error"` or `"manual"`** keeps its meaning, and browser pages and workers keep the browser's own following.
- **Effect opens one client span per hop.** Set `tracing: false` on calls that should send no spans.

## Relative URLs in browsers

In 3.x, in a browser page or web worker with no `baseUrl`, a relative path went to the transport unchanged, and the browser resolved it against the page URL. In 4.0 it is joined to the page's origin, as it is to the base URL on a server:

| On `https://app.test/app/settings` | 3.x | 4.0 |
|---|---|---|
| `api/users` | `/app/api/users` | `/api/users` |
| `/api/users` | `/api/users` | `/api/users` |
| `../x` | `/x` | `/x` |
| `//cdn.example/x` | `https://cdn.example/x` | `https://app.test//cdn.example/x` |

- **To reach another host,** pass an absolute URL.
- **For the old page-relative resolution,** set `baseUrl: ""`. The same goes for a custom client that completes relative URLs itself (`HttpClient.mapRequest` with `prependUrl`, a gateway client): it now receives absolute URLs unless `baseUrl` is `""`.
- **Opaque and extension origins are unchanged.** On an opaque origin (`file:` pages and sandboxed frames, where `location.origin` is `"null"`) or one that is not `http(s)` (an extension page), there is no origin to join, and the path stays relative as before.

## Schemes

An input that names a scheme other than `http` or `https` (`file:`, `data:`, `blob:`, `javascript:`, …) fails before anything is sent, as `scheme-not-allowed`, on every runtime. In 3.x a server joined it onto the base URL as a path, and a browser page sent it as it was. The scheme is read as the URL parser reads it, so `users:search` names one: write `./users:search` for a relative path.

## The `future` option

`future` is deprecated and changes nothing, because 4.0 always applies every flag. Remove it. Until you do, `{}` and flags set to `true` are accepted. A flag set to `false` asks for behaviour that is gone, so it fails the call with `invalid-option`. So do an unknown flag, a value that is not an object, and a getter that throws.

## New in 4.0

- **`tracing: false`** makes a call send no span and no trace headers. See [Hot paths](./README.md#hot-paths) for that and the other settings that suit high-volume calls.
- **Error handling.** `isFetcherError` and the `FetcherFailure` union are exported, along with the nine classes.
