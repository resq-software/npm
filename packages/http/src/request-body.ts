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
 * @fileoverview Builds the request a fetcher call sends: the method, the wire
 * URL and the body encoded as `bodyType` says, or why the body cannot be sent.
 *
 * @module @resq-systems/http/request-body
 */

import { assertNever } from "@resq-systems/types";
import { HttpBody, HttpClientRequest } from "effect/http";
import type { FetcherErrorReason } from "./errors.js";
import type { BodyType } from "./options.js";
import type { HttpMethod, RawBody, RequestBody, UrlEncodedBody } from "./types.js";

//#region Types

/**
 * Any body a call can carry; which ones are accepted depends on `bodyType`.
 *
 * @internal
 */
export type EncodableBody = RequestBody | RawBody | UrlEncodedBody;

/**
 * A call's body, and whether it is sent under 4.0's rules whatever
 * `future.strictBody` says: a body `request()` takes, or `options.body` on
 * `del()` and `options()`, is (see {@link encodeRequest}).
 *
 * @internal
 */
export interface CallBody {
	readonly value: EncodableBody | undefined;
	readonly strict: boolean;
}

/**
 * A request with its body attached, or why the body could not be encoded.
 *
 * @internal
 */
export type EncodedRequest =
	| { readonly _tag: "Encoded"; readonly request: HttpClientRequest.HttpClientRequest }
	| {
			readonly _tag: "Refused";
			readonly reason: Extract<
				FetcherErrorReason,
				"body-encoding" | "body-type-mismatch" | "body-not-allowed"
			>;
			readonly message: string;
			readonly cause?: unknown;
	  };

//#endregion

//#region Internal

/**
 * Builds the request for `method` and `url` and attaches `body`.
 *
 * Today's rule attaches it when the method carries one (`POST`, `PUT`, `PATCH`)
 * and it is not `null` or `undefined`, and drops it otherwise. Under
 * `future.strictBody` (`strict`), 4.0's: only `undefined` is no body, a `GET` or
 * `HEAD` body is refused (`body-not-allowed`), any other method sends it, and
 * {@link checkStrictBody} refuses a body `"json"` or `"text"` would not send as
 * written; what it decided is handed to the encoder, which does not decide
 * again.
 *
 * @param url - The wire URL (no fragment).
 * @param strict - `future.strictBody`.
 * @internal
 */
export const encodeRequest = (
	method: HttpMethod,
	url: string,
	body: EncodableBody | undefined,
	bodyType: BodyType,
	strict = false,
): EncodedRequest => {
	const request = buildRequest(method, url);
	if (!strict) {
		return body != null && (method === "POST" || method === "PUT" || method === "PATCH")
			? encodeBody(request, body, bodyType)
			: { _tag: "Encoded", request };
	}
	if (body === undefined) return { _tag: "Encoded", request };
	if (method === "GET" || method === "HEAD") {
		return {
			_tag: "Refused",
			reason: "body-not-allowed",
			message: `A ${method} request cannot carry a body`,
		};
	}
	const checked = checkStrictBody(body, bodyType);
	return checked._tag === "Refused"
		? checked
		: encodeBody(request, body, bodyType, checked.formData);
};

//#endregion

//#region Helpers

/**
 * `JSON.stringify(value)`, or the reason it has no JSON text: it throws for a
 * cycle or a `BigInt`, and returns `undefined` for a value JSON cannot hold
 * (which `HttpBody.json` would silently send as an empty body).
 */
const serializeJson = (
	value: unknown,
):
	| { readonly ok: true; readonly text: string }
	| { readonly ok: false; readonly cause: unknown } => {
	try {
		const text: unknown = JSON.stringify(value);
		return typeof text === "string"
			? { ok: true, text }
			: { ok: false, cause: new TypeError("The value has no JSON representation") };
	} catch (cause) {
		return { ok: false, cause };
	}
};

/**
 * Attaches `body` to `req` as `bodyType` says. A serialisation failure comes
 * back as a fixed phrase with the original error as `cause`: the error's own
 * message can quote the body (a cycle's path, a `toJSON` that throws), so it
 * never reaches `message`.
 *
 * @param formData - Whether `body` is a `FormData`, when
 *   {@link checkStrictBody} has already decided it: that decision is used, so
 *   a `getPrototypeOf` trap is not read a second time and cannot answer
 *   differently. `undefined` to decide here.
 */
const encodeBody = (
	req: HttpClientRequest.HttpClientRequest,
	body: EncodableBody,
	bodyType: BodyType,
	formData?: boolean,
): EncodedRequest => {
	// Real FormData: safe to encode as multipart, regardless of bodyType.
	// `formData` is the strict check's decision (FormData.prototype on the body's
	// chain, as `instanceof` decides), which TypeScript cannot narrow by itself.
	if (formData ?? isFormData(body)) {
		return { _tag: "Encoded", request: HttpClientRequest.bodyFormData(body as FormData)(req) };
	}
	// The remaining discriminant is `bodyType`; an exhaustive switch makes adding a
	// future body type a compile error (via assertNever) rather than a silent JSON
	// fallback. `body` is checked at run time by each case: the overloads keep a
	// typed caller honest, but a JavaScript caller can pass anything.
	switch (bodyType) {
		case "raw":
			return encodeRaw(req, body);
		case "urlencoded":
			return encodeUrlEncoded(req, body);
		case "form":
			// bodyType 'form' was requested but the body is not FormData. Fail fast
			// rather than send a malformed body.
			return {
				_tag: "Refused",
				reason: "body-type-mismatch",
				message: "bodyType 'form' requires a FormData body",
			};
		case "text": {
			if (typeof body !== "object") {
				return { _tag: "Encoded", request: HttpClientRequest.bodyText(String(body))(req) };
			}
			const serialized = serializeJson(body);
			return serialized.ok
				? { _tag: "Encoded", request: HttpClientRequest.bodyText(serialized.text)(req) }
				: {
						_tag: "Refused",
						reason: "body-encoding",
						message: "Failed to serialize request body as text",
						cause: serialized.cause,
					};
		}
		case "json": {
			// The same bytes and content type as `HttpClientRequest.bodyJson`.
			const serialized = serializeJson(body);
			return serialized.ok
				? {
						_tag: "Encoded",
						request: HttpClientRequest.bodyText(serialized.text, "application/json")(req),
					}
				: {
						_tag: "Refused",
						reason: "body-encoding",
						message: "Failed to serialize request body as JSON",
						cause: serialized.cause,
					};
		}
		default:
			return assertNever(bodyType);
	}
};

/** A strict-body refusal. */
type StrictRefusal = Extract<EncodedRequest, { readonly _tag: "Refused" }>;

/**
 * What {@link checkStrictBody} decided: a refusal, or that the body may be
 * encoded, with whether it is a `FormData` (`undefined` when the check did not
 * look, for a `bodyType` other than `"json"` or `"text"`).
 */
type StrictCheck =
	StrictRefusal | { readonly _tag: "Checked"; readonly formData: boolean | undefined };

/**
 * Under `future.strictBody`, refuses a body that `bodyType` `"json"` or `"text"`
 * would not send as written: a function or a symbol (text would send its
 * source or `Symbol(...)`), or an object that is not a plain object, an array
 * or a `FormData` of this realm: a `Blob`, a buffer, a `Date`, a `Map`, a class
 * instance. JSON would turn it into something the caller did not mean (`{}`, a
 * date string, its own fields). Only the body itself is checked. `undefined` to
 * encode it as usual. A body whose prototype cannot be read (a revoked `Proxy`,
 * or one whose `getPrototypeOf` trap throws, even only the first time) is
 * refused as `body-encoding` with the thrown error as `cause`, the way the
 * encoder reports a body it cannot read, rather than sent unchecked. The
 * prototype is read once, here, and everything is decided from that one read,
 * so no helper can swallow its error and read again; whether the body is a
 * `FormData` goes to the encoder with the result, so it does not read again
 * either.
 */
const checkStrictBody = (body: EncodableBody, bodyType: BodyType): StrictCheck => {
	if (bodyType !== "json" && bodyType !== "text") return { _tag: "Checked", formData: undefined };
	const mismatch: StrictRefusal = {
		_tag: "Refused",
		reason: "body-type-mismatch",
		message: `bodyType '${bodyType}' requires a plain object, an array, a string, a number, a boolean, null or a FormData body`,
	};
	// `EncodableBody` has no function or symbol, but a JavaScript caller can pass one.
	const kind: string = typeof body;
	if (kind === "function" || kind === "symbol") return mismatch;
	if (typeof body !== "object" || body === null) return { _tag: "Checked", formData: false };
	let formData: boolean;
	let plain: boolean;
	try {
		const proto: unknown = Object.getPrototypeOf(body);
		formData = isFormDataPrototype(proto);
		plain = formData || isSendableAsJson(body, proto);
	} catch (cause) {
		return {
			_tag: "Refused",
			reason: "body-encoding",
			message: `Failed to serialize request body as ${bodyType === "json" ? "JSON" : "text"}`,
			cause,
		};
	}
	return plain ? { _tag: "Checked", formData } : mismatch;
};

/**
 * This realm's `Object.prototype`, taken when the module loads, so a later
 * change to the global `Object` binding or to `Object.prototype.constructor`
 * does not change which objects are plain.
 */
const OWN_OBJECT_PROTOTYPE: object = Object.prototype;

/** `Object.prototype.isPrototypeOf`, taken when the module loads. */
const isPrototypeOf: (this: object, value: object) => boolean = Object.prototype.isPrototypeOf;

/**
 * Whether an object whose prototype is `proto` is a `FormData` of this realm,
 * as `instanceof FormData` decides: `FormData.prototype` is `proto` or on its
 * chain. Taking the prototype already read, rather than the body, means the
 * body's own `getPrototypeOf` trap is not run again. Throws when a trap further
 * up the chain does.
 */
const isFormDataPrototype = (proto: unknown): boolean => {
	if (typeof FormData !== "function" || proto === null) return false;
	// A function can sit on a FormData's chain too, and `instanceof` accepts it.
	if (typeof proto !== "object" && typeof proto !== "function") return false;
	const formData: object = FormData.prototype;
	return proto === formData || isPrototypeOf.call(formData, proto);
};

/**
 * Whether `future.strictBody` lets `"json"` or `"text"` send `body`, whose
 * prototype `proto` the caller has read: an array, or a plain object (no
 * prototype, or `Object.prototype` of some realm). This realm's
 * `Object.prototype` is recognised by identity, whatever its `constructor`
 * property now holds; another realm's by {@link isRealmObjectPrototype}. The
 * caller reads the prototype first, so a trap that throws fails the call even
 * for an array, whose `Array.isArray` would not run it. Throws when a trap
 * does.
 */
const isSendableAsJson = (body: object, proto: unknown): boolean => {
	if (Array.isArray(body)) return true;
	return (
		proto === null ||
		proto === OWN_OBJECT_PROTOTYPE ||
		(typeof proto === "object" && isRealmObjectPrototype(proto))
	);
};

/** The source text engines give the built-in `Object` constructor. */
const NATIVE_OBJECT_SOURCE = /^function Object\(\) \{\s*\[native code\]\s*\}$/;

/**
 * Whether `proto` is `Object.prototype` of another realm: its own `constructor`
 * is that realm's built-in `Object`, whose `prototype` is `proto`. Nothing else
 * passes, so this also means a root prototype. A null-rooted class
 * (`class C extends null`) has a root prototype too, but its constructor is the
 * class, so its instances are not plain. It fails closed: in a realm whose
 * `Object.prototype.constructor` was removed or replaced, plain objects are
 * refused, as nothing then tells that prototype from a null-rooted one. Read
 * through property descriptors, so no getter runs; a trap that throws
 * propagates.
 */
const isRealmObjectPrototype = (proto: object): boolean => {
	const constructor: unknown = Object.getOwnPropertyDescriptor(proto, "constructor")?.value;
	if (typeof constructor !== "function") return false;
	return (
		Object.getOwnPropertyDescriptor(constructor, "prototype")?.value === proto &&
		NATIVE_OBJECT_SOURCE.test(Function.prototype.toString.call(constructor))
	);
};

/** `application/x-www-form-urlencoded`, the content type of a URL-encoded body. */
const FORM_URLENCODED = "application/x-www-form-urlencoded";

const RAW_MISMATCH =
	"bodyType 'raw' requires a string, ArrayBuffer, typed array, DataView or Blob body";
const URLENCODED_MISMATCH =
	"bodyType 'urlencoded' requires a URLSearchParams or a record of strings, numbers, booleans or arrays of them";

/** Whether `body` is a `FormData`; `false` for a revoked `Proxy`, which throws even here. */
const isFormData = (body: unknown): body is FormData => {
	try {
		return body instanceof FormData;
	} catch {
		return false;
	}
};

/**
 * The getter `proto` defines for `key`, called on `target`. These are the
 * built-in accessors, so a subclass or an own property of the body cannot
 * change what is read, and each throws for a value of the wrong kind.
 */
const readIntrinsic = (proto: object, key: PropertyKey, target: object): unknown => {
	const get = Object.getOwnPropertyDescriptor(proto, key)?.get;
	if (get === undefined) throw new TypeError(`No built-in accessor for ${String(key)}`);
	return Reflect.apply(get, target, []);
};

/** Whether the built-in accessor `proto` defines for `key` accepts `target` (its brand check). */
const passesBrandCheck = (proto: object, key: PropertyKey, target: object): boolean => {
	try {
		readIntrinsic(proto, key, target);
		return true;
	} catch {
		return false;
	}
};

/** A fresh copy of `length` bytes of `buffer` from `offset`; throws for a detached buffer. */
const copyBytes = (buffer: ArrayBufferLike, offset: number, length: number): Uint8Array => {
	const copy = new Uint8Array(length);
	copy.set(new Uint8Array(buffer, offset, length));
	return copy;
};

/**
 * Throws for a typed array that is out of bounds (its resizable buffer shrank
 * below the range it covers) or detached. Its accessors report a length of 0
 * there instead of throwing, which would send an empty body; the built-in
 * `keys` method validates the view first, like every typed-array method.
 */
const assertTypedArrayReadable = (typedArrayPrototype: object, view: ArrayBufferView): void => {
	const keys: unknown = Object.getOwnPropertyDescriptor(typedArrayPrototype, "keys")?.value;
	if (typeof keys !== "function") throw new TypeError("No built-in typed array keys method");
	Reflect.apply(keys, view, []);
};

/**
 * A copy of the bytes a typed array or `DataView` covers. The buffer, offset and
 * length come from the built-in accessors: a typed array's from
 * `%TypedArray%.prototype` (whose `Symbol.toStringTag` getter answers
 * `undefined` for anything else), a `DataView`'s from `DataView.prototype`,
 * whose `byteLength` already throws for a view it cannot read.
 */
const copyView = (view: ArrayBufferView): Uint8Array => {
	const typedArrayPrototype: object = Object.getPrototypeOf(Uint8Array.prototype);
	const isTypedArray = readIntrinsic(typedArrayPrototype, Symbol.toStringTag, view) !== undefined;
	if (isTypedArray) assertTypedArrayReadable(typedArrayPrototype, view);
	const proto = isTypedArray ? typedArrayPrototype : DataView.prototype;
	return copyBytes(
		readIntrinsic(proto, "buffer", view) as ArrayBufferLike,
		readIntrinsic(proto, "byteOffset", view) as number,
		readIntrinsic(proto, "byteLength", view) as number,
	);
};

/**
 * A raw body as it will be sent, read when the call runs: text, a copy of its
 * bytes, or a `Blob` with the type and size its own accessors report. `Mismatch`
 * for a value `bodyType: "raw"` does not send; a read that throws (a detached
 * buffer) propagates to {@link encodeRaw}.
 */
const readRaw = (
	body: unknown,
):
	| { readonly _tag: "Text"; readonly text: string }
	| { readonly _tag: "Bytes"; readonly bytes: Uint8Array }
	| { readonly _tag: "Blob"; readonly blob: Blob; readonly type: string; readonly size: number }
	| { readonly _tag: "Mismatch" } => {
	if (typeof body === "string") return { _tag: "Text", text: body };
	if (typeof body !== "object" || body === null) return { _tag: "Mismatch" };
	if (ArrayBuffer.isView(body)) return { _tag: "Bytes", bytes: copyView(body) };
	// The `byteLength` accessor throws for anything but an ArrayBuffer (a
	// SharedArrayBuffer included) and answers 0 for a detached one, which
	// `copyBytes` then refuses.
	if (passesBrandCheck(ArrayBuffer.prototype, "byteLength", body)) {
		const length = readIntrinsic(ArrayBuffer.prototype, "byteLength", body) as number;
		return { _tag: "Bytes", bytes: copyBytes(body as ArrayBuffer, 0, length) };
	}
	if (typeof Blob === "function" && passesBrandCheck(Blob.prototype, "size", body)) {
		return {
			_tag: "Blob",
			blob: body as Blob,
			type: readIntrinsic(Blob.prototype, "type", body) as string,
			size: readIntrinsic(Blob.prototype, "size", body) as number,
		};
	}
	return { _tag: "Mismatch" };
};

/**
 * Attaches a `bodyType: "raw"` body: a string as `text/plain`, bytes as
 * `application/octet-stream`, a `Blob` with its own type (or
 * `application/octet-stream`) and its size as the content length. Bytes are a
 * copy taken now, so every attempt sends the same ones; a `Blob` cannot change.
 */
const encodeRaw = (req: HttpClientRequest.HttpClientRequest, body: unknown): EncodedRequest => {
	let raw: ReturnType<typeof readRaw>;
	try {
		raw = readRaw(body);
	} catch (cause) {
		return {
			_tag: "Refused",
			reason: "body-encoding",
			message: "Failed to read request body bytes",
			cause,
		};
	}
	switch (raw._tag) {
		case "Text":
			return { _tag: "Encoded", request: HttpClientRequest.bodyText(raw.text)(req) };
		case "Bytes":
			return { _tag: "Encoded", request: HttpClientRequest.bodyUint8Array(raw.bytes)(req) };
		case "Blob":
			return {
				_tag: "Encoded",
				request: HttpClientRequest.setBody(
					HttpBody.raw(raw.blob, {
						contentType: raw.type === "" ? "application/octet-stream" : raw.type,
						contentLength: raw.size,
					}),
				)(req),
			};
		case "Mismatch":
			return { _tag: "Refused", reason: "body-type-mismatch", message: RAW_MISMATCH };
		default:
			return assertNever(raw);
	}
};

/** A canonical array index (`"0"`, `"7"`, not `"07"` or `"foo"`). */
const ARRAY_INDEX = /^(?:0|[1-9]\d*)$/;

/**
 * The items an array holds, in index order. Read through `Object.keys`, so a
 * sparse array costs only its items (walking `length` indexes of
 * `new Array(2 ** 32 - 1)` takes about a minute) and an overridden
 * `Symbol.iterator` is never called. Holes and non-index properties are left
 * out, as the {@link QueryParams} rules leave out missing values.
 */
const arrayItems = (array: ReadonlyArray<unknown>): ReadonlyArray<unknown> =>
	Object.keys(array)
		.filter((key) => ARRAY_INDEX.test(key) && Number(key) < 2 ** 32 - 1)
		.map((key) => array[Number(key)]);

/** A scalar a form field can hold, as text; `undefined` for anything else. */
const formValue = (value: unknown): string | undefined =>
	typeof value === "string" || typeof value === "number" || typeof value === "boolean"
		? String(value)
		: undefined;

/**
 * Whether `value` is a plain record: its prototype is `null` or a root
 * prototype (`Object.prototype` of any realm). A class instance, an array, a
 * `Map`, a `Date` or a `Blob` is not.
 */
const isPlainRecord = (value: object): boolean => {
	const proto: unknown = Object.getPrototypeOf(value);
	return proto === null || (typeof proto === "object" && Object.getPrototypeOf(proto) === null);
};

/**
 * The form a `bodyType: "urlencoded"` body encodes to, read now: a
 * `URLSearchParams` as its own text, a plain record field by field with the
 * {@link QueryParams} rules. `undefined` for a value it does not encode; a read
 * that throws (a getter, a revoked `Proxy`) propagates to
 * {@link encodeUrlEncoded}.
 */
const readUrlEncoded = (body: unknown): string | undefined => {
	if (typeof body !== "object" || body === null) return undefined;
	// The built-in `toString` throws for anything but a URLSearchParams, so it is
	// both the check and the read.
	try {
		return Reflect.apply(URLSearchParams.prototype.toString, body, []) as string;
	} catch {
		// Not a URLSearchParams: try it as a record.
	}
	if (!isPlainRecord(body)) return undefined;
	const form = new URLSearchParams();
	const record = body as Readonly<Record<string, unknown>>;
	for (const key of Object.keys(record)) {
		const value = record[key];
		if (value == null) continue;
		if (!Array.isArray(value)) {
			const text = formValue(value);
			if (text === undefined) return undefined;
			form.append(key, text);
			continue;
		}
		for (const item of arrayItems(value)) {
			if (item == null) continue;
			const text = formValue(item);
			if (text === undefined) return undefined;
			form.append(key, text);
		}
	}
	return form.toString();
};

/**
 * Attaches a `bodyType: "urlencoded"` body as
 * `application/x-www-form-urlencoded` text, encoded now so every attempt sends
 * the same form. A read that throws is refused with a fixed message: the
 * error's own can quote the body.
 */
const encodeUrlEncoded = (
	req: HttpClientRequest.HttpClientRequest,
	body: unknown,
): EncodedRequest => {
	let text: string | undefined;
	try {
		text = readUrlEncoded(body);
	} catch (cause) {
		return {
			_tag: "Refused",
			reason: "body-encoding",
			message: "Failed to encode request body as a URL-encoded form",
			cause,
		};
	}
	return text === undefined
		? { _tag: "Refused", reason: "body-type-mismatch", message: URLENCODED_MISMATCH }
		: { _tag: "Encoded", request: HttpClientRequest.bodyText(text, FORM_URLENCODED)(req) };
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

//#endregion
