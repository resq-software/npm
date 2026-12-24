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
 * @fileoverview Calls that hand their response over instead of reading it:
 * `withResponse` runs a callback with the response and releases the connection
 * when the callback ends; `getStream` resolves to the body as a stream, whose
 * connection the caller's scope owns.
 *
 * Both run the verbs' path up to the headers, retries included (see
 * `execute.ts`). A `2xx` response then stays open in a scope of the call's own,
 * which closes when the callback ends or the caller's scope closes. Closing it
 * marks the response closed, releases the connection and any `originLimit`
 * permit still held, ends the call's span with an exit that holds nothing from
 * the response or the callback, and reports `onSettled`.
 *
 * @module @resq-systems/http/handover
 */

import {
	Cause,
	Clock,
	Deferred,
	Duration,
	Effect,
	Exit,
	Fiber,
	Option,
	Result,
	Scope,
	Stream,
	type Tracer,
} from "effect";
import {
	Headers as HttpHeaders,
	type HttpClient,
	type HttpClientError,
	type HttpClientResponse,
	UrlParams,
} from "effect/http";
import { BodyTooLarge, bodyText, boundedStream, decodeText, readBody } from "./body.js";
import { type ClientDefaults, mergeDefaults } from "./defaults.js";
import { asBodyFree, createFetcherError, type FetcherFailure, isFetcherError } from "./errors.js";
import { type CallRun, prepareCall } from "./execute.js";
import { runObserver } from "./hooks.js";
import { readOnce } from "./options.js";
import { releaseBody } from "./redirect.js";
import { readHandoverCall } from "./request-call.js";
import {
	bodyReadFailure,
	parseFailure,
	parseJson,
	tooLargeFailure,
	validateResponse,
} from "./response.js";
import { type CallProgress, whenAborted, withinCall } from "./retry.js";
import { deadlineFrom, type FindCall, preflighted, settledHook, signalOf } from "./run-fetch.js";
import { sanitizedSpanExit, withCallTracing } from "./tracing.js";
import type {
	FetcherOptions,
	SettledEvent,
	StreamedResponse,
	StreamOptions,
	SyncSchema,
} from "./types.js";

//#region Types

/**
 * What an open call records as it runs, for the finalizers of its scope.
 */
interface CallState {
	/** How the scope the call lived in closed, once it has. */
	closedWith: Exit.Exit<unknown, unknown> | undefined;
	/** The first failure the call itself surfaced: never one of the callback's own. */
	surfaced: FetcherFailure | undefined;
	/** Whether `onError` ran for a failure past the headers; it runs at most once. */
	reported: boolean;
	/** The attempts the call made, once its headers arrived. */
	attempts: number | undefined;
	/** The response's status, once its headers arrived. */
	status: number | undefined;
}

/**
 * How a handed-over response is used: by a callback that `withResponse` runs,
 * or as the stream `getStream` resolves to.
 */
type HandoverMode = "callback" | "stream";

/** Where the body is: not read yet, read (or being read) once, or handed out as a stream. */
type BodyState =
	| { readonly _tag: "unread" }
	| { readonly _tag: "read"; readonly done: Deferred.Deferred<Uint8Array, FetcherFailure> }
	| { readonly _tag: "streamed" };

/**
 * A call whose response was handed over.
 * @internal
 */
export interface OpenCall {
	/** The response, readable until the call's scope closes. */
	readonly response: StreamedResponse;
	/**
	 * The body as a stream for `getStream`: within the deadline and the signal,
	 * its failures reported as the call's own.
	 */
	readonly stream: Stream.Stream<Uint8Array, FetcherFailure>;
	/**
	 * Runs `use` with the response, within the deadline and the signal, and
	 * reports a failure of the call's own that escapes it.
	 */
	readonly use: <A, E, R>(
		use: (response: StreamedResponse) => Effect.Effect<A, E, R>,
	) => Effect.Effect<A, E | FetcherFailure, R>;
}

//#endregion

//#region Constants

const BODY_CONSUMED_MESSAGE =
	"The response body was already read: stream cannot be mixed with bytes(), text(), json() or valid(), and runs once";

const RESPONSE_CLOSED_MESSAGE =
	"The response is closed: its body is readable only until the callback ends or the scope closes";

const READ_CUT_SHORT_MESSAGE =
	"Failed to read response body: an earlier read of it was interrupted before it ended";

//#endregion

//#region Internal

/**
 * Opens a call: runs it to the headers in a scope of its own, and hands that
 * scope's closing to the caller's scope once a `2xx` response arrives. A call
 * that fails before then (a refusal, a failed attempt, the deadline, the
 * signal, an interruption) closes its scope at once: `onSettled` reports it,
 * and nothing is left on the caller's scope.
 *
 * @param input - The URL.
 * @param options - The call's options.
 * @param client - A client's defaults, when the call is a client's.
 * @param findCall - What the call sends, read from its options.
 * @param mode - `"callback"` for `withResponse`, which holds an `originLimit`
 *   permit until the callback ends; `"stream"` for `getStream`, which releases
 *   it when the headers arrive, and whose deadline and signal are watched even
 *   while nothing pulls the stream.
 * @internal
 */
export const openCall = (
	options: StreamOptions,
	client: ClientDefaults | undefined,
	findCall: FindCall<unknown>,
	mode: HandoverMode,
): Effect.Effect<OpenCall, FetcherFailure, HttpClient.HttpClient | Scope.Scope> =>
	Effect.suspend(() => {
		const { options: own, readAll } = readOnce(options as FetcherOptions<unknown>);
		const merged = client === undefined ? undefined : mergeDefaults(own, client);
		const once = merged === undefined ? own : merged.options;
		return Effect.uninterruptibleMask((restore) =>
			Effect.gen(function* () {
				const callerScope = yield* Scope.Scope;
				const callScope = yield* Scope.make();
				const state: CallState = {
					closedWith: undefined,
					surfaced: undefined,
					reported: false,
					attempts: undefined,
					status: undefined,
				};
				const progress: CallProgress = { attempts: 0, deadlineAt: undefined };
				const startedAt = yield* Clock.currentTimeMillis;
				// Finalizers run in reverse: the client's merge is released last, after
				// `onSettled`, which runs after the span has ended, as for the verbs.
				if (merged !== undefined) yield* Scope.addFinalizer(callScope, Effect.sync(merged.release));
				yield* Scope.addFinalizer(callScope, settle(once, client, state, progress, startedAt));
				// The connection's own scope: the attempt's scope is forked from it, and an
				// `originLimit` permit held past the headers is released when it closes. It
				// closes with the call's scope, after the span has ended, or sooner when
				// `getStream`'s deadline or signal fires.
				const connScope = yield* Scope.fork(callScope);
				const opening = preflighted(
					once,
					readAll,
					client,
					findCall,
					({ preflight, call, redactedQueryNames }) => {
						const prepared = prepareCall<HttpClientResponse.HttpClientResponse>(
							preflight,
							call.method,
							once,
							call.body,
							redactedQueryNames,
							progress,
							{
								schema: undefined,
								handover: { scope: connScope, holdPermit: mode === "callback" },
							},
						);
						return Effect.gen(function* () {
							// Ends when the call's scope closes, with the exit `closeCall` gives it.
							const span = yield* Effect.makeSpanScoped(call.method, prepared.spanOptions);
							const run = yield* Effect.withParentSpan(prepared.run, span);
							return yield* handOver(run, span, state, callScope, connScope, mode);
						}).pipe(withCallTracing(prepared.traced));
					},
				);
				const opened = yield* Effect.exit(restore(Scope.provide(opening, callScope)));
				if (Exit.isSuccess(opened)) {
					yield* Scope.addFinalizerExit(callerScope, (closed) =>
						closeCall(callScope, state, closed),
					);
					return opened.value;
				}
				// Whatever ended the call before its headers is the call's own failure;
				// its `onError` already ran.
				const failure = Cause.findError(opened.cause);
				if (Result.isSuccess(failure)) state.surfaced = failure.success;
				yield* closeCall(callScope, state, opened);
				return yield* opened;
			}),
		);
	});

/**
 * Finds what `withResponse` or `getStream` sends: `method`, `params` and the
 * body from the options, refusing `schema` and `responseType`, and refusing a
 * call with no callback when `use` is checked.
 * @internal
 */
export const findHandoverCall =
	(input: string, use?: { readonly value: unknown }): FindCall<unknown> =>
	(once, redactedQueryNames) =>
		readHandoverCall(input, once, redactedQueryNames, use);

//#endregion

//#region Public API

/**
 * The callback `withResponse` runs with the response.
 */
export type ResponseCallback<A, E, R> = (response: StreamedResponse) => Effect.Effect<A, E, R>;

/** {@link withResponse}'s overloads: the options are optional. */
export interface WithResponse {
	<A, E, R>(
		url: string,
		use: ResponseCallback<A, E, R>,
	): Effect.Effect<A, E | FetcherFailure, R | HttpClient.HttpClient>;
	<A, E, R>(
		url: string,
		options: StreamOptions | undefined,
		use: ResponseCallback<A, E, R>,
	): Effect.Effect<A, E | FetcherFailure, R | HttpClient.HttpClient>;
}

/**
 * Sends a request and runs `use` with its response before the body is read,
 * then releases the connection when `use` ends, however it ends. Resolves to
 * what `use` resolves to.
 *
 * The headers phase is the verbs': the same options, retries, redirects and
 * `originLimit`, and a non-2xx status fails the call as a status failure, so
 * `use` only ever sees a `2xx`. Once the response is handed over the call is
 * never retried. `timeout` bounds each attempt's wait for the headers only;
 * `deadline` and `signal` bound the whole call, `use` included, which they
 * interrupt with the call's `deadline` or `aborted` failure. An `originLimit`
 * permit is held until `use` ends.
 *
 * The response's readers ({@link StreamedResponse}) read the body once, within
 * `maxResponseBytes`. They work only while `use` runs.
 *
 * `onError` runs for the call's own failures: one before the headers, the
 * deadline or the signal, and a reader's failure that `use` lets escape. A
 * failure `use` handles, and one of its own, never reaches it. `onSettled`
 * runs when `use` ends: a failure with the call's own error, `"success"` when
 * `use` succeeds, and otherwise `use`'s outcome, without an `error`.
 *
 * @example
 * ```ts
 * const lines = withResponse("https://api.example.com/export", { deadline: 60_000 }, (res) =>
 *   res.stream.pipe(Stream.decodeText(), Stream.splitLines, Stream.runCollect),
 * );
 * ```
 */
export const withResponse: WithResponse = <A, E, R>(
	url: string,
	optionsOrUse: StreamOptions | ResponseCallback<A, E, R> | undefined,
	maybeUse?: ResponseCallback<A, E, R>,
): Effect.Effect<A, E | FetcherFailure, R | HttpClient.HttpClient> =>
	runWithResponse(url, optionsOrUse, maybeUse, undefined);

/**
 * Sends a request and resolves, once its headers arrive, to its body as a
 * stream. The connection belongs to the caller's `Scope`: it is released when
 * that scope closes, and the stream can be read until then.
 *
 * The headers phase is {@link withResponse}'s. The stream counts bytes as they
 * are pulled and fails as `too-large` past `maxResponseBytes`, and as
 * `transport` with reason `body-read` when the body cannot be read or its
 * transport fails partway.
 *
 * `deadline` and `signal` are watched until the stream has ended, even while
 * nothing pulls it (it was not run yet, or your code is busy between pulls).
 * When one fires, the connection is released and `onError` runs at once, and
 * the stream's next pull fails with the call's `deadline` or `aborted`
 * failure; your own code between pulls is not interrupted. Without either,
 * nothing bounds the time between chunks: bound a stalled stream with
 * `Stream.timeout`, or by closing the scope.
 *
 * An `originLimit` permit is released when the headers arrive, so a long-lived
 * stream does not hold up other calls to its origin. `onError` runs once, for
 * a failure before the headers, the deadline or the signal, or the first one
 * the stream fails with, and never once the scope has started to close.
 * `onSettled` runs when the scope closes, with that failure if there was one,
 * and otherwise the outcome of the scope's exit; a close stuck on it can still
 * be interrupted.
 *
 * @example
 * ```ts
 * const saved = Effect.scoped(
 *   Effect.flatMap(getStream("https://files.example.com/big.bin"), (body) =>
 *     Stream.runForEach(body, (chunk) => write(chunk)),
 *   ),
 * );
 * ```
 */
export const getStream = (
	url: string,
	options?: StreamOptions,
): Effect.Effect<
	Stream.Stream<Uint8Array, FetcherFailure>,
	FetcherFailure,
	HttpClient.HttpClient | Scope.Scope
> => runGetStream(url, options, undefined);

/**
 * {@link withResponse}, for a call that may be a client's.
 * @internal
 */
export const runWithResponse = <A, E, R>(
	url: string,
	optionsOrUse: StreamOptions | ResponseCallback<A, E, R> | undefined,
	maybeUse: ResponseCallback<A, E, R> | undefined,
	client: ClientDefaults | undefined,
): Effect.Effect<A, E | FetcherFailure, R | HttpClient.HttpClient> =>
	Effect.suspend(() => {
		const callbackFirst = maybeUse === undefined && typeof optionsOrUse === "function";
		const options = (callbackFirst ? undefined : optionsOrUse) as StreamOptions | undefined;
		const use: unknown = callbackFirst ? optionsOrUse : maybeUse;
		// A scope of its own, so the call never takes over a `Scope` the callback
		// needs from its caller.
		return Effect.uninterruptibleMask((restore) =>
			Effect.flatMap(Scope.make(), (scope) =>
				Effect.flatMap(
					Effect.exit(
						restore(
							Effect.flatMap(
								Scope.provide(
									openCall(
										options ?? {},
										client,
										findHandoverCall(url, { value: use }),
										"callback",
									),
									scope,
								),
								// Checked by `findHandoverCall` before anything is sent.
								(open) => open.use(use as ResponseCallback<A, E, R>),
							),
						),
					),
					(exit) => Effect.andThen(Scope.close(scope, exit), exit),
				),
			),
		);
	});

/**
 * {@link getStream}, for a call that may be a client's.
 * @internal
 */
export const runGetStream = (
	url: string,
	options: StreamOptions | undefined,
	client: ClientDefaults | undefined,
): Effect.Effect<
	Stream.Stream<Uint8Array, FetcherFailure>,
	FetcherFailure,
	HttpClient.HttpClient | Scope.Scope
> =>
	Effect.map(
		openCall(options ?? {}, client, findHandoverCall(url), "stream"),
		(open) => open.stream,
	);

//#endregion

//#region Helpers

/**
 * Closes a call's scope: records how the caller's scope closed, for
 * `onSettled`, and closes the call's own with the sanitised exit its span ends
 * with.
 */
const closeCall = (
	callScope: Scope.Closeable,
	state: CallState,
	closed: Exit.Exit<unknown, unknown>,
): Effect.Effect<void> =>
	Effect.suspend(() => {
		state.closedWith = closed;
		return Scope.close(callScope, sanitizedSpanExit(closed, state.surfaced));
	});

/**
 * Reports `onSettled` once the call's scope closes. An interruption reports on
 * a detached fiber, as the verbs do; any other outcome waits for the hook
 * within what is left of the deadline and until the signal fires.
 */
const settle = (
	once: FetcherOptions<unknown>,
	client: ClientDefaults | undefined,
	state: CallState,
	progress: CallProgress,
	startedAt: number,
): Effect.Effect<void> =>
	Effect.suspend(() => {
		const hook = settledHook(once, client);
		if (hook === undefined) return Effect.void;
		return Effect.flatMap(Clock.currentTimeMillis, (endedAt) => {
			const event = settledEventOf(state, progress, endedAt - startedAt);
			const invoke = () => hook(event);
			if (event.outcome === "interrupted") {
				return Effect.asVoid(
					Effect.forkDetach(runObserver("onSettled", invoke, { record: false }), {
						startImmediately: true,
					}),
				);
			}
			const deadlineAt = progress.deadlineAt ?? deadlineFrom(once, startedAt);
			// A finalizer runs uninterruptibly; the wait for the hook does not, so the
			// caller can still interrupt a close stuck on it, as for the verbs. The
			// wait's own exit is dropped: the outcome reported stands.
			return Effect.asVoid(
				Effect.exit(
					Effect.interruptible(
						runObserver("onSettled", invoke, {
							record: false,
							limitWait: withinCall(deadlineAt, signalOf(once)),
						}),
					),
				),
			);
		});
	});

/**
 * The `onSettled` event of a handed-over call: a failure the call surfaced,
 * with its error; otherwise the outcome of the exit its scope closed with,
 * where a failure of the callback's own (or a defect) carries no `error`.
 */
const settledEventOf = (
	state: CallState,
	progress: CallProgress,
	durationMs: number,
): SettledEvent => {
	const attempts = state.attempts ?? Math.max(progress.attempts, 1);
	const { surfaced, closedWith, status } = state;
	if (surfaced !== undefined) {
		const failedStatus = isFetcherError(surfaced) ? surfaced.status : undefined;
		return {
			outcome: "failure",
			attempts,
			durationMs,
			...(failedStatus === undefined ? {} : { status: failedStatus }),
			error: surfaced,
		};
	}
	const withStatus = status === undefined ? {} : { status };
	if (closedWith === undefined || Exit.isSuccess(closedWith)) {
		return { outcome: "success", attempts, durationMs, ...withStatus };
	}
	return {
		outcome: Cause.hasInterruptsOnly(closedWith.cause) ? "interrupted" : "failure",
		attempts,
		durationMs,
		...withStatus,
	};
};

/**
 * Hands a resolved call's response over: builds its readers, the bounds on its
 * callback or stream, and the closed flag its scope sets first when it closes.
 * For a stream, a watcher in the call's scope ends the call at the deadline or
 * the signal even while nothing pulls: it closes the connection's scope, and
 * the stream's next pull fails with the same failure.
 */
const handOver = (
	run: CallRun<HttpClientResponse.HttpClientResponse>,
	span: Tracer.Span,
	state: CallState,
	callScope: Scope.Scope,
	connScope: Scope.Closeable,
	mode: HandoverMode,
): Effect.Effect<OpenCall> =>
	Effect.gen(function* () {
		const { response } = run;
		const raw = response.data;
		const { status, traceId, attempts } = response;
		const safeUrl = response.url;
		state.status = status;
		state.attempts = attempts;
		let closed = false;
		let body: BodyState = { _tag: "unread" };
		// Registered last, so it runs first: nothing reads the body once closing
		// starts, and a body not read to its end is cancelled, which releases the
		// connection on any backend whose body can be cancelled. The attempt's own
		// scope, closed next, aborts the request on the others.
		yield* Scope.addFinalizer(
			callScope,
			Effect.andThen(
				Effect.sync(() => {
					closed = true;
				}),
				releaseBody(raw),
			),
		);

		// The failures the call itself makes past the headers, so that one that
		// escapes the callback can be told from the callback's own.
		const own = new WeakSet<object>();
		const ours = (error: FetcherFailure): FetcherFailure => {
			own.add(error);
			return error;
		};
		const inSpan = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.withParentSpan(effect, span);
		const rejection = (reason: "body-consumed" | "response-closed"): FetcherFailure =>
			ours(
				asBodyFree(
					createFetcherError(
						reason === "body-consumed" ? BODY_CONSUMED_MESSAGE : RESPONSE_CLOSED_MESSAGE,
						safeUrl,
						undefined,
						undefined,
						attempts,
						{ traceId, kind: "rejected", reason },
					),
				),
			);
		const readFailure = (
			error: HttpClientError.HttpClientError | BodyTooLarge,
		): Effect.Effect<never, FetcherFailure> =>
			error instanceof BodyTooLarge
				? inSpan(
						Effect.andThen(
							Effect.annotateCurrentSpan({ "resq.http.too_large": true }),
							Effect.fail(
								ours(asBodyFree(tooLargeFailure(error, safeUrl, status, attempts, traceId))),
							),
						),
					)
				: Effect.fail(
						ours(
							asBodyFree(
								bodyReadFailure(
									run.scrub(`Failed to read response body: ${error.message}`),
									safeUrl,
									status,
									attempts,
									traceId,
								),
							),
						),
					);

		// The one read the buffering readers share, within `maxResponseBytes`.
		const readWhole: Effect.Effect<Uint8Array, FetcherFailure> = readBody(raw, {
			maxBytes: run.maxResponseBytes,
			overflow: "fail",
			owned: true,
		}).pipe(
			Effect.map((read) => read.bytes),
			Effect.catch(readFailure),
			Effect.provideService(UrlParams.CurrentRedactedNames, run.redactedQueryNames),
		);
		// A read that ends once the call's scope has begun to close hands nothing
		// out, though it may have finished on a backend that does not abort a body
		// already being read: the response is readable only until its scope closes.
		const whileOpen = (bytes: Uint8Array): Effect.Effect<Uint8Array, FetcherFailure> =>
			Effect.suspend(() =>
				closed ? Effect.fail(rejection("response-closed")) : Effect.succeed(bytes),
			);
		// The first reader claims the read and fills `done` under one mask, so no
		// interruption can leave the read claimed and `done` never filled. Only the
		// read itself, and the later readers' wait for it, can be interrupted.
		const read: Effect.Effect<Uint8Array, FetcherFailure> = Effect.uninterruptibleMask((restore) =>
			Effect.suspend(() => {
				if (closed) return Effect.fail(rejection("response-closed"));
				if (body._tag === "streamed") return Effect.fail(rejection("body-consumed"));
				if (body._tag === "read")
					return Effect.flatMap(restore(Deferred.await(body.done)), whileOpen);
				const done = Deferred.makeUnsafe<Uint8Array, FetcherFailure>();
				body = { _tag: "read", done };
				return Effect.flatMap(Effect.exit(restore(readWhole)), (exit) => {
					// A read cut short has consumed part of the body: the readers waiting
					// on it, or after it, fail rather than see its interruption.
					const kept =
						Exit.isFailure(exit) && Result.isFailure(Cause.findError(exit.cause))
							? Exit.fail(
									ours(
										asBodyFree(
											bodyReadFailure(READ_CUT_SHORT_MESSAGE, safeUrl, status, attempts, traceId),
										),
									),
								)
							: exit;
					return Effect.andThen(Deferred.done(done, kept), Effect.flatMap(exit, whileOpen));
				});
			}),
		);

		// Claims the body for one run of a stream, or says why that run cannot have
		// it. Only the run that claimed it reads it, and only that run's end can
		// release the connection or stop `getStream`'s watcher.
		const claimBody = (): FetcherFailure | undefined => {
			if (closed) return rejection("response-closed");
			if (body._tag !== "unread") return rejection("body-consumed");
			body = { _tag: "streamed" };
			return undefined;
		};
		// The body, as the run that claimed it reads it.
		const claimedStream = (): Stream.Stream<Uint8Array, FetcherFailure> =>
			boundedStream(raw, run.maxResponseBytes).pipe(
				Stream.catch((error) => Stream.fromEffect(readFailure(error))),
				// A backend that does not abort on close could go on handing out chunks
				// to a stream already running: none passes once closing has started.
				Stream.mapEffect((chunk) =>
					closed ? Effect.fail(rejection("response-closed")) : Effect.succeed(chunk),
				),
				Stream.provideService(UrlParams.CurrentRedactedNames, run.redactedQueryNames),
			);
		const stream: Stream.Stream<Uint8Array, FetcherFailure> = Stream.suspend(() => {
			const refused = claimBody();
			return refused === undefined ? claimedStream() : Stream.fail(refused);
		});

		const contentType = Option.getOrUndefined(HttpHeaders.get(response.headers, "content-type"));
		const json = (): Effect.Effect<unknown, FetcherFailure> =>
			Effect.flatMap(read, (bytes) => {
				const text = bodyText({ bytes, truncated: false });
				return Effect.try({
					try: () => parseJson(text),
					catch: () =>
						ours(
							asBodyFree(
								parseFailure(raw, safeUrl, attempts, traceId, text, run.maxErrorBodyChars),
							),
						),
				});
			});
		const handle: StreamedResponse = Object.freeze({
			status,
			headers: response.headers,
			url: safeUrl,
			finalUrl: response.finalUrl,
			redirected: response.redirected,
			attempts,
			traceId,
			header: (name: string): string | undefined => {
				try {
					return Option.getOrUndefined(HttpHeaders.get(response.headers, name));
				} catch {
					// A name that is not a string, from untyped code.
					return undefined;
				}
			},
			bytes: () => Effect.map(read, (bytes) => bytes.slice()),
			text: () => Effect.map(read, (bytes) => decodeText(bytes, contentType)),
			json,
			valid: <T>(schema: SyncSchema<T>): Effect.Effect<T, FetcherFailure> =>
				Effect.flatMap(json(), (parsed) =>
					Effect.mapError(
						inSpan(
							validateResponse(parsed, attempts, safeUrl, schema, traceId, run.validationErrors),
						),
						ours,
					),
				),
			stream,
		});

		// The deadline and the signal, past the headers: they end the callback, or
		// fail the stream, as the call's own failure.
		const boundary = ((): Effect.Effect<never, FetcherFailure> | undefined => {
			const { deadlineAt, signal, failAborted } = run;
			const deadline =
				deadlineAt === undefined
					? undefined
					: Effect.flatMap(Clock.currentTimeMillis, (now) =>
							Effect.andThen(
								Effect.sleep(Duration.millis(Math.max(0, deadlineAt - now))),
								run.failDeadline(attempts),
							),
						);
			const aborted =
				signal === undefined || failAborted === undefined
					? undefined
					: Effect.andThen(whenAborted(signal), failAborted(attempts));
			const either =
				deadline === undefined
					? aborted
					: aborted === undefined
						? deadline
						: Effect.raceFirst(deadline, aborted);
			return either === undefined ? undefined : inSpan(Effect.mapError(either, ours));
		})();

		// Gives the connection, and any permit held with it, back at once, as a
		// buffered call's attempt does before its observers run: by the time a
		// failure that ends the body is reported, nothing waits on the report.
		const release = Effect.uninterruptible(
			Effect.andThen(releaseBody(raw), Scope.close(connScope, Exit.void)),
		);

		/**
		 * Reports a failure of the call's own once: on the span, to `onError`, and
		 * to `onSettled`. Nothing is reported once the call's scope has started to
		 * close: the call has settled, or is settling with its scope's exit, and a
		 * read cut short by the close, or rejected after it, is the caller's doing.
		 * With `ended`, the failure ended the body (the callback, or the run that
		 * claimed the stream, failed with it): the connection is released first.
		 */
		const surface = (error: unknown, ended = false): Effect.Effect<void> =>
			Effect.suspend(() => {
				if (closed) return Effect.void;
				if (typeof error !== "object" || error === null || !own.has(error)) return Effect.void;
				const failure = error as FetcherFailure;
				if (state.surfaced === undefined) state.surfaced = failure;
				const released = ended ? release : Effect.void;
				if (state.reported) return released;
				state.reported = true;
				const { onError } = run;
				return Effect.andThen(
					released,
					inSpan(
						Effect.andThen(
							Effect.annotateCurrentSpan({
								"error.type": failure.status !== undefined ? String(failure.status) : failure._tag,
							}),
							onError === undefined
								? Effect.void
								: runObserver("onError", () => onError(failure), {
										limitWait: withinCall(run.deadlineAt, run.signal),
									}),
						),
					),
				);
			});

		// `getStream`'s watcher: the deadline or the signal ends the call even while
		// nothing pulls the stream (it was never run, or the consumer is busy). It
		// records the failure, fails the stream's pulls with it, closes the
		// connection's scope (releasing the connection and any permit) and reports
		// it, in one step nothing can cut short: a consumer that sees the failure
		// and closes its scope at once still finds it recorded for `onSettled`, and
		// reported to `onError`. Past the deadline, or with the signal aborted,
		// the report's wait ends at once (see `withinCall`), so the step never holds
		// a close up for long. The watcher stops once the stream has ended, however
		// it ended.
		let cut: FetcherFailure | undefined;
		const cutOff = Deferred.makeUnsafe<never, FetcherFailure>();
		const watcher =
			mode === "stream" && boundary !== undefined
				? yield* Effect.forkIn(
						Effect.catch(boundary, (failure) =>
							Effect.uninterruptible(
								Effect.suspend(() => {
									cut = failure;
									if (state.surfaced === undefined) state.surfaced = failure;
									// A body not yet being read is cancelled, which releases it on any
									// backend; closing the connection's scope aborts the request on
									// one that is reading it.
									return Deferred.fail(cutOff, failure).pipe(
										Effect.andThen(release),
										Effect.andThen(surface(failure)),
									);
								}),
							),
						),
						callScope,
					)
				: undefined;
		const stopWatching = Effect.suspend(() =>
			watcher === undefined || cut !== undefined ? Effect.void : Fiber.interrupt(watcher),
		);

		return {
			response: handle,
			// In `getStream`, a deadline or a signal is the watcher's (see above).
			stream: Stream.suspend(() => {
				if (cut !== undefined) return Stream.tapError(Stream.fail(cut), (error) => surface(error));
				const refused = claimBody();
				// A run refused the body leaves the run that has it alone: it neither
				// releases the connection nor stops the watcher.
				if (refused !== undefined) {
					return Stream.tapError(Stream.fail(refused), (error) => surface(error));
				}
				const claimed = claimedStream();
				const bounded =
					watcher === undefined
						? claimed
						: Stream.interruptWhen(claimed, Deferred.await(cutOff)).pipe(
								// A pull the closing connection failed fails as what closed it.
								Stream.catch((error: FetcherFailure) => Stream.fail(cut ?? error)),
							);
				return Stream.tapError(bounded, (error) => surface(error, true)).pipe(
					Stream.ensuring(stopWatching),
				);
			}),
			use: <A, E, R>(use: (response: StreamedResponse) => Effect.Effect<A, E, R>) =>
				Effect.suspend(() => {
					const used = use(handle);
					// A failure that escapes the callback ends it.
					return Effect.tapError(
						boundary === undefined ? used : Effect.raceFirst(used, boundary),
						(error) => surface(error, true),
					);
				}),
		};
	});

//#endregion
