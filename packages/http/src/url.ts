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
 * @fileoverview URL resolution and host policy for the fetcher. Joins a request
 * path to its base URL, appends query parameters without disturbing an existing
 * query or fragment, resolves every request once so the host allow/block lists,
 * origin-scoped headers and redirect checks all judge the same URL, and matches
 * request origins exactly.
 *
 * @module @resq-systems/http/url
 */

//#region Types

/**
 * A host-matching pattern for the SSRF allow/block lists
 * (`FetcherOptions.allowedHosts`, `FetcherOptions.blockedHosts`).
 *
 * Either an exact hostname (`"api.example.com"`) or a wildcard-subdomain
 * pattern (`` `*.example.com` ``).
 *
 * The two members document the supported shapes, but this is **not** a
 * compile-time SSRF guarantee: `Lowercase<string>` evaluates to `string`, so
 * the union widens to `string` and does not reject uppercase or otherwise
 * malformed literals at the type level. Case-insensitive matching and host
 * normalization are enforced at **runtime** (both the pattern and the request
 * host are lowercased before comparing), so an entry like `"API.example.com"`
 * still matches correctly.
 */
export type HostPattern = Lowercase<string> | `*.${string}`;

/**
 * Where relative request paths are resolved: an absolute `http(s)` URL, or a
 * function evaluated each time a request runs (never when the effect is built).
 *
 * - A string, or a function's string result, is used as given (trailing slashes
 *   removed). `""` keeps relative paths relative, even on the server.
 * - A function returning `undefined` falls back to the default resolution: the
 *   page's origin in a browser page or web worker (no prefix where the origin is
 *   opaque or not http(s)); otherwise `VITE_SITE_URL`, then `SITE_URL`, then
 *   `http://localhost:5173`.
 *
 * Anything else, such as a value without an `http://` or `https://` scheme, fails
 * the request before it is sent.
 */
export type BaseUrl = string | (() => string | undefined);

/**
 * Request headers attached only when the request's origin equals the key.
 *
 * Keys are bare origins (`"https://app.example.com"`, optionally with a port and a
 * trailing `/`). They are compared as WHATWG origins, so scheme and host case,
 * IDN spelling and default ports are normalised, while a different scheme, port,
 * subdomain or a trailing-dot host never matches. A key with a path, query,
 * fragment or credentials fails the request before it is sent. Header values are
 * never included in error messages.
 */
export type OriginHeaders = Readonly<Record<string, Readonly<Record<string, string>>>>;

/**
 * A request resolved once, before any I/O, so every check judges the same URL.
 */
export interface RequestTarget {
	/**
	 * The request URL as built, fragment included: absolute, or still relative in
	 * a browser where no base applies. Used for display and redaction.
	 */
	readonly url: string;
	/**
	 * {@link url} parsed as the HttpClient will parse it, or against a placeholder
	 * origin when the transport could not resolve it either.
	 */
	readonly parsed: URL;
	/**
	 * Origin that relative paths resolve against: the base URL's origin, otherwise
	 * the page origin in a browser, otherwise `undefined`.
	 */
	readonly trustedOrigin: string | undefined;
	/**
	 * Whether the host allow/block lists apply. Always for an absolute input; for
	 * a relative input only when it resolved off the trusted origin (for example
	 * `//evil.com/x` in a browser).
	 */
	readonly checkHosts: boolean;
}

//#endregion

//#region Query & base URL

/** Origin used to parse a relative URL when neither a base URL nor a page URL is known. */
const PLACEHOLDER_ORIGIN = "http://localhost";

/** Fallback base URL on the server when neither env variable is set. */
const DEFAULT_SERVER_BASE_URL = "http://localhost:5173";

/**
 * Removes every trailing `char` in linear time. A `/x+$/` regex backtracks
 * quadratically on a long run of `x` followed by something else, and these
 * strings come from callers.
 */
const trimTrailing = (value: string, char: string): string => {
	let end = value.length;
	while (end > 0 && value[end - 1] === char) end--;
	return end === value.length ? value : value.slice(0, end);
};

/** Whether `input` names its own `http:`/`https:` scheme (case-insensitive, any slashes). */
export const isAbsoluteHttpUrl = (input: string): boolean => /^https?:/i.test(input);

const SCHEME_START = /^[A-Za-z]$/;
const SCHEME_CHAR = /^[A-Za-z0-9+.-]$/;

/**
 * The scheme `input` names, lowercased, read as the URL parser reads it: leading
 * C0 controls and spaces are skipped (trailing ones cannot hold the `:`) and
 * every tab or newline is ignored, then a letter followed by letters, digits, `+`, `-` or `.` up to a
 * `:`. So `users:search` names `users`, while `/users:search`,
 * `./users:search` and `v1/items:batchGet` name none.
 *
 * @returns The scheme without its `:`, or `undefined` when `input` names none
 *   (a relative reference) or is not a string.
 * @internal
 */
export const namedScheme = (input: unknown): string | undefined => {
	if (typeof input !== "string") return undefined;
	// Trailing controls and spaces need no trimming: the scheme ends at the first
	// `:`, and a space or control character before it means there is none.
	let start = 0;
	while (start < input.length && input.charCodeAt(start) <= 0x20) start++;
	let scheme = "";
	for (let index = start; index < input.length; index++) {
		const char = input.charAt(index);
		if (char === "\t" || char === "\n" || char === "\r") continue;
		if (char === ":") return scheme === "" ? undefined : scheme.toLowerCase();
		if (!(scheme === "" ? SCHEME_START : SCHEME_CHAR).test(char)) return undefined;
		scheme += char;
	}
	return undefined;
};

/** Whether a parsed URL's `protocol` is `http:` or `https:`. */
export const isHttpProtocol = (protocol: string): boolean =>
	protocol === "http:" || protocol === "https:";

/** Index where the fragment starts, or the string length when there is none. */
const fragmentStart = (url: string): number => {
	const index = url.indexOf("#");
	return index === -1 ? url.length : index;
};

/**
 * Appends an already-serialised query string to `url`: before any fragment, and
 * joined with `&` when the URL already carries a query.
 *
 * @param url - Absolute or relative URL, optionally with a query and a fragment.
 * @param queryString - Serialised `key=value` pairs without a leading `?`.
 * @returns The URL with the pairs added; `url` unchanged when `queryString` is empty.
 */
export const appendQueryString = (url: string, queryString: string): string => {
	if (queryString === "") return url;
	const cut = fragmentStart(url);
	const head = url.slice(0, cut);
	const fragment = url.slice(cut);
	const separator = !head.includes("?") ? "?" : head.endsWith("?") || head.endsWith("&") ? "" : "&";
	return `${head}${separator}${queryString}${fragment}`;
};

/** Removes the fragment, which is never sent on the wire. */
export const stripFragment = (url: string): string => url.slice(0, fragmentStart(url));

/**
 * Reads the site URL from the environment without assuming `process` exists, so
 * the fetcher runs in browsers, workers and edge runtimes.
 *
 * Each variable is written out as `process.env.NAME`: bundlers substitute that
 * exact expression at build time (Vite `define`, webpack `DefinePlugin`,
 * `bun build --define`), and a computed `process.env[name]` would defeat them.
 * Where neither substitution nor `process` exists, the read throws and is
 * treated as unset.
 */
const siteUrlFromEnv = (): string | undefined => {
	try {
		return process.env.VITE_SITE_URL || process.env.SITE_URL || undefined;
	} catch {
		return undefined;
	}
};

const canParse = (url: string): boolean => {
	try {
		new URL(url);
		return true;
	} catch {
		return false;
	}
};

/**
 * The page's origin, the default base for relative paths in a browser page or
 * web worker. `undefined` where `location` has no origin to join: an opaque one
 * (`"null"`, for `file:` pages and sandboxed frames), one that is not http(s)
 * (an extension page), or a `location` that cannot be read. Relative paths then
 * stay relative, for the transport to resolve against the page.
 */
const pageOriginBase = (): string | undefined => {
	try {
		const origin: unknown = globalThis.location?.origin;
		return typeof origin === "string" && isAbsoluteHttpUrl(origin) && canParse(origin)
			? origin
			: undefined;
	} catch {
		return undefined;
	}
};

/**
 * The base URL used when no {@link BaseUrl} option applies: the page's origin in
 * a browser page or web worker (none where it has no http(s) origin, see
 * {@link pageOriginBase}), else the site URL from the environment.
 */
const defaultBaseUrl = (): string => {
	if (globalThis.window !== undefined || globalThis.location !== undefined) {
		return pageOriginBase() ?? "";
	}
	return siteUrlFromEnv() ?? DEFAULT_SERVER_BASE_URL;
};

/**
 * Resolves the `baseUrl` option (or the default) to a string without trailing
 * slashes.
 *
 * @param option - The caller's `baseUrl`, if any. A function is called here.
 * @returns `{ ok: true, base }`, where `base` is `""` for "no prefix", or
 *   `{ ok: false, reason }` when the value is not an absolute `http(s)` URL.
 * @throws Whatever a `baseUrl` function throws; the caller converts it.
 */
export const resolveBaseUrl = (
	option: BaseUrl | undefined,
):
	| { readonly ok: true; readonly base: string }
	| { readonly ok: false; readonly reason: string } => {
	const chosen =
		typeof option === "function" ? (option() ?? defaultBaseUrl()) : (option ?? defaultBaseUrl());
	const base = trimTrailing(chosen, "/");
	if (base === "") return { ok: true, base };
	if (!isAbsoluteHttpUrl(base) || !canParse(base)) {
		return { ok: false, reason: "base URL must be an absolute http(s) URL" };
	}
	// Paths are joined as text, so a query or fragment would swallow them.
	if (base.includes("?") || base.includes("#")) {
		return { ok: false, reason: "base URL must not contain a query or fragment" };
	}
	return { ok: true, base };
};

/** Joins a relative path to `base` with exactly one `/`; `""` keeps the path relative. */
export const joinBaseUrl = (base: string, input: string): string =>
	base === "" ? input : `${base}${input.startsWith("/") ? "" : "/"}${input}`;

//#endregion

//#region Resolution

/**
 * The URL that Effect's HttpClient resolves relative request URLs against: the
 * page's origin and path, without its query or fragment (`Url.make` in
 * `effect/http`). `undefined` outside browsers and workers.
 */
const pageBase = (): string | undefined => {
	const location = globalThis.location;
	if (location?.origin === undefined || location.pathname === undefined) return undefined;
	try {
		return new URL(location.origin + location.pathname).href;
	} catch {
		return undefined;
	}
};

/**
 * Parses `url` exactly as the HttpClient will before sending it: against the page
 * base when there is one, otherwise on its own.
 *
 * @returns The parsed URL, or `undefined` when the transport could not resolve it
 *   either (a relative URL with no page).
 */
export const resolveLikeTransport = (url: string): URL | undefined => {
	try {
		return new URL(url, pageBase());
	} catch {
		return undefined;
	}
};

/**
 * Parses the built request URL and decides whether the host lists apply.
 *
 * The URL is parsed the way the HttpClient will parse it, so the checks judge the
 * host the request actually goes to. A relative URL the transport cannot resolve
 * (on a server with `baseUrl: ""`, left for a custom client to complete) is parsed
 * against a placeholder origin instead.
 *
 * @param url - The built URL: absolute, or relative when `base` is `""`.
 * @param base - The resolved base URL (`""` for none).
 * @param absoluteInput - Whether the caller passed an absolute `http(s)` URL.
 * @returns The resolved target, or `undefined` when the URL cannot be parsed.
 */
export const resolveRequestTarget = (
	url: string,
	base: string,
	absoluteInput: boolean,
): RequestTarget | undefined => {
	const page = pageBase();
	let parsed = resolveLikeTransport(url);
	if (parsed === undefined) {
		try {
			parsed = new URL(url, PLACEHOLDER_ORIGIN);
		} catch {
			return undefined;
		}
	}
	const trustedOrigin =
		base !== "" ? new URL(base).origin : page === undefined ? undefined : new URL(page).origin;
	// A relative input normally stays on the trusted origin. One left relative
	// (`baseUrl: ""` in a browser, or a page with no http(s) origin) can resolve
	// elsewhere ("//evil.com", "/\\evil.com"): that target was chosen by whoever
	// built the path, so it gets the same host checks as an absolute URL.
	const checkHosts = absoluteInput || parsed.origin !== (trustedOrigin ?? PLACEHOLDER_ORIGIN);
	return { url, parsed, trustedOrigin, checkHosts };
};

//#endregion

//#region Host policy

/**
 * Canonical form of a hostname for allow/block matching: lowercased, IPv6
 * brackets removed and trailing root-label dots stripped (`localhost.` is the
 * fully-qualified spelling of `localhost`). `"block"` strips every trailing dot
 * (fail closed); `"allow"` strips exactly one.
 */
const normaliseHost = (hostname: string, mode: "allow" | "block"): string => {
	const bare = hostname.toLowerCase().replace(/^\[|\]$/g, "");
	// Block matching fails closed: any run of trailing dots is stripped so a malformed
	// spelling such as "localhost.." can never slip past a block entry. Allow matching
	// is strict: exactly one root-label dot is a valid FQDN spelling, so "example.com.."
	// (not a DNS name) does not satisfy an allow entry.
	return mode === "allow" ? bare.replace(/\.$/, "") : trimTrailing(bare, ".");
};

/**
 * Whether `hostname` matches `pattern`: an exact host, or `*.domain` matching the
 * apex and any subdomain (never an unrelated host that merely ends with the label).
 */
const matchHost = (hostname: string, pattern: HostPattern, mode: "allow" | "block"): boolean => {
	const host = normaliseHost(hostname, mode);
	// The `*.${string}` arm permits an uppercased suffix such as `*.Example.com`.
	const patternLower = pattern.toLowerCase();
	if (patternLower.startsWith("*.")) {
		const apex = normaliseHost(patternLower.slice(2), mode);
		return host === apex || host.endsWith(`.${apex}`);
	}
	return host === normaliseHost(patternLower, mode);
};

/**
 * Applies the allow and block lists to a hostname.
 *
 * @returns `undefined` when the host passes, otherwise why it was rejected.
 */
export const checkHostPolicy = (
	hostname: string,
	allowedHosts: readonly HostPattern[] | undefined,
	blockedHosts: readonly HostPattern[] | undefined,
): "not-allowed" | "blocked" | undefined => {
	if (allowedHosts && allowedHosts.length > 0) {
		if (!allowedHosts.some((pattern) => matchHost(hostname, pattern, "allow"))) {
			return "not-allowed";
		}
	}
	if (blockedHosts && blockedHosts.length > 0) {
		if (blockedHosts.some((pattern) => matchHost(hostname, pattern, "block"))) return "blocked";
	}
	return undefined;
};

//#endregion

//#region Origin-scoped headers

/**
 * Origin-scoped headers with their keys validated and normalised to WHATWG
 * origins. Built once per request by {@link compileOriginHeaders}.
 */
export type CompiledOriginHeaders = ReadonlyArray<
	readonly [origin: string, headers: Readonly<Record<string, string>>]
>;

/**
 * `scheme://authority`, optionally followed by one `/`. Checked on the key as
 * written, because the URL parser would turn `/admin/..`, `/%2e/` or `\` into
 * a bare `/` and hide the path.
 */
const BARE_ORIGIN_SHAPE = /^[a-z][a-z\d+.-]*:\/\/[^/\\?#]*\/?$/i;

/**
 * Normalises an {@link OriginHeaders} key to its origin.
 *
 * @returns The origin, or `undefined` when the key is not a bare `http(s)` origin.
 */
const normaliseOriginKey = (key: string): string | undefined => {
	if (!BARE_ORIGIN_SHAPE.test(key) || !isAbsoluteHttpUrl(key)) return undefined;
	let parsed: URL;
	try {
		parsed = new URL(key);
	} catch {
		return undefined;
	}
	const bare = parsed.username === "" && parsed.password === "" && parsed.pathname === "/";
	return bare ? parsed.origin : undefined;
};

/**
 * Validates and normalises {@link OriginHeaders}.
 *
 * @returns The compiled entries, or the first invalid key. Keys are not secret;
 *   header values are never reported.
 */
export const compileOriginHeaders = (
	originHeaders: OriginHeaders | undefined,
):
	| { readonly ok: true; readonly entries: CompiledOriginHeaders }
	| { readonly ok: false; readonly key: string } => {
	if (!originHeaders) return { ok: true, entries: [] };
	const entries: Array<readonly [string, Readonly<Record<string, string>>]> = [];
	for (const [key, headers] of Object.entries(originHeaders)) {
		const origin = normaliseOriginKey(key);
		if (origin === undefined) return { ok: false, key };
		entries.push([origin, headers]);
	}
	return { ok: true, entries };
};

/**
 * Collects the headers scoped to `origin`. Entries whose keys normalise to the
 * same origin are merged in declaration order.
 *
 * @returns The headers to attach, or `undefined` when no entry matches.
 */
export const headersForOrigin = (
	entries: CompiledOriginHeaders,
	origin: string,
): Readonly<Record<string, string>> | undefined => {
	let merged: Record<string, string> | undefined;
	for (const [entryOrigin, headers] of entries) {
		if (entryOrigin === origin) merged = { ...merged, ...headers };
	}
	return merged;
};

//#endregion
