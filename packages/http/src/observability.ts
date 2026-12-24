/**
 * Copyright 2026 ResQ Systems, Inc.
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
 * @fileoverview HTTP observability and redaction utilities built on Effect v4's
 * `Headers.CurrentRedactedNames` and `UrlParams.CurrentRedactedNames` context
 * references. Prevents credentials, tokens, and signed URL parameters from
 * leaking into traces, error messages, and logs.
 *
 * @module @resq-systems/http/observability
 */

import { Effect, Layer } from "effect";
import { Headers, UrlParams } from "effect/http";

//#region Types

/**
 * Configuration for {@link createHttpRedactionLayer}.
 *
 * Supplied patterns are appended to Effect's built-in redaction defaults rather
 * than replacing them, so standard secrets (`authorization`, `cookie`,
 * `x-api-key`, `X-Amz-Signature`, etc.) remain redacted automatically.
 */
export interface HttpRedactionOptions {
	/** Additional header names or regexes to redact in Effect HTTP inspection and spans. */
	readonly headers?: ReadonlyArray<string | RegExp>;
	/** Additional query-parameter names or regexes to redact in URLs, spans, and errors. */
	readonly queryParams?: ReadonlyArray<string | RegExp>;
}

//#endregion

//#region Constants

/**
 * Default header name patterns redacted by {@link httpRedactionLayer} in
 * addition to Effect's built-in defaults (`authorization`, `cookie`,
 * `set-cookie`, `x-api-key`).
 */
export const DEFAULT_REDACTED_HEADER_NAMES: ReadonlyArray<string | RegExp> = Object.freeze([
	/signature/i,
	/token/i,
	/secret/i,
	/key/i,
	/auth/i,
	"dpop",
]);

/**
 * Default query-parameter (and URL-fragment parameter) redaction rules, applied in
 * error URLs, span attributes, and {@link httpRedactionLayer}.
 *
 * Matching is case-insensitive and substring-based, so it covers the many
 * spellings credentials take in the wild (`password`, `client_secret`,
 * `x-api-key`, `Authorization`, `oauth_verifier`, `sessionId`, `jwt`, ...)
 * rather than a closed list of names. Short, collision-prone names (`key`,
 * `sig`, `code`, `sid`, `otp`, `state`, `challenge`) match exactly. Any name
 * ending in `key` (`apiKey`, `licenseKey`, `signing_key`) is redacted.
 *
 * Only parameter names are matched. A secret nested inside another value (a
 * callback URL in `?next=`), a path parameter (`;jsessionid=`) or a pair with no
 * name (`?=value`) is not redacted; pass a pattern of your own for those.
 *
 * Redaction only affects what is logged, traced, or placed in errors; the request
 * on the wire is never altered, so these rules deliberately err on the side of
 * over-redacting.
 */
export const DEFAULT_REDACTED_QUERY_PARAMS: ReadonlyArray<string | RegExp> = Object.freeze([
	/token/i,
	/secret/i,
	/passw/i,
	/pwd/i,
	/api[_-]?key/i,
	/access[_-]?key/i,
	/key$/i,
	/auth/i,
	/credential/i,
	/session/i,
	/jwt/i,
	/bearer/i,
	/signature/i,
	/private/i,
	/^(?:key|sig|code|sid|otp|state|challenge|dpop)$/i,
	// Effect's OpenTelemetry `url.full` defaults, kept explicit for readers.
	"X-Amz-Signature",
	"X-Amz-Credential",
	"X-Amz-Security-Token",
	"AWSAccessKeyId",
	"X-Goog-Signature",
	"X-Goog-Credential",
]);

const EVERY_PARAM_PATTERN: ReadonlyArray<RegExp> = Object.freeze([/^/]);

//#endregion

//#region Internals

const decodeParamName = (name: string): string => {
	if (!name.includes("%") && !name.includes("+")) return name;
	try {
		return decodeURIComponent(name.replace(/\+/g, " "));
	} catch {
		return name;
	}
};

/** Redacts `key=value` pairs in a `&`-separated string; parts without `=` are kept. */
const redactPairs = (pairs: string, patterns: ReadonlyArray<string | RegExp>): string =>
	pairs
		.split("&")
		.map((part) => {
			const eq = part.indexOf("=");
			return eq !== -1 && UrlParams.isRedactedName(decodeParamName(part.slice(0, eq)), patterns)
				? `${part.slice(0, eq + 1)}REDACTED`
				: part;
		})
		.join("&");

/**
 * Redacts a URL fragment. A fragment that carries `key=value` pairs (OAuth
 * implicit-flow responses, hash-routed `#/path?token=...`) is redacted like a
 * query string; a plain anchor such as `section` is returned unchanged.
 */
const redactFragment = (fragment: string, patterns: ReadonlyArray<string | RegExp>): string => {
	const routeQuery = fragment.indexOf("?");
	if (routeQuery !== -1) {
		return `${fragment.slice(0, routeQuery + 1)}${redactPairs(fragment.slice(routeQuery + 1), patterns)}`;
	}
	return redactPairs(fragment, patterns);
};

/**
 * Redacts userinfo, query values, and fragment values of `url` whose names match
 * `patterns` (strings: exact, case-insensitive; RegExps: tested against the
 * decoded name). Shared by every redaction path so the query and the fragment
 * always follow the same rules.
 *
 * @internal
 */
export function redactUrlWithPatterns(
	url: string,
	patterns: ReadonlyArray<string | RegExp>,
): string {
	const hash = url.indexOf("#");
	if (hash === -1) return UrlParams.redactUrl(url, patterns);
	const base = UrlParams.redactUrl(url.slice(0, hash), patterns);
	return `${base}#${redactFragment(url.slice(hash + 1), patterns)}`;
}

/**
 * Where a `Link` span opened at `start` (its `<` or `"`) ends: the index of its
 * closing `>` or `"` (a quoted-pair escape skipped), or the end of `value`.
 */
const linkSpanEnd = (value: string, start: number): number => {
	const close = value[start] === "<" ? ">" : '"';
	let index = start + 1;
	while (index < value.length && value[index] !== close) {
		if (close === '"' && value[index] === "\\") index++;
		index++;
	}
	return Math.min(index, value.length);
};

/**
 * `text` with each whitespace-separated word redacted by
 * {@link redactUrlWithPatterns}: a URL holds no whitespace, so a URL in prose
 * is redacted on its own, not read as part of a query that began earlier.
 */
const redactWords = (text: string, patterns: ReadonlyArray<string | RegExp>): string =>
	text
		.split(/(\s+)/)
		.map((part) => redactUrlWithPatterns(part, patterns))
		.join("");

/**
 * A `Link` header with every URL in it redacted. The header is cut into
 * `<...>` targets, quoted values (an `anchor` holds a URL; a quoted-pair escape
 * does not end one) and the text between them, and every word of every piece is
 * redacted as a URL, so a URL is redacted wherever a malformed header puts it.
 * A span with no end runs to the end of the header. Redacting text that is not
 * a URL leaves it as it is.
 * @internal
 */
export function redactLinkHeader(value: string, patterns: ReadonlyArray<string | RegExp>): string {
	let redacted = "";
	let textStart = 0;
	let index = 0;
	while (index < value.length) {
		const char = value[index];
		if (char !== "<" && char !== '"') {
			index++;
			continue;
		}
		const end = linkSpanEnd(value, index);
		redacted += redactWords(value.slice(textStart, index), patterns);
		redacted += `${char}${redactWords(value.slice(index + 1, end), patterns)}`;
		if (end < value.length) redacted += value[end];
		index = end + 1;
		textStart = index;
	}
	return redacted + redactWords(value.slice(textStart), patterns);
}

//#endregion

//#region Public API

/**
 * Redact userinfo (`user:pass@`) and sensitive query-parameter values from a
 * URL string for safe inclusion in error messages, logs, and trace attributes.
 *
 * Applies {@link DEFAULT_REDACTED_QUERY_PARAMS} together with any caller-supplied
 * `extraPatterns`. Non-matching parameters and the rest of the URL are preserved
 * verbatim.
 *
 * @param url - Raw URL or relative path (possibly containing credentials or query parameters).
 * @param extraPatterns - Additional query-parameter names or regexes to redact.
 * @returns The URL string with matching query values replaced by `REDACTED` and
 *   userinfo replaced by `REDACTED:REDACTED`.
 * @example
 * ```ts
 * redactUrl("https://api.example.com/v1/items?api_key=sk_live_123&page=2");
 * // → "https://api.example.com/v1/items?api_key=REDACTED&page=2"
 * ```
 */
export function redactUrl(url: string, extraPatterns?: ReadonlyArray<string | RegExp>): string {
	const patterns =
		extraPatterns && extraPatterns.length > 0
			? [...DEFAULT_REDACTED_QUERY_PARAMS, ...extraPatterns]
			: DEFAULT_REDACTED_QUERY_PARAMS;
	return redactUrlWithPatterns(url, patterns);
}

/**
 * Redact userinfo and **every** query-parameter value in a URL string, regardless
 * of parameter name.
 *
 * Useful for operator-configured webhook or callback URLs where credentials may
 * live under an arbitrary parameter name.
 *
 * @param url - Raw URL or relative path.
 * @returns The URL string with all query values replaced by `REDACTED`.
 * @example
 * ```ts
 * redactAllUrlParams("https://hooks.example.com/cb?custom=secret&id=42");
 * // → "https://hooks.example.com/cb?custom=REDACTED&id=REDACTED"
 * ```
 */
export function redactAllUrlParams(url: string): string {
	return redactUrlWithPatterns(url, EVERY_PARAM_PATTERN);
}

/**
 * Provide `UrlParams.CurrentRedactedNames` matching every query parameter for
 * the duration of an Effect, ensuring every query value in outgoing requests,
 * spans, and errors is redacted.
 *
 * @template A - Effect success type.
 * @template E - Effect error type.
 * @template R - Effect environment requirements.
 * @param effect - The Effect to run with full query-parameter redaction enabled.
 * @returns A new Effect with all URL query values redacted in telemetry and errors.
 */
export function redactingEveryUrlParam<A, E, R>(
	effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> {
	return Effect.provideService(effect, UrlParams.CurrentRedactedNames, EVERY_PARAM_PATTERN);
}

/**
 * Build an Effect `Layer` that extends `Headers.CurrentRedactedNames` and
 * `UrlParams.CurrentRedactedNames` with {@link DEFAULT_REDACTED_HEADER_NAMES},
 * {@link DEFAULT_REDACTED_QUERY_PARAMS}, and any caller-supplied patterns.
 *
 * Providing this layer ensures Effect's `HttpClient` tracing, logging, and
 * inspection automatically scrub sensitive headers and query parameters.
 *
 * @param options - Optional extra header and query-parameter patterns to redact.
 * @returns A `Layer` configuring both header and URL-parameter redaction.
 * @example
 * ```ts
 * import { createHttpRedactionLayer, get } from "@resq-systems/http";
 * import { Effect } from "effect";
 *
 * const redaction = createHttpRedactionLayer({
 *   headers: ["x-internal-session"],
 *   queryParams: ["wsTicket"],
 * });
 * const program = get("/api/me").pipe(Effect.provide(redaction));
 * ```
 */
export function createHttpRedactionLayer(options: HttpRedactionOptions = {}): Layer.Layer<never> {
	const extraHeaders = options.headers ?? [];
	const extraQueryParams = options.queryParams ?? [];

	return Layer.mergeAll(
		Layer.effect(
			Headers.CurrentRedactedNames,
			Effect.map(Headers.CurrentRedactedNames, (names) => [
				...names,
				...DEFAULT_REDACTED_HEADER_NAMES,
				...extraHeaders,
			]),
		),
		Layer.effect(
			UrlParams.CurrentRedactedNames,
			Effect.map(UrlParams.CurrentRedactedNames, (names) => [
				...names,
				...DEFAULT_REDACTED_QUERY_PARAMS,
				...extraQueryParams,
			]),
		),
	);
}

/**
 * Pre-configured Effect `Layer` applying {@link DEFAULT_REDACTED_HEADER_NAMES}
 * and {@link DEFAULT_REDACTED_QUERY_PARAMS} on top of Effect's built-in defaults.
 */
export const httpRedactionLayer: Layer.Layer<never> = createHttpRedactionLayer();

//#endregion
