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
 * @fileoverview Public API for `@resq-systems/http` — Effect-based HTTP client with
 * retry, timeout, deadline, tracing, secret redaction, and schema validation.
 *
 * Subpath exports:
 * - `@resq-systems/http` — fetcher, retry, timeout, JSON helpers, observability, security
 * - `@resq-systems/http/observability` — header & URL redaction layers and URL scrubbers
 * - `@resq-systems/http/security` — HTTPS redirect helper, request-ID extraction
 *
 * Requires `effect` (v4) as a peer dependency — the HTTP client lives in core at
 * `effect/http`. `@effect/platform-bun` is an optional peer for `BunHttpClient.layer`
 * when running on Bun; `FetchHttpClient.layer` from core works everywhere else.
 *
 * @module @resq-systems/http
 *
 * @example
 * ```ts
 * import { get, post } from "@resq-systems/http";
 * import { Effect } from "effect";
 *
 * const program = Effect.gen(function* () {
 *   const users = yield* get<User[]>("/api/users");
 *   return users;
 * });
 * ```
 */

export type { FetcherDefaults } from "./defaults.js";
export type {
	FetcherErrorHeaders,
	FetcherErrorKind,
	FetcherErrorMetadata,
	FetcherErrorReason,
	FetcherErrorSafeJSON,
	FetcherErrorSizeSource,
	FetcherErrorTag,
	FetcherFailure,
	FetcherRequestFailure,
	FetcherValidationErrorMetadata,
	FetcherValidationErrorSafeJSON,
	StatusErrorHeaderName,
} from "./errors.js";
export { asHttpClient, provideHttpClient } from "./client.js";
export {
	FetcherAbortedError,
	FetcherDeadlineError,
	FetcherError,
	FetcherParseError,
	FetcherRejectedError,
	FetcherStatusError,
	FetcherTimeoutError,
	FetcherTooLargeError,
	FetcherTransportError,
	FetcherValidationError,
	isFetcherError,
	STATUS_ERROR_HEADERS,
} from "./errors.js";
export { del, fetcher, get, head, options, patch, post, put } from "./fetcher.js";
export {
	getStream,
	type ResponseCallback,
	type WithResponse,
	withResponse,
} from "./handover.js";
export { type Fetcher, makeFetcher } from "./make-fetcher.js";
export { request, requestResponse } from "./request.js";
export {
	delResponse,
	getResponse,
	headResponse,
	optionsResponse,
	patchResponse,
	postResponse,
	putResponse,
} from "./response-verbs.js";
export {
	type OriginLimit,
	type OriginLimitFields,
	type OriginLimitOptions,
	originLimit,
} from "./origin-limit.js";
export { DEFAULT_RETRY_STATUSES } from "./retry.js";
export {
	type RetryBudget,
	type RetryBudgetFields,
	type RetryBudgetOptions,
	retryBudget,
} from "./retry-budget.js";
export { createApiResponseSchema, createPaginatedSchema } from "./schemas.js";
export type {
	AttemptErrorContext,
	AttemptEvent,
	BodyOptions,
	FetcherHookResult,
	FetcherOptions,
	FetcherRequest,
	FetcherResponse,
	FutureOptions,
	Headers,
	HttpMethod,
	JsonValue,
	QueryParams,
	RawBody,
	RequestBody,
	ResponseData,
	ResponseDataByType,
	ResponseType,
	RetryContext,
	RetryEvent,
	SettledEvent,
	SettledOutcome,
	StreamedResponse,
	StreamOptions,
	UrlEncodedBody,
	TracingOptions,
	TypedResponseType,
	ValidationOptions,
} from "./types.js";
export type { BaseUrl, HostPattern, OriginHeaders } from "./url.js";
export type { ValidationIssue, ValidationIssueCode } from "./validation-issues.js";
export type { HttpRedactionOptions } from "./observability.js";
export {
	createHttpRedactionLayer,
	DEFAULT_REDACTED_HEADER_NAMES,
	DEFAULT_REDACTED_QUERY_PARAMS,
	httpRedactionLayer,
	redactAllUrlParams,
	redactingEveryUrlParam,
	redactUrl,
} from "./observability.js";
export {
	getRequestId,
	isRequestId,
	type RequestId,
	sanitizeRequestId,
	shouldRedirectToHttps,
} from "./security.js";
