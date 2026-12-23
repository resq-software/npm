# AGENTS.md — @resq-systems/http

Effect-based HTTP client with retry, timeout, and schema validation. Part of the [ResQ Systems npm workspace](../../AGENTS.md).

## Commands

```bash
bun install                                   # from repo root
bun --filter @resq-systems/http build
bun --filter @resq-systems/http test
```

`test` also type-checks `tests/**/*.test-d.ts` (vitest typecheck, `tsconfig.test.json`): overload and `@ts-expect-error` assertions go there, not in `*.test.ts`, which is only transpiled.

## What's here

- `fetcher.ts` — the entry points: `fetcher()` and the verb helpers. Each builds a cold Effect that runs `preflight.ts`, then `execute.ts`.
- `execute.ts` — runs a pre-flighted call: builds the request, runs the attempts with retries (`attempt.ts`, `retry.ts`), the deadline error, the final `onError` and the sanitised span.
- `attempt.ts` — one attempt: redirects, the per-attempt timeout, parsing and validation, and the `kind`/`reason` of each failure it can end with (a client failure's reason from `client.ts`'s marker when there is one). `request-body.ts` — builds the request and encodes its body as `bodyType` says, or says why the body was refused. Raw bytes are copied and URL-encoded forms are encoded when the call runs, through the built-in accessors (typed array, `DataView`, `ArrayBuffer`, `Blob`, `URLSearchParams`), so neither a subclass nor a getter can change what a later attempt sends. A read that throws is `body-encoding`, and a body the type does not send is `body-type-mismatch`. `bodyType` itself is checked and read once in pre-flight (`options.ts`).
- `preflight.ts` — checks made before any I/O: numeric options, origin-header keys, base URL, request target, host lists and URL scheme. It also reads the `validation` mode and the `tracing` option once.
- `retry.ts` — the retry loop (`runWithRetries`, bounded by the deadline and the caller's `signal`), `decideRetry` (the built-in rule by error `kind`, then `retryOn`, then the wait: the backoff capped at `maxRetryDelay` and, under `retryJitter: "full"`, scaled by a share drawn from Effect's `Random`), the `onAttemptError` and `onRetry` calls after each failed attempt, `Retry-After` parsing, and `DEFAULT_RETRY_STATUSES` (the frozen 4.0 status list, exported for `retryOn`; the 3.x rule does not read it). `hooks.ts` — runs those observing hooks so nothing they throw, reject or fail with changes the call (recorded on the span by hook name only); interruption still propagates. `response.ts` — non-2xx errors, JSON parsing and schema validation (all issues under `validation: { errors: "all" }`, with `problems` capped at 8,192 characters). `validation-issues.ts` — turns Effect's issue tree into `FetcherValidationError.issues`. It keeps no input values and no custom filter messages. Any key the schema does not declare becomes `[key]`, and a number is kept only as an index the decoder reported into an array or tuple schema; every number in a check's own report becomes `[key]`, since a check can build one from the value. Its limits are 64 issues, depth 32, 8,192 nodes (cut nodes included) and 64 path segments, walked iteratively. It also copies the issues handed to the error's constructor and holds them to the same bounds: documented fields only, a known code with its fixed summary, `expected` capped at 200 characters, at most 64 path segments (index segments must be non-negative safe integers) and 64 issues; anything left out sets `issuesTruncated`. `body.ts` — the counting reader, the only body reader: reads a body once from its stream within `maxResponseBytes` (fails as `too-large`) or `maxErrorBodyBytes` (truncates), cancelling the rest.
- `redirect-policy.ts` — which redirect mode a request uses, the per-hop check, origin-scoped headers and the idempotency key (kept to the first request's origin outside browsers and workers, where the browser follows redirects and the key goes with every hop; inherited keys from `RequestInit` or a custom client are stripped first; a matching `originHeaders` entry still sends it to its own origin), and why a redirect went unfollowed. `idempotency.ts` — checks `idempotencyKey` against hand-set `Idempotency-Key` headers and makes the call's key (a v4 UUID for `true`), once per run.
- `types.ts` — `FetcherOptions` and the other public types. `errors.ts` — `FetcherError`, `FetcherValidationError`, the `kind`/`reason` unions, their guards, and the body-free `toSafeJSON()` (status and parse messages rebuilt without the body, which stays on `bodyExcerpt`; a validation error's adds `issues` and `issuesTruncated`). `schemas.ts` — the envelope schema builders.
- `tracing.ts` — trace IDs and the body-free client span. Under `tracing: { clientSpan: false }`, `attempt.ts` runs each attempt with `HttpClient.TracerDisabledWhen` set to its own `skippingEveryRequest` override (so Effect makes no client span, whose exit would hold the raw response, for anything sent while the attempt sends; it fails closed for a client's nested requests) and `propagateTraceContext` writes `traceparent`/`b3` from the package's span in the send step of every request and redirect hop, gated as Effect gates its own write (tracer enabled, no `DisablePropagation`, the caller's `TracerDisabledWhen` read before the override, `TracerPropagationEnabled`, a real span); a client that provides its own `TracerDisabledWhen` inside its send step leaves the span to Effect (the package's headers are written before a predicate a client provides after the request is prepared, as `HttpClient.transform` does, so a request that predicate skips keeps them). Each override remembers the caller's predicate it replaced, and `callerTracerDisabledWhen` returns that predicate to a fetcher call made inside another call's send step, so the nested call follows its own `tracing` option (a default one gets Effect's span back). Only the overrides themselves are unwrapped: a predicate a client builds around one (inside its send step) is the client's own, and nested calls follow it as written (failing closed). `runtime.ts` — browser/worker detection.
- `url.ts` — base-URL resolution, query appending, request-target resolution (parsed exactly as the HttpClient will), host allow/block matching and origin-scoped header matching.
- `redirect.ts` — checked redirects: `redirect: "manual"` plus `HttpClient.followRedirects` over a client whose send step checks and decorates every hop (`PrepareRequest`), then finishes it (`FinishRequest`, the trace headers). With neither step the client is used as it is.
- `client.ts` — `asHttpClient` / `provideHttpClient`: provide any client, a combinator's included, as the `HttpClient` service without a cast. The client's type must admit `HttpClientError` (`With<E | HttpClientError, never>`): the package's `preparingEachRequest` refusals pass through its send step, and the helper's request step can fail with one. `HttpClient.makeWith` keeps the client's own composition: the client's request step stays the preprocess, and the request effect (that step plus anything composed around it, the package's steps included) runs inside the client's send step, as Effect composes them, so the client's wrappers cover it. Each run of the send step records the request in a per-run cell that the request effect publishes through a private `Context.Reference` (`updateService`, merged and keyed by client, reset on every run of the request effect); the request step finds its own run there and leaves its failure raw for the client's wrappers, and when it runs outside that send step (a combinator applied on top: `HttpClient.transform` runs the request effect first) it maps its failure itself, so nothing escapes as a raw error. What comes out of the send step is mapped into an `HttpClientError`: a failure that is not one, a combinator's error inside a `TransportError` (`withRateLimiter`'s `failsWith: "HttpClientError"`) and a `TransportError` whose cause `instanceof` could not test (a revoked Proxy, a prototype walk capped at 64) become a `TransportError` whose cause is a `ClientRejection` marker naming it (`circuit-open`, `rate-limited` or `client-error`, read from the `_tag`s of the error and its `reason`, without throwing); a combinator's error gets fixed words, any other keeps its message. Any other `HttpClientError` is kept (the package's refusals, Effect's transport failures, which stay `network`). The request reported is the one the send step was handed, or the one the request step was given, or an empty `GET` when the client never ran its request effect. `attempt.ts` reads the marker's name as the `reason` and its words as the message, before it scrubs it, and a nested fetcher call's `FetcherError`, recorded on the marker (`nested`), is handed on unchanged. A client provided with a cast keeps the older reasons.
- `options.ts` — validation of the numeric options, `retryJitter`, `signal`, the hooks, `validation` and `tracing` (an unknown `tracing` key is refused, own or inherited and enumerable or not, found by walking the prototype chain without calling getters, so a typo cannot leave Effect's span on). `error-text.ts` — caps and cleans upstream text kept on errors, and redacts URLs in error messages.
- `observability.ts` — header & URL redaction layers and URL scrubbing helpers; query and fragment redaction defaults are case-insensitive patterns (entry `./observability`).
- `security.ts` — framework-agnostic security helpers (entry `./security`).
- Core barrel (entry `.`).

## Dependencies

- **Runtime:** `@resq-systems/types`.
- **Peers:** `effect`, `@effect/platform-bun`.

## Rules

- Built on Effect — I/O returns `Effect` values, not raw Promises. `effect` and `@effect/platform-bun` are **peers**.
- Responses are schema-validated; add a schema rather than trusting the response shape.
- Security helpers live behind `./security`.
- Retries are a manual loop (`decideRetry`): a `Retry-After` above `maxRetryAfter` fails fast with the real HTTP error; a wait that would end at or after `deadline` fails immediately with a deadline error carrying the last failure. Test time with `TestClock`, never real sleeps.
- `fetcher()` does nothing until the effect runs (`Effect.suspend`): never read the environment, globals or user callbacks while building it, and never throw synchronously.
- URL checks must judge the URL the transport sends. Resolve with `resolveLikeTransport` (Effect resolves relative URLs against `location.origin + location.pathname`), never against `location.href` or a placeholder when a real base exists.
- Anything that gates or scopes by host (`allowedHosts`, `blockedHosts`, `originHeaders`) must also hold across redirects. Per-hop hooks go in the client's send step: `followRedirects` runs request preprocessing only for the first hop.
- Spans follow the OpenTelemetry HTTP client conventions (name = method; custom attributes under `resq.http.*`) and must never carry response bodies or unredacted URLs.
- The `effect` peer range is `^4.2.1`; keep README and `package.json` in sync.

## Changesets

Behavior changes need a `.changeset/*.md` bumping `@resq-systems/http`. See the [root guide](../../AGENTS.md#commits--changesets).

## References

- [Package README](README.md)
- [Workspace guide](../../AGENTS.md)
