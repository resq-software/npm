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
 * @fileoverview Pre-flight checks for a fetcher call, all before any I/O:
 * validates the numeric options and origin-header keys, resolves the base URL
 * and request target, and applies the host allow/block lists and URL-scheme rule.
 *
 * @module @resq-systems/http/preflight
 */

import { Effect } from "effect";
import { UrlParams } from "effect/http";
import { FetcherError, type FetcherErrorReason } from "./errors.js";
import { findInvalidIdempotencyKey, resolveIdempotencyKey } from "./idempotency.js";
import { DEFAULT_REDACTED_QUERY_PARAMS, redactUrlWithPatterns } from "./observability.js";
import {
	type BodyType,
	findInvalidHook,
	findInvalidJitter,
	findInvalidNumericOption,
	findInvalidSignal,
	type ResolvedFuture,
	resolveBodyType,
	resolveFuture,
	resolveTracing,
	resolveValidationMode,
	type ValidationMode,
} from "./options.js";
import { hasPageContext } from "./runtime.js";
import type { FetcherOptions, QueryParams } from "./types.js";
import {
	appendQueryString,
	type CompiledOriginHeaders,
	checkHostPolicy,
	compileOriginHeaders,
	isAbsoluteHttpUrl,
	isHttpProtocol,
	joinBaseUrl,
	type RequestTarget,
	resolveBaseUrl,
	resolveRequestTarget,
} from "./url.js";

//#region Types

/**
 * Options the pre-flight checks read; none depends on the response type.
 *
 * @internal
 */
export type PreflightOptions = Pick<
	FetcherOptions,
	| "retries"
	| "retryDelay"
	| "retryJitter"
	| "maxRetryDelay"
	| "timeout"
	| "deadline"
	| "maxRetryAfter"
	| "maxErrorBodyChars"
	| "maxResponseBytes"
	| "maxErrorBodyBytes"
	| "maxRedirects"
	| "redactedQueryParams"
	| "baseUrl"
	| "originHeaders"
	| "allowedHosts"
	| "blockedHosts"
	| "signal"
	| "onAttemptError"
	| "onRetry"
	| "headers"
	| "validation"
	| "bodyType"
	| "tracing"
	| "idempotencyKey"
	| "future"
>;

/**
 * Result of {@link runPreflight}: a request ready to send, or why it must not be.
 *
 * @internal
 */
export type Preflight =
	| {
			readonly _tag: "Ready";
			readonly target: RequestTarget;
			readonly originEntries: CompiledOriginHeaders;
			/** The call's `Idempotency-Key`, made for this run, when the option is set. */
			readonly idempotencyKey: string | undefined;
			/** How the schema reports a rejected body, read once from `validation`. */
			readonly validationErrors: ValidationMode;
			/** How the body is sent, read once from `bodyType`. */
			readonly bodyType: BodyType;
			/** Whether Effect's own client span is made, read once from `tracing`. */
			readonly clientSpan: boolean;
			/** The 4.0 opt-ins, each read once from `future`. */
			readonly future: ResolvedFuture;
	  }
	| { readonly _tag: "Rejected"; readonly error: FetcherError };

//#endregion

//#region Constants

const EMPTY = "";

//#endregion

//#region Internal

/**
 * The query-parameter names one call redacts wherever it reports a URL: the
 * fiber's `UrlParams.CurrentRedactedNames` (which `createHttpRedactionLayer`
 * extends), the package defaults and the call's own `redactedQueryParams`.
 *
 * Read once per run, before pre-flight, and handed to both pre-flight and
 * execution, so rejections, attempt errors, transport messages and span
 * attributes all redact with the same list.
 *
 * @internal
 */
export const currentQueryRedactionNames = (
	perCall: ReadonlyArray<string | RegExp> | undefined,
): Effect.Effect<ReadonlyArray<string | RegExp>> =>
	Effect.map(UrlParams.CurrentRedactedNames, (fiberNames) => [
		...fiberNames,
		...DEFAULT_REDACTED_QUERY_PARAMS,
		...(perCall ?? []),
	]);

/**
 * Validates the options, builds and resolves the request URL, and applies the
 * host lists, all before any I/O.
 *
 * @param redactedQueryNames - Names to redact in a rejection's URL and message
 *   (see {@link currentQueryRedactionNames}).
 * @internal
 */
export const runPreflight = (
	input: string,
	options: PreflightOptions,
	params: QueryParams | undefined,
	redactedQueryNames: ReadonlyArray<string | RegExp>,
): Preflight => {
	const { allowedHosts, blockedHosts } = options;
	const redact = (url: string): string => redactUrlWithPatterns(url, redactedQueryNames);
	const safeInput = redact(input);

	const invalidOption =
		findInvalidNumericOption(options) ??
		findInvalidJitter(options.retryJitter) ??
		findInvalidSignal(options.signal) ??
		findInvalidHook("onAttemptError", options.onAttemptError) ??
		findInvalidHook("onRetry", options.onRetry) ??
		findInvalidIdempotencyKey(options.idempotencyKey, options.headers, options.originHeaders);
	if (invalidOption !== undefined) {
		return rejectPreflight(invalidOption, safeInput, "invalid-option");
	}
	const validation = resolveValidationMode(options);
	if (!validation.ok) {
		return rejectPreflight(validation.message, safeInput, "invalid-option");
	}
	const body = resolveBodyType(options);
	if (!body.ok) {
		return rejectPreflight(body.message, safeInput, "invalid-option");
	}
	const tracing = resolveTracing(options);
	if (!tracing.ok) {
		return rejectPreflight(tracing.message, safeInput, "invalid-option");
	}
	const future = resolveFuture(options);
	if (!future.ok) {
		return rejectPreflight(future.message, safeInput, "invalid-option");
	}

	const origins = compileOriginHeaders(options.originHeaders);
	if (!origins.ok) {
		return rejectPreflight(
			`Invalid originHeaders key '${redact(origins.key)}': expected a bare http(s) origin such as "https://app.example.com"`,
			safeInput,
			"invalid-option",
		);
	}

	let base: ReturnType<typeof resolveBaseUrl>;
	try {
		base = resolveBaseUrl(options.baseUrl);
	} catch (error) {
		return rejectPreflight("Failed to resolve the base URL", safeInput, "invalid-base-url", error);
	}
	if (!base.ok) {
		return rejectPreflight(`Invalid baseUrl: ${base.reason}`, safeInput, "invalid-base-url");
	}

	const absoluteInput = isAbsoluteHttpUrl(input);
	const url = appendQueryString(
		absoluteInput ? input : joinBaseUrl(base.base, input),
		buildQueryString(params),
	);
	const safeUrl = redact(url);

	const target = resolveRequestTarget(url, base.base, absoluteInput);
	if (target === undefined) {
		return rejectPreflight(`Invalid URL: ${safeUrl}`, safeUrl, "invalid-url");
	}

	if (target.checkHosts) {
		// Bun's fetch reads `file:` URLs and every fetch serves `data:` ones. A target
		// off the trusted origin must be http(s) wherever that matters: outside
		// browsers, and whenever host lists or origin headers set a policy (an empty
		// `file:` hostname would otherwise slip past a block-list).
		const { protocol } = target.parsed;
		const policy = hasHostLists(options) || origins.entries.length > 0;
		if (!isHttpProtocol(protocol) && (policy || !hasPageContext())) {
			return rejectPreflight(
				`URL scheme '${protocol}' is not allowed`,
				safeUrl,
				"scheme-not-allowed",
			);
		}
		const verdict = checkHostPolicy(target.parsed.hostname, allowedHosts, blockedHosts);
		if (verdict !== undefined) {
			const hostname = target.parsed.hostname;
			return verdict === "blocked"
				? rejectPreflight(`Host '${hostname}' is blocked`, safeUrl, "host-blocked")
				: rejectPreflight(`Host '${hostname}' is not allowed`, safeUrl, "host-not-allowed");
		}
	}

	// Made last, once every check has passed, and once per run: running the same
	// effect again makes a new key for `idempotencyKey: true`.
	const idempotency = resolveIdempotencyKey(options.idempotencyKey);
	if (!idempotency.ok) {
		return rejectPreflight(idempotency.message, safeUrl, "invalid-option");
	}

	return {
		_tag: "Ready",
		target,
		originEntries: origins.entries,
		idempotencyKey: idempotency.key,
		validationErrors: validation.mode,
		bodyType: body.bodyType,
		clientSpan: tracing.clientSpan,
		future: future.future,
	};
};

/**
 * Whether either host list has entries.
 *
 * @internal
 */
export const hasHostLists = (options: PreflightOptions): boolean =>
	(options.allowedHosts?.length ?? 0) > 0 || (options.blockedHosts?.length ?? 0) > 0;

/**
 * Fails with `error` after notifying `onError` (if any). Used for failures that
 * occur before the retry pipeline exists (invalid URL, host filters, request
 * body encoding) so they reach `onError` exactly once, like every other final
 * failure.
 *
 * The notification is suspended so it happens when the returned effect runs,
 * once per run, never when `fetcher()` builds the effect. A throwing `onError`
 * therefore surfaces from the running effect (as a defect, like the other
 * `onError` call sites) instead of escaping `fetcher()` synchronously.
 *
 * @internal
 */
export const failPreflight = (
	error: FetcherError,
	onError?: (error: unknown) => void,
): Effect.Effect<never, FetcherError> =>
	Effect.suspend(() => {
		if (onError) onError(error);
		return Effect.fail(error);
	});

/**
 * A pre-flight rejection: a `rejected` failure of the call's first attempt,
 * which nothing was sent for.
 */
const rejectPreflight = (
	message: string,
	url: string,
	reason: PreflightReason,
	cause?: unknown,
): Preflight => ({
	_tag: "Rejected",
	error: new FetcherError(message, url, undefined, undefined, 1, {
		kind: "rejected",
		reason,
		...(cause === undefined ? {} : { cause }),
	}),
});

/** The reasons pre-flight rejects a call for. */
type PreflightReason = Extract<
	FetcherErrorReason,
	| "invalid-option"
	| "invalid-url"
	| "invalid-base-url"
	| "host-blocked"
	| "host-not-allowed"
	| "scheme-not-allowed"
>;

/**
 * Builds a query string from the provided query parameters.
 */
const buildQueryString = (params?: QueryParams): string => {
	if (!params) return EMPTY;
	const urlParams = new URLSearchParams();

	Object.entries(params).forEach(([key, value]) => {
		if (value == null) return;

		if (Array.isArray(value)) {
			value
				.filter((item): item is string | number | boolean => item != null)
				.forEach((item) => {
					urlParams.append(key, String(item));
				});
		} else {
			urlParams.append(key, String(value));
		}
	});

	return urlParams.toString();
};

//#endregion
