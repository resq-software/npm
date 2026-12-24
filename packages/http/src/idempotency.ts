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
 * The `idempotencyKey` option: checking it before anything is sent, and making
 * the call's key when the option is `true`.
 *
 * A key is checked against the `Idempotency-Key` header a caller may also set
 * by hand: a call has one key, so two different values are refused rather than
 * one silently winning. The key is sent by the per-request hook in
 * `redirect-policy.ts`, which scopes it to the first request's origin.
 *
 * @module @resq-systems/http/idempotency
 * @internal
 */

import type { OriginHeaders } from "./url.js";

//#region Constants

/** The header the key travels in, lower-cased as Effect's `Headers` stores names. */
export const IDEMPOTENCY_KEY_HEADER = "idempotency-key";

/**
 * Printable ASCII (`0x20`–`0x7E`), at least one character, with no space at
 * either end: a valid field value on every runtime, with no line break to smuggle
 * a header and no character a `Headers` object would re-encode. Inner spaces and
 * quotes are allowed, so the IETF draft's quoted form (`"…"`) can be sent.
 */
const USABLE_KEY = /^[\x21-\x7E](?:[\x20-\x7E]*[\x21-\x7E])?$/;

const OPTION = 'Invalid option "idempotencyKey"';

//#endregion

//#region Internal

/** How a rejected value is named in the message, without echoing a string's text. */
const describe = (value: unknown): string => {
	if (value === null) return "null";
	if (typeof value === "string")
		return "a string that is empty, has spaces at either end or is not printable ASCII";
	return typeof value;
};

/** Every `Idempotency-Key` value set by hand, in `headers` or any origin's `originHeaders`. */
const handSetKeys = (
	headers: Readonly<Record<string, string>> | undefined,
	originHeaders: OriginHeaders | undefined,
): ReadonlyArray<unknown> => {
	const sets = [headers, ...Object.values(originHeaders ?? {})];
	return sets.flatMap((set) =>
		set === undefined || set === null
			? []
			: Object.entries(set)
					.filter(([name]) => name.toLowerCase() === IDEMPOTENCY_KEY_HEADER)
					.map(([, value]) => value),
	);
};

/** A v4 UUID (RFC 9562 §5.4) built from 16 random bytes. */
const uuidFromBytes = (bytes: Uint8Array): string => {
	const version = bytes.slice();
	version[6] = ((version[6] ?? 0) & 0x0f) | 0x40;
	version[8] = ((version[8] ?? 0) & 0x3f) | 0x80;
	const hex = Array.from(version, (byte) => byte.toString(16).padStart(2, "0")).join("");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};

/**
 * A new v4 UUID from `crypto.randomUUID`, or from `crypto.getRandomValues` where
 * `randomUUID` is missing (a browser page served over plain HTTP) or throws.
 * `undefined` when neither is available.
 */
const newKey = (): string | undefined => {
	const source = (globalThis as { readonly crypto?: Partial<Crypto> }).crypto;
	if (typeof source?.randomUUID === "function") {
		try {
			return source.randomUUID();
		} catch {
			// Fall back to getRandomValues below.
		}
	}
	if (typeof source?.getRandomValues === "function") {
		try {
			return uuidFromBytes(source.getRandomValues(new Uint8Array(16)));
		} catch {
			return undefined;
		}
	}
	return undefined;
};

//#endregion

//#region Public API

/**
 * Why the `idempotencyKey` option cannot be used, or `undefined` when it can: a
 * value that is neither `true` nor a usable string, or one that differs from an
 * `Idempotency-Key` set by hand in `headers` or `originHeaders`. `true` makes a
 * new key, which would differ from any hand-set one, so the two are refused
 * together. The message never quotes a header value or the key.
 *
 * @internal
 */
export const findInvalidIdempotencyKey = (
	option: unknown,
	headers: Readonly<Record<string, string>> | undefined,
	originHeaders: OriginHeaders | undefined,
): string | undefined => {
	if (option === undefined) return undefined;
	if (option !== true && !(typeof option === "string" && USABLE_KEY.test(option))) {
		return `${OPTION}: expected true or a non-empty string of printable ASCII characters, got ${describe(option)}`;
	}
	const conflicting = handSetKeys(headers, originHeaders).some((value) => value !== option);
	return conflicting
		? `${OPTION}: differs from the Idempotency-Key header set in headers or originHeaders`
		: undefined;
};

/**
 * The `Idempotency-Key` a call sets in its own `headers`, as the request would
 * carry it: Effect stores header names in lower case and keeps the last value
 * set, so this is the last entry whose name matches in any case. Without the
 * `idempotencyKey` option it is the call's key, sent only to the first
 * request's origin as the option's is.
 *
 * `undefined` when `headers` sets none, or when what would be sent is not a
 * string, or cannot be read (only untyped code can pass either): such a header
 * is then left on the request as it was.
 *
 * @internal
 */
export const headerIdempotencyKey = (headers: unknown): string | undefined => {
	if (typeof headers !== "object" || headers === null) return undefined;
	let entries: ReadonlyArray<readonly [string, unknown]>;
	try {
		entries = Object.entries(headers);
	} catch {
		return undefined;
	}
	const matching = entries.filter(([name]) => name.toLowerCase() === IDEMPOTENCY_KEY_HEADER);
	const sent = matching.at(-1)?.[1];
	return typeof sent === "string" ? sent : undefined;
};

/**
 * The methods RFC 9110 §9.2.2 calls idempotent, which the built-in retry rule retries
 * without an idempotency key. Any other method (`POST`, `PATCH`, or one only a
 * JavaScript caller can pass) is retried by default only when every request
 * that carried it also carried a key.
 */
const IDEMPOTENT_METHODS: ReadonlySet<string> = new Set([
	"GET",
	"HEAD",
	"OPTIONS",
	"TRACE",
	"PUT",
	"DELETE",
]);

/**
 * Whether `method` is idempotent (RFC 9110 §9.2.2), compared in any case. A
 * value that is not a string, which only a JavaScript caller can pass, is not.
 *
 * @internal
 */
export const isIdempotentMethod = (method: unknown): boolean =>
	typeof method === "string" && IDEMPOTENT_METHODS.has(method.toUpperCase());

/**
 * Whether a request's headers, as it is about to be sent, carry an
 * `Idempotency-Key` a server can use: printable ASCII with no space at either
 * end, as the option's own string must be. Effect stores header names in lower
 * case and keeps the last value set, so this is the value on the wire.
 *
 * @internal
 */
export const carriesUsableIdempotencyKey = (headers: Readonly<Record<string, string>>): boolean => {
	const value: unknown = headers[IDEMPOTENCY_KEY_HEADER];
	return typeof value === "string" && USABLE_KEY.test(value);
};

/**
 * What one run's latest attempt sent, the hops the
 * fetcher followed itself included: `true` when every request it sent with a
 * method that is not idempotent carried a usable idempotency key (or it sent
 * none with such a method), `false` when one went without, and `undefined`
 * while it has prepared no request at all. It judges the method each request
 * is sent with, which a client's request step may have changed. One per run,
 * written by the attempt as it sends (see `witnessingKeys`) and read by the
 * retry rule once the attempt failed.
 *
 * @internal
 */
export interface KeyWitness {
	keyed: boolean | undefined;
}

/**
 * The call's key: the given string, or a new v4 UUID for `true`. Called once per
 * run, after {@link findInvalidIdempotencyKey} accepted the option, so running
 * the same effect again makes a new key. Fails only when `true` finds no source
 * of randomness.
 *
 * @internal
 */
export const resolveIdempotencyKey = (
	option: string | true | undefined,
):
	| { readonly ok: true; readonly key: string | undefined }
	| { readonly ok: false; readonly message: string } => {
	if (option !== true) return { ok: true, key: option };
	const key = newKey();
	return key === undefined
		? {
				ok: false,
				message: `${OPTION}: no crypto.randomUUID or crypto.getRandomValues to make a key`,
			}
		: { ok: true, key };
};

//#endregion
