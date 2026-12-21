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
 * @fileoverview Type-safe input sanitization built on Effect Schema — HTML escaping
 * and DOMPurify-backed HTML sanitization, safe-URL validation, prototype-pollution-
 * hardened JSON parsing, PII redaction, and branded validators for email, phone, SSN,
 * and more. Supports NIST 800-53 SI-10 (input validation) and AU-3 (audit content).
 *
 * @module @resq-systems/security/sanitize
 */

import type { Brand } from "@resq-systems/types";
import { Exit, Option, Schema as S } from "effect";
import DOMPurify from "dompurify";
import type { Config, WindowLike } from "dompurify";

//#region Types

/**
 * A Schema whose decoding services are constrained to `never`, allowing synchronous
 * decoding without an Effect runtime.
 */
type SyncSchema<T> = S.Codec<T, unknown, never>;
//#endregion

//#region Schemas

/**
 * Schema constraining a URL protocol to the recognized safe set.
 * @compliance NIST 800-53 SI-10 (Information Input Validation)
 */
export const UrlProtocolSchema = S.Literals(["http:", "https:", "mailto:", "tel:", "ftp:"]);
/** One of the protocols accepted by {@link UrlProtocolSchema}. */
export type UrlProtocol = typeof UrlProtocolSchema.Type;

/**
 * Schema for the per-category toggles that drive {@link redactPII}.
 * @compliance NIST 800-53 AU-3 (Content of Audit Records)
 */
export const PIIRedactionOptionsSchema = S.Struct({
	redactEmails: S.optional(S.Boolean),
	redactPhones: S.optional(S.Boolean),
	redactSSN: S.optional(S.Boolean),
	redactCreditCards: S.optional(S.Boolean),
	redactIPs: S.optional(S.Boolean),
	redactDates: S.optional(S.Boolean),
});
/** Decoded options accepted by {@link redactPIIEffect} / {@link redactPII}. */
export type PIIRedactionOptions = typeof PIIRedactionOptionsSchema.Type;

/**
 * Schema for the options controlling {@link validateUserInputEffect}.
 * @compliance NIST 800-53 SI-10 (Information Input Validation)
 */
export const UserInputOptionsSchema = S.Struct({
	maxLength: S.optional(S.Int.check(S.isGreaterThan(0))),
	allowHtml: S.optional(S.Boolean),
	allowNewlines: S.optional(S.Boolean),
	trimWhitespace: S.optional(S.Boolean),
});
/** Decoded options accepted by {@link validateUserInputEffect}. */
export type UserInputOptions = typeof UserInputOptionsSchema.Type;

/**
 * The string a WHATWG URL parser actually reads: leading and trailing C0 controls and
 * spaces are trimmed, then every TAB, LF and CR is removed wherever it sits.
 *
 * `/<TAB>/evil.example` is therefore `//evil.example` to a browser while looking like
 * a harmless root-relative path to a check on the raw text.
 *
 * @internal
 */
const asParserSees = (url: string): string =>
	url
		// biome-ignore lint/suspicious/noControlCharactersInRegex: matching C0 controls is the purpose
		.replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$/g, "")
		.replace(/[\t\n\r]/g, "");

/**
 * Whether a reference opens a URL *authority* component — i.e. can name a different
 * host once resolved against a base.
 *
 * `//evil.example` resolved against `https://trusted.example/page` yields host
 * `evil.example`, and so do `///evil.example` and `/\evil.example`: the WHATWG URL
 * parser treats a backslash as a slash in the relative-slash state.
 *
 * This must be checked **before** the root-relative fast path. A `startsWith("//")`
 * guard alone is insufficient twice over: it misses the backslash forms entirely, and
 * `//evil.example` that falls through to `new URL()` throws without a base and lands in
 * the catch branch, whose `[a-zA-Z0-9/_.-]` character class happily accepts it.
 *
 * @internal
 */
const opensAuthority = (url: string): boolean => /^[/\\]{2}/.test(asParserSees(url));

/**
 * Schema for a safe URL — validates URL format and restricts to safe protocols.
 * @compliance NIST 800-53 SI-10 (Information Input Validation)
 */
export const SafeUrlSchema = S.String.check(
	S.makeFilter(
		(url: string) => {
			if (!url || url.trim() === "") return false;
			if (opensAuthority(url)) return false;
			if (asParserSees(url).startsWith("/")) return true;
			try {
				const parsed = new URL(url);
				const safeProtocols = ["http:", "https:", "mailto:"];
				return safeProtocols.includes(parsed.protocol);
			} catch {
				return /^[a-zA-Z0-9/_.-]+$/.test(url);
			}
		},
		{ message: "Invalid or unsafe URL" },
	),
);
/**
 * A URL string vouched safe against scheme-based injection. Mint one by
 * narrowing through the {@link isValidUrl} type guard (backed by
 * {@link SafeUrlSchema}); the brand guarantees the value is either a
 * root-relative path or an absolute URL restricted to `http:`/`https:`/
 * `mailto:`. An authority-opening reference (`//host`, `///host`, `/\host`) is
 * rejected, since resolving one against a base yields a different host.
 *
 * It does **not** guarantee the host is reachable or trusted — for that, validate the
 * resolved origin with `isAllowedOrigin` from `@resq-systems/security/controls`.
 */
export type SafeUrl = Brand<string, "SafeUrl">;

/**
 * Schema for a sanitized HTML-safe string — validates the value is a string; the
 * actual escaping is applied at runtime by the sanitization helpers.
 * @compliance NIST 800-53 SI-10 (Information Input Validation)
 */
export const SanitizedStringSchema = S.String;
/**
 * A string carrying the {@link SanitizedStringSchema} contract. The schema is
 * `S.String` alone, so decoding asserts only that the value is a string —
 * the actual escaping is applied separately by the sanitization helpers
 * (e.g. {@link escapeHtml}). The type name signals intent, not a proof of
 * escaping.
 */
export type SanitizedString = typeof SanitizedStringSchema.Type;

/**
 * Schema for email address validation.
 *
 * Accepts a 2+ character alphabetic TLD or a Punycode/IDN `xn--…` TLD (e.g.
 * `.xn--p1ai` for `.рф`) so internationalized domains are not rejected. Kept in
 * sync with `@resq-systems/email-templates`'s `EmailAddress` brand.
 * @compliance NIST 800-53 SI-10 (Information Input Validation)
 */
export const EmailSchema = S.String.check(
	S.isPattern(/^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.(?:[A-Za-z]{2,}|xn--[A-Za-z0-9-]+)$/),
);
/**
 * An email address that matches {@link EmailSchema}. Mint one by narrowing
 * through the {@link isValidEmail} type guard. The brand guarantees only
 * syntactic well-formedness (including IDN/Punycode TLDs) — not that the
 * mailbox exists or is deliverable.
 */
export type Email = Brand<string, "Email">;

/**
 * Schema for phone number validation (US format).
 * @compliance NIST 800-53 SI-10 (Information Input Validation)
 */
export const PhoneNumberSchema = S.String.check(
	S.isPattern(/^(?:\+?1[-.\s]?)?\(?\d{3}\)?[-.\s]?\d{3}[-.\s]?\d{4}$/),
);
/**
 * A US-format phone number matching {@link PhoneNumberSchema}. Mint one by
 * narrowing through the {@link isValidPhone} type guard. The brand asserts
 * the digit/separator shape only; it neither normalizes formatting nor
 * confirms the number is assigned.
 */
export type PhoneNumber = Brand<string, "PhoneNumber">;

/**
 * Schema for SSN validation (US format).
 * @compliance NIST 800-53 SI-10 (Information Input Validation)
 */
export const SSNSchema = S.String.check(S.isPattern(/^\d{3}[-\s]?\d{2}[-\s]?\d{4}$/));
/**
 * A US Social Security Number matching {@link SSNSchema}. Mint one by
 * narrowing through the {@link isValidSSN} type guard. The brand asserts
 * the `NNN-NN-NNNN` shape only — it does not validate area/group ranges or
 * confirm the number was ever issued. Treat any value as sensitive PII.
 */
export type SSN = Brand<string, "SSN">;

/**
 * Schema for credit card number validation.
 * @compliance NIST 800-53 SI-10 (Information Input Validation)
 */
export const CreditCardSchema = S.String.check(
	S.isPattern(/^(?:\d{4}[-\s]?){3}\d{4}$|^\d{15,16}$/),
);
/**
 * A card number matching the {@link CreditCardSchema} pattern (13–16 digits
 * with optional group separators). No exported type guard mints this brand;
 * decode {@link CreditCardSchema} directly at the boundary. The pattern is a
 * shape check only — it performs **no** Luhn checksum and does not identify
 * the issuer. Treat any value as sensitive PII.
 */
export type CreditCard = Brand<string, "CreditCard">;

/**
 * Schema for IPv4 address validation.
 */
export const IPv4Schema = S.String.check(S.isPattern(/^(?:\d{1,3}\.){3}\d{1,3}$/));
/**
 * A dotted-quad string matching {@link IPv4Schema}. No exported type guard
 * mints this brand; decode {@link IPv4Schema} directly. The pattern checks
 * four dot-separated groups of 1–3 digits only — it does **not** bound each
 * octet to `0–255`, so `999.0.0.1` still matches.
 */
export type IPv4 = Brand<string, "IPv4">;
//#endregion

//#region Sanitization

/**
 * Escapes special HTML characters in a string to their corresponding HTML entities,
 * preventing direct injection of HTML and JavaScript when rendering untrusted content.
 *
 * @param text - The plain text to escape.
 * @returns The escaped string safe for HTML rendering.
 * @compliance NIST 800-53 SI-10 (Information Input Validation)
 *
 * @example
 * ```typescript
 * escapeHtml('<script>alert("xss")</script>');
 * // "&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;"
 * ```
 */
export const escapeHtml = (text: string): string => {
	if (!text || typeof text !== "string") {
		return "";
	}

	return text
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&#039;");
};

/**
 * Validates and sanitizes a user-supplied URL using Effect Schema.
 * Returns an Exit with the sanitized URL or an error.
 *
 * Pure and total — failure is encoded as a resolved {@link Exit.Exit} failure
 * (an `Exit.fail` carrying a {@link S.SchemaError}), never a thrown exception.
 *
 * @param url - The URL to be validated and sanitized.
 * @param allowedProtocols - Allowed URL protocols; a root-relative path (`/foo`) is
 *   always accepted regardless of this list. An authority-opening reference — `//host`,
 *   `///host`, or `/\host` — is always **rejected**, because it names a different host
 *   once resolved and would otherwise bypass this list entirely.
 * @returns An {@link Exit.Exit}: success carries the accepted URL string,
 *   failure carries a {@link S.SchemaError}.
 * @compliance NIST 800-53 SI-10 (Information Input Validation)
 *
 * @example
 * ```typescript
 * const result = sanitizeUrlEffect('https://example.com');
 * // Exit.succeed('https://example.com')
 *
 * const invalid = sanitizeUrlEffect('javascript:alert(1)');
 * // Exit.fail(...)
 * ```
 */
export const sanitizeUrlEffect = (
	url: string,
	allowedProtocols: readonly UrlProtocol[] = ["http:", "https:", "mailto:"],
): Exit.Exit<string, S.SchemaError> => {
	const CustomSafeUrlSchema = S.String.check(
		S.makeFilter(
			(u: string) => {
				if (!u || u.trim() === "") return false;
				const trimmed = u.trim();
				// Before the root-relative fast path: an authority-opening reference can
				// name a different host and bypasses `allowedProtocols` entirely.
				if (opensAuthority(trimmed)) return false;
				if (asParserSees(trimmed).startsWith("/")) return true;
				try {
					const parsed = new URL(trimmed);
					if (!allowedProtocols.includes(parsed.protocol)) return false;
					if (parsed.hostname.includes("javascript:") || parsed.hostname.includes("data:")) {
						return false;
					}
					return true;
				} catch {
					return (
						/^[a-zA-Z0-9/_.-]+$/.test(trimmed) &&
						!trimmed.includes("javascript:") &&
						!trimmed.includes("data:")
					);
				}
			},
			{ message: "Invalid or unsafe URL" },
		),
	);

	return S.decodeUnknownExit(CustomSafeUrlSchema)(url);
};

/**
 * Validates and sanitizes a user-supplied URL, ensuring it conforms to allowed protocols
 * and is not a vector for injection attacks like `javascript:` or `data:`.
 *
 * @param url - The URL to be validated and sanitized.
 * @param allowedProtocols - Array of allowed URL protocols.
 * @returns The sanitized URL if valid, or an empty string if unsafe.
 * @compliance NIST 800-53 SI-10 (Information Input Validation)
 *
 * @example
 * ```typescript
 * sanitizeUrl('https://example.com'); // 'https://example.com'
 * sanitizeUrl('javascript:alert(1)'); // ''
 * ```
 */
export const sanitizeUrl = (
	url: string,
	allowedProtocols: readonly UrlProtocol[] = ["http:", "https:", "mailto:"],
): string => {
	const result = sanitizeUrlEffect(url, allowedProtocols);
	return Exit.isSuccess(result) ? result.value : "";
};

let purifyInstance: typeof DOMPurify | null | undefined;

/**
 * Add `rel="noopener noreferrer"` to any link that opens a new browsing context.
 *
 * Without it the opened page receives a live `window.opener` handle and can navigate
 * the original tab to a phishing page — reverse tabnabbing, WSTG-CLNT-14. DOMPurify
 * does not add this by default, and unlike most of CLNT-14 the fix lives inside code
 * this package already owns, so a weakness no signature can detect becomes one that is
 * simply prevented.
 *
 * Modern browsers imply `noopener` for `target="_blank"`; this covers older engines and
 * the named-target case (`target="win1"`), which remains exploitable everywhere.
 *
 * Note that DOMPurify's default configuration strips `target` outright, so this hook is
 * a no-op unless the caller opts back in with `ADD_ATTR: ["target"]` or a custom
 * `ALLOWED_ATTR` — which is precisely the configuration that reintroduces the risk.
 *
 * @internal
 */
const addNoopenerToTargetedLinks = (node: Element): void => {
	if (typeof node.hasAttribute !== "function" || !node.hasAttribute("target")) return;

	const target = node.getAttribute("target");
	// `_self`, `_parent`, and `_top` stay in the current context and grant no handle.
	if (target === null || target === "_self" || target === "_parent" || target === "_top") return;

	const existing = (node.getAttribute("rel") ?? "").split(/\s+/).filter(Boolean);
	for (const required of ["noopener", "noreferrer"]) {
		if (!existing.includes(required)) existing.push(required);
	}
	node.setAttribute("rel", existing.join(" "));
};

/** Register the reverse-tabnabbing hook on a DOMPurify instance. */
const withHooks = (purify: typeof DOMPurify): typeof DOMPurify => {
	purify.addHook("afterSanitizeAttributes", (node) => {
		addNoopenerToTargetedLinks(node as unknown as Element);
	});
	return purify;
};

const getPurify = (): typeof DOMPurify | null => {
	if (purifyInstance !== undefined) return purifyInstance;

	if (typeof window !== "undefined") {
		purifyInstance = withHooks(DOMPurify);
	} else {
		try {
			// Resolve `node:module` at runtime (server-side only) via
			// process.getBuiltinModule so browser bundlers never see a static
			// `node:module` import. Available on Node >=20.16 and Bun; absent in
			// browsers, where the `window` branch above is taken instead. jsdom is an
			// optional peer dependency — install it for server-side HTML sanitization.
			const proc = (globalThis as { process?: { getBuiltinModule?: (m: string) => unknown } })
				.process;
			const nodeModule = proc?.getBuiltinModule?.("module") as
				| { createRequire(path: string | URL): (id: string) => unknown }
				| undefined;
			if (!nodeModule) {
				purifyInstance = null;
				return purifyInstance;
			}
			const req = nodeModule.createRequire(import.meta.url);
			const { JSDOM } = req("jsdom") as {
				JSDOM: new (
					html?: string,
				) => {
					window: WindowLike;
				};
			};
			const dom = new JSDOM("");
			purifyInstance = withHooks(DOMPurify(dom.window));
		} catch {
			purifyInstance = null;
		}
	}
	return purifyInstance;
};

/**
 * Sanitizes HTML to prevent XSS attacks.
 * Uses DOMPurify under the hood. If DOM is not available (e.g. server-side without JSDOM),
 * it falls back to escaping all HTML characters for safety.
 *
 * NOTE: Server-side HTML sanitization requires `jsdom` to be installed in the consuming application
 * environment; otherwise, it will fall back to escaping HTML characters.
 *
 * On the first server-side call this lazily resolves `node:module` and
 * `require`s `jsdom` to build a DOMPurify instance; the instance is cached at
 * module scope, so subsequent calls incur no further module loading. Returns
 * `""` for non-string or empty input and never throws — any loader failure is
 * swallowed and downgraded to {@link escapeHtml}.
 *
 * @param html - The HTML string to sanitize.
 * @param options - Optional DOMPurify configuration.
 * @returns The sanitized HTML string, or the escaped string when no DOM is
 *   available.
 */
export const sanitizeHtml = (html: string, options?: Config): string => {
	if (!html || typeof html !== "string") {
		return "";
	}

	const purify = getPurify();
	if (purify) {
		return purify.sanitize(html, options) as string;
	}

	return escapeHtml(html);
};

/**
 * Remove every HTML tag, then every angle bracket that is left, in one linear pass.
 *
 * A lone `<` is the opening of a tag for whatever `>` a template appends later, so
 * it goes too. `indexOf` is not repeated once a scan has proved no `>` remains,
 * which keeps a long run of `<` linear.
 *
 * @internal
 */
const stripAngleBrackets = (text: string): string => {
	const kept: string[] = [];
	let hasClose = true;
	let index = 0;
	while (index < text.length) {
		const char = text[index];
		if (char === "<") {
			const close = hasClose ? text.indexOf(">", index + 1) : -1;
			if (close === -1) {
				hasClose = false;
				index += 1;
			} else {
				index = close + 1;
			}
		} else {
			if (char !== ">") kept.push(char as string);
			index += 1;
		}
	}
	return kept.join("");
};

/**
 * Validates user input using Effect Schema and returns an Exit.
 *
 * Strips HTML (unless `allowHtml`), collapses whitespace, and repeatedly
 * removes dangerous URI schemes and inline handlers until the string
 * stabilizes — the fixed-point loop defeats nested-payload bypasses such as
 * `javascrjavascript:ipt:`. Failure is a resolved {@link Exit.Exit} failure,
 * never a throw; the only failure path is a non-string reaching `S.String`.
 *
 * @param input - User input to validate and sanitize.
 * @param options - Validation options. Defaults: `maxLength` 500, `allowHtml`
 *   false, `allowNewlines` false, `trimWhitespace` true.
 * @returns An {@link Exit.Exit}: success carries the sanitized string truncated
 *   to `maxLength`; failure carries a {@link S.SchemaError}.
 * @compliance NIST 800-53 SI-10 (Information Input Validation)
 */
export const validateUserInputEffect = (
	input: string,
	options: UserInputOptions = {},
): Exit.Exit<string, S.SchemaError> => {
	const {
		maxLength = 500,
		allowHtml = false,
		allowNewlines = false,
		trimWhitespace = true,
	} = options;

	const parsed = S.decodeUnknownExit(S.String)(input);
	if (Exit.isFailure(parsed)) return parsed;

	let result = parsed.value;

	if (trimWhitespace) {
		result = result.trim();
	}

	if (!allowHtml) {
		result = stripAngleBrackets(result);
	} else {
		result = sanitizeHtml(result);
	}

	if (!allowNewlines) {
		result = result.replaceAll(/[\r\n]+/g, " ");
	}

	result = result.replaceAll(/\s+/g, " ");

	// Loop until stable to prevent bypass via nested patterns (e.g. "javascrjavascript:ipt:")
	let prevScheme: string;
	do {
		prevScheme = result;
		result = result
			.replaceAll(/javascript:/gi, "")
			.replaceAll(/data:/gi, "")
			.replaceAll(/vbscript:/gi, "")
			.replaceAll(/on\w+\s*=/gi, "");
	} while (result !== prevScheme);

	return Exit.succeed(result.slice(0, maxLength));
};

/**
 * Validates and sanitizes generic user input by trimming, removing HTML tags (unless allowed),
 * normalizing whitespace, and removing dangerous patterns to prevent XSS and basic injection flaws.
 *
 * @param input - User input to validate and sanitize.
 * @param maxLength - Maximum allowed input length. Excess will be truncated.
 * @param allowHtml - If true, HTML tags are preserved; otherwise, all tags are stripped.
 * @returns Sanitized input string with length at most `maxLength`.
 * @compliance NIST 800-53 SI-10 (Information Input Validation)
 *
 * @example
 * ```typescript
 * validateUserInput('<p>Hello!</p>', 50); // "Hello!"
 * validateUserInput('<script>alert(1)</script>test', 100); // "test"
 * ```
 */
export const validateUserInput = (input: string, maxLength = 500, allowHtml = false): string => {
	if (!input || typeof input !== "string") {
		return "";
	}

	const result = validateUserInputEffect(input, { maxLength, allowHtml });
	return Exit.isSuccess(result) ? result.value : "";
};

/** Own keys removed at every level, because assigning them reaches the prototype. */
const DANGEROUS_KEYS = ["__proto__", "constructor", "prototype"] as const;

/**
 * Strip prototype-pollution keys (`__proto__`, `constructor`, `prototype`) from
 * every node of a parsed JSON value.
 *
 * **Mutates `val` in place** (deletes offending keys) and returns nothing;
 * callers pass a freshly `JSON.parse`d value they own. The walk is iterative and
 * unbounded in depth: every node is visited, however deeply nested.
 *
 * @internal
 */
const sanitizeObject = (val: unknown): void => {
	// Walked with an explicit stack rather than by recursion. The previous version
	// bounded itself at depth 50 to avoid overflowing the call stack and returned
	// early past that, so wrapping the payload in 51 layers carried `__proto__`
	// through untouched — and feeding the resulting leaf to an ordinary recursive
	// deep-merge set `Object.prototype.isAdmin`. The cap was never cycle protection:
	// both callers parse JSON first, and JSON cannot express a cycle. Dropping the
	// recursion removes the reason for the cap, so every node is now visited.
	const stack: unknown[] = [val];

	while (stack.length > 0) {
		const current = stack.pop();

		if (typeof current !== "object" || current === null) {
			continue;
		}

		if (Array.isArray(current)) {
			for (const item of current) {
				stack.push(item);
			}
			continue;
		}

		const obj = current as Record<string, unknown>;
		for (const key of DANGEROUS_KEYS) {
			if (key in obj) {
				delete obj[key];
			}
		}
		for (const key of Object.keys(obj)) {
			stack.push(obj[key]);
		}
	}
};

/**
 * Safely parses JSON with Effect Schema validation and prototype pollution protection.
 *
 * Never throws: malformed JSON, a non-string argument, and schema-validation
 * failure all resolve to {@link Option.none} rather than a thrown error, so the
 * failure channel is the `Option` itself. As a side effect the parsed value is
 * stripped of prototype-pollution keys in place before validation (the value is
 * freshly created by `JSON.parse`, so no caller state is mutated).
 *
 * @template A - The decoded value type the `schema` produces on success; the
 *   returned `Option` carries this type.
 * @param jsonString - The JSON string to parse.
 * @param schema - Effect Schema to validate against; its decode must require no
 *   services ({@link SyncSchema}) so parsing stays synchronous.
 * @returns {@link Option.some} with the parsed, validated value, or
 *   {@link Option.none} on any parse or validation failure.
 * @compliance NIST 800-53 SI-10 (Information Input Validation)
 *
 * @example
 * ```typescript
 * const UserSchema = S.Struct({ name: S.String, age: S.Number });
 * const result = parseJsonWithSchema('{"name":"John","age":30}', UserSchema);
 * // Option.some({ name: 'John', age: 30 })
 * ```
 */
export const parseJsonWithSchema = <A>(
	jsonString: string,
	schema: SyncSchema<A>,
): Option.Option<A> => {
	if (!jsonString || typeof jsonString !== "string") {
		return Option.none();
	}

	try {
		const sanitized = jsonString
			.replaceAll(/\)\s*\{/g, ") {}")
			.replaceAll(/\]\s*\{/g, "] {}")
			.replaceAll(/\}\s*\{/g, "} {}");

		const parsed = JSON.parse(sanitized);

		sanitizeObject(parsed);

		const result = S.decodeUnknownExit(schema)(parsed);
		return Exit.isSuccess(result) ? Option.some(result.value as A) : Option.none();
	} catch {
		return Option.none();
	}
};

/**
 * Sanitizes and safely parses a JSON string, removing suspicious syntax elements that could
 * potentially result in JSON polyglot exploits or prototype pollution.
 *
 * The result is returned as `unknown` — this function performs **no** schema
 * validation, so it cannot honestly promise any concrete shape for
 * attacker-controlled input. Narrow the result yourself, or prefer
 * {@link parseJsonWithSchema}, which validates against an Effect Schema and
 * returns a typed `Option`.
 *
 * @param jsonString - The JSON string to sanitize and parse.
 * @returns The parsed value (as `unknown`) if valid, or `null` if invalid.
 * @compliance NIST 800-53 SI-10 (Information Input Validation)
 *
 * @example
 * ```typescript
 * const obj = sanitizeJson('{"foo":"bar"}');
 * // obj: unknown — narrow before use, or use parseJsonWithSchema
 * ```
 */
export const sanitizeJson = (jsonString: string): unknown => {
	if (!jsonString || typeof jsonString !== "string") {
		return null;
	}

	try {
		const sanitized = jsonString
			.replaceAll(/\)\s*\{/g, ") {}")
			.replaceAll(/\]\s*\{/g, "] {}")
			.replaceAll(/\}\s*\{/g, "} {}");

		const parsed: unknown = JSON.parse(sanitized);

		sanitizeObject(parsed);

		return parsed;
	} catch {
		return null;
	}
};

/**
 * Strips ANSI escape sequences from a string.
 *
 * Removes CSI sequences (colour, cursor movement, screen and line erasure, mode
 * switches), OSC sequences (window title and similar), two-character escapes, and
 * any bare ESC left over. This is the control named by `LOG-ANSI-ESCAPE-001`: a
 * terminal-backed log sink treats these as commands, so an attacker who lands them
 * in a log can scroll earlier entries away or overwrite them (CWE-117).
 *
 * Removal is destructive by design — the sequence goes, and any text it carried
 * goes with it. Where the record matters more than the rendering, escape the
 * characters instead of deleting them.
 *
 * @param text - The text potentially containing ANSI codes.
 * @returns The text with ANSI codes removed.
 *
 * @example
 * ```typescript
 * stripAnsi('\x1b[31mRed text\x1b[0m'); // 'Red text'
 * ```
 */
export const stripAnsi = (text: string): string => {
	if (!text || typeof text !== "string") {
		return "";
	}
	// Every escape sequence, not just the colour ones. The previous pattern was
	// `/\\x1b\\[[0-9;]*m/` — SGR only — so `ESC[2J` (erase display), `ESC[?1049h`
	// (alternate screen buffer), `ESC[5A` (cursor up, which overwrites the audit
	// lines already written) and `ESC]0;...` (set window title) all survived the
	// function that `LOG-ANSI-ESCAPE-001` names as its control. Colour was the one
	// case handled, and the only one that is merely cosmetic.
	//
	// Alternatives are ordered CSI, OSC, then the general ECMA-48 form (ESC,
	// intermediates 0x20-0x2F, final 0x30-0x7E), which covers Fs escapes such as
	// ESC c. Every quantifier is bounded and none is nested, so nothing backtracks.
	// A trailing `?` also removes a bare ESC that begins no valid sequence.
	return text.replaceAll(
		// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping ANSI requires matching control characters
		/\u001b(?:\[[0-?]{0,32}[ -/]{0,8}[@-~]|\][^\u0007\u001b]{0,512}(?:\u0007|\u001b\\)|[ -/]{0,8}[0-~])?/g,
		"",
	);
};

//#endregion

//#region PII Redaction

/**
 * PII pattern catalog: each entry pairs a global-match regex with the marker that
 * replaces every hit during redaction.
 * @compliance NIST 800-53 AU-3 (Content of Audit Records)
 */
const PII_PATTERNS = {
	ssn: { pattern: /\b\d{3}[-\s]?\d{2}[-\s]?\d{4}\b/g, marker: "[SSN]" },
	creditCard: { pattern: /\b(?:\d{4}[-\s]?){3}\d{4}\b/g, marker: "[CREDIT_CARD]" },
	creditCardAlt: { pattern: /\b\d{15,16}\b/g, marker: "[CREDIT_CARD]" },
	// TLD alternation mirrors `EmailSchema` so IDN/Punycode addresses
	// (e.g. `user@example.xn--p1ai`) are redacted, not leaked. The `xn--` branch
	// is tried first: unlike the anchored (`$`) validators, this pattern ends in
	// `\b`, so `[A-Za-z]{2,}` would otherwise match just `xn` and stop at the
	// hyphen, leaving `--p1ai` unredacted. (Also drops the stray `|` from the
	// former `[A-Z|a-z]` class.)
	email: {
		pattern:
			/(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.(?:xn--[A-Za-z0-9-]+|[A-Za-z]{2,})\b/g,
		marker: "[EMAIL]",
	},
	phone: { pattern: /\b(?:\+?1[-.\s]?)?\(?\d{3}\)?[-.\s]?\d{3}[-.\s]?\d{4}\b/g, marker: "[PHONE]" },
	ipv4: { pattern: /\b(?:\d{1,3}\.){3}\d{1,3}\b/g, marker: "[IP_ADDRESS]" },
	ipv6: { pattern: /\b(?:[0-9a-fA-F]{1,4}:){7}[0-9a-fA-F]{1,4}\b/g, marker: "[IP_ADDRESS]" },
	date: {
		pattern: /\b(?:\d{1,2}[/-]\d{1,2}[/-]\d{2,4}|\d{4}[/-]\d{1,2}[/-]\d{1,2})\b/g,
		marker: "[DATE]",
	},
} as const;

/**
 * Redacts PII from text using Effect Schema validated options.
 *
 * Total — never throws. Failure to decode `options` is returned as a resolved
 * {@link Exit.Exit} failure carrying the {@link S.SchemaError}. By default
 * dates are **not** redacted (`redactDates` defaults to `false`); every other
 * category defaults to `true`.
 *
 * @param text - The text to redact PII from.
 * @param options - Configuration options for redaction.
 * @returns An {@link Exit.Exit}: success carries the redacted text, failure
 *   carries a {@link S.SchemaError} from invalid `options`.
 * @compliance NIST 800-53 AU-3 (Content of Audit Records)
 */
export const redactPIIEffect = (
	text: string,
	options: PIIRedactionOptions = {},
): Exit.Exit<string, S.SchemaError> => {
	const parsed = S.decodeUnknownExit(PIIRedactionOptionsSchema)(options);
	if (Exit.isFailure(parsed)) return Exit.failCause(parsed.cause);

	const {
		redactEmails = true,
		redactPhones = true,
		redactSSN = true,
		redactCreditCards = true,
		redactIPs = true,
		redactDates = false,
	} = parsed.value;

	let result = text;

	if (redactSSN) {
		result = result.replaceAll(PII_PATTERNS.ssn.pattern, PII_PATTERNS.ssn.marker);
	}

	if (redactCreditCards) {
		result = result.replaceAll(PII_PATTERNS.creditCard.pattern, PII_PATTERNS.creditCard.marker);
		result = result.replaceAll(
			PII_PATTERNS.creditCardAlt.pattern,
			PII_PATTERNS.creditCardAlt.marker,
		);
	}

	if (redactEmails) {
		result = result.replaceAll(PII_PATTERNS.email.pattern, PII_PATTERNS.email.marker);
	}

	if (redactPhones) {
		result = result.replaceAll(PII_PATTERNS.phone.pattern, PII_PATTERNS.phone.marker);
	}

	if (redactIPs) {
		result = result.replaceAll(PII_PATTERNS.ipv4.pattern, PII_PATTERNS.ipv4.marker);
		result = result.replaceAll(PII_PATTERNS.ipv6.pattern, PII_PATTERNS.ipv6.marker);
	}

	if (redactDates) {
		result = result.replaceAll(PII_PATTERNS.date.pattern, PII_PATTERNS.date.marker);
	}

	return Exit.succeed(result);
};

/**
 * Redacts common PII patterns in a string for safe logging.
 * Detects and masks SSNs, credit cards, emails, phone numbers, etc.
 *
 * @param text - The text to redact PII from. Non-string input yields `""`.
 * @param options - Configuration options for redaction, plus optional
 *   `customPatterns` applied after the built-ins. Each `pattern` **must** be a
 *   global (`/g`) RegExp.
 * @returns The text with PII patterns replaced with redaction markers, or `""`
 *   for non-string input. If the built-in options fail schema validation the
 *   original `text` is returned unredacted rather than throwing.
 * @throws {TypeError} If any `customPatterns` entry uses a non-global RegExp —
 *   `String.prototype.replaceAll` rejects non-global patterns.
 * @compliance NIST 800-53 AU-3 (Content of Audit Records)
 *
 * @example
 * ```typescript
 * redactPII('Contact john@example.com or call 555-123-4567');
 * // 'Contact [EMAIL] or call [PHONE]'
 *
 * redactPII('SSN: 123-45-6789');
 * // 'SSN: [SSN]'
 * ```
 */
export const redactPII = (
	text: string,
	options: PIIRedactionOptions & {
		customPatterns?: Array<{ pattern: RegExp; replacement: string }>;
	} = {},
): string => {
	if (!text || typeof text !== "string") {
		return "";
	}

	const {
		redactEmails = true,
		redactPhones = true,
		redactSSN = true,
		redactCreditCards = true,
		redactIPs = true,
		redactDates = false,
		customPatterns = [],
	} = options;

	const result = redactPIIEffect(text, {
		redactEmails,
		redactPhones,
		redactSSN,
		redactCreditCards,
		redactIPs,
		redactDates,
	});

	let output = Exit.isSuccess(result) ? result.value : text;

	for (const { pattern, replacement } of customPatterns) {
		output = output.replaceAll(pattern, replacement);
	}

	return output;
};

/**
 * Creates a safe string representation of an object for logging,
 * automatically redacting sensitive fields.
 *
 * Never throws: any serialization failure — a circular reference, a `BigInt`
 * value, a throwing `toJSON` — is caught and returned as the sentinel string
 * `"[Unable to stringify object]"`. Key matching is case-insensitive and
 * compares the full key name (not substrings), so `apiKey` matches only the
 * literal `"apiKey"`, not `"apiKeyId"`.
 *
 * @param obj - The object to stringify.
 * @param sensitiveKeys - Key names to redact, compared case-insensitively.
 * @param indent - JSON indentation (default: 2).
 * @returns A JSON string with sensitive values redacted, or the sentinel
 *   `"[Unable to stringify object]"` when serialization fails.
 * @compliance NIST 800-53 AU-3 (Content of Audit Records)
 *
 * @example
 * ```typescript
 * safeStringify({ user: 'john', password: 'secret123' }, ['password']);
 * // '{\n  "user": "john",\n  "password": "[REDACTED]"\n}'
 * ```
 */
export const safeStringify = (
	obj: unknown,
	sensitiveKeys: string[] = [
		"password",
		"token",
		"apiKey",
		"secret",
		"authorization",
		"cookie",
		"ssn",
		"creditCard",
	],
	indent = 2,
): string => {
	const sensitiveKeysLower = new Set(sensitiveKeys.map((k) => k.toLowerCase()));

	const replacer = (_key: string, value: unknown): unknown => {
		if (_key && sensitiveKeysLower.has(_key.toLowerCase())) {
			return "[REDACTED]";
		}
		return value;
	};

	try {
		return JSON.stringify(obj, replacer, indent);
	} catch {
		return "[Unable to stringify object]";
	}
};

//#endregion

//#region Validation Helpers

/**
 * Validates if a string is a valid email address using Effect Schema.
 *
 * Narrows the input to {@link Email} on success, so validated call sites
 * carry the brand into downstream code.
 *
 * @param email - The string to validate.
 * @returns true if valid email, false otherwise.
 */
export const isValidEmail = (email: string): email is Email => {
	return Exit.isSuccess(S.decodeUnknownExit(EmailSchema)(email));
};

/**
 * Validates if a string is a valid phone number using Effect Schema.
 *
 * Narrows the input to {@link PhoneNumber} on success.
 *
 * @param phone - The string to validate.
 * @returns true if valid phone number, false otherwise.
 */
export const isValidPhone = (phone: string): phone is PhoneNumber => {
	return Exit.isSuccess(S.decodeUnknownExit(PhoneNumberSchema)(phone));
};

/**
 * Validates if a string is a valid SSN using Effect Schema.
 *
 * Narrows the input to {@link SSN} on success.
 *
 * @param ssn - The string to validate.
 * @returns true if valid SSN, false otherwise.
 */
export const isValidSSN = (ssn: string): ssn is SSN => {
	return Exit.isSuccess(S.decodeUnknownExit(SSNSchema)(ssn));
};

/**
 * Validates if a string is a safe URL using Effect Schema.
 *
 * Narrows the input to {@link SafeUrl} on success.
 *
 * @param url - The string to validate.
 * @returns true if valid and safe URL, false otherwise.
 */
export const isValidUrl = (url: string): url is SafeUrl => {
	return Exit.isSuccess(S.decodeUnknownExit(SafeUrlSchema)(url));
};
//#endregion
