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
 * @fileoverview The one path every public call runs: what it sends, read from
 * its arguments or (for `request()`) its options, then pre-flight, then
 * execution, resolving to the call's {@link FetcherResponse}. The plain verbs
 * and `request()` map it to its `data`, and the `*Response` verbs and
 * `requestResponse()` return it, so the two cannot diverge.
 *
 * @module @resq-systems/http/run-fetch
 */

import { Clock, Effect, Exit } from "effect";
import type { HttpClient } from "effect/http";
import { type ClientDefaults, mergeDefaults } from "./defaults.js";
import { bodyFreeCopy, type FetcherFailure, isFetcherError } from "./errors.js";
import { executeFetch } from "./execute.js";
import { runObserver } from "./hooks.js";
import { redactUrlWithPatterns } from "./observability.js";
import { findInvalidSignal, readOnce, readRedactedQueryParams } from "./options.js";
import {
	currentQueryRedactionNames,
	failPreflight,
	type Preflight,
	rejectCall,
	runPreflight,
} from "./preflight.js";
import type { EncodableBody } from "./request-body.js";
import {
	isRequestInit,
	type RequestCall,
	readBodyOption,
	readRequestCall,
	rejectRequestInit,
} from "./request-call.js";
import { type CallProgress, withinCall } from "./retry.js";
import type {
	FetcherOptions,
	FetcherResponse,
	HttpMethod,
	QueryParams,
	SettledEvent,
} from "./types.js";

/** What every call resolves to before a plain verb maps it to its data. */
export type ResponseEffect<T> = Effect.Effect<
	FetcherResponse<T>,
	FetcherFailure,
	HttpClient.HttpClient
>;

/**
 * Marks a call whose body is `options.body` (`del()` and `options()`): read once
 * when the call runs.
 *
 * @internal
 */
export const BODY_OPTION: unique symbol = Symbol("@resq-systems/http/body-option");

/**
 * Finds what one run sends from its options, or why it cannot be sent.
 * @internal
 */
export type FindCall<T> = (
	once: FetcherOptions<T>,
	redactedQueryNames: ReadonlyArray<string | RegExp>,
) => RequestCall | Rejected;

/** A rejection before anything is sent. */
type Rejected = Extract<Preflight, { readonly _tag: "Rejected" }>;

/**
 * The call every public function with positional arguments makes. The
 * overloads of the verbs decide which body goes with which `bodyType` for a
 * typed caller; this takes any body, and the encoder checks it when the call
 * runs.
 *
 * @param client - A `makeFetcher` client's defaults, merged into `options`
 *   before pre-flight (see `mergeDefaults`).
 * @internal
 */
export const runFetch = <T>(
	input: string,
	method: HttpMethod,
	options: FetcherOptions<T>,
	params: QueryParams | undefined,
	body: EncodableBody | undefined | typeof BODY_OPTION,
	client?: ClientDefaults,
): ResponseEffect<T> =>
	// Everything happens when the effect runs, never when it is built: the base URL
	// (environment, globals, a `baseUrl` function) is read on every run, and nothing
	// here can throw synchronously, even in runtimes without `process`.
	Effect.suspend(() =>
		start(options, client, (once, redactedQueryNames) => {
			if (body !== BODY_OPTION) {
				return { _tag: "Call", input, method, params, body: { value: body } };
			}
			const read = readBodyOption(once, input, redactedQueryNames);
			return "_tag" in read ? read : { _tag: "Call", input, method, params, body: read };
		}),
	);

/** Why `head()` and `headResponse()` refuse a `schema`. */
const HEAD_SCHEMA_REFUSAL =
	'Invalid option "schema": a HEAD response has no body to validate, so head() and headResponse() take none';

/**
 * Whether a run's options set a `schema`. One that cannot be read counts as
 * unset here: pre-flight refuses it, as it would on any verb.
 */
const setsSchema = (once: FetcherOptions<unknown>): boolean => {
	try {
		return Reflect.get(once, "schema") !== undefined;
	} catch {
		return false;
	}
};

/**
 * The call `head()` and `headResponse()` make, on a `makeFetcher` client too: a
 * `HEAD` that resolves to its response with no data. A `HEAD` response has no
 * body, so a `schema` (from a caller without types, or a cast) is refused as
 * `invalid-option` before anything is sent, rather than run against nothing.
 *
 * @param client - A `makeFetcher` client's defaults, as {@link runFetch} takes them.
 * @internal
 */
export const runHead = (
	input: string,
	options: Omit<FetcherOptions<unknown>, "schema">,
	params: QueryParams | undefined,
	client?: ClientDefaults,
): ResponseEffect<void> =>
	withoutData(
		Effect.suspend(() =>
			start<unknown>(options, client, (once, redactedQueryNames) =>
				setsSchema(once)
					? rejectCall(
							HEAD_SCHEMA_REFUSAL,
							redactUrlWithPatterns(input, redactedQueryNames),
							"invalid-option",
						)
					: { _tag: "Call", input, method: "HEAD", params, body: { value: undefined } },
			),
		),
	);

/**
 * The call `request()` and `requestResponse()` make: `init` is the options, and
 * holds the `url`, `method`, `params` and `body` too, read once each when the
 * call runs and checked before the options are. Anything but an options object it can read is refused, with the
 * client's defaults (its `onError` included) as the run's options.
 *
 * @param headWithoutData - Resolve a `HEAD` call with no data, as `head()` and
 *   `headResponse()` do (`requestResponse()`); otherwise its data is `null`, as
 *   `fetcher(url, "HEAD")`'s is (`request()`).
 * @internal
 */
export const runRequest = <T>(
	init: unknown,
	client: ClientDefaults | undefined,
	headWithoutData: boolean,
): ResponseEffect<T> =>
	Effect.suspend(() =>
		isRequestInit(init)
			? start(init as FetcherOptions<T>, client, readRequestCall, headWithoutData)
			: start<T>({}, client, () => rejectRequestInit(init)),
	);

/**
 * Starts one run: reads each option once and merges a client's defaults, so
 * the whole run (pre-flight, every attempt and redirect hop, the rejection
 * path) uses the values it read.
 */
const start = <T>(
	options: FetcherOptions<T>,
	client: ClientDefaults | undefined,
	findCall: FindCall<T>,
	headWithoutData = false,
): ResponseEffect<T> =>
	runWith(options, client, findCall, ({ preflight, call, redactedQueryNames }, once, progress) => {
		const response = executeFetch(
			preflight,
			call.method,
			once,
			call.body,
			redactedQueryNames,
			progress,
		);
		return headWithoutData && call.method === "HEAD"
			? (withoutData(response) as ResponseEffect<T>)
			: response;
	});

/**
 * Runs a call `execute` carries out once it has passed pre-flight: reads each
 * option once and merges a client's defaults, so the whole run (pre-flight,
 * every attempt and redirect hop, the rejection path) uses the values it read,
 * then reports how it ended to `onSettled` (see {@link settled}). Every verb's
 * call runs here, and an endpoint's.
 *
 * @param maskUrl - Masks, in a pre-flight rejection, what the call keeps out
 *   of every URL it reports beside its query values (see {@link preflighted}).
 * @internal
 */
export const runWith = <T>(
	options: FetcherOptions<T>,
	client: ClientDefaults | undefined,
	findCall: FindCall<T>,
	execute: (ready: ReadyCall, once: FetcherOptions<T>, progress: CallProgress) => ResponseEffect<T>,
	maskUrl?: (text: string) => string,
): ResponseEffect<T> => {
	const { options: own, readAll } = readOnce(options);
	const run = (once: FetcherOptions<T>): ResponseEffect<T> =>
		settled(once, client, (progress) =>
			preflighted(
				once,
				readAll,
				client,
				findCall,
				(ready) => execute(ready, once, progress),
				maskUrl,
			),
		);
	if (client === undefined) return run(own);
	const merged = mergeDefaults(own, client);
	return Effect.ensuring(run(merged.options), Effect.sync(merged.release));
};

/**
 * A call that passed pre-flight: what it sends, the checked options, and the
 * names its URL is redacted with.
 * @internal
 */
export interface ReadyCall {
	readonly preflight: Extract<Preflight, { readonly _tag: "Ready" }>;
	readonly call: RequestCall;
	readonly redactedQueryNames: ReadonlyArray<string | RegExp>;
}

/**
 * Checks a run's call before `execute` runs it: what the call sends first, then
 * `redactedQueryParams` (the names every later message is redacted with), then
 * the other options in pre-flight. A refusal fails as `rejected`, after the
 * run's `onError`.
 *
 * @param maskUrl - Masks, in a refusal's URL and message, what the call keeps
 *   out of every URL it reports beside its query values (an endpoint's
 *   redacted path parameters), after the query values are redacted.
 * @internal
 */
export const preflighted = <T, A, E, R>(
	once: FetcherOptions<T>,
	readAll: () => void,
	client: ClientDefaults | undefined,
	findCall: FindCall<T>,
	execute: (ready: ReadyCall) => Effect.Effect<A, E, R>,
	maskUrl?: (text: string) => string,
): Effect.Effect<A, E | FetcherFailure, R> => {
	const perCall = readRedactedQueryParams(once);
	return Effect.flatMap(
		// A list that is refused is left out, so the refusal is still redacted
		// with every other name.
		currentQueryRedactionNames(perCall.ok ? perCall.names : undefined, client?.policy),
		(redactedQueryNames): Effect.Effect<A, E | FetcherFailure, R> => {
			// A rejection before execution has no package span: a failure of
			// `onError` there is not recorded on whatever span the caller is in.
			const reject = (rejected: Rejected) =>
				failPreflight(masked(rejected.error, maskUrl), rejectionHook(once, client), {
					record: false,
				});
			const call = findCall(once, redactedQueryNames);
			if (call._tag === "Rejected") return reject(call);
			if (!perCall.ok) {
				// A JavaScript caller's URL may not be a string: report none then.
				const url =
					typeof call.input === "string"
						? redactUrlWithPatterns(call.input, redactedQueryNames)
						: "";
				return reject(rejectCall(perCall.message, url, "invalid-option"));
			}
			const preflight = runPreflight(call.input, once, call.params, redactedQueryNames, readAll);
			if (preflight._tag === "Rejected") return reject(preflight);
			return execute({ preflight, call, redactedQueryNames });
		},
	);
};

/** A pre-flight refusal with `maskUrl` applied to its URL and message. */
const masked = (
	error: FetcherFailure,
	maskUrl: ((text: string) => string) | undefined,
): FetcherFailure =>
	maskUrl === undefined || !isFetcherError(error)
		? error
		: bodyFreeCopy(error, { url: maskUrl, link: maskUrl, text: maskUrl });

/**
 * Runs one call and reports how it ended to its `onSettled`, exactly once,
 * before the call resolves or fails: success, failure (pre-flight rejections
 * included) or interruption. The hook is read when the call has ended, inside
 * a guard, as `onError` is for a rejection, so it never changes what pre-flight
 * reads or in what order.
 *
 * Its wait is bounded as the terminal `onError`'s is ({@link withinCall}), and
 * stays interruptible, so neither a slow hook nor the caller's interruption can
 * hold the call open or change its outcome. An interrupted call starts the hook
 * on a detached fiber and does not wait for it. A failure of the hook is
 * dropped without being recorded: the package's span has ended by then, and
 * the caller's span is not the package's to mark.
 */
const settled = <T>(
	once: FetcherOptions<T>,
	client: ClientDefaults | undefined,
	call: (progress: CallProgress) => ResponseEffect<T>,
): ResponseEffect<T> =>
	Effect.suspend(() => {
		const progress: CallProgress = { attempts: 0, deadlineAt: undefined };
		return Effect.flatMap(Clock.currentTimeMillis, (startedAt) =>
			Effect.uninterruptibleMask((restore) =>
				Effect.flatMap(Effect.exit(restore(call(progress))), (exit) => {
					const hook = settledHook(once, client);
					if (hook === undefined) return exit;
					return Effect.flatMap(Clock.currentTimeMillis, (endedAt) => {
						const event = settledEvent(exit, progress, endedAt - startedAt);
						const invoke = () => hook(event);
						if (event.outcome === "interrupted") {
							// Started at once, on a fiber of its own: the interrupted call does
							// not wait for it.
							return Effect.andThen(
								Effect.forkDetach(runObserver("onSettled", invoke, { record: false }), {
									startImmediately: true,
								}),
								exit,
							);
						}
						// A call that ended before its first attempt has no deadline from the
						// retry loop; its own `deadline`, counted from the start of the call,
						// bounds the wait instead.
						const deadlineAt = progress.deadlineAt ?? deadlineFrom(once, startedAt);
						// The wait's own exit is dropped, so a hook that interrupts itself
						// cannot replace the outcome it was told; the caller's interruption
						// still ends the call, since it marks this fiber, not the hook's.
						return Effect.andThen(
							Effect.exit(
								restore(
									runObserver("onSettled", invoke, {
										record: false,
										limitWait: withinCall(deadlineAt, signalOf(once)),
									}),
								),
							),
							exit,
						);
					});
				}),
			),
		);
	});

/**
 * The run's `onSettled`, read inside a guard. When the run's own getter throws,
 * or its value is not a function (a call that pre-flight refused for it), the
 * client's default stands in, so a client's hook still sees every call settle;
 * with no client, nothing is reported.
 * @internal
 */
export const settledHook = <T>(
	once: FetcherOptions<T>,
	client: ClientDefaults | undefined,
): ((event: SettledEvent) => unknown) | undefined => {
	let hook: unknown;
	try {
		hook = once.onSettled;
	} catch {
		hook = undefined;
	}
	if (typeof hook !== "function") hook = client?.values.get("onSettled");
	return typeof hook === "function" ? (hook as (event: SettledEvent) => unknown) : undefined;
};

/**
 * When the run's `deadline` ends, counted from `startedAt`: `undefined` when it
 * has none, or one that is not a valid finite deadline (a call refused for it).
 * Read inside a guard.
 * @internal
 */
export const deadlineFrom = <T>(once: FetcherOptions<T>, startedAt: number): number | undefined => {
	try {
		const { deadline } = once;
		return typeof deadline === "number" && Number.isFinite(deadline) && deadline >= 0
			? startedAt + deadline
			: undefined;
	} catch {
		return undefined;
	}
};

/**
 * The run's signal, when it has a valid one; read inside a guard.
 * @internal
 */
export const signalOf = <T>(once: FetcherOptions<T>): AbortSignal | undefined => {
	try {
		const { signal } = once;
		return signal !== undefined && findInvalidSignal(signal) === undefined ? signal : undefined;
	} catch {
		return undefined;
	}
};

/** What `onSettled` is told about a call that ended with `exit`. */
const settledEvent = <T>(
	exit: Exit.Exit<FetcherResponse<T>, FetcherFailure>,
	progress: CallProgress,
	durationMs: number,
): SettledEvent => {
	// The attempts this call started, not an error's own `attempt`, which a nested
	// fetcher's error, passed through by a custom client, carries from its own
	// run. A call that ends before its first attempt reports `1`, as its error
	// does.
	const attempts = Math.max(progress.attempts, 1);
	if (Exit.isSuccess(exit)) {
		return {
			outcome: "success",
			attempts: exit.value.attempts,
			durationMs,
			status: exit.value.status,
		};
	}
	const failed = exit.cause.reasons.find((reason) => reason._tag === "Fail");
	if (failed?._tag === "Fail") {
		const { error } = failed;
		const status = isFetcherError(error) ? error.status : undefined;
		return {
			outcome: "failure",
			attempts,
			durationMs,
			...(status === undefined ? {} : { status }),
			error,
		};
	}
	// A defect is a failure, but it is never passed on; only an interruption is
	// left.
	return {
		outcome: exit.cause.reasons.some((reason) => reason._tag === "Die") ? "failure" : "interrupted",
		attempts,
		durationMs,
	};
};

/**
 * The `onError` a rejection runs: the run's, or the client's default when the
 * run's cannot be read (a getter that throws), so a rejection is always the
 * call's failure, never a defect.
 * @internal
 */
export const rejectionHook = <T>(
	once: FetcherOptions<T>,
	client: ClientDefaults | undefined,
): FetcherOptions<T>["onError"] => {
	try {
		return once.onError;
	} catch {
		return client?.values.get("onError") as FetcherOptions<T>["onError"];
	}
};

/**
 * A `HEAD` response as `head()` and `headResponse()` resolve to it: with no data.
 *
 * @internal
 */
export const withoutData = (response: ResponseEffect<unknown>): ResponseEffect<void> =>
	Effect.map(response, (resolved): FetcherResponse<void> => ({ ...resolved, data: undefined }));

/**
 * The data of a call's response: what `fetcher()` and the plain verbs resolve to.
 *
 * @internal
 */
export const dataOf = <T>(
	response: ResponseEffect<T>,
): Effect.Effect<T, FetcherFailure, HttpClient.HttpClient> =>
	Effect.map(response, (resolved) => resolved.data);
