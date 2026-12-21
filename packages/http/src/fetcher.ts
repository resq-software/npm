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
 * @fileoverview Effect-based HTTP client: builds and executes requests with
 * exponential-backoff retry, timeouts, optional Schema validation, SSRF host
 * allow/block filtering, and structured {@link FetcherError} /
 * {@link FetcherValidationError} failures. Exposes verb helpers (`get`, `post`,
 * `put`, `patch`, `del`, `options`, `head`) over the core {@link fetcher}.
 *
 * @module @resq-systems/http/fetcher
 */

import { assertNever } from "@resq-systems/types";
import {
	Cause,
	Clock,
	Duration,
	Effect,
	Exit,
	Option,
	pipe,
	Result,
	Schema,
	type Tracer,
} from "effect";
import {
	Headers as HttpHeaders,
	HttpClient,
	type HttpClientError,
	HttpClientRequest,
	type HttpClientResponse,
	HttpTraceContext,
	UrlParams,
} from "effect/http";
import {
	capText,
	DEFAULT_MAX_ERROR_BODY_CHARS,
	MESSAGE_SNIPPET_CHARS,
	messageExcerpt,
} from "./error-text.js";
import {
	DEFAULT_REDACTED_HEADER_NAMES,
	DEFAULT_REDACTED_QUERY_PARAMS,
	redactUrl,
	redactUrlWithPatterns,
} from "./observability.js";
import { findInvalidNumericOption } from "./options.js";
import {
	clientForMode,
	DEFAULT_MAX_REDIRECTS,
	executeWithRedirectMode,
	heldResponseOf,
	isRedirectStatus,
	type PrepareRequest,
	type RedirectMode,
	RedirectRefusal,
	redirectRefusalOf,
	releaseBody,
} from "./redirect.js";
import {
	appendQueryString,
	type BaseUrl,
	type CompiledOriginHeaders,
	checkHostPolicy,
	compileOriginHeaders,
	type HostPattern,
	headersForOrigin,
	isAbsoluteHttpUrl,
	isHttpProtocol,
	joinBaseUrl,
	type OriginHeaders,
	type RequestTarget,
	resolveBaseUrl,
	resolveLikeTransport,
	resolveRequestTarget,
	stripFragment,
} from "./url.js";

//#region Types

/**
 * A Schema with DecodingServices constrained to `never`, allowing synchronous decoding.
 * All standard built-in schemas (e.g. `Schema.Struct(...)`) satisfy this constraint.
 *
 * The Encoded slot is `unknown` (not `any`): `Codec`'s encoded type parameter is
 * covariant, so every concrete schema — whose encoded type is a real, specific
 * type — still satisfies the constraint, without opening an `any` hole.
 */
type SyncSchema<T> = Schema.Codec<T, unknown, never>;

export type { BaseUrl, HostPattern, OriginHeaders };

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
	 * unparseable `2xx` bodies; `false` for other `4xx` and schema failures.
	 */
	readonly retryableByDefault: boolean;
	/** Whether the request runs in a browser (a `window` global exists). */
	readonly isBrowser: boolean;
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
	 * {@link deadline}); defaults to `0` (no retry). Retries are filtered: by
	 * default a `429` is retried while other `4xx` responses and
	 * {@link FetcherValidationError} are not; {@link retryOn} replaces that rule.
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
	 * Decides whether a failed attempt is retried, replacing the built-in rule
	 * (whose verdict it receives as `retryableByDefault`, so it can narrow or widen
	 * it). For example, to stop retrying `429` in the browser:
	 * `retryOn: (c) => c.retryableByDefault && !(c.isBrowser && c.status === 429)`.
	 *
	 * It is consulted only while retries remain, and it cannot override the limits
	 * around it: {@link retries}, {@link deadline}, a `Retry-After` beyond
	 * {@link maxRetryAfter}, and failures that are final by nature (a refused
	 * redirect). It runs synchronously; if it throws, the call ends with that
	 * exception as a defect, as for {@link onError}.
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
	 * never awaited. Throwing from it propagates out of the fetch.
	 */
	onError?: (error: unknown) => void;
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
	 * When `true` (default), retries on `429` and `503` responses wait at least the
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
	 * Additional query-parameter names or regular expressions whose values should be
	 * redacted in error messages, {@link FetcherError.url}, and trace span attributes
	 * (in addition to {@link DEFAULT_REDACTED_QUERY_PARAMS} and the active fiber's
	 * `UrlParams.CurrentRedactedNames`). Strings match a parameter name exactly and
	 * case-insensitively; a `RegExp` is tested against the decoded name. The same
	 * rules apply to `key=value` pairs in the URL fragment. The unredacted URL is
	 * still sent on the wire.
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
	 * Where relative paths resolve: an absolute `http(s)` URL, or a function called
	 * each time the request runs. Replaces the default (no prefix in a browser or
	 * web worker; otherwise `VITE_SITE_URL`, `SITE_URL`, then
	 * `http://localhost:5173`). A base
	 * with a path keeps it: `"https://api.example.com/v1"` + `"/users"` requests
	 * `/v1/users`. See {@link BaseUrl}.
	 */
	baseUrl?: BaseUrl;
	/**
	 * Most redirects followed when the fetcher follows them itself (see
	 * {@link originHeaders}, {@link allowedHosts}); one more fails the call. A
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
	 * Reserved for request cancellation. **Currently accepted but not wired into
	 * request execution** — the effect does not abort when this signal fires.
	 * Cancel by interrupting the Effect fiber instead.
	 */
	signal?: AbortSignal;
	/**
	 * Encoding for a request body on `POST`/`PUT`/`PATCH`. `"json"` (default)
	 * serialises via `bodyJson`; `"text"` sends `JSON.stringify` of objects or
	 * `String(...)` of primitives; `"form"` **requires** a {@link FormData} body
	 * and fails with {@link FetcherError} otherwise. A {@link FormData} body is
	 * always sent as multipart regardless of this field.
	 */
	bodyType?: "json" | "text" | "form";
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
	| string
	| number
	| boolean
	| null
	| { readonly [key: string]: JsonValue }
	| readonly JsonValue[];

/**
 * Represents a type-safe request body for HTTP methods that support a body.
 *
 * Either a JSON-serialisable value (encoded via `bodyType: "json"`/`"text"`) or
 * a {@link FormData} instance (encoded via `bodyType: "form"`). These are the
 * two shapes the request builder actually supports; other transport payloads
 * are intentionally excluded so the type never lies about what will be sent.
 */
export type RequestBody = JsonValue | FormData;
/**
 * HTTP headers as a flat map of string names to single string values. Multi-value
 * headers are not modelled here — pass a pre-joined string. Header-name case is
 * preserved as given; no normalisation is applied at this layer.
 */
export type Headers = Schema.Schema.Type<typeof Headers>;

/**
 * Optional diagnostic metadata attached to a {@link FetcherError}.
 */
export interface FetcherErrorMetadata {
	/** Active Effect span trace ID, or upstream `traceparent` trace ID when present. */
	readonly traceId?: string | undefined;
	/** Server-requested wait duration in milliseconds parsed from a `Retry-After` header. */
	readonly retryAfterMs?: number | undefined;
	/** The failure that led to this one, exposed as the standard `Error.cause`. */
	readonly cause?: unknown;
}

/**
 * Optional diagnostic metadata attached to a {@link FetcherValidationError}.
 */
export interface FetcherValidationErrorMetadata {
	/** Active Effect span trace ID, or upstream `traceparent` trace ID when present. */
	readonly traceId?: string | undefined;
}

//#endregion

//#region Constants & Helpers

const EMPTY = "";
const DEFAULT_MAX_RETRY_AFTER_MS = 60_000;

const safeStringify = (error: unknown): string => {
	if (error instanceof Error) {
		return error.message;
	}
	try {
		return JSON.stringify(error);
	} catch {
		return String(error);
	}
};

/** Whether the code runs in a browser page, where `fetch` follows the page's rules. */
const isBrowser = (): boolean => globalThis.window !== undefined;

/**
 * Whether the code runs in a browser page or a worker. There a manual redirect
 * comes back opaque (status `0`, no `Location`), so it can be refused but not
 * followed.
 */
const hasPageContext = (): boolean => isBrowser() || typeof globalThis.location !== "undefined";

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

//#region Errors

/**
 * Thrown when a response payload fails Effect Schema validation.
 *
 * Contains both the schema's reported `problems` description and the
 * raw `responseData` that was rejected, so callers can log a
 * structured diagnostic without a second decode pass.
 *
 * @property url - The request URL.
 * @property problems - The schema parse error messages.
 * @property responseData - The raw value that failed validation.
 * @property attempt - Retry attempt number (1-indexed) at which the
 *   failure occurred. Useful for distinguishing transient parse
 *   failures from persistent ones.
 */
export class FetcherValidationError extends Error {
	readonly _tag = "FetcherValidationError" as const;
	readonly [Symbol.toStringTag] = "FetcherValidationError";
	public readonly traceId?: string;

	constructor(
		message: string,
		public readonly url: string,
		public readonly problems: string,
		public readonly responseData: unknown,
		public readonly attempt?: number,
		metadata?: FetcherValidationErrorMetadata,
	) {
		super(message);
		this.name = "FetcherValidationError";
		if (metadata?.traceId !== undefined) {
			this.traceId = metadata.traceId;
		}
		Object.setPrototypeOf(this, FetcherValidationError.prototype);
	}

	/**
	 * Render a single-line diagnostic including the URL and, when known, the retry
	 * attempt and trace ID — suited for log lines where a full stack trace is noise.
	 */
	override toString(): string {
		const attemptStr = this.attempt ? `, Attempt: ${this.attempt}` : "";
		const traceStr = this.traceId ? `, Trace: ${this.traceId}` : "";
		return `FetcherValidationError: ${this.message} (URL: ${this.url}${attemptStr}${traceStr})`;
	}

	/**
	 * Return the schema's raw problem description, for callers that want the parse
	 * errors without the surrounding {@link toString} formatting.
	 *
	 * @returns The schema parse-error messages captured at construction.
	 */
	getProblemsString(): string {
		return this.problems;
	}
}

/**
 * Thrown for transport-level fetcher failures: timeouts, deadlines, network
 * errors, non-2xx responses, JSON-parse failures, and request-body
 * serialisation errors.
 *
 * Distinct from {@link FetcherValidationError}, which is reserved
 * for schema decode failures on otherwise-valid responses.
 *
 * Tagged with `_tag = "FetcherError"` for `Effect.catchTag` / `Effect.catchTags`.
 *
 * @property url - The (redacted) request URL: userinfo, sensitive query values and
 *   sensitive fragment values are replaced with `REDACTED`.
 * @property status - HTTP status code, when one was received.
 *   Absent for timeouts and pre-flight errors; a deadline error carries the
 *   status of the last failed attempt.
 * @property responseData - Best-effort capture of the response body
 *   (parsed when possible, otherwise the raw text). **May contain sensitive
 *   upstream data**: it is not redacted, so do not log or forward it blindly. For
 *   non-2xx responses the `message` also embeds the upstream body text.
 * @property cause - On a deadline error, the last attempt's failure.
 * @property attempt - Retry attempt number (1-indexed) at which the
 *   failure occurred.
 * @property traceId - Active trace ID or upstream `traceparent` trace ID when available.
 * @property retryAfterMs - Parsed `Retry-After` delay in milliseconds on `429`/`503` responses.
 */
export class FetcherError extends Error {
	readonly _tag = "FetcherError" as const;
	readonly [Symbol.toStringTag] = "FetcherError";
	public readonly traceId?: string;
	public readonly retryAfterMs?: number;

	constructor(
		message: string,
		public readonly url: string,
		public readonly status?: number,
		public readonly responseData?: unknown,
		public readonly attempt?: number,
		metadata?: FetcherErrorMetadata,
	) {
		super(message, metadata?.cause === undefined ? undefined : { cause: metadata.cause });
		this.name = "FetcherError";
		if (metadata?.traceId !== undefined) {
			this.traceId = metadata.traceId;
		}
		if (metadata?.retryAfterMs !== undefined) {
			this.retryAfterMs = metadata.retryAfterMs;
		}
		Object.setPrototypeOf(this, FetcherError.prototype);
	}

	/**
	 * Render a single-line diagnostic including the URL and, when known, the HTTP
	 * status, retry attempt, and trace ID — suited for log lines where a full stack
	 * trace is noise.
	 */
	override toString(): string {
		const statusStr = this.status ? `, Status: ${this.status}` : "";
		const attemptStr = this.attempt ? `, Attempt: ${this.attempt}` : "";
		const traceStr = this.traceId ? `, Trace: ${this.traceId}` : "";
		return `FetcherError: ${this.message} (URL: ${this.url}${statusStr}${attemptStr}${traceStr})`;
	}
}

//#endregion

//#region Internal

/**
 * Builds a query string from the provided query parameters.
 */
const buildQueryString = (params?: QueryParams): string => {
	if (!params) return EMPTY;
	const urlParams = new URLSearchParams();

	Object.entries(params).forEach(([key, value]) => {
		if (value == null) return;

		if (Array.isArray(value)) {
			value
				.filter((item): item is string | number | boolean => item != null)
				.forEach((item) => {
					urlParams.append(key, String(item));
				});
		} else {
			urlParams.append(key, String(value));
		}
	});

	return urlParams.toString();
};

/**
 * Builds a type-safe HttpClientRequest for the given method and URL.
 */
const buildRequest = (method: HttpMethod, url: string): HttpClientRequest.HttpClientRequest => {
	switch (method) {
		case "GET":
			return HttpClientRequest.get(url);
		case "POST":
			return HttpClientRequest.post(url);
		case "PUT":
			return HttpClientRequest.put(url);
		case "PATCH":
			return HttpClientRequest.patch(url);
		case "DELETE":
			return HttpClientRequest.delete(url);
		case "OPTIONS":
			return HttpClientRequest.options(url);
		case "HEAD":
			return HttpClientRequest.head(url);
		default:
			return assertNever(method);
	}
};

const currentTraceId: Effect.Effect<string | undefined> = Effect.currentParentSpan.pipe(
	Effect.map((span) => span.traceId),
	Effect.orElseSucceed(() => undefined),
);

const resolveTraceId = (responseHeaders?: HttpHeaders.Headers): Effect.Effect<string | undefined> =>
	Effect.map(currentTraceId, (spanTraceId) => {
		if (responseHeaders) {
			const remoteSpan = HttpTraceContext.fromHeaders(responseHeaders);
			if (Option.isSome(remoteSpan)) {
				return remoteSpan.value.traceId;
			}
		}
		return spanTraceId;
	});

/**
 * Extracts a server-requested retry delay in milliseconds from a `Retry-After`
 * header on `429` or `503` responses (supports both delta-seconds and HTTP dates).
 */
const parseRetryAfterMs = (
	response: HttpClientResponse.HttpClientResponse,
): Effect.Effect<number | undefined> => {
	if (response.status !== 429 && response.status !== 503) {
		return Effect.succeed(undefined);
	}
	const raw = HttpHeaders.get(response.headers, "retry-after");
	if (Option.isNone(raw)) {
		return Effect.succeed(undefined);
	}
	const parsed = HttpHeaders.parseRetryAfter(raw.value);
	if (Result.isFailure(parsed)) {
		return Effect.succeed(undefined);
	}
	return Effect.map(Clock.currentTimeMillis, (now) =>
		Duration.toMillis(HttpHeaders.retryAfterDelay(parsed.success, now)),
	);
};

/**
 * Validates response data using the provided Effect schema.
 */
const validateResponse = Effect.fnUntraced(function* <T>(
	data: unknown,
	attempt: number,
	url: string,
	schema?: SyncSchema<T>,
	onError?: (error: unknown) => void,
	traceId?: string,
): Effect.fn.Return<T, FetcherValidationError> {
	if (!schema) {
		return data as T;
	}

	const result = Schema.decodeUnknownExit(schema)(data);

	if (Exit.isFailure(result)) {
		const schemaError = Cause.squash(result.cause);
		const problems = schemaError instanceof Error ? schemaError.message : String(schemaError);
		yield* Effect.annotateCurrentSpan({ "resq.http.validation_failed": true });
		const validationError = new FetcherValidationError(
			"Response validation failed",
			url,
			problems,
			data,
			attempt,
			{ traceId },
		);

		if (onError) onError(validationError);
		return yield* Effect.fail(validationError);
	}

	return result.value as T;
});

/**
 * Replaces each raw request URL in `message` with its redacted form, in order,
 * then redacts any other absolute URL it embeds. Transport errors format the
 * request URL into their message, and a custom client may echo it in its own
 * description. Pass the full URL before the wire URL (the full URL minus its
 * fragment), so a relative URL is found in either spelling: the absolute-URL
 * pattern cannot catch a relative one.
 */
const scrubUrls = (
	message: string,
	replacements: ReadonlyArray<readonly [raw: string, safe: string]>,
	names: ReadonlyArray<string | RegExp>,
): string =>
	replacements
		.reduce(
			(text, [raw, safe]) => (raw === "" || raw === safe ? text : text.split(raw).join(safe)),
			message,
		)
		.replace(/https?:\/\/[^\s"'<>)\]]+/gi, (candidate) => redactUrlWithPatterns(candidate, names));

/**
 * Failure recorded on the tracing span in place of the real {@link FetcherError} /
 * {@link FetcherValidationError}. Those carry the upstream response body in their
 * message and `responseData`; a span (or the exporter reading its exit) must
 * never see it, so the span gets only the status code and a fixed phrase. The
 * caller still receives the real error.
 */
class SpanFailure extends Error {
	constructor(message: string) {
		super(message);
		this.name = "FetcherSpanFailure";
	}
}

const describeSpanFailure = (error: FetcherError | FetcherValidationError): string =>
	isFetcherError(error)
		? error.status !== undefined
			? `HTTP ${error.status}`
			: "request failed"
		: "response validation failed";

/**
 * Runs `eff` in a span named `name`, ending the span with a body-free failure
 * ({@link SpanFailure}) while the returned effect still fails with the real error.
 */
const withSanitizedSpan =
	(name: string, options: Tracer.SpanOptionsNoTrace) =>
	<A, E extends FetcherError | FetcherValidationError, R>(
		eff: Effect.Effect<A, E, R>,
	): Effect.Effect<A, E, Exclude<R, Tracer.ParentSpan>> =>
		Effect.suspend(() => {
			let original: E | undefined;
			return eff.pipe(
				Effect.mapError((error) => {
					original = error;
					return new SpanFailure(describeSpanFailure(error));
				}),
				Effect.withSpan(name, options),
				Effect.catch((spanFailure) =>
					original === undefined ? Effect.die(spanFailure) : Effect.fail(original),
				),
			);
		});

/**
 * Wraps an Effect with a per-attempt timeout, converting timeout errors to
 * FetcherError. An infinite `timeout` leaves the effect unbounded.
 *
 * @param received - What had arrived by the time the timeout fired: the status
 *   of a non-2xx response whose body stalled, and its `Retry-After`.
 */
const withTimeout = <A, E, R>(
	eff: Effect.Effect<A, E, R>,
	timeout: number,
	url: string,
	attempt: number,
	received: () => {
		readonly status: number | undefined;
		readonly retryAfterMs: number | undefined;
	},
): Effect.Effect<A, FetcherError | E, R> =>
	timeout === Number.POSITIVE_INFINITY
		? eff
		: Effect.timeoutOrElse(eff, {
				duration: Duration.millis(timeout),
				// Once headers arrived with a non-2xx status, keep it on the timeout error so the
				// retry predicate still treats a stalled non-429 4xx body as non-retryable, and
				// keep its Retry-After so a stalled 429/503 body still waits as asked.
				// Header timeouts (no status) and 2xx stalls stay status-less and retryable.
				orElse: () =>
					Effect.gen(function* () {
						const traceId = yield* currentTraceId;
						const head = received();
						yield* Effect.annotateCurrentSpan({ "resq.http.timeout": true });
						return yield* Effect.fail(
							new FetcherError("Request timed out", url, head.status, undefined, attempt, {
								traceId,
								retryAfterMs: head.retryAfterMs,
							}),
						);
					}),
			});

/**
 * Fails with `error` after notifying `onError` (if any). Used for failures that
 * occur before the retry pipeline exists (invalid URL, host filters, request
 * body encoding) so they reach `onError` exactly once, like every other final
 * failure.
 *
 * The notification is suspended so it happens when the returned effect runs,
 * once per run, never when `fetcher()` builds the effect. A throwing `onError`
 * therefore surfaces from the running effect (as a defect, like the other
 * `onError` call sites) instead of escaping `fetcher()` synchronously.
 */
const failPreflight = (
	error: FetcherError,
	onError?: (error: unknown) => void,
): Effect.Effect<never, FetcherError> =>
	Effect.suspend(() => {
		if (onError) onError(error);
		return Effect.fail(error);
	});

/**
 * Type guard: narrows unknown to FetcherError.
 */
const isFetcherError = (error: unknown): error is FetcherError => error instanceof FetcherError;

/**
 * Type guard: narrows unknown to FetcherValidationError.
 */
const isFetcherValidationError = (error: unknown): error is FetcherValidationError =>
	error instanceof FetcherValidationError;

/**
 * Failures that are final by nature and never retried, whatever
 * {@link FetcherOptions.retryOn} says: refused or unfollowable redirects.
 */
const finalFailures = new WeakSet<FetcherError>();

/** Marks `error` as final (see {@link finalFailures}) and returns it. */
const asFinal = (error: FetcherError): FetcherError => {
	finalFailures.add(error);
	return error;
};

/** Retry policy resolved from {@link FetcherOptions}. */
interface RetryPolicy {
	readonly retries: number;
	readonly retryDelay: number;
	readonly respectRetryAfter: boolean;
	readonly maxRetryAfter: number;
	readonly retryOn: ((context: RetryContext) => boolean) | undefined;
	readonly method: HttpMethod;
}

/**
 * The built-in retry rule: network errors, timeouts, `429`, `5xx` and
 * unparseable `2xx` bodies are retryable; other `4xx` and schema failures are not.
 */
const isRetryableByDefault = (error: FetcherError | FetcherValidationError): boolean => {
	if (isFetcherValidationError(error)) return false;
	const { status } = error;
	return !(status !== undefined && status !== 429 && status >= 400 && status < 500);
};

/**
 * What to do after a failed attempt.
 *
 * - `Stop`: give up and fail with the attempt's own error (no retries left, a
 *   non-retryable status, or a `Retry-After` beyond `maxRetryAfter`).
 * - `Wait`: sleep `delayMs`, then try again.
 * - `DeadlineExceeded`: the next wait would end at or after the deadline, so fail
 *   now instead of sleeping until it.
 */
type RetryDecision =
	| { readonly _tag: "Stop" }
	| { readonly _tag: "Wait"; readonly delayMs: number }
	| { readonly _tag: "DeadlineExceeded" };

const STOP: RetryDecision = { _tag: "Stop" };

/**
 * Decides whether to retry after a failure. Exponential backoff doubles from
 * `retryDelay` per retry; a server `Retry-After` raises the wait to at least that
 * long. Following the `got` model, a `Retry-After` above `maxRetryAfter` is not
 * waited out: retrying stops and the real HTTP error is surfaced.
 *
 * @param error - The failure of the attempt that just ended.
 * @param retriesDone - Retries already performed (0 after the first attempt).
 * @param now - Current clock time in milliseconds.
 * @param deadlineAt - Absolute deadline in clock milliseconds, when one is set.
 * @throws Whatever {@link FetcherOptions.retryOn} throws.
 */
const decideRetry = (
	error: FetcherError | FetcherValidationError,
	retriesDone: number,
	policy: RetryPolicy,
	now: number,
	deadlineAt: number | undefined,
): RetryDecision => {
	if (retriesDone >= policy.retries) return STOP;
	if (isFetcherError(error) && finalFailures.has(error)) return STOP;
	const retryableByDefault = isRetryableByDefault(error);
	const retry =
		policy.retryOn === undefined
			? retryableByDefault
			: policy.retryOn({
					error,
					status: isFetcherError(error) ? error.status : undefined,
					method: policy.method,
					attempt: retriesDone + 1,
					retryableByDefault,
					isBrowser: isBrowser(),
				});
	if (!retry) return STOP;
	const backoffMs = policy.retryDelay * 2 ** retriesDone;
	const retryAfterMs =
		policy.respectRetryAfter &&
		isFetcherError(error) &&
		error.retryAfterMs !== undefined &&
		error.retryAfterMs > 0
			? error.retryAfterMs
			: 0;
	if (retryAfterMs > policy.maxRetryAfter) return STOP;
	const delayMs = Math.max(backoffMs, retryAfterMs);
	if (deadlineAt !== undefined && now + delayMs >= deadlineAt) {
		return { _tag: "DeadlineExceeded" };
	}
	return { _tag: "Wait", delayMs };
};

/**
 * Parses the response, handling HTTP errors and JSON parsing.
 *
 * @param retryAfterMs - The response's `Retry-After` delay, already parsed by the
 *   caller (it also needs it for a timeout that fires while the body is read).
 * @param maxBodyChars - Cap for upstream text kept on an error.
 */
const parseResponse = Effect.fnUntraced(function* (
	response: HttpClientResponse.HttpClientResponse,
	url: string,
	attempt: number,
	retryAfterMs: number | undefined,
	maxBodyChars: number,
): Effect.fn.Return<unknown, FetcherError> {
	yield* Effect.annotateCurrentSpan({ "http.response.status_code": response.status });
	const traceId = yield* resolveTraceId(response.headers);

	// Check for HTTP errors (non-2xx status codes)
	if (response.status < 200 || response.status >= 300) {
		if (retryAfterMs !== undefined) {
			yield* Effect.annotateCurrentSpan({ "resq.http.retry_after_ms": retryAfterMs });
		}
		const errorData = yield* response.json.pipe(
			Effect.catch(() => Effect.succeed(undefined as unknown)),
		);
		const errorText = yield* response.text.pipe(
			Effect.catch(() => Effect.succeed("Request failed")),
		);
		const errorMessage =
			response.status === 429
				? `Rate limit exceeded (429). Please slow down requests to ${url}`
				: `HTTP ${response.status}: ${messageExcerpt(errorText, maxBodyChars)}`;
		return yield* Effect.fail(
			new FetcherError(errorMessage, url, response.status, errorData, attempt, {
				traceId,
				retryAfterMs,
			}),
		);
	}

	// Parse response data as JSON, with fallback to text and detailed error reporting
	return yield* response.json.pipe(
		Effect.catch((error: HttpClientError.HttpClientError) =>
			Effect.gen(function* () {
				const textOption = yield* response.text.pipe(
					Effect.map(Option.some),
					Effect.catch(() => Effect.succeed(Option.none<string>())),
				);
				if (Option.isSome(textOption)) {
					const text = textOption.value;
					const contentType = Option.getOrElse(
						HttpHeaders.get(response.headers, "content-type"),
						() => "unknown",
					);
					const snippet = messageExcerpt(text, Math.min(MESSAGE_SNIPPET_CHARS, maxBodyChars));
					const errorMessage = `Failed to parse JSON response. Status: ${response.status}, Content-Type: ${messageExcerpt(contentType, MESSAGE_SNIPPET_CHARS)}, Body: ${snippet}`;
					return yield* Effect.fail(
						new FetcherError(
							errorMessage,
							url,
							response.status,
							{ originalError: error, responseText: capText(text, maxBodyChars) },
							attempt,
							{ traceId },
						),
					);
				}
				return yield* Effect.fail(
					new FetcherError(
						`Failed to parse response: ${error.message}`,
						url,
						response.status,
						undefined,
						attempt,
						{ traceId },
					),
				);
			}),
		),
	);
});

//#endregion

//#region Public API

// --- Overloaded function signatures for type safety with effect/Schema ---

export function fetcher<T = unknown>(
	input: string,
	method?: "GET",
	options?: FetcherOptions<T>,
	params?: QueryParams,
): Effect.Effect<T, FetcherError | FetcherValidationError, HttpClient.HttpClient>;

export function fetcher<S extends SyncSchema<Schema.Schema.Type<S>>>(
	input: string,
	method: "GET",
	options: FetcherOptions<Schema.Schema.Type<S>> & { schema: S },
	params?: QueryParams,
): Effect.Effect<
	Schema.Schema.Type<S>,
	FetcherError | FetcherValidationError,
	HttpClient.HttpClient
>;

export function fetcher<T = unknown>(
	input: string,
	method: "POST" | "PUT" | "PATCH",
	options?: FetcherOptions<T>,
	params?: QueryParams,
	body?: RequestBody,
): Effect.Effect<T, FetcherError | FetcherValidationError, HttpClient.HttpClient>;

export function fetcher<S extends SyncSchema<Schema.Schema.Type<S>>>(
	input: string,
	method: "POST" | "PUT" | "PATCH",
	options: FetcherOptions<Schema.Schema.Type<S>> & { schema: S },
	params?: QueryParams,
	body?: RequestBody,
): Effect.Effect<
	Schema.Schema.Type<S>,
	FetcherError | FetcherValidationError,
	HttpClient.HttpClient
>;

export function fetcher<T = unknown>(
	input: string,
	method: "DELETE" | "OPTIONS" | "HEAD",
	options?: FetcherOptions<T>,
	params?: QueryParams,
): Effect.Effect<T, FetcherError | FetcherValidationError, HttpClient.HttpClient>;

/**
 * Effect-based HTTP client with retry, timeout, schema validation,
 * and structured error handling.
 *
 * Resolves a relative path against {@link FetcherOptions.baseUrl}, or by
 * default against the runtime-detected base URL (`VITE_SITE_URL`, then
 * `SITE_URL`, falling back to `http://localhost:5173` server-side; no
 * prefix in the browser). Appends `params` to the URL's query string
 * (before any fragment, joined with `&` to an existing query), picks the
 * body encoding (`json` / `text` / `form`) per `options.bodyType`, and
 * runs the request through `HttpClient` with exponential-backoff retry on
 * failure.
 *
 * On 4xx/5xx, timeout, transport, or body-parse failure: fails with
 * {@link FetcherError}. When `options.schema` is supplied and the
 * response body decodes against it: returns the typed value;
 * otherwise: fails with {@link FetcherValidationError}.
 *
 * Prefer the verb-specific helpers ({@link get}, {@link post},
 * {@link put}, {@link patch}, {@link del}, {@link options},
 * {@link head}) — they have nicer overloads and avoid you specifying
 * the method string by hand. Reach for `fetcher` directly only when
 * the method is dynamic.
 *
 * Failure is signalled through the `Effect` error channel (a failed
 * effect), never a resolved error-shaped value. The returned effect is
 * a cold description: building it performs no I/O and reads nothing
 * (no environment, globals or `baseUrl` function), and each `runFork`/
 * `runPromise` resolves and executes an independent request, so the
 * same effect value may be run concurrently. Cancellation follows Effect
 * fiber interruption; `options.signal` is **not** honoured (see
 * {@link FetcherOptions.signal}). The `timeout` applies per attempt, so
 * a retried call can outlive a single `timeout` window. As side
 * effects, a run performs network I/O, reads the runtime environment
 * and base-URL globals (or calls `options.baseUrl`), and invokes
 * `options.onError` — possibly more than once (see
 * {@link FetcherOptions.onError}).
 *
 * @typeParam T - Response shape inferred from `options.schema` when
 *   provided, otherwise `unknown`.
 *
 * @param input - URL or path. Absolute (`http(s)://…`) is used
 *   verbatim; relative paths are joined to the resolved base URL.
 * @param method - HTTP verb. Defaults to `"GET"`.
 * @param options - {@link FetcherOptions} (retries, timeout, headers,
 *   schema, abort signal, …).
 * @param params - Optional query parameters. Array values are
 *   serialised as repeated keys.
 * @param body - Optional request body for POST/PUT/PATCH. Encoded
 *   per `options.bodyType` (default `"json"`).
 *
 * @returns An `Effect` that yields the parsed (and optionally
 *   schema-validated) response or fails with `FetcherError |
 *   FetcherValidationError`. Requires `HttpClient.HttpClient` in
 *   the Effect environment.
 */
export function fetcher<T = unknown>(
	input: string,
	method: HttpMethod = "GET",
	options: FetcherOptions<T> = {},
	params?: QueryParams,
	body?: RequestBody,
): Effect.Effect<T, FetcherError | FetcherValidationError, HttpClient.HttpClient> {
	// Everything happens when the effect runs, never when it is built: the base URL
	// (environment, globals, a `baseUrl` function) is read on every run, and nothing
	// here can throw synchronously, even in runtimes without `process`.
	return Effect.suspend(() => {
		const preflight = runPreflight(input, options, params);
		if (preflight._tag === "Rejected") return failPreflight(preflight.error, options.onError);
		return executeFetch(preflight, method, options, body);
	});
}

/** Options the pre-flight checks read; none depends on the response type. */
type PreflightOptions = Pick<
	FetcherOptions,
	| "retries"
	| "retryDelay"
	| "timeout"
	| "deadline"
	| "maxRetryAfter"
	| "maxErrorBodyChars"
	| "maxRedirects"
	| "redactedQueryParams"
	| "baseUrl"
	| "originHeaders"
	| "allowedHosts"
	| "blockedHosts"
>;

/** Result of {@link runPreflight}: a request ready to send, or why it must not be. */
type Preflight =
	| {
			readonly _tag: "Ready";
			readonly target: RequestTarget;
			readonly originEntries: CompiledOriginHeaders;
	  }
	| { readonly _tag: "Rejected"; readonly error: FetcherError };

const rejectPreflight = (message: string, url: string, cause?: unknown): Preflight => ({
	_tag: "Rejected",
	error: new FetcherError(
		message,
		url,
		undefined,
		undefined,
		1,
		cause === undefined ? undefined : { cause },
	),
});

/**
 * Validates the options, builds and resolves the request URL, and applies the
 * host lists, all before any I/O.
 */
const runPreflight = (
	input: string,
	options: PreflightOptions,
	params: QueryParams | undefined,
): Preflight => {
	const { redactedQueryParams, allowedHosts, blockedHosts } = options;
	const safeInput = redactUrl(input, redactedQueryParams);

	const invalidOption = findInvalidNumericOption(options);
	if (invalidOption !== undefined) return rejectPreflight(invalidOption, safeInput);

	const origins = compileOriginHeaders(options.originHeaders);
	if (!origins.ok) {
		return rejectPreflight(
			`Invalid originHeaders key '${redactUrl(origins.key)}': expected a bare http(s) origin such as "https://app.example.com"`,
			safeInput,
		);
	}

	let base: ReturnType<typeof resolveBaseUrl>;
	try {
		base = resolveBaseUrl(options.baseUrl);
	} catch (error) {
		return rejectPreflight("Failed to resolve the base URL", safeInput, error);
	}
	if (!base.ok) return rejectPreflight(`Invalid baseUrl: ${base.reason}`, safeInput);

	const absoluteInput = isAbsoluteHttpUrl(input);
	const url = appendQueryString(
		absoluteInput ? input : joinBaseUrl(base.base, input),
		buildQueryString(params),
	);
	const safeUrl = redactUrl(url, redactedQueryParams);

	const target = resolveRequestTarget(url, base.base, absoluteInput);
	if (target === undefined) return rejectPreflight(`Invalid URL: ${safeUrl}`, safeUrl);

	if (target.checkHosts) {
		// Bun's fetch reads `file:` URLs and every fetch serves `data:` ones. A target
		// off the trusted origin must be http(s) wherever that matters: outside
		// browsers, and whenever host lists or origin headers set a policy (an empty
		// `file:` hostname would otherwise slip past a block-list).
		const { protocol } = target.parsed;
		const policy = hasHostLists(options) || origins.entries.length > 0;
		if (!isHttpProtocol(protocol) && (policy || !hasPageContext())) {
			return rejectPreflight(`URL scheme '${protocol}' is not allowed`, safeUrl);
		}
		const verdict = checkHostPolicy(target.parsed.hostname, allowedHosts, blockedHosts);
		if (verdict !== undefined) {
			const hostname = target.parsed.hostname;
			return rejectPreflight(
				verdict === "blocked"
					? `Host '${hostname}' is blocked`
					: `Host '${hostname}' is not allowed`,
				safeUrl,
			);
		}
	}

	return { _tag: "Ready", target, originEntries: origins.entries };
};

/** Whether either host list has entries. */
const hasHostLists = (options: PreflightOptions): boolean =>
	(options.allowedHosts?.length ?? 0) > 0 || (options.blockedHosts?.length ?? 0) > 0;

/**
 * Chooses how redirects are handled. Origin-scoped headers and host lists need
 * every hop checked, which only works where a manual redirect exposes its
 * target: outside browsers and workers. In a page, a request with origin headers
 * refuses redirects; one with only host lists keeps the browser's own following.
 */
const redirectModeFor = (
	originEntries: CompiledOriginHeaders,
	hostLists: boolean,
): RedirectMode => {
	if (originEntries.length > 0) return hasPageContext() ? "refuse" : "follow";
	return hostLists && !hasPageContext() ? "follow" : "transport";
};

/**
 * Builds the per-attempt hook that checks every request the client sends (the
 * first one and each redirect hop) against the host lists and adds the headers
 * scoped to its origin, or `undefined` when neither applies.
 *
 * The first request is checked again because a custom client's request
 * preprocessing (`prependUrl`, a rewrite) runs after the pre-flight check and
 * can change where it goes. A request on the trusted origin (the base URL's or
 * the page's) of an unchecked relative request remains exempt, as that request
 * was; a placeholder origin used only to parse a relative URL on a server is not
 * trusted. Hops to a scheme other
 * than http(s) are refused, as `fetch` refuses them.
 */
const makePrepare = (
	target: RequestTarget,
	originEntries: CompiledOriginHeaders,
	options: PreflightOptions,
): PrepareRequest | undefined => {
	const checkHosts = hasHostLists(options);
	if (originEntries.length === 0 && !checkHosts) return undefined;
	// Only a real trusted origin (the base URL's, or the page's) is exempt. On a
	// server with `baseUrl: ""` the relative URL was parsed against a placeholder
	// origin that nobody trusts, so every request, the first included, is checked.
	const exemptOrigin = target.checkHosts ? undefined : target.trustedOrigin;
	let sent = 0;
	return (request) => {
		sent++;
		const url = resolveLikeTransport(request.url);
		if (url === undefined) return request;
		if (url.origin !== exemptOrigin) {
			const refusal = refuseTarget(url, sent > 1, options);
			if (refusal !== undefined) return refusal;
		}
		const scoped = headersForOrigin(originEntries, url.origin);
		return scoped === undefined ? request : HttpClientRequest.setHeaders(request, scoped);
	};
};

/** Why `url` must not be requested, worded for a first request or a redirect hop. */
const refuseTarget = (
	url: URL,
	isHop: boolean,
	options: PreflightOptions,
): RedirectRefusal | undefined => {
	if (!isHttpProtocol(url.protocol)) {
		return new RedirectRefusal(
			isHop
				? `Redirect to a '${url.protocol}' URL is not allowed`
				: `URL scheme '${url.protocol}' is not allowed`,
		);
	}
	const verdict = checkHostPolicy(url.hostname, options.allowedHosts, options.blockedHosts);
	if (verdict === undefined) return undefined;
	const outcome = verdict === "blocked" ? "blocked" : "not allowed";
	return new RedirectRefusal(
		isHop
			? `Redirect to host '${url.hostname}' is ${outcome}`
			: `Host '${url.hostname}' is ${outcome}`,
	);
};

/**
 * Explains a redirect response that reached the fetcher unfollowed, when the
 * fetcher was responsible for following it: the hop limit was hit, the
 * `Location` was unusable, or the runtime hid the target.
 *
 * @returns The failure message, or `undefined` when `response` is not such a redirect.
 */
const unfollowedRedirect = (
	response: HttpClientResponse.HttpClientResponse,
	mode: RedirectMode,
	maxRedirects: number,
): string | undefined => {
	if (mode === "transport") return undefined;
	if (response.status === 0) {
		return "Redirect not followed: the runtime hides where it leads, so it cannot be checked";
	}
	if (!isRedirectStatus(response.status)) return undefined;
	const location = HttpHeaders.get(response.headers, "location");
	if (Option.isNone(location)) return undefined;
	if (mode === "refuse") {
		return "Redirect not followed: origin-scoped headers are set and redirects cannot be checked here";
	}
	return resolveLocation(location.value, response.request.url) === undefined
		? "Redirect has an invalid Location header"
		: `Redirect limit reached (maxRedirects: ${maxRedirects})`;
};

const resolveLocation = (location: string, base: string): URL | undefined => {
	try {
		return new URL(location, base);
	} catch {
		return undefined;
	}
};

/** What had arrived when an attempt timed out. */
interface ReceivedHead {
	readonly status: number | undefined;
	readonly retryAfterMs: number | undefined;
}

/**
 * Sends a pre-flighted request: encodes the body, runs the attempts with retry,
 * the deadline and the final `onError`, all inside the sanitised client span.
 */
const executeFetch = <T>(
	preflight: Extract<Preflight, { _tag: "Ready" }>,
	method: HttpMethod,
	options: FetcherOptions<T>,
	body: RequestBody | undefined,
): Effect.Effect<T, FetcherError | FetcherValidationError, HttpClient.HttpClient> => {
	const {
		retries = 0,
		retryDelay = 1_000,
		onError,
		timeout = 10_000,
		deadline: deadlineOption,
		respectRetryAfter = true,
		maxRetryAfter = DEFAULT_MAX_RETRY_AFTER_MS,
		maxErrorBodyChars = DEFAULT_MAX_ERROR_BODY_CHARS,
		maxRedirects = DEFAULT_MAX_REDIRECTS,
		retryOn,
		redactedQueryParams,
		headers = {},
		schema,
		bodyType = "json",
	} = options;
	const { target, originEntries } = preflight;
	const { url, parsed: parsedUrl } = target;
	// `Infinity` means "no deadline": skip the timer instead of arming an endless one.
	const deadline = deadlineOption === Number.POSITIVE_INFINITY ? undefined : deadlineOption;
	const redirectMode = redirectModeFor(originEntries, hasHostLists(options));

	// OpenTelemetry server.* / url.scheme attributes only when the URL is absolute: a
	// relative URL is resolved by the transport, not here.
	const serverAttributes: Record<string, string | number> = isAbsoluteHttpUrl(url)
		? {
				"url.scheme": parsedUrl.protocol.replace(/:$/, ""),
				"server.address": parsedUrl.hostname.replace(/^\[|\]$/g, ""),
				"server.port": parsedUrl.port
					? Number(parsedUrl.port)
					: parsedUrl.protocol === "https:"
						? 443
						: 80,
			}
		: {};

	return Effect.gen(function* () {
		const fiberRedactedNames = yield* UrlParams.CurrentRedactedNames;
		// Everything below that records or reports the URL (errors, our span, and the
		// HttpClient's own client span) goes through these names. The wire URL is
		// never altered.
		const redactedQueryNames: ReadonlyArray<string | RegExp> = [
			...fiberRedactedNames,
			...DEFAULT_REDACTED_QUERY_PARAMS,
			...(redactedQueryParams ?? []),
		];
		const redactedHeaderNames: ReadonlyArray<string | RegExp> = [
			...(yield* HttpHeaders.CurrentRedactedNames),
			...DEFAULT_REDACTED_HEADER_NAMES,
		];
		const safeUrl = redactUrlWithPatterns(url, redactedQueryNames);
		// A fragment is never sent on the wire (the request target excludes it and
		// fetch drops it), so the request carries the URL without it. That also keeps
		// it out of the HttpClient's own span and error messages, whose redaction
		// covers only the query string.
		const wireUrl = stripFragment(url);
		const safeWireUrl = redactUrlWithPatterns(wireUrl, redactedQueryNames);
		const scrub = (message: string): string =>
			scrubUrls(
				message,
				[
					[url, safeUrl],
					[wireUrl, safeWireUrl],
				],
				redactedQueryNames,
			);

		return yield* Effect.gen(function* () {
			const client = yield* HttpClient.HttpClient;
			let attempt = 0;

			let req = buildRequest(method, wireUrl);

			if (body != null && (method === "POST" || method === "PUT" || method === "PATCH")) {
				if (body instanceof FormData) {
					// Real FormData: safe to encode as multipart, regardless of bodyType.
					req = HttpClientRequest.bodyFormData(body)(req);
				} else {
					// `body` is now narrowed to JsonValue. The remaining discriminant is
					// `bodyType`; an exhaustive switch makes adding a future body type a
					// compile error (via assertNever) rather than a silent JSON fallback.
					switch (bodyType) {
						case "form": {
							// bodyType 'form' was requested but the body is not FormData — the old
							// `as FormData` cast lied here. Fail fast rather than send a malformed body.
							const traceId = yield* currentTraceId;
							return yield* failPreflight(
								new FetcherError(
									"bodyType 'form' requires a FormData body",
									safeUrl,
									undefined,
									undefined,
									attempt,
									{ traceId },
								),
								onError,
							);
						}
						case "text": {
							const textBody = typeof body === "object" ? JSON.stringify(body) : String(body);
							req = HttpClientRequest.bodyText(textBody)(req);
							break;
						}
						case "json":
							req = yield* pipe(
								HttpClientRequest.bodyJson(body)(req),
								Effect.catch((error: unknown) =>
									Effect.flatMap(currentTraceId, (traceId) =>
										failPreflight(
											new FetcherError(
												`Failed to serialize request body: ${safeStringify(error)}`,
												safeUrl,
												undefined,
												undefined,
												attempt,
												{ traceId },
											),
											onError,
										),
									),
								),
							);
							break;
						default:
							return assertNever(bodyType);
					}
				}
			}

			req = HttpClientRequest.setHeaders(headers)(req);

			const retryPolicy: RetryPolicy = {
				retries,
				retryDelay,
				respectRetryAfter,
				maxRetryAfter,
				retryOn,
				method,
			};
			// The most recent attempt failure, kept so a deadline error can report what
			// the server actually said instead of discarding it.
			let lastFailure: FetcherError | FetcherValidationError | undefined;

			const failAttempt = (
				message: string,
				status: number | undefined,
				responseHeaders: HttpHeaders.Headers | undefined,
			): Effect.Effect<never, FetcherError> =>
				Effect.flatMap(resolveTraceId(responseHeaders), (traceId) =>
					Effect.fail(
						asFinal(new FetcherError(message, safeUrl, status, undefined, attempt, { traceId })),
					),
				);

			const executeRequest: Effect.Effect<T, FetcherError | FetcherValidationError, never> =
				Effect.gen(function* () {
					attempt++;
					if (attempt > 1) {
						yield* Effect.annotateCurrentSpan({ "http.request.resend_count": attempt - 1 });
					}

					// A fresh client per attempt: the hop counter in `prepare` restarts. Its
					// requests belong to the attempt's scope (see `Effect.scoped` below).
					const sender = HttpClient.withScope(
						clientForMode(
							client,
							redirectMode,
							maxRedirects,
							makePrepare(target, originEntries, options),
						),
					);

					// The per-attempt timeout bounds headers AND body: a server that sends
					// headers and then stalls the body must still fail the attempt.
					let received: ReceivedHead = { status: undefined, retryAfterMs: undefined };
					let receivedHeaders: HttpHeaders.Headers | undefined;
					const rawData: unknown = yield* pipe(
						pipe(
							executeWithRedirectMode(sender, req, redirectMode).pipe(
								Effect.provideService(UrlParams.CurrentRedactedNames, redactedQueryNames),
								Effect.provideService(HttpHeaders.CurrentRedactedNames, redactedHeaderNames),
							),
							Effect.catch(
								(error): Effect.Effect<HttpClientResponse.HttpClientResponse, FetcherError> => {
									if (error instanceof FetcherError) return Effect.fail(error);
									// A 3xx that is not a redirect, carried past the follower.
									const held = heldResponseOf(error);
									if (held !== undefined) return Effect.succeed(held);
									const refusal = redirectRefusalOf(error);
									if (refusal !== undefined)
										return failAttempt(refusal.message, undefined, undefined);

									return Effect.flatMap(currentTraceId, (traceId) =>
										Effect.fail(
											new FetcherError(
												scrub(error instanceof Error ? error.message : String(error)),
												safeUrl,
												undefined,
												undefined,
												attempt,
												{ traceId },
											),
										),
									);
								},
							),
							Effect.flatMap((response) =>
								Effect.gen(function* () {
									const unfollowed = unfollowedRedirect(response, redirectMode, maxRedirects);
									if (unfollowed !== undefined) {
										// Its body is never read: release the connection now.
										yield* releaseBody(response);
										return yield* failAttempt(
											unfollowed,
											response.status === 0 ? undefined : response.status,
											response.headers,
										);
									}
									receivedHeaders = response.headers;
									const retryAfterMs = yield* parseRetryAfterMs(response);
									if (response.status < 200 || response.status >= 300) {
										received = { status: response.status, retryAfterMs };
									}
									return yield* parseResponse(
										response,
										safeUrl,
										attempt,
										retryAfterMs,
										maxErrorBodyChars,
									);
								}),
							),
							// When the attempt ends (parsed, failed or timed out), every response it
							// received, redirect hops included, is released on any HttpClient
							// backend, not only those whose bodies `releaseBody` can cancel.
							Effect.scoped,
						),
						(eff) => withTimeout(eff, timeout, safeUrl, attempt, () => received),
					);

					const traceId = yield* resolveTraceId(receivedHeaders);

					const validatedData: T = yield* validateResponse(
						rawData,
						attempt,
						safeUrl,
						schema,
						onError,
						traceId,
					);

					return validatedData;
				});

			const deadlineFailure = Effect.gen(function* () {
				const traceId = yield* currentTraceId;
				yield* Effect.annotateCurrentSpan({
					"resq.http.deadline_exceeded": true,
					"resq.http.deadline_ms": deadline,
				});
				const last =
					lastFailure !== undefined && isFetcherError(lastFailure) ? lastFailure : undefined;
				return yield* Effect.fail(
					new FetcherError(
						"Request exceeded deadline",
						safeUrl,
						last?.status,
						last?.responseData,
						attempt,
						{ traceId, retryAfterMs: last?.retryAfterMs, cause: lastFailure },
					),
				);
			});

			// Manual retry loop rather than `Effect.retry`: the decision to wait needs the
			// failed attempt's `Retry-After`, the remaining deadline and the final delay
			// together, so a wait that cannot fit fails immediately instead of sleeping.
			const attemptWithRetries = (
				retriesDone: number,
				deadlineAt: number | undefined,
			): Effect.Effect<T, FetcherError | FetcherValidationError> =>
				executeRequest.pipe(
					Effect.catch((error) => {
						lastFailure = error;
						return Effect.flatMap(Clock.currentTimeMillis, (now) => {
							const decision = decideRetry(error, retriesDone, retryPolicy, now, deadlineAt);
							switch (decision._tag) {
								case "Stop":
									return Effect.fail(error);
								case "DeadlineExceeded":
									return deadlineFailure;
								case "Wait":
									return Effect.sleep(Duration.millis(decision.delayMs)).pipe(
										Effect.flatMap(() => attemptWithRetries(retriesDone + 1, deadlineAt)),
									);
								default:
									return assertNever(decision);
							}
						});
					}),
				);

			const retried = Effect.flatMap(Clock.currentTimeMillis, (startedAt) =>
				attemptWithRetries(0, deadline === undefined ? undefined : startedAt + deadline),
			);

			const bounded =
				deadline === undefined
					? retried
					: retried.pipe(
							Effect.timeoutOption(Duration.millis(deadline)),
							Effect.flatMap(
								Option.match({
									onNone: () => deadlineFailure,
									onSome: Effect.succeed,
								}),
							),
						);

			return yield* bounded.pipe(
				Effect.catch(
					(
						error: FetcherError | FetcherValidationError,
					): Effect.Effect<never, FetcherError | FetcherValidationError> => {
						if (onError) onError(error);
						return Effect.fail(error);
					},
				),
				Effect.tapError((error) =>
					Effect.annotateCurrentSpan({
						"error.type":
							isFetcherError(error) && error.status !== undefined
								? String(error.status)
								: error._tag,
					}),
				),
			);
		}).pipe(
			withSanitizedSpan(method, {
				kind: "client",
				attributes: {
					"http.request.method": method,
					"url.full": safeUrl,
					...serverAttributes,
				},
			}),
		);
	});
};

export function get<T = unknown>(
	url: string,
	options?: FetcherOptions<T>,
	params?: QueryParams,
): Effect.Effect<T, FetcherError | FetcherValidationError, HttpClient.HttpClient>;

export function get<S extends SyncSchema<Schema.Schema.Type<S>>>(
	url: string,
	options: FetcherOptions<Schema.Schema.Type<S>> & { schema: S },
	params?: QueryParams,
): Effect.Effect<
	Schema.Schema.Type<S>,
	FetcherError | FetcherValidationError,
	HttpClient.HttpClient
>;

/**
 * Issue an HTTP GET. Convenience wrapper around {@link fetcher}.
 *
 * @example Untyped
 * ```ts
 * const data = yield* get<User[]>("/api/users");
 * ```
 *
 * @example Schema-validated
 * ```ts
 * const users = yield* get("/api/users", { schema: UserListSchema });
 * ```
 */
export function get<T = unknown>(url: string, options?: FetcherOptions<T>, params?: QueryParams) {
	return fetcher<T>(url, "GET", options, params);
}

export function post<T = unknown>(
	url: string,
	body?: RequestBody,
	options?: FetcherOptions<T>,
	params?: QueryParams,
): Effect.Effect<T, FetcherError | FetcherValidationError, HttpClient.HttpClient>;

export function post<S extends SyncSchema<Schema.Schema.Type<S>>>(
	url: string,
	body: RequestBody,
	options: FetcherOptions<Schema.Schema.Type<S>> & { schema: S },
	params?: QueryParams,
): Effect.Effect<
	Schema.Schema.Type<S>,
	FetcherError | FetcherValidationError,
	HttpClient.HttpClient
>;

/**
 * Issue an HTTP POST with a JSON body (or text/form when overridden
 * via `options.bodyType`). Convenience wrapper around {@link fetcher}.
 *
 * @example
 * ```ts
 * const created = yield* post<User>("/api/users", { name: "Alice" });
 * ```
 */
export function post<T = unknown>(
	url: string,
	body?: RequestBody,
	options?: FetcherOptions<T>,
	params?: QueryParams,
) {
	return fetcher<T>(url, "POST", options, params, body);
}

export function put<T = unknown>(
	url: string,
	body?: RequestBody,
	options?: FetcherOptions<T>,
	params?: QueryParams,
): Effect.Effect<T, FetcherError | FetcherValidationError, HttpClient.HttpClient>;

export function put<S extends SyncSchema<Schema.Schema.Type<S>>>(
	url: string,
	body: RequestBody,
	options: FetcherOptions<Schema.Schema.Type<S>> & { schema: S },
	params?: QueryParams,
): Effect.Effect<
	Schema.Schema.Type<S>,
	FetcherError | FetcherValidationError,
	HttpClient.HttpClient
>;

/**
 * Issue an HTTP PUT (full-resource replace). Convenience wrapper
 * around {@link fetcher}.
 */
export function put<T = unknown>(
	url: string,
	body?: RequestBody,
	options?: FetcherOptions<T>,
	params?: QueryParams,
) {
	return fetcher<T>(url, "PUT", options, params, body);
}

export function patch<T = unknown>(
	url: string,
	body?: RequestBody,
	options?: FetcherOptions<T>,
	params?: QueryParams,
): Effect.Effect<T, FetcherError | FetcherValidationError, HttpClient.HttpClient>;

export function patch<S extends SyncSchema<Schema.Schema.Type<S>>>(
	url: string,
	body: RequestBody,
	options: FetcherOptions<Schema.Schema.Type<S>> & { schema: S },
	params?: QueryParams,
): Effect.Effect<
	Schema.Schema.Type<S>,
	FetcherError | FetcherValidationError,
	HttpClient.HttpClient
>;

/**
 * Issue an HTTP PATCH (partial update). Convenience wrapper around
 * {@link fetcher}.
 */
export function patch<T = unknown>(
	url: string,
	body?: RequestBody,
	options?: FetcherOptions<T>,
	params?: QueryParams,
) {
	return fetcher<T>(url, "PATCH", options, params, body);
}

export function del<T = unknown>(
	url: string,
	options?: FetcherOptions<T>,
	params?: QueryParams,
): Effect.Effect<T, FetcherError | FetcherValidationError, HttpClient.HttpClient>;

export function del<S extends SyncSchema<Schema.Schema.Type<S>>>(
	url: string,
	options: FetcherOptions<Schema.Schema.Type<S>> & { schema: S },
	params?: QueryParams,
): Effect.Effect<
	Schema.Schema.Type<S>,
	FetcherError | FetcherValidationError,
	HttpClient.HttpClient
>;

/**
 * Issue an HTTP DELETE. Named `del` because `delete` is a reserved
 * keyword. Convenience wrapper around {@link fetcher}.
 */
export function del<T = unknown>(url: string, options?: FetcherOptions<T>, params?: QueryParams) {
	return fetcher<T>(url, "DELETE", options, params);
}

export function options<T = unknown>(
	url: string,
	options?: FetcherOptions<T>,
	params?: QueryParams,
): Effect.Effect<T, FetcherError | FetcherValidationError, HttpClient.HttpClient>;

export function options<S extends SyncSchema<Schema.Schema.Type<S>>>(
	url: string,
	options: FetcherOptions<Schema.Schema.Type<S>> & { schema: S },
	params?: QueryParams,
): Effect.Effect<
	Schema.Schema.Type<S>,
	FetcherError | FetcherValidationError,
	HttpClient.HttpClient
>;

/**
 * Issue an HTTP OPTIONS. Used for CORS pre-flight discovery and
 * server-supported-method probes. Convenience wrapper around
 * {@link fetcher}.
 */
export function options<T = unknown>(
	url: string,
	options?: FetcherOptions<T>,
	params?: QueryParams,
) {
	return fetcher<T>(url, "OPTIONS", options, params);
}

export function head<T = unknown>(
	url: string,
	options?: FetcherOptions<T>,
	params?: QueryParams,
): Effect.Effect<T, FetcherError | FetcherValidationError, HttpClient.HttpClient>;

export function head<S extends SyncSchema<Schema.Schema.Type<S>>>(
	url: string,
	options: FetcherOptions<Schema.Schema.Type<S>> & { schema: S },
	params?: QueryParams,
): Effect.Effect<
	Schema.Schema.Type<S>,
	FetcherError | FetcherValidationError,
	HttpClient.HttpClient
>;

/**
 * Issue an HTTP HEAD (response headers only, no body). Convenience
 * wrapper around {@link fetcher}.
 *
 * Useful for cache validation, content-length probing, or existence
 * checks without the body transfer cost.
 */
export function head<T = unknown>(url: string, options?: FetcherOptions<T>, params?: QueryParams) {
	return fetcher<T>(url, "HEAD", options, params);
}

/**
 * Build a paginated-list schema:
 *
 * ```
 * { data: T[], pagination: { page, pageSize, total, totalPages } }
 * ```
 *
 * Pass to `options.schema` to validate paginated endpoints in a
 * single declarative call.
 *
 * @typeParam S - Item schema. Any schema is accepted (including one typed only as
 * `Schema.Schema<T>`, as before). The result is typed from the argument: a service-free
 * `Schema.Codec<T, E>` yields a result usable with `Schema.decodeUnknown*` and the fetcher
 * `schema` option, while a bare `Schema.Schema<T>` keeps its erased encoded/services types.
 * The earlier explicit form, `createPaginatedSchema<Item>(ItemSchema)`, still type-checks
 * through a compatibility overload.
 *
 * @example
 * ```ts
 * const Page = createPaginatedSchema(UserSchema);
 * const page = yield* get("/api/users?page=1", { schema: Page });
 * ```
 */
export function createPaginatedSchema<S extends Schema.Top>(itemSchema: S): PaginatedSchema<S>;
export function createPaginatedSchema<T>(
	itemSchema: Schema.Schema<T>,
): PaginatedSchema<Schema.Schema<T>>;
export function createPaginatedSchema(itemSchema: Schema.Top): PaginatedSchema<Schema.Top> {
	return buildPaginatedSchema(itemSchema);
}

const buildPaginatedSchema = <S extends Schema.Top>(itemSchema: S) =>
	Schema.Struct({
		data: Schema.Array(itemSchema),
		pagination: Schema.Struct({
			page: Schema.Number,
			pageSize: Schema.Number,
			total: Schema.Number,
			totalPages: Schema.Number,
		}),
	});

/** Schema returned by {@link createPaginatedSchema} for an item schema `S`. */
export type PaginatedSchema<S extends Schema.Top> = ReturnType<typeof buildPaginatedSchema<S>>;

/**
 * Build an envelope schema:
 *
 * ```
 * { success: boolean, data: T, message?: string, errors?: string[] }
 * ```
 *
 * Use as the response schema for endpoints that wrap their payload
 * in a uniform success/error envelope.
 *
 * @typeParam S - Data schema. Any schema is accepted (including one typed only as
 * `Schema.Schema<T>`, as before). The result is typed from the argument: a service-free
 * `Schema.Codec<T, E>` yields a result usable with `Schema.decodeUnknown*` and the fetcher
 * `schema` option, while a bare `Schema.Schema<T>` keeps its erased encoded/services types.
 * The earlier explicit form, `createApiResponseSchema<User>(UserSchema)`, still type-checks
 * through a compatibility overload.
 */
export function createApiResponseSchema<S extends Schema.Top>(dataSchema: S): ApiResponseSchema<S>;
export function createApiResponseSchema<T>(
	dataSchema: Schema.Schema<T>,
): ApiResponseSchema<Schema.Schema<T>>;
export function createApiResponseSchema(dataSchema: Schema.Top): ApiResponseSchema<Schema.Top> {
	return buildApiResponseSchema(dataSchema);
}

const buildApiResponseSchema = <S extends Schema.Top>(dataSchema: S) =>
	Schema.Struct({
		success: Schema.Boolean,
		data: dataSchema,
		message: Schema.optional(Schema.String),
		errors: Schema.optional(Schema.Array(Schema.String)),
	});

/** Schema returned by {@link createApiResponseSchema} for a data schema `S`. */
export type ApiResponseSchema<S extends Schema.Top> = ReturnType<typeof buildApiResponseSchema<S>>;

//#endregion
