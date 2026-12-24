/**
 * Copyright 2026 ResQ Systems, Inc.
 * SPDX-License-Identifier: Apache-2.0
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
 */

/**
 * @fileoverview Public types of a fetcher call: its options, the context a
 * custom retry rule receives, and the HTTP methods, query parameters, headers
 * and request bodies it accepts, plus the constraint a response schema must meet.
 *
 * @module @resq-systems/http/types
 */

import { type Effect, Schema } from "effect";
import type { Headers as HttpHeaders } from "effect/http";
import type { FetcherError, FetcherValidationError } from "./errors.js";
// Type-only, for the {@link} targets in the docs below; erased at runtime.
import type { fetcher } from "./fetcher.js";
import type { DEFAULT_REDACTED_QUERY_PARAMS } from "./observability.js";
import type { OriginLimit, originLimit } from "./origin-limit.js";
import type { RetryBudget, retryBudget } from "./retry-budget.js";
import type { BaseUrl, HostPattern, OriginHeaders } from "./url.js";

//#region Types

/**
 * A Schema with DecodingServices constrained to `never`, allowing synchronous decoding.
 * All standard built-in schemas (e.g. `Schema.Struct(...)`) satisfy this constraint.
 *
 * The Encoded slot is `unknown` (not `any`): `Codec`'s encoded type parameter is
 * covariant, so every concrete schema — whose encoded type is a real, specific
 * type — still satisfies the constraint, without opening an `any` hole.
 *
 * @internal
 */
export type SyncSchema<T> = Schema.Codec<T, unknown, never>;

/**
 * What {@link FetcherOptions.retryOn} receives after a failed attempt.
 */
export interface RetryContext {
	/** The attempt's failure. */
	readonly error: FetcherError | FetcherValidationError;
	/** HTTP status of the failure, when a response (or its headers) arrived. */
	readonly status: number | undefined;
	/** The request's method. */
	readonly method: HttpMethod;
	/** The attempt that just failed, counting from `1`. */
	readonly attempt: number;
	/**
	 * The built-in decision: `true` for network errors, timeouts, `429`, `5xx` and
	 * unparseable `2xx` bodies; `false` for `3xx`, other `4xx` and schema failures.
	 * Under `future.strictRetry` it is 4.0's decision instead (see
	 * {@link FutureOptions.strictRetry}): `true` only for the statuses in
	 * `DEFAULT_RETRY_STATUSES`, network errors and timeouts, and `false` for a
	 * `POST` or `PATCH` (or any request the client sent with a method that is not
	 * idempotent) sent without an idempotency key.
	 */
	readonly retryableByDefault: boolean;
	/** Whether the request runs in a browser (a `window` global exists). */
	readonly isBrowser: boolean;
}

/**
 * What {@link FetcherOptions.onAttemptError} receives with the attempt's failure.
 */
export interface AttemptErrorContext {
	/** The attempt that failed, counting from `1`. */
	readonly attempt: number;
	/**
	 * How many retries {@link FetcherOptions.retries} still allows: `retries`
	 * minus the retries already made, so `0` on the last attempt it allows and
	 * `Infinity` when `retries` is. A failure that is not retried leaves it as it
	 * was.
	 */
	readonly retriesLeft: number;
	/**
	 * The retry decision, made before the hook runs: `false` when the failure is
	 * not retried (by the built-in rule or {@link FetcherOptions.retryOn}, or
	 * because it is final), no retries are left, a `Retry-After` exceeds
	 * {@link FetcherOptions.maxRetryAfter}, or the wait would end past the
	 * {@link FetcherOptions.deadline}. `false` is final. `true` means the fetcher
	 * waits and retries, unless the deadline passes or the signal fires first
	 * (the hooks' own time counts toward the deadline).
	 */
	readonly willRetry: boolean;
}

/**
 * What {@link FetcherOptions.onRetry} receives before the fetcher waits to retry.
 */
export interface RetryEvent {
	/** The attempt that failed, counting from `1`. */
	readonly attempt: number;
	/** The attempt that follows the wait: `attempt + 1`. */
	readonly nextAttempt: number;
	/**
	 * The wait before the next attempt, in milliseconds: the shaped backoff, or a
	 * longer `Retry-After` (see {@link FetcherOptions.retryJitter}).
	 */
	readonly delayMs: number;
	/** The failure that is retried. */
	readonly error: FetcherError | FetcherValidationError;
}

/**
 * What {@link FetcherOptions.onAttempt} receives before each attempt is sent.
 */
export interface AttemptEvent {
	/** The attempt about to start, counting from `1`. */
	readonly attempt: number;
	/** The request's method. */
	readonly method: HttpMethod;
	/**
	 * The request URL, absolute and redacted as {@link FetcherError.url} is
	 * (userinfo, and the values of sensitive and `redactedQueryParams` names).
	 * Redirect hops are part of the attempt and are not reported.
	 */
	readonly url: string;
}

/**
 * How a call ended, as {@link FetcherOptions.onSettled} reports it:
 * - `"success"`: it resolved;
 * - `"failure"`: it failed, pre-flight rejections included;
 * - `"interrupted"`: it was interrupted (by the caller, or an Effect timeout
 *   around it) before it resolved or failed. The `signal` is not an
 *   interruption: it fails the call as `kind: "aborted"`.
 */
export type SettledOutcome = "success" | "failure" | "interrupted";

/**
 * What {@link FetcherOptions.onSettled} receives once a call has ended.
 */
export interface SettledEvent {
	/** How the call ended. */
	readonly outcome: SettledOutcome;
	/**
	 * The attempts this call made, counting the one a failure or an interruption
	 * ended. A call that ends before its first attempt (a pre-flight rejection)
	 * reports `1`, as its error's `attempt` does. It is this call's own count: a
	 * nested fetcher's error that a custom client passes on keeps its own
	 * `attempt`, which can differ.
	 */
	readonly attempts: number;
	/**
	 * From when the call started running, before pre-flight, to when it ended,
	 * in milliseconds. It can be a little longer than
	 * {@link FetcherResponse.durationMs}, which starts after pre-flight.
	 */
	readonly durationMs: number;
	/**
	 * The final response's status: on success, and on a failure that carries
	 * one (a status error, or a `deadline` error after a status error).
	 */
	readonly status?: number;
	/**
	 * The failure the call ended with, for `"failure"`. Absent only when the call
	 * died of a defect rather than a typed failure (in legacy mode, an
	 * {@link FetcherOptions.onError} that throws), which is never passed on.
	 */
	readonly error?: FetcherError | FetcherValidationError;
}

/**
 * What {@link FetcherOptions.onAttemptError}, {@link FetcherOptions.onRetry},
 * {@link FetcherOptions.onAttempt} and {@link FetcherOptions.onSettled}
 * may return: nothing, a promise, or an Effect that needs no services. The
 * fetcher waits for a promise or an Effect before it goes on, unlike
 * {@link FetcherOptions.onError}, which is never awaited (except under
 * {@link FutureOptions.terminalOnError}). What either resolves
 * to is ignored, and a rejection or failure is handled like a throw.
 *
 * Any other value is refused by the type, so an Effect that still needs a
 * service cannot slip through. A one-expression hook whose expression has a
 * value (`() => counter++`, `() => list.push(x)`) needs braces or `void`:
 * `() => { counter++; }`.
 */
// biome-ignore lint/suspicious/noConfusingVoidType: a hook that returns nothing is typed `void`, which `undefined` would refuse.
export type FetcherHookResult = void | PromiseLike<unknown> | Effect.Effect<unknown, unknown>;

/**
 * How a schema reports a response body it rejects; see
 * {@link FetcherOptions.validation}.
 */
export interface ValidationOptions {
	/**
	 * `"first"` (the default) stops at the first problem; `"all"` collects every
	 * issue, up to the limits of {@link FetcherValidationError.issues}.
	 */
	readonly errors?: "first" | "all";
}

/**
 * How a call is traced; see {@link FetcherOptions.tracing}.
 */
export interface TracingOptions {
	/**
	 * Whether Effect's own `HttpClient` span is made for each request the call
	 * sends (default `true`). That span's exit holds the raw `HttpClientResponse`,
	 * with the unredacted URL and headers, for any tracer to export. With `false`
	 * the call is traced only by the package's own span, whose exit holds nothing
	 * from the response, and the package writes `traceparent` and `b3` from that
	 * span onto each request (each redirect hop included), as Effect would have
	 * written them from its own: not when the tracer is disabled,
	 * `Tracer.DisablePropagation` is set, `HttpClient.TracerPropagationEnabled`
	 * is `false` or your `HttpClient.TracerDisabledWhen` skips the request. Like
	 * Effect's write, it replaces a `traceparent` or `b3` the request already
	 * carries.
	 *
	 * The setting covers everything the client runs while it sends: an
	 * `HttpClient` request a custom client makes from inside its send step gets
	 * no Effect span and no trace headers either. A fetcher call made there is its
	 * own call, and follows its own `tracing` option.
	 *
	 * A client that provides `HttpClient.TracerDisabledWhen` itself, inside its
	 * own send step, replaces the package's setting: Effect then makes its span
	 * for the requests that predicate does not skip, and writes the headers. A
	 * request it skips keeps the package's headers if the client provided the
	 * predicate after the request was prepared (as `HttpClient.transform` does).
	 */
	readonly clientSpan?: boolean;
}

/**
 * Opt-ins to behaviour that becomes the default in 4.0; see
 * {@link FetcherOptions.future}. Each flag is `false` by default, which keeps
 * today's behaviour. The option is removed in 4.0, which behaves as if every
 * flag were on.
 */
export interface FutureOptions {
	/**
	 * Applies 4.0's retry rule. By default only failures that can recover are
	 * retried: transport failures (a `2xx` body that could not be read included),
	 * timeouts that carry no status or one of the statuses below, and the
	 * statuses in `DEFAULT_RETRY_STATUSES` (`408`, `429`, `500`, `502`, `503`,
	 * `504`). Any other status (`501`, `505`, a `3xx`, another `4xx`), a `2xx`
	 * body that is not valid JSON and a schema failure fail on the first attempt
	 * unless {@link FetcherOptions.retryOn} retries them.
	 *
	 * `POST` and `PATCH` are retried by default only when every request the
	 * failed attempt sent with them carried a usable `Idempotency-Key` (printable
	 * ASCII, no space at either end), judged on the request as it is sent: from
	 * {@link FetcherOptions.idempotencyKey}, `headers`, the target's
	 * `originHeaders` or the client's own request step. A redirect hop to another
	 * origin, which drops the key, counts against it; a hop that becomes a `GET`
	 * needs none. The method judged is the one each request is sent with: a
	 * `GET` a client's request step sends as a `POST` is held to the key, and a
	 * `POST` it sends as a `GET` is not. An attempt that failed before preparing
	 * any request is judged by the call's own method. Without a key, `retryOn`
	 * is told `retryableByDefault: false`
	 * and decides; not even a connection failure is retried, since it does not
	 * say whether the request arrived. `GET`, `HEAD`, `OPTIONS`, `PUT` and
	 * `DELETE` keep the rule above.
	 *
	 * With {@link FetcherOptions.respectRetryAfter}, a `Retry-After` is read on
	 * every status above rather than only on `429` and `503`. One on a status
	 * that only `retryOn` retries is not read.
	 *
	 * A failure of the client itself is final, with `kind: "rejected"` and the
	 * reason it had (`circuit-open`, `rate-limited` or `client-error`), and
	 * `retryOn` is not asked: an open circuit or an exhausted limit fails the
	 * same way at once, and a client's own error (a combinator's error from a
	 * client provided with a cast, an `HttpClientError` other than a transport
	 * failure, such as `filterStatusOk`'s) is not a network failure. A
	 * combinator's refusal that reaches the fetcher as Effect's transport failure
	 * (`withRateLimiter` under `failsWith: "HttpClientError"`, on a client
	 * provided with a cast) cannot be told apart from one and stays a retried
	 * `network` failure; provide such a client through `asHttpClient`.
	 */
	readonly strictRetry?: boolean;
	/**
	 * Applies 4.0's {@link FetcherOptions.onError}: it fires exactly once for a
	 * call that fails with a `FetcherError` or `FetcherValidationError`, with the
	 * failure the call ends with (a pre-flight rejection included), after the
	 * last {@link FetcherOptions.onAttemptError}, and never for a call that
	 * succeeds. A call that ends as a defect (a custom client's, say) or is
	 * interrupted gets no terminal `onError` notification, as today, though
	 * `onError` may already have started for the failure it was reporting. Today it also fires for each schema
	 * failure inside the retry cycle, so a final schema failure is reported
	 * twice; a failure of each attempt is `onAttemptError`'s to see.
	 *
	 * `onError` then follows the hook rules of `onAttemptError` and `onRetry`. A
	 * promise it returns is awaited and an Effect run, within the call and inside
	 * the package's span. A throw, rejection, failure or defect of it is
	 * recorded on that span by the hook's name only (`resq.http.hook_failed`)
	 * and dropped, so the call still fails with its own error. Like the other
	 * hooks' Effects, one it returns must need no services: one that needs a
	 * service dies for the missing service, which is recorded and dropped the
	 * same way. Its wait counts against the {@link FetcherOptions.deadline} and
	 * ends with the {@link FetcherOptions.signal}: the call never outlives the
	 * deadline for it, so a `deadline` failure decided early (the next wait
	 * would not fit) leaves it the time up to the deadline. Once the deadline
	 * passes or the signal fires (at once, if either already has), the call
	 * stops waiting, interrupts the hook's Effect in the background and fails
	 * with its own error; the hook's synchronous part has always run by then. A call rejected before its first attempt (in
	 * pre-flight, or for a body that cannot be encoded) has no deadline or
	 * signal running yet, so it waits for `onError` however long that takes. One
	 * rejected in pre-flight has no span of its own either: a failure of
	 * `onError` there is dropped without a record, rather than marked on a span
	 * of the caller's.
	 *
	 * A throw from {@link FetcherOptions.retryOn} is isolated the same way: the
	 * attempt is not retried, the call fails with that attempt's own error, and
	 * the span records `retryOn`. `onError` and `retryOn`, when set, must then be
	 * functions, as the other hooks must: anything else fails pre-flight with
	 * `invalid-option` instead of failing when the call first reaches it.
	 */
	readonly terminalOnError?: boolean;
	/**
	 * Applies 4.0's error text: the `message`, `String(error)`, stack,
	 * `Cause.pretty` and `JSON.stringify` of every error the call produces hold
	 * no upstream body text.
	 *
	 * The message of a non-2xx response names only its status (`HTTP 503`, a
	 * `429` included), and that of a `2xx` body that is not JSON only its status
	 * and content type (`Response is not valid JSON (status 200, content-type
	 * text/html)`), instead of quoting the body. Every error's message is then
	 * the one its `toSafeJSON()` reports, so `String(error)`, the stack and
	 * `Cause.pretty` hold no body text either.
	 *
	 * Every error the call produces, the call's own failure and every error
	 * handed to a hook, also serialises as its `toSafeJSON()`: `JSON.stringify`
	 * then leaves out `responseData`, `bodyExcerpt`, a validation error's
	 * `problems` and anything else `toSafeJSON()` does. The `toJSON` that does
	 * this is an own property that is not enumerable, so `Object.keys` and
	 * spreads do not see it, and it is not part of the class's type.
	 *
	 * The body stays on the fields callers read on purpose: `responseData` (the
	 * parsed body, or the decoded value a schema rejected), `bodyExcerpt`, and a
	 * validation error's `problems` (Effect's text, which can quote values).
	 * Anything that lists an error's fields rather than calling `toJSON`, such as
	 * Node's `util.inspect` (which `console` printing uses), still shows them: log
	 * `JSON.stringify(error)` or `toSafeJSON()`.
	 *
	 * A `FetcherError` a custom client raises (from a nested call made without
	 * the flag, say) is handed on as a body-free copy built the same way, a
	 * `FetcherError` in its `cause` chain included, rather than as the client's
	 * own object, which is left as it was. Any other `cause` such an error
	 * carries is kept as it is. Errors built outside the fetcher are never
	 * changed.
	 */
	readonly bodyFreeMessages?: boolean;
	/**
	 * Applies 4.0's request-body rules: a body is sent as written, or the call
	 * fails before anything is sent (`rejected`, attempt 1, passed to `onError`,
	 * never retried).
	 *
	 * - Only `undefined` means "no body". `null` is sent as the JSON document
	 *   `null` (the text `null` with `bodyType: "text"`; `"form"`, `"raw"` and
	 *   `"urlencoded"` refuse it as `body-type-mismatch`).
	 * - A body with `GET` or `HEAD`, `null` included, fails with
	 *   `body-not-allowed`: `fetch` itself refuses one.
	 * - A body with `DELETE` or `OPTIONS` is sent, encoded as for any other
	 *   method. Without the flag it is dropped.
	 * - Under `bodyType` `"json"` or `"text"`, a body that would not be sent as
	 *   written fails with `body-type-mismatch`: a function or a symbol, or an
	 *   object that is not a plain object (of any realm whose
	 *   `Object.prototype.constructor` is intact, or of this one, or with no
	 *   prototype),
	 *   an array or a `FormData` of this realm. That covers a `Blob`,
	 *   `ArrayBuffer`, typed array, `URLSearchParams`, `ReadableStream`, `Date`,
	 *   `Map` or class instance, which JSON would silently turn into something
	 *   else (`{}`, a date string, its own fields), and a `FormData` from another
	 *   realm or a polyfill. Send those with `bodyType: "raw"` or `"urlencoded"`,
	 *   or convert them first. Only the body itself is checked, not the values
	 *   inside it. A body whose prototype cannot be read (a revoked `Proxy`, or a
	 *   throwing `getPrototypeOf` trap) fails with `body-encoding`.
	 *
	 * The positional overloads already keep a body off `GET`, `HEAD`, `DELETE`
	 * and `OPTIONS`; this is for JavaScript callers and methods chosen at run
	 * time. A body `request()` sends, or `del()` and `options()` take as
	 * `options.body`, follows these rules without the flag.
	 */
	readonly strictBody?: boolean;
	/**
	 * Applies 4.0's defaults, so a call is bounded unless a bound is lifted on
	 * purpose. Each applies only to an option left unset; any value set,
	 * `Infinity` included, is used as it is.
	 *
	 * - `maxResponseBytes` defaults to 10 MiB (10 485 760 bytes), so a larger
	 *   `2xx` body fails as `too-large`. Raise it, or set `Infinity`, to read
	 *   larger bodies.
	 * - `maxErrorBodyBytes` defaults to 64 KiB (65 536 bytes). It only cuts the
	 *   error body short: a longer one keeps its `bodyExcerpt` but has no
	 *   parsed `responseData`.
	 * - `retryJitter` defaults to `"full"` and `maxRetryDelay` to 30 seconds.
	 *   Both apply to the computed backoff only; a server's `Retry-After` is
	 *   still honoured up to `maxRetryAfter`.
	 * - `retries: Infinity` without a finite `deadline` fails pre-flight with
	 *   `invalid-option`; `deadline: Infinity` does not count.
	 */
	readonly boundedDefaults?: boolean;
	/**
	 * Applies 4.0's redirect handling. Outside browser pages and workers (where
	 * neither `window` nor `location` exists) the fetcher follows every redirect
	 * itself, as it already does when host lists, origin-scoped headers or an
	 * idempotency key are set:
	 *
	 * - `maxRedirects` applies to every call, and one redirect more fails the call
	 *   as a final `redirect-limit` failure (`rejected`, never retried, `retryOn`
	 *   not asked) instead of the transport's own error, which was retried.
	 * - A client that never followed redirects (a Node `http` client, a test mock)
	 *   now follows them. `maxRedirects: 0` keeps redirects for handling by hand.
	 * - A `redirect-limit` failure carries {@link FetcherError.location}: where the
	 *   redirect it did not follow pointed, redacted like the request URL. A
	 *   redirect whose target a hop could not go to (another scheme, a host the
	 *   host lists refuse) fails as `redirect-refused` instead, without one.
	 * - A hop to a scheme other than `http` or `https` fails as `redirect-refused`
	 *   before it is sent.
	 * - A `FetchHttpClient.RequestInit` with `redirect: "error"` or `"manual"`
	 *   keeps its meaning on every call: the request is left to the transport,
	 *   and no hop is followed (the first request is still checked and
	 *   prepared). `"manual"` ends as a `status` failure for the 3xx; `"error"`
	 *   as the transport's failure, which is retried. This holds with host lists,
	 *   origin-scoped headers or an idempotency key too, where without the flag
	 *   the fetcher replaces that `redirect` and follows.
	 * - A client that fails on non-2xx responses (`HttpClient.filterStatusOk`)
	 *   now fails on every redirect, which reaches it before the fetcher can
	 *   follow it.
	 * - A cross-origin hop drops `Authorization`, `Proxy-Authorization`, `Cookie`
	 *   and `baggage`, as Effect's redirect follower does; other headers go to
	 *   every hop. A `fetch` that follows drops only `Authorization`.
	 * - Effect opens one client span per hop.
	 *
	 * In a page the browser's own following is kept: a manual redirect is opaque
	 * there, and the browser sets the limit.
	 */
	readonly checkedRedirects?: boolean;
	/**
	 * Applies 4.0's input rule: an input that names a scheme other than `http` or
	 * `https` (`file:`, `data:`, `blob:`, `javascript:`, ...) fails pre-flight as
	 * `scheme-not-allowed`, before anything is sent, on every runtime. Without
	 * the flag a server joins it onto the base URL as a relative path
	 * (`<base>/file:///etc/passwd`), and a page sends it as it is.
	 *
	 * The scheme is read as the URL parser reads it: leading and trailing
	 * spaces and control characters, and any tab or newline, are ignored, and
	 * letters are matched in any case. So `users:search` and `localhost:8080`
	 * name a scheme; write a relative path with a colon in its first segment as
	 * `./users:search` or `/users:search`. An http(s) URL with whitespace or a
	 * control character before or inside its scheme (`" https://x.test/"`)
	 * fails as `invalid-url`: the URL parser reads it as absolute, but without
	 * the flag a server joins it onto the base as a path. The options are
	 * checked first.
	 */
	readonly strictUrls?: boolean;
}

/**
 * Configuration for a single {@link fetcher} call (and the verb helpers built on
 * it). Every field is optional; the defaults listed per member apply when it is
 * omitted.
 *
 * @typeParam T - The decoded response type. Bound to {@link schema} when one is
 *   supplied (the schema's output type), otherwise defaults to `unknown`.
 */
export interface FetcherOptions<T = unknown> {
	/**
	 * Number of **additional** attempts after the first; total attempts are
	 * `retries + 1`. A non-negative integer, or `Infinity` (stopped only by
	 * {@link deadline}, which `future.boundedDefaults` then requires to be
	 * finite); defaults to `0` (no retry). Retries are filtered: by
	 * default a `429` is retried while `3xx`, other `4xx` responses and
	 * {@link FetcherValidationError} are not; `future.strictRetry` narrows that
	 * to 4.0's rule (see {@link FutureOptions.strictRetry}), and {@link retryOn}
	 * replaces either.
	 */
	retries?: number;
	/**
	 * Base delay in **milliseconds** for the exponential backoff — the wait
	 * doubles per retry (`retryDelay`, `2 × retryDelay`, ...), not a fixed gap.
	 * A finite, non-negative number; defaults to `1000`. Ignored when
	 * {@link retries} is `0`.
	 */
	retryDelay?: number;
	/**
	 * How much of the computed backoff to wait. `"none"` (the default, except
	 * under `future.boundedDefaults`, where it is `"full"`) waits all of it. `"full"` waits a random share of it, from `0` up to the capped
	 * backoff ("full jitter"), so clients that failed together do not retry
	 * together. The share comes from Effect's `Random` service, so a test can
	 * seed it with `Random.withSeed` or provide its own; a share outside `[0, 1]`
	 * is clamped into it, and one that is not a finite number counts as `1`.
	 *
	 * A server's `Retry-After` is never jittered: the wait is at least that long.
	 */
	retryJitter?: "none" | "full";
	/**
	 * Most milliseconds the computed backoff may reach. The doubled
	 * {@link retryDelay} is capped first and then jittered (see
	 * {@link retryJitter}), so late retries stay spread out below the cap. A
	 * server's `Retry-After` is never capped; {@link maxRetryAfter} still decides
	 * whether it is waited out. A non-negative number, or `Infinity` (the
	 * default, or `30000` under `future.boundedDefaults`) for no cap.
	 */
	maxRetryDelay?: number;
	/**
	 * A retry budget from {@link retryBudget}, shared by every call given it, so
	 * many calls failing together cannot multiply the load on a struggling
	 * service. Each retry takes a token, and with none left the retry is vetoed:
	 * `onAttemptError` sees `willRetry: false` and the call fails with that
	 * attempt's own error. A call that ends with an answer the service gave
	 * properly earns tokens back. A budget only removes retries; it never adds
	 * one, and {@link retryOn} cannot override it. Anything else fails pre-flight
	 * as `invalid-option`. No budget by default.
	 */
	retryBudget?: RetryBudget;
	/**
	 * A per-origin limit from {@link originLimit}, shared by every call given
	 * it: at most its `concurrency` attempts in flight to one origin at a time.
	 * A permit covers one attempt, its redirect hops and the body read included,
	 * and is released before the backoff sleep; it is keyed by the first
	 * request's origin. Waiting for one counts against {@link deadline}, not
	 * {@link timeout}. Past its `maxQueue` waiting calls, a call fails at once as
	 * `rejected` with reason `concurrency-limited`. A retry takes its permit when
	 * its attempt starts, after {@link onRetry} has announced it, so a retry the
	 * limit refuses was announced but never sent. Anything else fails pre-flight
	 * as `invalid-option`. No limit by default.
	 */
	originLimit?: OriginLimit;
	/**
	 * Decides whether a failed attempt is retried, replacing the built-in rule
	 * (whose verdict it receives as `retryableByDefault`, so it can narrow or widen
	 * it). For example, to stop retrying `429` in the browser:
	 * `retryOn: (c) => c.retryableByDefault && !(c.isBrowser && c.status === 429)`.
	 *
	 * It is consulted only while retries remain, and it cannot override the limits
	 * around it: {@link retries}, {@link deadline}, a `Retry-After` beyond
	 * {@link maxRetryAfter}, and failures that are final by nature (a refused
	 * redirect). It runs synchronously; if it throws, the call ends with that
	 * exception as a defect, as for {@link onError}. The package's span records
	 * only a fixed phrase for it, so an exception that quotes the upstream body
	 * never reaches a tracer. Under `future.terminalOnError` a throw is isolated
	 * instead: the attempt is not retried, the call fails with that attempt's own
	 * error, and the span records the hook's name only (see
	 * {@link FutureOptions.terminalOnError}).
	 *
	 * A `3xx` that reaches it (a `304` or another `3xx` that is not a redirect, a
	 * redirect with no `Location`, or any `3xx` from a client that does not follow
	 * redirects) has `retryableByDefault: false`: asking again returns the same
	 * answer. A redirect the fetcher refuses or cannot follow (past
	 * {@link maxRedirects}, an invalid `Location`, a refused host) is final and
	 * never reaches it.
	 *
	 * Under `future.strictRetry` it is told 4.0's verdict instead: `false` for a
	 * `POST` or `PATCH` without an idempotency key, and for failures that cannot
	 * recover. A failure of the client itself is then final and never reaches it
	 * (see {@link FutureOptions.strictRetry}).
	 */
	retryOn?: (context: RetryContext) => boolean;
	/**
	 * Callback fired with the failing error. May be invoked **more than once** for
	 * a single call: once per rejected schema decode inside the retry cycle (see
	 * {@link schema}) and once again when the effect ultimately fails. "Ultimately
	 * fails" includes pre-flight rejections that never reach the network: an
	 * invalid option, base URL or URL, an {@link FetcherOptions.allowedHosts} /
	 * {@link FetcherOptions.blockedHosts} rejection, a `bodyType: "form"` mismatch
	 * and a request-body serialisation failure. Runs
	 * synchronously for its side effects; its return value is discarded and it is
	 * never awaited, so a rejection from an `async` callback goes unhandled: catch
	 * inside it. Throwing from it propagates out of the fetch as a defect; the
	 * package's span records only a fixed phrase for it.
	 *
	 * Under `future.terminalOnError` it fires exactly once for a call that fails
	 * with a typed error, with the failure the call ends with, and follows the
	 * hook rules of
	 * {@link onAttemptError}: what it returns is waited for within the call, and
	 * a failure of it is recorded by name and dropped (see
	 * {@link FutureOptions.terminalOnError}).
	 */
	onError?: (error: unknown) => void;
	/**
	 * Called after every attempt that fails, with its failure and
	 * {@link AttemptErrorContext} (the attempt, the retries left and whether the
	 * fetcher will retry). It runs after the retry decision ({@link retryOn}
	 * included), then {@link onRetry} runs if the fetcher retries, or
	 * {@link onError} if the call fails. The call fails with the last attempt's
	 * failure, except when the next wait would pass the {@link deadline}: it then
	 * fails with a `deadline` error that keeps that failure as its `cause`.
	 *
	 * It fires only for an attempt that ends in a failure of its own. It does not
	 * fire for a call rejected before its first attempt (a pre-flight rejection or
	 * a body that cannot be encoded), or for an attempt that the {@link deadline}
	 * or the {@link signal} cuts off: {@link onError} still reports those calls.
	 * An attempt that the host lists refuse at the send step (a custom client that
	 * retargets the request to a blocked host, or a refused redirect) has begun,
	 * so it does fire, with a `rejected` error, though nothing was sent.
	 *
	 * Like {@link onRetry}, it only observes: it cannot change the request or the
	 * outcome. It may return nothing, a promise or an Effect that needs no
	 * services ({@link FetcherHookResult}), and the call waits for it before it
	 * goes on. Its time counts against {@link deadline} but not {@link timeout}:
	 * once the hooks finish, a wait that no longer fits fails at once with the
	 * `deadline` error. The deadline and the signal still end it, without waiting
	 * for it to stop: it is interrupted in the background, where an Effect marked
	 * uninterruptible runs on until it finishes. If it throws, rejects or
	 * fails, the call goes on as if it had returned: the package's span records
	 * the hook's name under `resq.http.hook_failed` and in a span event, never
	 * the failure itself. An interruption inside it still ends the call.
	 *
	 * The errors it receives have redacted URLs, but until 4.0 their messages and
	 * `responseData` can still quote the response body, as {@link onError}'s do,
	 * unless {@link FutureOptions.bodyFreeMessages} is set: their messages and
	 * serialised form then hold none, and only `responseData`, `bodyExcerpt` and
	 * a validation error's `problems` keep it.
	 */
	onAttemptError?: (
		error: FetcherError | FetcherValidationError,
		context: AttemptErrorContext,
	) => FetcherHookResult;
	/**
	 * Called before every wait between attempts, with {@link RetryEvent}: the
	 * attempt that failed, the one that follows, the wait in milliseconds and the
	 * failure. It runs after {@link onAttemptError}, and the wait starts once it
	 * has finished, so a slow hook delays the next attempt. It never runs when the
	 * fetcher does not retry. Its other rules, including what it may return and
	 * how its failures are handled, are {@link onAttemptError}'s.
	 */
	onRetry?: (event: RetryEvent) => FetcherHookResult;
	/**
	 * Called before every attempt is sent, with {@link AttemptEvent}: the
	 * attempt, the method and the redacted URL. The attempt starts once it has
	 * finished, so a slow hook delays the send. Its time counts against
	 * {@link deadline} but not {@link timeout}, which starts with the send.
	 * Redirect hops are part of their attempt. It does not fire for a call
	 * rejected before its first attempt (a pre-flight rejection or a body that
	 * cannot be encoded). Its other rules, including what it may return and how
	 * its failures are handled, are {@link onAttemptError}'s. The order within a
	 * call is fixed: `onAttempt`, then `onAttemptError`, then `onRetry` or
	 * `onError`, then {@link onSettled}. Under {@link originLimit} it runs once
	 * the attempt holds its permit, so a call it awaits to the same origin
	 * through the same limit needs a second permit: give such calls their own
	 * limit, or none.
	 */
	onAttempt?: (event: AttemptEvent) => FetcherHookResult;
	/**
	 * Called exactly once per call, when it has ended, with {@link SettledEvent}:
	 * the outcome (`"success"`, `"failure"` or `"interrupted"`), the attempts,
	 * the duration, and the status and error when there are some. It runs after
	 * {@link onError}, pre-flight rejections included, and before the call
	 * resolves or fails, so it cannot change the outcome.
	 *
	 * What it returns (a promise, or an Effect that needs no services) is waited
	 * for, within what is left of the {@link deadline} (for a call that ended
	 * before its first attempt, the `deadline` counted from the start of the
	 * call) and until the {@link signal} fires: once either ends the wait, the
	 * call ends with the outcome it reported, and the hook is interrupted in the
	 * background. With neither, the wait has no bound. An interrupted call starts
	 * it but does not wait for it: it runs on in the background. If it throws,
	 * rejects, fails or interrupts itself, the call ends as if it had returned.
	 * Unlike the other hooks, a failure of it is not recorded on a span: it runs
	 * after the package's span has ended.
	 *
	 * The event reports the call's own outcome. If the caller interrupts the call
	 * while it waits for the hook, the caller sees the interruption, and the
	 * event already given is not replaced.
	 */
	onSettled?: (event: SettledEvent) => FetcherHookResult;
	/**
	 * Per-attempt timeout in **milliseconds** — applied to each retry attempt
	 * independently, not to the call as a whole. The budget covers the whole
	 * attempt: receiving the response headers **and** reading the response body
	 * (including an error-status body), across any redirects. A non-negative
	 * number, or `Infinity` for none; defaults to `10000`. Elapsing it fails the
	 * attempt with a {@link FetcherError}. `status` is absent unless headers had
	 * already arrived with a non-2xx status, which is kept (with its `Retry-After`)
	 * so a stalled non-429 `4xx` body is not retried and a stalled `429`/`503` body
	 * still waits as the server asked.
	 */
	timeout?: number;
	/**
	 * Optional end-to-end request deadline in **milliseconds** spanning the initial
	 * attempt plus all retries and backoff waits. Unlike {@link timeout} (which
	 * bounds a single attempt), elapsing `deadline` immediately aborts any in-flight
	 * attempt or retry sleep and fails with a {@link FetcherError}
	 * (`"Request exceeded deadline"`). A retry wait that would end at or after the
	 * deadline is not slept: the call fails right away. The deadline error keeps the
	 * last real failure: its `status`, `responseData` and `retryAfterMs` are copied
	 * from it and the failure itself is the error's `cause`. A non-negative number,
	 * or `Infinity` for none.
	 */
	deadline?: number;
	/**
	 * When `true` (default), retries on `429` and `503` responses (on every status
	 * the rule retries under `future.strictRetry`) wait at least the
	 * duration requested by the server's `Retry-After` header (delta-seconds or HTTP
	 * date), i.e. `max(backoff, Retry-After)`. A `Retry-After` longer than
	 * {@link maxRetryAfter} is **not** waited out or truncated: retrying stops
	 * immediately and the call fails with the real HTTP error (status,
	 * `responseData` and `retryAfterMs` intact). Set to `false` to ignore
	 * `Retry-After` and use pure exponential backoff.
	 */
	respectRetryAfter?: boolean;
	/**
	 * Longest `Retry-After` in **milliseconds** the fetcher will wait out when
	 * {@link respectRetryAfter} is enabled; anything longer fails fast instead of
	 * sleeping. Prevents a misconfigured or malicious upstream from stalling a caller
	 * indefinitely. A non-negative number, or `Infinity` for no limit; defaults to
	 * `60000` (60 s).
	 */
	maxRetryAfter?: number;
	/**
	 * Most characters of an upstream response body kept on a {@link FetcherError}:
	 * in a non-2xx error's `message`, and as `responseData.responseText` when a
	 * 2xx body is not valid JSON. Longer text is cut and ends with `...`. A
	 * non-negative integer, or `Infinity` to keep everything; defaults to `2000`.
	 * Parsed JSON in `responseData` is never cut.
	 */
	maxErrorBodyChars?: number;
	/**
	 * Most bytes of a `2xx` body the fetcher reads. Going over it cancels the
	 * body, which releases the connection, and fails the call with a final
	 * {@link FetcherError} of kind `too-large` (with `limit`, `received` and
	 * `source`): it is not retried, and `retryOn` is not asked.
	 *
	 * Bytes are counted as they arrive, after any decompression the HttpClient
	 * does. A `Content-Length` above the limit fails before a byte is read, unless
	 * the body is compressed (the header then counts encoded bytes). A response
	 * with no body (`HEAD`, `204`, `205`) reads as empty under any limit. A
	 * non-negative integer, or `Infinity` (the default, or 10 MiB under
	 * `future.boundedDefaults`) for no limit.
	 */
	maxResponseBytes?: number;
	/**
	 * Most bytes of a non-2xx body the fetcher reads for the error. The reader
	 * stops there and cancels the rest; the call still fails as the status
	 * failure, with its status, `Retry-After` and retry rules unchanged.
	 * `bodyExcerpt` and the message hold the text read, ending in `...`, and a
	 * body cut short is not parsed, so `responseData` is absent. Bytes are counted
	 * as for `maxResponseBytes`. A non-negative integer, or `Infinity` (the
	 * default, or 64 KiB under `future.boundedDefaults`) to read the whole body; `maxErrorBodyChars` still caps the text
	 * kept.
	 */
	maxErrorBodyBytes?: number;
	/**
	 * Additional query-parameter names or regular expressions whose values should be
	 * redacted in error messages, {@link FetcherError.url}, and trace span attributes
	 * (in addition to {@link DEFAULT_REDACTED_QUERY_PARAMS} and the active fiber's
	 * `UrlParams.CurrentRedactedNames`). Strings match a parameter name exactly and
	 * case-insensitively; a `RegExp` is tested against the decoded name. The same
	 * rules apply to `key=value` pairs in the URL fragment. The unredacted URL is
	 * still sent on the wire.
	 *
	 * Anything but an array of names and `RegExp`s (or `null`, for none) fails the
	 * call as `invalid-option` before anything is sent. The array is read once,
	 * by index, and copied, each `RegExp` as a new `RegExp` with the same source
	 * and flags: one that only looks like a `RegExp` (a `Proxy` around one, say)
	 * is refused, and one whose `exec` was replaced matches as a plain one.
	 */
	redactedQueryParams?: readonly (string | RegExp)[];
	/** Extra request headers, merged onto the built request. Later duplicate keys win over defaults. */
	headers?: Record<string, string>;
	/**
	 * Headers sent only to one exact origin, for values such as a deployment
	 * bypass token that must never reach another host. Keyed by origin
	 * (`{ "https://app.example.com": { "x-bypass": token } }`); see
	 * {@link OriginHeaders} for how keys are matched. Applied after
	 * {@link headers}, so they win on a clash.
	 *
	 * Redirects are checked: outside browsers the fetcher follows them itself (up
	 * to {@link maxRedirects}) and adds the headers only to hops on a matching
	 * origin. Browsers and workers hide a redirect's target, so there a request
	 * with origin headers fails on any redirect instead of following it.
	 */
	originHeaders?: OriginHeaders;
	/**
	 * Sends an `Idempotency-Key` header so a server can tell a retried request
	 * from a new one and apply it once. A string is sent as given; `true` makes a
	 * new v4 UUID (from `crypto.randomUUID`, or `crypto.getRandomValues` where
	 * that is missing).
	 *
	 * The call has one key, made when the effect runs: it is the same on every
	 * retry and on redirect hops to the first request's origin, and running the
	 * same effect again makes a new one (for `true`). A hop to another origin goes
	 * without it. Outside browsers and workers the fetcher follows redirects
	 * itself to do so; in a browser page or worker the browser follows them and
	 * the key goes with every hop, as the page's own headers do. With the option
	 * set it is the call's only key: an `Idempotency-Key` from
	 * `FetchHttpClient.RequestInit` or added by a custom client is replaced on the
	 * first origin and removed from hops to any other.
	 *
	 * Before anything is sent, a call fails with `invalid-option` for a value
	 * other than `true` or a non-empty string of printable ASCII with no space at
	 * either end, for `true` where neither source of randomness exists, and for a
	 * key that differs from an `Idempotency-Key` set by hand in {@link headers} or
	 * {@link originHeaders} (`true` always would). A matching key in {@link headers}
	 * is sent once, scoped like the option's; a matching one in {@link originHeaders}
	 * still goes to the origin it names. A key set only in {@link headers}, without
	 * this option, is sent as it is today, to every hop. A same-origin hop keeps
	 * the key whatever its method (a `GET` after a `303` included).
	 *
	 * The key alone does not change which requests are retried: in 3.x a `POST`
	 * is retried like any method once {@link retries} is set. Servers that follow
	 * the IETF draft (`draft-ietf-httpapi-idempotency-key-header`) expect a
	 * structured-field string: the key in double quotes, with `\` and `"` inside
	 * escaped. A string key is sent exactly as given, so it can carry that form;
	 * the UUID made for `true` is sent unquoted.
	 */
	idempotencyKey?: string | true;
	/**
	 * Where relative paths resolve: an absolute `http(s)` URL, or a function called
	 * each time the request runs. Replaces the default (no prefix in a browser or
	 * web worker; otherwise `VITE_SITE_URL`, `SITE_URL`, then
	 * `http://localhost:5173`). A base
	 * with a path keeps it: `"https://api.example.com/v1"` + `"/users"` requests
	 * `/v1/users`. See {@link BaseUrl}. The run reads every option before it
	 * calls a function here, and uses what it read, so a function that changes
	 * the options affects the next run, not the current one.
	 */
	baseUrl?: BaseUrl;
	/**
	 * Most redirects followed when the fetcher follows them itself (see
	 * {@link originHeaders}, {@link allowedHosts}, and
	 * {@link FutureOptions.checkedRedirects}, under which it follows every
	 * redirect outside browser pages); one more fails the call. A
	 * non-negative integer; defaults to `20`, the Fetch standard's limit. `0`
	 * fails on any redirect.
	 */
	maxRedirects?: number;
	/**
	 * Effect Schema used to decode and validate the response body. When present,
	 * the resolved value is the schema's output type and a decode failure fails
	 * the effect with {@link FetcherValidationError}; when absent, the raw parsed
	 * body is returned unchecked as `T`.
	 */
	schema?: SyncSchema<T>;
	/**
	 * How {@link schema} reports a body it rejects. With `errors: "first"` (the
	 * default) decoding stops at the first problem, so a large failing body costs
	 * little (a union none of whose members accepts the value still reports one
	 * issue per member). With `"all"` it collects every issue into
	 * {@link FetcherValidationError.issues} (64 at most); Effect builds all of
	 * them first, so the cost grows with the body, and `problems` is capped at
	 * 8 KiB. Has no effect without a schema. Any other value fails pre-flight
	 * (`invalid-option`). See {@link ValidationOptions}.
	 */
	validation?: ValidationOptions;
	/**
	 * How the call is traced. `{ clientSpan: false }` turns off Effect's own
	 * `HttpClient` span, whose exit holds the raw response, and makes the package
	 * write the trace headers from its own span instead. Checked and read once in
	 * pre-flight: any other value, an unknown key (own or inherited, so a class
	 * may hold nothing but `clientSpan`) or a getter that throws fails
	 * with `invalid-option`. See {@link TracingOptions}.
	 */
	tracing?: TracingOptions;
	/**
	 * Opt-ins to 4.0 behaviour, each `false` by default. `strictRetry` applies
	 * 4.0's retry rule, `terminalOnError` 4.0's `onError` (once per failed
	 * call, following the hook rules), `bodyFreeMessages` 4.0's error text
	 * (no upstream body in messages or serialised errors), `strictBody`
	 * 4.0's request-body rules (sent as written, or refused), `boundedDefaults`
	 * 4.0's defaults (size limits, jittered and capped backoff, no endless
	 * retries), `checkedRedirects` 4.0's redirect handling (every redirect
	 * followed and checked outside browser pages), and `strictUrls` 4.0's input
	 * rule (no scheme but http(s)); see {@link FutureOptions}. Checked and read once in
	 * pre-flight: any other value, an unknown flag (own or inherited, so a class
	 * may hold nothing but flags) or a getter that throws fails with
	 * `invalid-option`, so a misspelt flag cannot leave today's behaviour in
	 * place unnoticed. A flag added in a later 3.x release is unknown to this
	 * one. The option is removed in 4.0.
	 */
	future?: FutureOptions;
	/**
	 * Cancels the call when it fires, wherever the call is: before the first
	 * send (nothing is sent), with the headers pending, while the body arrives,
	 * or during a wait before a retry. The call fails with a final
	 * {@link FetcherError} of kind `aborted` whose `abortReason` is the signal's
	 * `reason`. Pre-flight checks come first. The listener is removed when the
	 * call ends. Interrupting the fiber cancels the call as well, as an
	 * interruption. A value that is not an `AbortSignal` fails pre-flight
	 * (`invalid-option`).
	 */
	signal?: AbortSignal;
	/**
	 * Encoding for a request body on `POST`/`PUT`/`PATCH` (and on
	 * `DELETE`/`OPTIONS` under {@link FutureOptions.strictBody}). Without that
	 * flag, a `null` or `undefined` body means no body; with it, only
	 * `undefined` does.
	 *
	 * - `"json"` (default) sends `JSON.stringify` of the body as `application/json`.
	 * - `"text"` sends `JSON.stringify` of objects or `String(...)` of primitives
	 *   as `text/plain`.
	 * - `"form"` **requires** a {@link FormData} body.
	 * - `"raw"` sends a {@link RawBody} as it is: a string as `text/plain`, bytes
	 *   as `application/octet-stream`, a `Blob` with its own type (or
	 *   `application/octet-stream`). Bytes are copied when the call runs, so every
	 *   attempt sends the same ones.
	 * - `"urlencoded"` sends a {@link UrlEncodedBody} as
	 *   `application/x-www-form-urlencoded`, read when the call runs.
	 *
	 * A body that does not fit its `bodyType` fails the call before anything is
	 * sent (`body-type-mismatch`), as does one that cannot be serialised or read
	 * (`body-encoding`: a cycle, a `BigInt`, a detached buffer, a getter that
	 * throws), with the original error as `cause` and nothing of the body in the
	 * message. Any other value of this option fails pre-flight
	 * (`invalid-option`).
	 *
	 * A {@link FormData} body is always sent as multipart regardless of this
	 * field, and any `Content-Type` set through {@link headers} or
	 * {@link originHeaders} is dropped for it, so the runtime can add the
	 * multipart boundary. For every other body, a `Content-Type` from
	 * {@link headers} replaces the one the body type sets.
	 */
	bodyType?: "json" | "text" | "form" | "raw" | "urlencoded";
	/**
	 * How a `2xx` body is read; a status failure's body is read as before,
	 * whatever this says.
	 *
	 * - `"json"` (default) parses it as JSON: an empty body is `null`, and a body
	 *   that is not JSON fails as `parse`.
	 * - `"text"` decodes it as a string, with the `charset` the `Content-Type`
	 *   names when it is a label `TextDecoder` knows, and UTF-8 otherwise (a
	 *   leading byte-order mark dropped, malformed bytes replaced). An empty body
	 *   is `""`.
	 * - `"bytes"` returns it as a `Uint8Array` of its own, exactly the body's
	 *   length. An empty body is an empty array.
	 * - `"void"` does not read it, and the call resolves to `undefined`. A fetch
	 *   body is cancelled at once; on any other backend the body goes when the
	 *   attempt ends, as every response does. Nothing is read, so
	 *   `maxResponseBytes` does not apply.
	 *
	 * `"json"`, `"text"` and `"bytes"` read within {@link maxResponseBytes}. A
	 * {@link schema} validates the value read (the parsed JSON, the string, the
	 * bytes or `undefined`). The plain verbs type the result as the type reads
	 * it (`string`, `Uint8Array`, `void`) when this is a literal; with a schema,
	 * as the schema's type. Any other value fails pre-flight (`invalid-option`).
	 */
	responseType?: ResponseType;
	/**
	 * Optional list of allowed hosts (e.g. `['api.example.com']` or `['*.example.com']`).
	 * If provided, requests to other hosts fail with FetcherError.
	 *
	 * Applies to absolute URLs and to relative paths that resolve off the base
	 * origin (such as `//other.example` in a browser); a plain relative path on the
	 * base origin is not checked. The check is made again on the URL the client
	 * actually sends, after any rewriting by a custom client. With a host list set,
	 * a URL that leaves the base origin must be `http(s)`. Outside browsers,
	 * redirects are followed by the fetcher and every hop is checked (up to
	 * {@link maxRedirects}).
	 *
	 * NOTE: This offers basic hostname-based security filtering. It does not protect against
	 * advanced DNS rebinding or IP-based bypasses (e.g., alternative IP encodings, IPv6 vs IPv4)
	 * unless such filtering is enabled at the lower network transport or HttpClient layer.
	 */
	allowedHosts?: readonly HostPattern[];
	/**
	 * Optional list of blocked hosts (e.g. `['localhost', '127.0.0.1']`).
	 * If provided, requests to these hosts fail with FetcherError. Checked in the
	 * same places as {@link allowedHosts}, redirects included.
	 *
	 * NOTE: This offers basic hostname-based security filtering. It does not protect against
	 * advanced DNS rebinding or IP-based bypasses (e.g., alternative IP encodings, IPv6 vs IPv4)
	 * unless such filtering is enabled at the lower network transport or HttpClient layer.
	 */
	blockedHosts?: readonly HostPattern[];
}

/**
 * What the `*Response` verbs (`getResponse`, `postResponse`, ..., `headResponse`)
 * resolve to: the decoded body with the response it came from. The plain verbs
 * resolve to its `data`; every verb runs through the same path, so the two never
 * disagree.
 *
 * @typeParam T - The decoded body: the schema's type with a `schema`, `void` for
 *   `headResponse`.
 * @typeParam S - The status type; `number` here.
 */
export interface FetcherResponse<T, S extends number = number> {
	/** The decoded body, validated against `schema` when one is set; `undefined` for `headResponse`. */
	readonly data: T;
	/** The final response's status, after any redirect was followed. */
	readonly status: S;
	/**
	 * The final response's headers, as Effect's `Headers`: every value stays
	 * readable, and inspecting the object (logging it, `toJSON`) masks the names
	 * Effect redacts in the inspecting fiber.
	 */
	readonly headers: HttpHeaders.Headers;
	/** The request URL, redacted as {@link FetcherError.url} is, fragment included. */
	readonly url: string;
	/**
	 * The URL of the response the data came from, redacted like `url`, without a
	 * fragment: the last hop's when a redirect was followed (by the fetcher, the
	 * transport or the client), otherwise the request URL. **A redirect's target
	 * was chosen by the server**: a token in its path, or nested inside a
	 * parameter's value, is not redacted.
	 */
	readonly finalUrl: string;
	/** Whether a redirect was followed on the way to the final response. */
	readonly redirected: boolean;
	/**
	 * How long the whole call took, in milliseconds, from the first attempt to the
	 * decoded body, backoff included. It is read from Effect's `Clock`.
	 */
	readonly durationMs: number;
	/** The attempts the call made, the successful one included. */
	readonly attempts: number;
	/**
	 * The trace ID: from the response's `traceparent` when it has one, otherwise
	 * the current span's, as on {@link FetcherError.traceId}.
	 */
	readonly traceId?: string | undefined;
}

/** How a `2xx` body is read: {@link FetcherOptions.responseType}. */
export type ResponseType = "json" | "text" | "bytes" | "void";

/** What each {@link ResponseType} other than `"json"` reads a body as. */
export interface ResponseDataByType {
	readonly text: string;
	readonly bytes: Uint8Array<ArrayBuffer>;
	// biome-ignore lint/suspicious/noConfusingVoidType: a call that reads no body resolves to `void`, as `headResponse`'s data is; it is `undefined` at runtime.
	readonly void: void;
}

/** A {@link ResponseType} with a fixed result type: every one but `"json"`. */
export type TypedResponseType = keyof ResponseDataByType;

/**
 * The second type parameter of the `responseType` overloads: never passed, and
 * there only so they take two. A call with one explicit type argument
 * (`get<User>(...)`, even `get<"text">(...)`) skips them, so that argument stays
 * its result type.
 */
export type ModeFromOptions = "from-options";

/** What a body read as `R` is. */
export type ResponseData<R extends TypedResponseType> = ResponseDataByType[R];

/**
 * The HTTP verbs {@link fetcher} can issue: `GET`, `POST`, `PUT`, `PATCH`,
 * `DELETE`, `OPTIONS`, `HEAD`. Always upper-case — {@link buildRequest} matches
 * these literals exactly and has no case-folding fallback.
 */
export type HttpMethod = Schema.Schema.Type<typeof HttpMethod>;
/**
 * Query parameters as a flat string-keyed map. Each value is a scalar
 * (`string | number | boolean`), `null`/`undefined`, or an array of scalars.
 *
 * Serialisation invariants ({@link buildQueryString}): `null`/`undefined` values
 * — and `null`/`undefined` array elements — are dropped entirely (no empty
 * `key=`); an array emits one repeated `key=value` pair per surviving element;
 * scalars are stringified via `String(...)`.
 */
export type QueryParams = Schema.Schema.Type<typeof QueryParams>;
/**
 * A JSON-serialisable value: the recursive shape `bodyType: "json"` (the
 * default) accepts and `HttpClientRequest.bodyJson` can encode.
 */
export type JsonValue =
	string | number | boolean | null | { readonly [key: string]: JsonValue } | readonly JsonValue[];

/**
 * Represents a type-safe request body for HTTP methods that support a body.
 *
 * Either a JSON-serialisable value (encoded via `bodyType: "json"`/`"text"`) or
 * a {@link FormData} instance (encoded via `bodyType: "form"`). Bytes, `Blob`s
 * and `URLSearchParams` are typed separately ({@link RawBody},
 * {@link UrlEncodedBody}) and accepted only with the `bodyType` that sends
 * them, so they can never be JSON-encoded by mistake. A JSON-shaped value
 * type-checks with any `bodyType`; one that `"form"`, `"raw"` or
 * `"urlencoded"` cannot send fails before anything is sent.
 */
export type RequestBody = JsonValue | FormData;
/**
 * A body `bodyType: "raw"` sends as it is: a string (`text/plain`), an
 * `ArrayBuffer`, typed array or `DataView` (`application/octet-stream`, only the
 * bytes the view covers), or a `Blob` or `File` (its own type, or
 * `application/octet-stream`). Each can be sent again on a retry, unlike a
 * stream.
 *
 * Bytes are copied when the call runs, so changing the buffer afterwards does
 * not change what a later attempt sends. A `Blob` is handed to the HTTP client
 * as it is: fetch-based clients (`FetchHttpClient`, `BunHttpClient`) stream it.
 */
export type RawBody = string | ArrayBuffer | ArrayBufferView | Blob;
/**
 * A body `bodyType: "urlencoded"` sends as `application/x-www-form-urlencoded`:
 * a `URLSearchParams`, or a flat record encoded like {@link QueryParams}
 * (`null` and `undefined` values left out, an array repeating its key for each
 * item it holds, other values through `String(...)`). It is read when the call
 * runs.
 */
export type UrlEncodedBody = URLSearchParams | QueryParams;
/**
 * A body given in the options, as `request()` takes it and `del()` and
 * `options()` take it as `options.body`, tied to the `bodyType` that sends it:
 * a {@link RequestBody} for `"json"` (the default), `"text"` and `"form"`, a
 * {@link RawBody} for `"raw"` and an {@link UrlEncodedBody} for `"urlencoded"`.
 *
 * A body given this way is sent under 4.0's rules, whatever `future.strictBody`
 * says (see {@link FutureOptions.strictBody}): only `undefined` means "no body",
 * `null` is sent as the JSON document `null`, and `"json"` and `"text"` refuse a
 * body they would not send as written.
 */
export type BodyOptions =
	| {
			readonly bodyType?: "json" | "text" | "form" | undefined;
			readonly body?: RequestBody | undefined;
	  }
	| { readonly bodyType: "raw"; readonly body?: RawBody | undefined }
	| { readonly bodyType: "urlencoded"; readonly body?: UrlEncodedBody | undefined };
/**
 * What `request()` takes: the URL, the method, the query parameters and the
 * body, beside every {@link FetcherOptions option}.
 *
 * - `url` is resolved as the verbs resolve theirs, and `params` are appended to
 *   its query string.
 * - `method` defaults to `"GET"`, and is upper case.
 * - A `GET` or `HEAD` request takes no body, and a `HEAD` no `schema`. Any other
 *   method takes one, typed by its `bodyType` (see {@link BodyOptions}), and sends
 *   it under 4.0's rules: a `DELETE` or `OPTIONS` body is sent too.
 */
export type FetcherRequest<T = unknown> = FetcherOptions<T> & {
	readonly url: string;
	readonly params?: QueryParams | undefined;
} & (
		| { readonly method?: "GET" | undefined; readonly body?: undefined }
		| { readonly method: "HEAD"; readonly body?: undefined; readonly schema?: undefined }
		| ({ readonly method: "POST" | "PUT" | "PATCH" | "DELETE" | "OPTIONS" } & BodyOptions)
	);
/**
 * HTTP headers as a flat map of string names to single string values. Multi-value
 * headers are not modelled here — pass a pre-joined string. Header-name case is
 * preserved as given; no normalisation is applied at this layer.
 */
export type Headers = Schema.Schema.Type<typeof Headers>;

//#endregion

//#region Schemas

// HTTP Method type definition
const HttpMethod = Schema.Literals(["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "HEAD"]);
// Query parameters type definition
const QueryParams = Schema.Record(
	Schema.String,
	Schema.Union([
		Schema.String,
		Schema.Number,
		Schema.Boolean,
		Schema.Undefined,
		Schema.Null,
		Schema.Array(Schema.Union([Schema.String, Schema.Number, Schema.Boolean])),
	]),
);
// Headers type definition
const Headers = Schema.Record(Schema.String, Schema.String);

//#endregion
