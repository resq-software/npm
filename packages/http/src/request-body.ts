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
import { HttpClientRequest } from "effect/http";
import type { FetcherErrorReason } from "./errors.js";
import type { FetcherOptions, HttpMethod, RequestBody } from "./types.js";

//#region Types

/**
 * A request with its body attached, or why the body could not be encoded.
 *
 * @internal
 */
export type EncodedRequest =
	| { readonly _tag: "Encoded"; readonly request: HttpClientRequest.HttpClientRequest }
	| {
			readonly _tag: "Refused";
			readonly reason: Extract<FetcherErrorReason, "body-encoding" | "body-type-mismatch">;
			readonly message: string;
			readonly cause?: unknown;
	  };

//#endregion

//#region Internal

/**
 * Builds the request for `method` and `url` and attaches `body` when the method
 * carries one (`POST`, `PUT`, `PATCH`) and it is not `null` or `undefined`.
 *
 * @param url - The wire URL (no fragment).
 * @internal
 */
export const encodeRequest = (
	method: HttpMethod,
	url: string,
	body: RequestBody | undefined,
	bodyType: NonNullable<FetcherOptions["bodyType"]>,
): EncodedRequest => {
	const request = buildRequest(method, url);
	return body != null && (method === "POST" || method === "PUT" || method === "PATCH")
		? encodeBody(request, body, bodyType)
		: { _tag: "Encoded", request };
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
 */
const encodeBody = (
	req: HttpClientRequest.HttpClientRequest,
	body: RequestBody,
	bodyType: NonNullable<FetcherOptions["bodyType"]>,
): EncodedRequest => {
	// Real FormData: safe to encode as multipart, regardless of bodyType.
	if (body instanceof FormData) {
		return { _tag: "Encoded", request: HttpClientRequest.bodyFormData(body)(req) };
	}
	// `body` is now narrowed to JsonValue. The remaining discriminant is `bodyType`;
	// an exhaustive switch makes adding a future body type a compile error (via
	// assertNever) rather than a silent JSON fallback.
	switch (bodyType) {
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
