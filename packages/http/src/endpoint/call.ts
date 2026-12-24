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
 * @fileoverview Runs a typed endpoint: {@link call} encodes the path
 * parameters, the query and the body by their schemas, sends the request as
 * the verbs send theirs (pre-flight, retries, deadline, redirects, hooks), and
 * resolves with the declared status that came back, its body decoded by that
 * status's schema.
 *
 * @module @resq-systems/http/endpoint/call
 */

import { Effect, Result, Schema } from "effect";
import type { HttpClient } from "effect/http";
import type { DeclaredStatuses } from "../declared.js";
import type { FetcherFailure } from "../errors.js";
import { executeFetch } from "../execute.js";
import { rejectCall } from "../preflight.js";
import type { CallBody } from "../request-body.js";
import type { RequestCall } from "../request-call.js";
import { type FindCall, type ResponseEffect, runWith } from "../run-fetch.js";
import type { FetcherOptions, FetcherResponse, QueryParams } from "../types.js";
import {
	type AnyEndpoint,
	type BodySchema,
	type DeclaredData,
	type Endpoint,
	isEndpoint,
	type PathParamNames,
	type PathParamType,
	type QueryFields,
	readParamSpec,
} from "./contract.js";

//#region Types

type Simplify<T> = { [K in keyof T]: T[K] } & {};

/** The path parameters `call` takes for `E`. */
type ParamsInput<E extends AnyEndpoint> = [PathParamNames<E["path"]>] extends [never]
	? { readonly params?: undefined }
	: {
			readonly params: {
				readonly [K in PathParamNames<E["path"]>]: K extends keyof E["params"]
					? PathParamType<E["params"][K]>
					: never;
			};
		};

/** The query `call` takes for `E`: optional when every field is. */
type QueryInput<E extends AnyEndpoint> =
	NonNullable<E["query"]> extends infer Q extends QueryFields
		? [keyof Q] extends [never]
			? { readonly query?: undefined }
			: Record<never, never> extends Schema.Struct.Type<Q>
				? { readonly query?: Schema.Struct.Type<Q> }
				: { readonly query: Schema.Struct.Type<Q> }
		: { readonly query?: undefined };

/** The body `call` takes for `E`. */
type BodyInput<E extends AnyEndpoint> = E["body"] extends infer B extends BodySchema
	? undefined extends B["Type"]
		? { readonly body?: B["Type"] }
		: { readonly body: B["Type"] }
	: { readonly body?: undefined };

/** What `call` takes for endpoint `E`: its path parameters, query and body. */
export type EndpointInput<E extends AnyEndpoint> = Simplify<
	ParamsInput<E> & QueryInput<E> & BodyInput<E>
>;

/**
 * The options `call` takes: a verb's, but for those the endpoint sets
 * (`method`, `params`, `body`, `bodyType`, `schema`, `responseType`), which
 * are refused (`invalid-option`) when set.
 */
export type EndpointCallOptions = Omit<
	FetcherOptions<unknown>,
	"schema" | "responseType" | "body" | "bodyType"
> & {
	readonly schema?: undefined;
	readonly responseType?: undefined;
	readonly body?: undefined;
	readonly bodyType?: undefined;
	readonly params?: undefined;
	readonly method?: undefined;
};

/** `call`'s arguments for `E`: the input may be left out when nothing in it is required. */
export type CallArgs<E extends AnyEndpoint> =
	Record<never, never> extends EndpointInput<E>
		? [input?: EndpointInput<E>, options?: EndpointCallOptions]
		: [input: EndpointInput<E>, options?: EndpointCallOptions];

/**
 * What `call` resolves with for `E`: one member for each declared status, its
 * `data` the status's decoded body (`null` for one declared empty), so
 * narrowing on `status` narrows `data`.
 */
export type EndpointResult<E extends AnyEndpoint> = ResultMembers<
	E["responses"]
>[keyof ResultMembers<E["responses"]>];

/** A declared status's key as its status code: `200` for `200` and for `"200"`. */
type StatusCode<K> = K extends number ? K : K extends `${infer N extends number}` ? N : never;

/** One result per declared status, keyed as declared. */
type ResultMembers<R> = {
	readonly [S in keyof R as [StatusCode<S>] extends [never] ? never : S]-?: FetcherResponse<
		DeclaredData<R[S]>,
		StatusCode<S>
	>;
};

/** A refusal before anything is sent. */
type Refusal = ReturnType<typeof rejectCall>;

/** What a call sends, once its input is encoded, or why it cannot be sent. */
type Encoded =
	| {
			readonly _tag: "Encoded";
			readonly path: string;
			readonly params: QueryParams | undefined;
			readonly body: CallBody;
			readonly maskUrl: ((text: string) => string) | undefined;
	  }
	| { readonly _tag: "Refused"; readonly refusal: Refusal };

/** A query value that can be sent. */
type QueryValue = string | number | boolean | ReadonlyArray<string | number | boolean>;

//#endregion

//#region Constants

/** The options an endpoint sets, refused when a call sets them. */
const ENDPOINT_OPTIONS = [
	"method",
	"params",
	"body",
	"bodyType",
	"schema",
	"responseType",
] as const;

/** What a path parameter's encoded value may not hold: `/`, `\` or a control character. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point.
const FORBIDDEN_IN_SEGMENT = /[/\\\u0000-\u001f\u007f]/;

/** What a masked path parameter is replaced with. */
const MASK = "REDACTED";

//#endregion

//#region Internal

/** The declared statuses as the attempt reads them, built once per endpoint. */
const declaredCache = new WeakMap<AnyEndpoint, DeclaredStatuses>();

const declaredOf = (endpoint: AnyEndpoint): DeclaredStatuses => {
	const cached = declaredCache.get(endpoint);
	if (cached !== undefined) return cached;
	const statuses: DeclaredStatuses = new Map(
		Object.entries(endpoint.responses as object).map(([status, declared]) => [
			Number(status),
			declared,
		]),
	);
	declaredCache.set(endpoint, statuses);
	return statuses;
};

/** The query's struct schema, built once per endpoint. */
const queryCache = new WeakMap<AnyEndpoint, Schema.Codec<unknown, unknown, unknown, never>>();

const querySchemaOf = (
	endpoint: AnyEndpoint,
	fields: QueryFields,
): Schema.Codec<unknown, unknown, unknown, never> => {
	const cached = queryCache.get(endpoint);
	if (cached !== undefined) return cached;
	const schema = Schema.Struct(fields);
	queryCache.set(endpoint, schema);
	return schema;
};

/** A refusal of the input before anything is sent. */
const refusal = (
	message: string,
	url: string,
	reason: "invalid-option" | "invalid-url",
): { readonly _tag: "Refused"; readonly refusal: Refusal } => ({
	_tag: "Refused",
	refusal: rejectCall(message, url, reason),
});

/** A field of the caller's input, read once; a throwing getter is a refusal. */
const readField = (
	input: unknown,
	key: "params" | "query" | "body",
): { readonly ok: true; readonly value: unknown } | { readonly ok: false } => {
	if (input === undefined) return { ok: true, value: undefined };
	if (typeof input !== "object" || input === null) return { ok: false };
	try {
		return { ok: true, value: Reflect.get(input, key) };
	} catch {
		return { ok: false };
	}
};

/** An own property of `record`, read in a guard (a throwing getter reads as unset). */
const readOwn = (record: unknown, key: string): unknown => {
	if (typeof record !== "object" || record === null) return undefined;
	try {
		return Object.hasOwn(record, key) ? Reflect.get(record, key) : undefined;
	} catch {
		return undefined;
	}
};

/**
 * Encodes `value` by `schema`, or `undefined` when the schema rejects it or
 * encoding throws (a getter on the input, a transformation that throws), so a
 * caller's input is refused, never a defect.
 */
const encodeBy = (
	schema: Parameters<typeof Schema.encodeUnknownResult>[0],
	value: unknown,
): { readonly value: unknown } | undefined => {
	try {
		const encoded = Schema.encodeUnknownResult(schema)(value);
		return Result.isFailure(encoded) ? undefined : { value: encoded.success };
	} catch {
		return undefined;
	}
};

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The characters that continue a token: a value is masked only where none touches it. */
const TOKEN_CHARS = "A-Za-z0-9_~-";
const IS_TOKEN_CHAR = new RegExp(`^[${TOKEN_CHARS}]$`);

const utf8 = new TextEncoder();

/** A character percent-encoded, each UTF-8 byte once or twice: `%40`, `%2540`. */
const escapesOf = (char: string): string =>
	[...utf8.encode(char)].map((byte) => `%(?:25)?${byte.toString(16).padStart(2, "0")}`).join("");

/**
 * One character of a value as a URL may carry it: as it is, or percent-encoded
 * (see {@link escapesOf}) in either letter case (`s` as `%73` and as `%53`;
 * the pattern's `i` flag covers raw letters and hex digits, not the byte a
 * letter of the other case encodes to), or, for a space, `+`.
 */
const charPattern = (char: string): string => {
	const cases = new Set([char, char.toLowerCase(), char.toUpperCase()]);
	const forms = [escapeRegExp(char), ...[...cases].map(escapesOf)];
	if (char === " ") forms.push("\\+");
	return `(?:${forms.join("|")})`;
};

/**
 * One value as a whole token: no token character right before it (a
 * percent-escape may end there, as in `%2F` or `%252F`) or right after it, where the
 * value itself starts or ends with one.
 */
const valuePattern = (value: string): string => {
	const chars = [...value];
	const before = IS_TOKEN_CHAR.test(chars[0] ?? "")
		? `(?<=^|[^${TOKEN_CHARS}]|%(?:25)?[0-9A-Fa-f]{2})`
		: "";
	const after = IS_TOKEN_CHAR.test(chars.at(-1) ?? "") ? `(?=$|[^${TOKEN_CHARS}])` : "";
	return `${before}${chars.map(charPattern).join("")}${after}`;
};

/**
 * Masks `values` as `REDACTED` wherever one appears in a text as a whole token
 * (so the `1` of `/v1/` stays when the value is `1`), each character as it is
 * or percent-encoded in either case of hex, once or twice, and the letters in
 * any case: in a path segment, a relative `Location`, a query value such as a
 * login redirect's `?next=%2Fusers%2F…`, or before an extension.
 */
const maskFor = (values: ReadonlyArray<string>): ((text: string) => string) | undefined => {
	const distinct = [...new Set(values)].filter((value) => value !== "");
	if (distinct.length === 0) return undefined;
	const alternatives = distinct.sort((a, b) => b.length - a.length).map(valuePattern);
	const pattern = new RegExp(alternatives.join("|"), "gi");
	return (text) => text.replace(pattern, MASK);
};

/**
 * A path parameter's value encoded by its schema to a non-empty string, or why
 * it is refused: its schema rejects it, or it is empty, `.` or `..`, or holds
 * `/`, `\` or a control character, or cannot be percent-encoded.
 */
const encodeSegment = (
	name: string,
	schema: Parameters<typeof Schema.encodeUnknownResult>[0],
	value: unknown,
): { readonly ok: true; readonly text: string; readonly sent: string } | string => {
	const encoded = encodeBy(schema, value);
	if (encoded === undefined) return `Path parameter "${name}" does not match its schema`;
	const text = encoded.value;
	if (typeof text !== "string" || text === "") {
		return `Path parameter "${name}" must encode to a non-empty string`;
	}
	if (text === "." || text === ".." || FORBIDDEN_IN_SEGMENT.test(text)) {
		return `Path parameter "${name}" must not be "." or "..", or hold "/", "\\" or a control character`;
	}
	try {
		return { ok: true, text, sent: encodeURIComponent(text) };
	} catch {
		// A lone surrogate cannot be percent-encoded.
		return `Path parameter "${name}" is not well-formed text`;
	}
};

/**
 * The path, each parameter encoded by its schema and then with
 * `encodeURIComponent`, or a refusal (`invalid-url`, the template as its URL,
 * without the value; see {@link encodeSegment}).
 */
const encodePath = (
	endpoint: AnyEndpoint,
	params: unknown,
):
	| { readonly _tag: "Path"; readonly path: string; readonly redacted: ReadonlyArray<string> }
	| { readonly _tag: "Refused"; readonly refusal: Refusal } => {
	const redacted: string[] = [];
	const segments: string[] = [];
	for (const segment of endpoint.path.split("/")) {
		if (!segment.startsWith(":")) {
			segments.push(segment);
			continue;
		}
		const name = segment.slice(1);
		const spec = readParamSpec(endpoint.params[name]);
		const encoded = encodeSegment(name, spec.schema, readOwn(params, name));
		if (typeof encoded === "string") return refusal(encoded, endpoint.path, "invalid-url");
		if (spec.redact) redacted.push(encoded.text);
		segments.push(encoded.sent);
	}
	return { _tag: "Path", path: segments.join("/"), redacted };
};

/** Whether a query value can be sent: a string, number or boolean, or an array of them. */
const isSendable = (value: unknown): value is QueryValue => {
	const scalar = (item: unknown) =>
		typeof item === "string" || typeof item === "number" || typeof item === "boolean";
	return scalar(value) || (Array.isArray(value) && value.every(scalar));
};

/**
 * The query, encoded by the endpoint's query schema, or a refusal
 * (`invalid-option`, without the values) for one it rejects or that encodes a
 * field to anything but a string, number or boolean, or an array of them. A
 * field left out, or encoded as `undefined`, is not sent.
 */
const encodeQuery = (
	endpoint: AnyEndpoint,
	query: unknown,
	url: string,
):
	| { readonly _tag: "Query"; readonly params: QueryParams | undefined }
	| { readonly _tag: "Refused"; readonly refusal: Refusal } => {
	const fields = endpoint.query;
	if (fields === undefined) {
		return query === undefined
			? { _tag: "Query", params: undefined }
			: refusal('Invalid option "query": the endpoint declares no query', url, "invalid-option");
	}
	const encoded = encodeBy(querySchemaOf(endpoint, fields), query ?? {});
	if (encoded === undefined || typeof encoded.value !== "object" || encoded.value === null) {
		return refusal(
			`Invalid option "query": it does not match the endpoint's query schema`,
			url,
			"invalid-option",
		);
	}
	const params: Record<string, QueryValue> = {};
	for (const [key, value] of Object.entries(encoded.value)) {
		if (value === undefined) continue;
		if (!isSendable(value)) {
			return refusal(
				`Invalid option "query": field "${key}" must encode to a string, number or boolean, or an array of them`,
				url,
				"invalid-option",
			);
		}
		params[key] = value;
	}
	return { _tag: "Query", params: Object.keys(params).length === 0 ? undefined : params };
};

/**
 * The body, encoded by the endpoint's body schema, or refused before sending
 * (`body-encoding`, without the value) when the schema rejects it.
 */
const encodeBody = (endpoint: AnyEndpoint, body: unknown): CallBody => {
	const schema = endpoint.body;
	if (schema === undefined) {
		return body === undefined
			? { value: undefined }
			: { value: undefined, refused: { message: "The endpoint declares no request body" } };
	}
	const encoded = encodeBy(schema, body);
	return encoded === undefined
		? {
				value: undefined,
				refused: { message: "Request body does not match the endpoint's body schema" },
			}
		: // Sent as JSON: `encodeRequest` refuses a value JSON cannot hold.
			{ value: encoded.value as CallBody["value"] };
};

/** What a call sends for `input`, or why it cannot be sent. */
const encodeInput = (endpoint: AnyEndpoint, input: unknown): Encoded => {
	const params = readField(input, "params");
	const query = readField(input, "query");
	const body = readField(input, "body");
	if (!params.ok || !query.ok || !body.ok) {
		return refusal(
			"Invalid input: call() takes { params?, query?, body? }",
			endpoint.path,
			"invalid-option",
		);
	}
	const path = encodePath(endpoint, params.value);
	if (path._tag === "Refused") return path;
	const maskUrl = maskFor(path.redacted);
	const shown = maskUrl === undefined ? path.path : maskUrl(path.path);
	const encodedQuery = encodeQuery(endpoint, query.value, shown);
	if (encodedQuery._tag === "Refused") return encodedQuery;
	return {
		_tag: "Encoded",
		path: path.path,
		params: encodedQuery.params,
		body: encodeBody(endpoint, body.value),
		maskUrl,
	};
};

/** The first option the endpoint sets that the call's options set too. */
const setEndpointOption = (once: FetcherOptions<unknown>): string | undefined => {
	for (const key of ENDPOINT_OPTIONS) {
		let value: unknown;
		try {
			value = Reflect.get(once, key);
		} catch {
			return key;
		}
		if (value !== undefined) return key;
	}
	return undefined;
};

/** Finds what one run of `endpoint` sends, or why it cannot be sent. */
const findEndpointCall =
	(endpoint: AnyEndpoint, encoded: Encoded): FindCall<unknown> =>
	(once): RequestCall | Refusal => {
		const option = setEndpointOption(once);
		if (option !== undefined) {
			return rejectCall(
				`Invalid option "${option}": call() sets it from the endpoint`,
				endpoint.path,
				"invalid-option",
			);
		}
		if (encoded._tag === "Refused") return encoded.refusal;
		return {
			_tag: "Call",
			input: encoded.path,
			method: endpoint.method,
			params: encoded.params,
			body: encoded.body,
		};
	};

//#endregion

//#region Public API

/**
 * Runs `endpoint`: resolves with the declared status that came back, its
 * `data` decoded by that status's schema (`null` for one declared `empty()`),
 * with the response metadata the verbs return. Narrow on `status` to narrow
 * `data`.
 *
 * Everything else stays in the error channel, as for the verbs: an undeclared
 * status fails as a status failure (a `2xx` one too), a declared body that is
 * not JSON as `kind: "parse"`, one its schema rejects as `kind: "validation"`,
 * one past `maxResponseBytes` as `too-large`. A refused input fails before
 * anything is sent (`kind: "rejected"`, without the value): a path parameter
 * as `invalid-url`, the query or input as `invalid-option`, the body as
 * `body-encoding`.
 *
 * Declaring a status does not change retries: a declared status the retry
 * policy retries is retried while retries remain, its body discarded unread
 * past `maxErrorBodyBytes`; on the last attempt, or when it is not retried, it
 * is read in full within `maxResponseBytes` and becomes the result, so
 * `onError` does not fire and `onSettled` reports a success.
 *
 * @example
 * ```ts
 * const result = yield* call(getIncident, { params: { id: "INC-123" } });
 * switch (result.status) {
 *   case 200: return result.data; // Incident
 *   case 304: return cached;      // result.headers carries the etag
 *   case 404: return undefined;   // result.data is NotFound
 * }
 * ```
 */
export const call = <E extends AnyEndpoint>(
	endpoint: E,
	...args: CallArgs<E>
): Effect.Effect<EndpointResult<E>, FetcherFailure, HttpClient.HttpClient> =>
	Effect.suspend(() => {
		const [input, options] = args as readonly [unknown?, EndpointCallOptions?];
		const runOptions = (options ?? {}) as FetcherOptions<unknown>;
		const contract: Endpoint | undefined = isEndpoint(endpoint) ? endpoint : undefined;
		const encoded: Encoded =
			contract === undefined
				? refusal("call() takes an endpoint made by endpoint()", "", "invalid-option")
				: encodeInput(contract, input);
		const maskUrl = encoded._tag === "Encoded" ? encoded.maskUrl : undefined;
		const run: ResponseEffect<unknown> = runWith(
			runOptions,
			undefined,
			contract === undefined
				? () => (encoded as { refusal: Refusal }).refusal
				: findEndpointCall(contract, encoded),
			({ preflight, call: sent, redactedQueryNames }, once, progress) =>
				executeFetch(preflight, sent.method, once, sent.body, redactedQueryNames, progress, {
					// Set whenever a call gets this far: only an endpoint's call passes.
					declared: contract === undefined ? new Map() : declaredOf(contract),
					route: contract?.path,
					maskUrl,
				}),
			maskUrl,
		);
		// The attempt resolves only with a declared status, its data decoded by
		// that status's schema: the member of `EndpointResult<E>` for it.
		return run as Effect.Effect<EndpointResult<E>, FetcherFailure, HttpClient.HttpClient>;
	});

//#endregion
