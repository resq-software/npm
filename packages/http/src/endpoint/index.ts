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
 * Typed endpoint contracts. {@link endpoint} declares a method, a path
 * template, its parameters, a query, a body and the statuses a call resolves
 * with; {@link call} runs one, and resolves with a union of one
 * `FetcherResponse` per declared status, so narrowing on `status` narrows
 * `data`.
 *
 * ```ts
 * import { call, empty, endpoint, json } from "@resq-systems/http/endpoint";
 *
 * const getIncident = endpoint({
 *   method: "GET",
 *   path: "/incidents/:id",
 *   params: { id: Schema.String },
 *   query: { includeAssets: Schema.optionalKey(Schema.Boolean) },
 *   responses: { 200: json(Incident), 304: empty(), 404: json(NotFound) },
 * });
 *
 * const result = yield* call(getIncident, { params: { id: "INC-123" } }, { baseUrl });
 * ```
 *
 * A call is sent as the verbs send theirs: the same options (but those the
 * endpoint sets), pre-flight, retries, deadline, redirects and hooks.
 *
 * @module @resq-systems/http/endpoint
 */

export {
	type CallArgs,
	call,
	type EndpointCallOptions,
	type EndpointInput,
	type EndpointResult,
} from "./call.js";
export {
	type AnyEndpoint,
	type BodySchema,
	type DeclaredData,
	type DeclaredResponse,
	type DeclaredResponses,
	type EmptyResponse,
	type Endpoint,
	type EndpointDefinition,
	empty,
	endpoint,
	type JsonResponse,
	json,
	type PathParamNames,
	type PathParamSchema,
	type PathParamSpec,
	type PathParamSpecs,
	type PathParamType,
	type QueryFieldSchema,
	type QueryFields,
	type RedirectStatus,
	type ResponseBodySchema,
} from "./contract.js";
