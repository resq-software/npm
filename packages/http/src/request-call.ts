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
 * @fileoverview Reads and checks what a call takes beside its options when it is
 * given in them: `request()`'s `url`, `method`, `params` and `body`, and
 * `options.body` on `del()` and `options()`. Each is read once, a getter that
 * throws is a refusal rather than a defect, and a refusal never quotes a value
 * that could hold a secret.
 *
 * @module @resq-systems/http/request-call
 */

import { isOneOf, isString } from "@resq-systems/types";
import { redactUrlWithPatterns } from "./observability.js";
import { showKind } from "./options.js";
import { type Preflight, type PreflightOptions, rejectCall } from "./preflight.js";
import type { CallBody, EncodableBody } from "./request-body.js";
import type { HttpMethod, QueryParams } from "./types.js";

//#region Types

/** A pre-flight rejection. */
type Rejected = Extract<Preflight, { readonly _tag: "Rejected" }>;

/**
 * What a `request()` call sends, read once from its object.
 *
 * @internal
 */
export interface RequestCall {
	readonly _tag: "Call";
	readonly input: string;
	readonly method: HttpMethod;
	readonly params: QueryParams | undefined;
	readonly body: CallBody;
}

/** One field read inside a guard. */
type Read = { readonly ok: true; readonly value: unknown } | { readonly ok: false };

//#endregion

//#region Constants

/** The methods the package sends, upper case, as `request()` checks `method`. */
const isHttpMethod = isOneOf("GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "HEAD");

const METHODS_SHOWN = '"GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS" or "HEAD"';

/**
 * A string `method` the refusal quotes: a short word, as a mistyped method is.
 * Anything else (a URL put in the wrong field, say) is named by its type, so a
 * query token in it never reaches the message.
 */
const QUOTABLE_METHOD = /^[A-Za-z]{0,16}$/;

//#endregion

//#region Internal

/**
 * Whether `init` is an options object `request()` can read: not `null`, not an
 * array, and not one that refuses every read (a revoked `Proxy`, whose
 * prototype cannot be read either).
 *
 * @internal
 */
export const isRequestInit = (init: unknown): init is object => {
	// `showKind` is "object" only for a non-null object that is not an array.
	if (showKind(init) !== "object") return false;
	try {
		Reflect.getPrototypeOf(init as object);
		return true;
	} catch {
		return false;
	}
};

/**
 * Refuses a `request()` given something other than an options object it can
 * read. The URL is unknown, so the error reports `""`.
 *
 * @param init - What `request()` was given.
 * @internal
 */
export const rejectRequestInit = (init: unknown): Rejected =>
	rejectCall(
		`Invalid request: expected an options object, got ${
			showKind(init) === "object" ? "an object that cannot be read" : showKind(init)
		}`,
		"",
		"invalid-option",
	);

/**
 * Reads `url`, `method`, `params` and `body` from a `request()` object, once
 * each and in that order, and checks the first three; the body is checked
 * when it is encoded.
 *
 * @param init - The run's options, as `readOnce` (and a client's merge) wrap
 *   them: the object `request()` was given.
 * @param redactedQueryNames - Names to redact in a refusal's URL.
 * @internal
 */
export const readRequestCall = (
	init: PreflightOptions,
	redactedQueryNames: ReadonlyArray<string | RegExp>,
): RequestCall | Rejected => {
	const url = readField(init, "url");
	if (!url.ok) return rejectCall(unreadable("url"), "", "invalid-url");
	if (!isString(url.value)) {
		return rejectCall(
			`Invalid request option "url": expected a string, got ${showKind(url.value)}`,
			"",
			"invalid-url",
		);
	}
	return readCallFields(init, url.value, redactUrlWithPatterns(url.value, redactedQueryNames));
};

/**
 * Reads `method`, `params` and `body` from the options of `withResponse` or
 * `getStream`, as `request()` reads them, and refuses `schema` and
 * `responseType`: the body is read through the response, not decoded by the
 * call. A client's defaults never carry either, so only the call's own are read.
 * With `use`, it first refuses a `withResponse` call whose callback is not a
 * function, before anything is sent.
 * @param input - The call's URL, as given.
 * @param init - The run's options, as `readOnce` (and a client's merge) wrap them.
 * @param redactedQueryNames - Names to redact in a refusal's URL.
 * @param use - `withResponse`'s callback, as given; absent for `getStream`.
 * @internal
 */
export const readHandoverCall = (
	input: string,
	init: PreflightOptions,
	redactedQueryNames: ReadonlyArray<string | RegExp>,
	use?: { readonly value: unknown },
): RequestCall | Rejected => {
	const safeUrl = typeof input === "string" ? redactUrlWithPatterns(input, redactedQueryNames) : "";
	if (use !== undefined && typeof use.value !== "function") {
		const got = use.value === null ? "null" : typeof use.value;
		return rejectCall(
			`Invalid withResponse call: expected a callback, got ${got}`,
			safeUrl,
			"invalid-option",
		);
	}
	for (const key of ["schema", "responseType"] as const) {
		const value = readField(init, key);
		if (!value.ok) return rejectCall(unreadable(key), safeUrl, "invalid-option");
		if (value.value !== undefined) {
			return rejectCall(
				`Invalid option "${key}": withResponse and getStream hand the body over unread, so they take none; read it with the response's readers`,
				safeUrl,
				"invalid-option",
			);
		}
	}
	return readCallFields(init, input, safeUrl);
};

/**
 * Reads and checks `method` and `params`, and reads `body`, once each and in
 * that order; the body is checked when it is encoded.
 */
const readCallFields = (
	init: PreflightOptions,
	input: string,
	safeUrl: string,
): RequestCall | Rejected => {
	const method = readField(init, "method");
	if (!method.ok) return rejectCall(unreadable("method"), safeUrl, "invalid-option");
	if (method.value !== undefined && !isHttpMethod(method.value)) {
		return rejectCall(
			`Invalid request option "method": expected ${METHODS_SHOWN}, got ${showMethod(method.value)}`,
			safeUrl,
			"invalid-option",
		);
	}

	const params = readField(init, "params");
	if (!params.ok) return rejectCall(unreadable("params"), safeUrl, "invalid-option");
	if (params.value != null && showKind(params.value) !== "object") {
		return rejectCall(
			`Invalid request option "params": expected an object of query parameters, got ${showKind(params.value)}`,
			safeUrl,
			"invalid-option",
		);
	}

	const body = readField(init, "body");
	if (!body.ok) return rejectCall(unreadable("body"), safeUrl, "invalid-option");

	return {
		_tag: "Call",
		input,
		method: method.value ?? "GET",
		// A non-array object; its values are serialised as the verbs' `params` are.
		params: (params.value ?? undefined) as QueryParams | undefined,
		// Any value: the encoder checks it.
		body: { value: body.value as EncodableBody | undefined },
	};
};

/**
 * Reads `options.body` once, for `del()` and `options()`.
 *
 * @param input - The call's URL, redacted before a refusal reports it.
 * @internal
 */
export const readBodyOption = (
	options: PreflightOptions,
	input: string,
	redactedQueryNames: ReadonlyArray<string | RegExp>,
): CallBody | Rejected => {
	const body = readField(options, "body");
	if (body.ok) return { value: body.value as EncodableBody | undefined };
	return rejectCall(
		'Invalid option "body": got a value that cannot be read',
		redactUrlWithPatterns(input, redactedQueryNames),
		"invalid-option",
	);
};

//#endregion

//#region Helpers

/** Reads `key` from `object` once; a getter that throws, or a revoked `Proxy`, is `ok: false`. */
const readField = (object: object, key: string): Read => {
	try {
		return { ok: true, value: Reflect.get(object, key) };
	} catch {
		return { ok: false };
	}
};

/** The refusal of a field that cannot be read; what was thrown is never quoted. */
const unreadable = (key: string): string =>
	`Invalid request option "${key}": got a value that cannot be read`;

/** A refused `method` as the message shows it (see {@link QUOTABLE_METHOD}). */
const showMethod = (value: unknown): string =>
	isString(value) && QUOTABLE_METHOD.test(value) ? JSON.stringify(value) : showKind(value);

//#endregion
