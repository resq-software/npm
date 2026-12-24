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
 * @fileoverview Typed endpoint contracts: {@link endpoint} declares a method, a
 * path template with its parameters, a query, a body and the statuses a call
 * resolves with, each with its body's schema ({@link json}) or none
 * ({@link empty}). Everything is checked when `endpoint()` runs, so a contract
 * that could send a request outside its template is never built.
 *
 * @module @resq-systems/http/endpoint/contract
 */

import { Schema } from "effect";
import type { HttpMethod, SyncSchema } from "../types.js";

//#region Types

/**
 * A path parameter's schema: it encodes the parameter's value to a string,
 * synchronously and without services, such as `Schema.String` or
 * `Schema.NumberFromString`.
 */
export type PathParamSchema = Schema.Codec<unknown, string, unknown, never>;

/**
 * A path parameter: its schema, or its schema with `redact: true`, which masks
 * its value as `REDACTED` wherever the call reports its URL (errors, the
 * package span, the response's `url` and `finalUrl`) and skips Effect's own
 * client span, which records the path as sent.
 */
export type PathParamSpec =
	PathParamSchema | { readonly schema: PathParamSchema; readonly redact?: boolean | undefined };

/** A query field's schema: it encodes synchronously, without services. */
export type QueryFieldSchema = Schema.Constraint & { readonly EncodingServices: never };

/** A request body's schema: it encodes to JSON, synchronously and without services. */
export type BodySchema = Schema.Codec<unknown, unknown, unknown, never>;

/** A response body's schema: it decodes synchronously, without services. */
export type ResponseBodySchema = SyncSchema<unknown>;

/** A declared status whose body is JSON, decoded by `schema` (see {@link json}). */
export interface JsonResponse<S extends ResponseBodySchema = ResponseBodySchema> {
	readonly _tag: "json";
	readonly schema: S;
}

/** A declared status whose body is empty, its data `null` (see {@link empty}). */
export interface EmptyResponse {
	readonly _tag: "empty";
}

/** How a declared status's body is read. */
export type DeclaredResponse = JsonResponse | EmptyResponse;

/** The statuses that are followed as redirects, which cannot be declared. */
export type RedirectStatus = 301 | 302 | 303 | 307 | 308;

/**
 * The statuses an endpoint resolves with, by status code: `200` or `"200"`,
 * which name the same property (so a quoted redirect status is refused too).
 */
export type DeclaredResponses = { readonly [status: number]: DeclaredResponse } & {
	readonly [S in RedirectStatus]?: never;
};

/** A path parameter spec for each name. */
export type PathParamSpecs = { readonly [name: string]: PathParamSpec };

/** A query field schema for each name. */
export type QueryFields = { readonly [name: string]: QueryFieldSchema };

/** The names of the `:name` parameters in a path template. */
export type PathParamNames<P extends string> = P extends `${string}/:${infer Rest}`
	? Rest extends `${infer Name}/${infer Tail}`
		? Name | PathParamNames<`/${Tail}`>
		: Rest
	: never;

/** The value a path parameter's spec takes. */
export type PathParamType<S> = S extends { readonly schema: infer C extends PathParamSchema }
	? C["Type"]
	: S extends PathParamSchema
		? S["Type"]
		: never;

/** The data a declared status resolves with. */
export type DeclaredData<R> =
	R extends JsonResponse<infer S> ? S["Type"] : R extends EmptyResponse ? null : never;

/**
 * A typed endpoint contract, made by {@link endpoint} and run by `call`. Its
 * type parameters carry what `call` takes and resolves with.
 */
export interface Endpoint<
	M extends HttpMethod = HttpMethod,
	P extends string = string,
	Params extends PathParamSpecs = PathParamSpecs,
	Query extends QueryFields = QueryFields,
	Body extends BodySchema | undefined = BodySchema | undefined,
	Responses extends DeclaredResponses = DeclaredResponses,
> {
	readonly _tag: "Endpoint";
	readonly method: M;
	readonly path: P;
	readonly params: Params;
	readonly query: Query | undefined;
	readonly body: Body;
	readonly responses: Responses;
}

/**
 * Any endpoint: each of {@link Endpoint}'s type parameters is only read, so its
 * defaults bound every endpoint's.
 */
export type AnyEndpoint = Endpoint;

/** What {@link endpoint} takes. */
export type EndpointDefinition<
	M extends HttpMethod,
	P extends string,
	Params extends PathParamSpecs,
	Query extends QueryFields,
	Body extends BodySchema | undefined,
	Responses extends DeclaredResponses,
> = {
	/** The request's method. */
	readonly method: M;
	/**
	 * The path, relative to the call's base URL: it starts with a single `/`, has
	 * no `?`, `#`, `.` or `..` segment, and each segment that starts with `:` is a
	 * parameter, named like an identifier.
	 */
	readonly path: P;
	/** The query's fields, each a schema; `Schema.optionalKey` leaves one out. */
	readonly query?: Query;
	/** The statuses the call resolves with; a `HEAD` endpoint's are all {@link empty}. */
	readonly responses: Responses;
} & ([PathParamNames<P>] extends [never]
	? { readonly params?: undefined }
	: {
			/** One spec for each parameter in `path`, and no other. */
			readonly params: Params & { readonly [K in PathParamNames<P>]: PathParamSpec };
		}) &
	(M extends "GET" | "HEAD"
		? { readonly body?: undefined }
		: { /** The request body's schema. */ readonly body?: Body });

//#endregion

//#region Constants

/** The methods an endpoint may declare. */
const METHODS: ReadonlySet<string> = new Set([
	"GET",
	"POST",
	"PUT",
	"PATCH",
	"DELETE",
	"OPTIONS",
	"HEAD",
]);

/** The statuses that are followed as redirects. */
const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

/**
 * Every endpoint {@link endpoint} made: `call` runs no other, so a contract it
 * runs was always checked.
 */
const MADE = new WeakSet<object>();

/** A parameter's name: an identifier. */
const PARAM_NAME = /^[A-Za-z_$][\w$]*$/;

/** A `.` or `..` segment, each dot plain or percent-encoded (`%2e`, either case). */
const DOT_SEGMENT = /^(?:\.|%2e){1,2}$/i;

/** Characters a path template may not hold: whitespace, controls, `\`, `?` and `#`. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point.
const FORBIDDEN_IN_TEMPLATE = /[\s\u0000-\u001f\u007f\\?#]/;

//#endregion

//#region Internal

/** Fails a definition: a contract that cannot be built is a programming error. */
const refuse = (message: string): never => {
	throw new TypeError(`endpoint(): ${message}`);
};

const isRecord = (value: unknown): value is { readonly [key: string]: unknown } =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Checks a path template and returns its parameter names, in order: one `/`
 * first, no `?`, `#`, whitespace, control character or `\`, no `.` or `..`
 * segment, no empty segment but a trailing one, and each segment that starts
 * with `:` an identifier, named once.
 */
const templateParams = (path: unknown): ReadonlyArray<string> => {
	if (typeof path !== "string") return refuse("path must be a string");
	if (!path.startsWith("/") || path.startsWith("//")) {
		return refuse(`path must start with a single "/": ${JSON.stringify(path)}`);
	}
	if (FORBIDDEN_IN_TEMPLATE.test(path)) {
		return refuse(
			`path must not hold "?", "#", "\\", whitespace or control characters: ${JSON.stringify(path)}`,
		);
	}
	const segments = path.slice(1).split("/");
	const names: string[] = [];
	segments.forEach((segment, index) => {
		if (segment === "" && index < segments.length - 1) {
			refuse(`path must not have an empty segment: ${JSON.stringify(path)}`);
		}
		// A URL parser collapses `%2e` as it collapses `.` (WHATWG URL, "single-dot" and "double-dot" segments).
		if (DOT_SEGMENT.test(segment)) {
			refuse(
				`path must not have a "." or ".." segment, plain or percent-encoded: ${JSON.stringify(path)}`,
			);
		}
		if (!segment.startsWith(":")) return;
		const name = segment.slice(1);
		if (!PARAM_NAME.test(name)) {
			refuse(`path parameter ${JSON.stringify(segment)} must be named like an identifier`);
		}
		if (names.includes(name)) refuse(`path parameter ":${name}" appears twice`);
		names.push(name);
	});
	return names;
};

// The checks below read each part of a definition once and return the frozen
// copy the endpoint keeps, so what `call` runs is exactly what was checked: a
// getter is not read twice, a non-enumerable spec is not dropped, and a later
// change to the caller's objects changes nothing.

/** A path parameter's spec, copied: a bare schema as it is, a wrapper as a frozen copy. */
const copyParamSpec = (name: string, spec: unknown): PathParamSpec => {
	if (Schema.isSchema(spec)) return spec as PathParamSchema;
	if (isRecord(spec)) {
		const { schema, redact } = spec;
		if (Schema.isSchema(schema)) {
			if (redact !== undefined && typeof redact !== "boolean") {
				refuse(`path parameter "${name}": redact must be a boolean`);
			}
			return Object.freeze({ schema: schema as PathParamSchema, redact: redact === true });
		}
	}
	return refuse(`path parameter "${name}" must be a schema, or { schema, redact? }`);
};

/** A spec for each name in the template and no other, copied. */
const copyParams = (names: ReadonlyArray<string>, params: unknown): PathParamSpecs => {
	if (params === undefined) {
		if (names.length > 0) refuse(`params must declare ${names.map((n) => `"${n}"`).join(", ")}`);
		return Object.freeze({});
	}
	if (!isRecord(params)) refuse("params must be an object");
	const record = params as { readonly [key: string]: unknown };
	// Every own name, a non-enumerable one included.
	for (const key of Object.getOwnPropertyNames(record)) {
		if (!names.includes(key)) refuse(`params declares "${key}", which the path does not hold`);
	}
	const copy: { [name: string]: PathParamSpec } = {};
	for (const name of names) {
		if (!Object.hasOwn(record, name)) refuse(`params must declare "${name}"`);
		copy[name] = copyParamSpec(name, record[name]);
	}
	return Object.freeze(copy);
};

/** The query's schemas, copied, or `undefined` for none. */
const copyQuery = (query: unknown): QueryFields | undefined => {
	if (query === undefined) return undefined;
	if (!isRecord(query)) return refuse("query must be an object of schemas");
	const copy: { [name: string]: QueryFieldSchema } = {};
	for (const key of Object.keys(query)) {
		const field = query[key];
		if (!Schema.isSchema(field)) refuse(`query field "${key}" must be a schema`);
		copy[key] = field as QueryFieldSchema;
	}
	return Object.freeze(copy);
};

/** The declared statuses for `method`, each copied as `json(schema)` or `empty()`. */
const copyResponses = (method: string, responses: unknown): DeclaredResponses => {
	if (!isRecord(responses)) return refuse("responses must be an object keyed by status");
	const statuses = Object.keys(responses);
	if (statuses.length === 0) refuse("responses must declare at least one status");
	const copy: { [status: number]: DeclaredResponse } = {};
	for (const key of statuses) {
		const status = Number(key);
		if (!/^[1-5]\d\d$/.test(key) || status < 100 || status > 599) {
			refuse(`response status "${key}" must be an integer from 100 to 599`);
		}
		if (REDIRECT_STATUSES.has(status)) {
			refuse(`response status ${status} is followed as a redirect, so it cannot be declared`);
		}
		const declared = responses[key];
		const tag = isRecord(declared) ? declared._tag : undefined;
		const schema = tag === "json" && isRecord(declared) ? declared.schema : undefined;
		const isJson = tag === "json" && Schema.isSchema(schema);
		const isEmpty = tag === "empty";
		if (!isJson && !isEmpty) refuse(`response status ${status} must be json(schema) or empty()`);
		if (method === "HEAD" && !isEmpty) {
			refuse(`a HEAD response has no body, so status ${status} must be empty()`);
		}
		copy[status] = isEmpty ? EMPTY : json(schema as ResponseBodySchema);
	}
	return Object.freeze(copy);
};

//#endregion

//#region Public API

/**
 * Declares a status whose body is JSON, decoded by `schema` (an empty body is
 * `null`, as for the verbs). A body that is not JSON fails as `kind: "parse"`;
 * one `schema` rejects, as `kind: "validation"`.
 *
 * @example
 * ```ts
 * responses: { 200: json(Incident), 404: json(NotFound) }
 * ```
 */
export const json = <S extends ResponseBodySchema>(schema: S): JsonResponse<S> => {
	if (!Schema.isSchema(schema)) refuse("json() takes a schema");
	return Object.freeze({ _tag: "json", schema });
};

/**
 * Declares a status with an empty body: its data is `null`. A non-empty body
 * fails as `kind: "parse"`.
 *
 * @example
 * ```ts
 * responses: { 204: empty(), 304: empty() }
 * ```
 */
export const empty = (): EmptyResponse => EMPTY;

const EMPTY: EmptyResponse = Object.freeze({ _tag: "empty" });

/**
 * Declares a typed endpoint, for `call` to run. Checked here, throwing a
 * `TypeError` for a contract that cannot be built: a method outside `GET`,
 * `POST`, `PUT`, `PATCH`, `DELETE`, `OPTIONS` and `HEAD`; a path that does not
 * start with a single `/`, or holds `?`, `#`, `\`, whitespace, a control
 * character, a `.` or `..` segment or an empty one (but a trailing one), or a
 * parameter not named like an identifier, or named twice; `params` that do not
 * match the path's parameters one for one; a query field or a parameter that
 * is not a schema; a body on `GET` or `HEAD`; no declared status, a status
 * outside 100–599 or a followed redirect (`301`, `302`, `303`, `307`, `308`);
 * or a `HEAD` status that is not {@link empty}.
 *
 * @example
 * ```ts
 * const getIncident = endpoint({
 *   method: "GET",
 *   path: "/incidents/:id",
 *   params: { id: Schema.String },
 *   query: { includeAssets: Schema.optionalKey(Schema.Boolean) },
 *   responses: { 200: json(Incident), 304: empty(), 404: json(NotFound) },
 * });
 * ```
 */
export const endpoint = <
	const M extends HttpMethod,
	const P extends string,
	const Responses extends DeclaredResponses,
	const Params extends PathParamSpecs = { readonly [K in PathParamNames<P>]: PathParamSpec },
	const Query extends QueryFields = Record<never, never>,
	const Body extends BodySchema | undefined = undefined,
>(
	definition: EndpointDefinition<M, P, Params, Query, Body, Responses>,
): Endpoint<M, P, Params, Query, Body, Responses> => {
	if (!isRecord(definition)) return refuse("takes a definition object");
	const { method, path, params, query, body, responses } = definition as {
		readonly [key: string]: unknown;
	};
	if (typeof method !== "string" || !METHODS.has(method)) {
		refuse(`method must be one of ${[...METHODS].join(", ")}`);
	}
	const names = templateParams(path);
	const keptParams = copyParams(names, params);
	const keptQuery = copyQuery(query);
	if (body !== undefined) {
		if (method === "GET" || method === "HEAD") refuse(`a ${method} request has no body`);
		if (!Schema.isSchema(body)) refuse("body must be a schema");
	}
	const keptResponses = copyResponses(method as string, responses);
	const made: Endpoint<M, P, Params, Query, Body, Responses> = Object.freeze({
		_tag: "Endpoint",
		method: method as M,
		path: path as P,
		params: keptParams as Params,
		query: keptQuery as Query | undefined,
		body: body as Body,
		responses: keptResponses as Responses,
	});
	MADE.add(made);
	return made;
};

/**
 * Whether `value` is an endpoint {@link endpoint} made (and so checked).
 *
 * @internal
 */
export const isEndpoint = (value: unknown): value is Endpoint =>
	typeof value === "object" && value !== null && MADE.has(value);

/**
 * The schema of a path parameter's spec, and whether it is redacted.
 *
 * @internal
 */
export const readParamSpec = (
	spec: PathParamSpec,
): { readonly schema: PathParamSchema; readonly redact: boolean } =>
	Schema.isSchema(spec)
		? { schema: spec, redact: false }
		: { schema: spec.schema, redact: spec.redact === true };

//#endregion
