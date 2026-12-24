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
import { asBodyFree, FetcherError, type FetcherErrorReason } from "./errors.js";
import { findInvalidIdempotencyKey, resolveIdempotencyKey } from "./idempotency.js";
import { runObserver } from "./hooks.js";
import { DEFAULT_REDACTED_QUERY_PARAMS, redactUrlWithPatterns } from "./observability.js";
import {
	type BodyType,
	CLIENT_POLICY,
	type ClientPolicy,
	findInvalidHook,
	findInvalidJitter,
	type NumericOptions,
	findInvalidSignal,
	type ResolvedFuture,
	type ResponseType,
	resolveBodyType,
	resolveResponseType,
	findUnboundedRetries,
	readNumericOptions,
	resolveFuture,
	resolveTracing,
	resolveValidationMode,
	type ValidationMode,
} from "./options.js";
import { findInvalidOriginLimit } from "./origin-limit.js";
import { findInvalidRetryBudget } from "./retry-budget.js";
import { hasPageContext } from "./runtime.js";
import type { FetcherOptions, QueryParams } from "./types.js";
import {
	appendQueryString,
	type CompiledOriginHeaders,
	checkHostPolicy,
	compileOriginHeaders,
	isAbsoluteHttpUrl,
	namedScheme,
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
	| "retryBudget"
	| "originLimit"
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
	| "onAttempt"
	| "onSettled"
	| "onError"
	| "retryOn"
	| "headers"
	| "validation"
	| "bodyType"
	| "responseType"
	| "tracing"
	| "idempotencyKey"
	| "future"
> & {
	/** A `makeFetcher` client's host lists and redaction names, when the call is one of its. */
	readonly [CLIENT_POLICY]?: ClientPolicy;
};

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
			/** How a `2xx` body is read, read once from `responseType`. */
			readonly responseType: ResponseType;
			/** Whether Effect's own client span is made, read once from `tracing`. */
			readonly clientSpan: boolean;
			/** The 4.0 opt-ins, each read once from `future`. */
			readonly future: ResolvedFuture;
			/**
			 * The numeric options (`retries`, `deadline`, `timeout`, ...), each read
			 * once and validated here; execution uses these, not `options`, so what
			 * runs is what pre-flight checked.
			 */
			readonly numbers: NumericOptions;
			/**
			 * `retryJitter`, read once and validated here, like {@link numbers};
			 * `undefined` when unset.
			 */
			readonly retryJitter: FetcherOptions["retryJitter"];
	  }
	| {
			readonly _tag: "Rejected";
			readonly error: FetcherError;
			/**
			 * Whether `future.terminalOnError` is on, so `onError` runs as a hook for
			 * the rejection. `false` when `future` itself is invalid.
			 */
			readonly terminalOnError: boolean;
	  };

/** What the checks find, before the rejection learns the `onError` mode. */
type Checked =
	| Extract<Preflight, { readonly _tag: "Ready" }>
	| { readonly _tag: "Rejected"; readonly error: FetcherError };

//#endregion

//#region Constants

const EMPTY = "";

//#endregion

//#region Internal

/**
 * The query-parameter names one call redacts wherever it reports a URL: the
 * fiber's `UrlParams.CurrentRedactedNames` (which `createHttpRedactionLayer`
 * extends), the package defaults, a `makeFetcher` client's `redactedQueryParams`
 * and the call's own.
 *
 * Read once per run, before pre-flight, and handed to both pre-flight and
 * execution, so rejections, attempt errors, transport messages and span
 * attributes all redact with the same list.
 *
 * @internal
 */
export const currentQueryRedactionNames = (
	perCall: ReadonlyArray<string | RegExp> | undefined,
	client: ClientPolicy | undefined = undefined,
): Effect.Effect<ReadonlyArray<string | RegExp>> =>
	Effect.map(UrlParams.CurrentRedactedNames, (fiberNames) => [
		...fiberNames,
		...DEFAULT_REDACTED_QUERY_PARAMS,
		...(client?.redactedQueryParams ?? []),
		...(perCall ?? []),
	]);

/**
 * Validates the options, builds and resolves the request URL, and applies the
 * host lists, all before any I/O.
 *
 * @param options - The run's options, as `readOnce` (options.ts) wraps them: each read
 *   once, so what pre-flight checks is what the run uses.
 * @param redactedQueryNames - Names to redact in a rejection's URL and message
 *   (see {@link currentQueryRedactionNames}).
 * @param readAll - Reads every option not read yet; called once every option
 *   check has passed, before a `baseUrl` function is called, so a function that
 *   changes the options affects the next run, not this one.
 * @internal
 */
export const runPreflight = (
	input: string,
	options: PreflightOptions,
	params: QueryParams | undefined,
	redactedQueryNames: ReadonlyArray<string | RegExp>,
	readAll: () => void,
): Preflight => {
	// Read first, so that every rejection knows whether `onError` follows the hook
	// rules, and whether the hooks that flag governs must be functions. An invalid
	// `future` keeps today's `onError`, and is still reported in its place below,
	// after the options checked before it.
	const future = resolveFuture(options);
	const checked = checkPreflight(input, options, params, redactedQueryNames, future, readAll);
	return checked._tag === "Ready" ? checked : asRejection(checked.error, future);
};

/**
 * Rejects a call whose own arguments cannot be used before pre-flight checks
 * its options: what `request()` takes beside them (`url`, `method`, `params`,
 * `body`), or `options.body`. The rejection is pre-flight's: `rejected`, the
 * first attempt, nothing sent, and `onError` runs as `future` says.
 *
 * @param url - The redacted URL to report, or `""` when there is none.
 * @internal
 */
export const rejectCall = (
	options: PreflightOptions,
	message: string,
	url: string,
	reason: Extract<PreflightReason, "invalid-option" | "invalid-url">,
): Extract<Preflight, { readonly _tag: "Rejected" }> =>
	asRejection(rejectPreflight(message, url, reason).error, resolveFuture(options));

/**
 * A rejection as pre-flight reports it, once `future` is read. Under
 * `future.bodyFreeMessages` the error serialises as its `toSafeJSON()`, before
 * `onError` sees it. An invalid `future` leaves it as it is, like every other
 * flag, and keeps today's `onError`.
 */
const asRejection = (
	error: FetcherError,
	future: ReturnType<typeof resolveFuture>,
): Extract<Preflight, { readonly _tag: "Rejected" }> => {
	const flags = future.ok ? future.future : undefined;
	return {
		_tag: "Rejected",
		error: flags?.bodyFreeMessages === true ? asBodyFree(error) : error,
		terminalOnError: flags?.terminalOnError === true,
	};
};

/** {@link runPreflight}'s checks, in the order they report. */
const checkPreflight = (
	input: string,
	options: PreflightOptions,
	params: QueryParams | undefined,
	redactedQueryNames: ReadonlyArray<string | RegExp>,
	future: ReturnType<typeof resolveFuture>,
	readAll: () => void,
): Checked => {
	const terminalOnError = future.ok && future.future.terminalOnError;
	const { allowedHosts, blockedHosts } = options;
	const redact = (url: string): string => redactUrlWithPatterns(url, redactedQueryNames);
	const safeInput = redact(input);

	// The numeric options, then `retryJitter`: each read once, in this order, up
	// to the first refusal; execution uses these values, not `options`.
	const numeric = readNumericOptions(options);
	if (!numeric.ok) {
		return rejectPreflight(numeric.message, safeInput, "invalid-option");
	}
	const { numbers } = numeric;
	const { retryJitter } = options;
	const invalidOption =
		findInvalidJitter(retryJitter) ??
		findInvalidSignal(options.signal) ??
		findInvalidRetryBudget(options.retryBudget) ??
		findInvalidOriginLimit(options.originLimit) ??
		findInvalidHook("onAttemptError", options.onAttemptError) ??
		findInvalidHook("onRetry", options.onRetry) ??
		findInvalidHook("onAttempt", options.onAttempt) ??
		findInvalidHook("onSettled", options.onSettled) ??
		// Under `future.terminalOnError` these follow the hook rules too.
		(terminalOnError
			? (findInvalidHook("onError", options.onError) ?? findInvalidHook("retryOn", options.retryOn))
			: undefined) ??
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
	const reading = resolveResponseType(options);
	if (!reading.ok) {
		return rejectPreflight(reading.message, safeInput, "invalid-option");
	}
	const tracing = resolveTracing(options);
	if (!tracing.ok) {
		return rejectPreflight(tracing.message, safeInput, "invalid-option");
	}
	if (!future.ok) {
		return rejectPreflight(future.message, safeInput, "invalid-option");
	}
	const unbounded = future.future.boundedDefaults ? findUnboundedRetries(numbers) : undefined;
	if (unbounded !== undefined) {
		return rejectPreflight(unbounded, safeInput, "invalid-option");
	}

	const origins = compileOriginHeaders(options.originHeaders);
	if (!origins.ok) {
		return rejectPreflight(
			`Invalid originHeaders key '${redact(origins.key)}': expected a bare http(s) origin such as "https://app.example.com"`,
			safeInput,
			"invalid-option",
		);
	}

	// Every option check has passed: read the rest of the options now, before a
	// `baseUrl` function can change them.
	readAll();
	let base: ReturnType<typeof resolveBaseUrl>;
	try {
		base = resolveBaseUrl(options.baseUrl);
	} catch (error) {
		return rejectPreflight("Failed to resolve the base URL", safeInput, "invalid-base-url", error);
	}
	if (!base.ok) {
		return rejectPreflight(`Invalid baseUrl: ${base.reason}`, safeInput, "invalid-base-url");
	}

	// Under `future.strictUrls`, an input naming another scheme is refused wherever
	// the call runs, before it could be joined onto the base as a path. So is an
	// http(s) URL with whitespace or a control character before or inside its
	// scheme: the URL parser (and so a page's transport) reads it as absolute, but
	// `isAbsoluteHttpUrl` does not, so it would be joined onto the base as a path.
	const scheme = future.future.strictUrls ? namedScheme(input) : undefined;
	const foreign = scheme === undefined ? undefined : foreignScheme(scheme);
	if (foreign !== undefined) {
		return rejectPreflight(
			`URL scheme '${foreign}' is not allowed`,
			safeInput,
			"scheme-not-allowed",
		);
	}
	if ((scheme === "http" || scheme === "https") && !isAbsoluteHttpUrl(input)) {
		return rejectPreflight(
			`Invalid URL ${JSON.stringify(safeInput)}: whitespace or a control character comes before or inside its http(s) scheme`,
			safeInput,
			"invalid-url",
		);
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
		const verdict = checkHostPolicies(
			target.parsed.hostname,
			options[CLIENT_POLICY],
			allowedHosts,
			blockedHosts,
		);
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
		responseType: reading.responseType,
		clientSpan: tracing.clientSpan,
		future: future.future,
		numbers,
		// `findInvalidJitter` accepted it above: "none", "full" or unset.
		retryJitter,
	};
};

/** Most characters of a refused scheme a message quotes. */
const MAX_SHOWN_SCHEME = 32;

/**
 * A scheme an input names (see `namedScheme`), as a message shows it (`file:`,
 * or its first {@link MAX_SHOWN_SCHEME} characters and `...`), when it is not
 * http(s).
 */
const foreignScheme = (scheme: string): string | undefined => {
	if (scheme === "http" || scheme === "https") return undefined;
	return scheme.length > MAX_SHOWN_SCHEME
		? `${scheme.slice(0, MAX_SHOWN_SCHEME)}...`
		: `${scheme}:`;
};

/**
 * Whether either host list has entries.
 *
 * @internal
 */
export const hasHostLists = (options: PreflightOptions): boolean => {
	const client = options[CLIENT_POLICY];
	return (
		(options.allowedHosts?.length ?? 0) > 0 ||
		(options.blockedHosts?.length ?? 0) > 0 ||
		(client !== undefined && (client.allowedHosts.length > 0 || client.blockedHosts.length > 0))
	);
};

/**
 * Applies a `makeFetcher` client's host lists, then the call's own. The
 * client's come first, so a host they refuse is refused whatever the call's
 * lists hold, even one that is not a list. A host must be on both allow-lists,
 * when both have entries, and on neither block list.
 *
 * @returns `undefined` when the host passes, otherwise why it was rejected.
 * @internal
 */
export const checkHostPolicies = (
	hostname: string,
	client: ClientPolicy | undefined,
	allowedHosts: PreflightOptions["allowedHosts"],
	blockedHosts: PreflightOptions["blockedHosts"],
): ReturnType<typeof checkHostPolicy> =>
	(client === undefined
		? undefined
		: checkHostPolicy(hostname, client.allowedHosts, client.blockedHosts)) ??
	checkHostPolicy(hostname, allowedHosts, blockedHosts);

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
 * Under `future.terminalOnError` (`asHook` given), `onError` runs as a hook
 * instead: what it returns is waited for, without a bound (no deadline or
 * signal has started yet), and a failure of it is dropped, recorded on the
 * current span only when `asHook.record` says the call has a span of its own.
 * One that is not a function (pre-flight refuses that under the flag) is
 * skipped rather than called.
 *
 * @internal
 */
export const failPreflight = (
	error: FetcherError,
	onError?: (error: unknown) => void,
	asHook?: { readonly record: boolean },
): Effect.Effect<never, FetcherError> => {
	if (asHook === undefined) {
		return Effect.suspend(() => {
			if (onError) onError(error);
			return Effect.fail(error);
		});
	}
	const notify =
		typeof onError === "function"
			? runObserver("onError", () => onError(error), { record: asHook.record })
			: Effect.void;
	return Effect.andThen(notify, Effect.fail(error));
};

/**
 * A pre-flight rejection: a `rejected` failure of the call's first attempt,
 * which nothing was sent for.
 */
const rejectPreflight = (
	message: string,
	url: string,
	reason: PreflightReason,
	cause?: unknown,
): Extract<Checked, { readonly _tag: "Rejected" }> => ({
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
