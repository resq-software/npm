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
 * Compile-time checks for typed endpoints: the parameters inferred from the
 * template, what `call` requires and leaves optional, the options it refuses,
 * the definitions `endpoint` refuses, and the result narrowed by status.
 * Checked by `vitest run` (typecheck mode); never executed.
 */

import { Effect, Schema } from "effect";
import type { HttpClient } from "effect/http";
import { describe, expectTypeOf, it } from "vitest";
import {
	call,
	type EndpointInput,
	type EndpointResult,
	empty,
	endpoint,
	json,
	type PathParamNames,
} from "../src/endpoint/index.js";
import type { FetcherFailure, FetcherResponse } from "../src/index.js";

const Incident = Schema.Struct({ id: Schema.String, title: Schema.String });
const NotFound = Schema.Struct({ error: Schema.String });

const getIncident = endpoint({
	method: "GET",
	path: "/incidents/:id",
	params: { id: Schema.String },
	query: { includeAssets: Schema.optionalKey(Schema.Boolean) },
	responses: { 200: json(Incident), 304: empty(), 404: json(NotFound) },
});

const search = endpoint({
	method: "GET",
	path: "/incidents",
	query: { q: Schema.String, limit: Schema.optionalKey(Schema.NumberFromString) },
	responses: { 200: json(Schema.Array(Incident)) },
});

const create = endpoint({
	method: "POST",
	path: "/orgs/:org/incidents",
	params: { org: { schema: Schema.String, redact: true } },
	body: Schema.Struct({ title: Schema.String }),
	responses: { 201: json(Incident), 409: json(NotFound) },
});

const health = endpoint({ method: "GET", path: "/health", responses: { 204: empty() } });

describe("endpoint – types", () => {
	it("finds the parameters in the template", () => {
		expectTypeOf<PathParamNames<"/a/:x/b/:y">>().toEqualTypeOf<"x" | "y">();
		expectTypeOf<PathParamNames<"/a/:x">>().toEqualTypeOf<"x">();
		expectTypeOf<PathParamNames<"/a/b">>().toEqualTypeOf<never>();
	});

	it("resolves with one member per declared status, data narrowed by status", () => {
		const result = call(getIncident, { params: { id: "INC-1" } });
		expectTypeOf(result).toEqualTypeOf<
			Effect.Effect<
				| FetcherResponse<{ readonly id: string; readonly title: string }, 200>
				| FetcherResponse<null, 304>
				| FetcherResponse<{ readonly error: string }, 404>,
				FetcherFailure,
				HttpClient.HttpClient
			>
		>();
		Effect.map(result, (response) => {
			switch (response.status) {
				case 200:
					expectTypeOf(response.data).toEqualTypeOf<{
						readonly id: string;
						readonly title: string;
					}>();
					break;
				case 304:
					expectTypeOf(response.data).toEqualTypeOf<null>();
					break;
				case 404:
					expectTypeOf(response.data).toEqualTypeOf<{ readonly error: string }>();
					break;
			}
		});
		expectTypeOf<EndpointResult<typeof health>>().toEqualTypeOf<FetcherResponse<null, 204>>();
	});

	it("reads a quoted status key as its status code", () => {
		const quoted = endpoint({
			method: "GET",
			path: "/incidents/:id",
			params: { id: Schema.String },
			responses: { "200": json(Incident), "404": json(NotFound), 304: empty() },
		});
		expectTypeOf<EndpointResult<typeof quoted>>().toEqualTypeOf<
			| FetcherResponse<{ readonly id: string; readonly title: string }, 200>
			| FetcherResponse<{ readonly error: string }, 404>
			| FetcherResponse<null, 304>
		>();
	});

	it("requires the parameters, and leaves out a query whose fields are all optional", () => {
		expectTypeOf<EndpointInput<typeof getIncident>>().toEqualTypeOf<{
			readonly params: { readonly id: string };
			readonly query?: { readonly includeAssets?: boolean };
			readonly body?: undefined;
		}>();
		call(getIncident, { params: { id: "x" }, query: { includeAssets: true } });
		// @ts-expect-error: the parameters are required.
		call(getIncident);
		// @ts-expect-error: the parameters are required.
		call(getIncident, {});
		// @ts-expect-error: a parameter takes its schema's type.
		call(getIncident, { params: { id: 1 } });
	});

	it("requires a query with a required field", () => {
		call(search, { query: { q: "fire", limit: 10 } });
		// @ts-expect-error: `q` is required.
		call(search, {});
		// @ts-expect-error: `q` is required.
		call(search);
	});

	it("requires the body, typed by its schema", () => {
		call(create, { params: { org: "acme" }, body: { title: "Outage" } });
		// @ts-expect-error: the body is required.
		call(create, { params: { org: "acme" } });
		// @ts-expect-error: the body takes its schema's type.
		call(create, { params: { org: "acme" }, body: { title: 1 } });
	});

	it("takes no input when nothing in it is required", () => {
		call(health);
		call(health, {}, { timeout: 1_000 });
		// @ts-expect-error: the endpoint declares no parameters.
		call(health, { params: { id: "x" } });
	});

	it("refuses the options the endpoint sets", () => {
		// @ts-expect-error: the statuses carry their own schemas.
		call(health, {}, { schema: Incident });
		// @ts-expect-error: a declared status is read as declared.
		call(health, {}, { responseType: "text" });
		// @ts-expect-error: the endpoint sets the body.
		call(health, {}, { body: { a: 1 } });
		// @ts-expect-error: the endpoint sets the body type.
		call(health, {}, { bodyType: "text" });
	});

	it("refuses a definition the type checker can see is wrong", () => {
		endpoint({
			method: "GET",
			path: "/x/:id",
			// @ts-expect-error: `id` is missing.
			params: {},
			responses: { 200: empty() },
		});
		// @ts-expect-error: `params` is required for a path with parameters.
		endpoint({ method: "GET", path: "/x/:id", responses: { 200: empty() } });
		endpoint({
			method: "GET",
			path: "/x",
			// @ts-expect-error: a GET request has no body.
			body: Incident,
			responses: { 200: empty() },
		});
		endpoint({
			method: "GET",
			path: "/x",
			// @ts-expect-error: a followed redirect cannot be declared.
			responses: { 301: empty() },
		});
		endpoint({
			method: "GET",
			path: "/x",
			// @ts-expect-error: nor quoted.
			responses: { "308": empty() },
		});
		// @ts-expect-error: json() takes a schema.
		json({ id: "x" });
	});
});
