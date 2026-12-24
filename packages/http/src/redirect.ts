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
 * @fileoverview Redirect handling. `fetch` follows redirects on its own and
 * forwards every custom header to the new host, so outside browser pages and
 * workers every request asks the transport not to follow (`redirect: "manual"`)
 * and Effect's `HttpClient.followRedirects` walks the hops instead. Every hop,
 * the first included, passes through a `prepare` step just before it is sent,
 * which can refuse it or add the headers scoped to its origin. In a page or
 * worker the browser follows them, unless origin-scoped headers are set, which
 * refuses them.
 *
 * @module @resq-systems/http/redirect
 */

import { Effect, Option } from "effect";
import {
	FetchHttpClient,
	Headers,
	HttpClient,
	HttpClientError,
	HttpClientRequest,
	HttpClientResponse,
} from "effect/http";
import type { FetcherErrorReason } from "./errors.js";

/** Default hop limit: the Fetch standard's, so following stays as permissive as `fetch` was. */
export const DEFAULT_MAX_REDIRECTS = 20;

/** The statuses `fetch` follows. Other `3xx` (300, 304, ...) are ordinary responses. */
const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

/** Whether `status` is one `fetch` treats as a redirect. */
export const isRedirectStatus = (status: number): boolean => REDIRECT_STATUSES.has(status);

/**
 * How one request treats redirects.
 *
 * - `transport`: whatever the HttpClient does by default (`fetch` follows).
 * - `follow`: the transport does not follow; each hop is checked and followed
 *   here, up to the hop limit.
 * - `refuse`: the transport does not follow, and nothing else does. Used in
 *   browsers and workers, where a manual redirect hides its target.
 */
export type RedirectMode = "transport" | "follow" | "refuse";

/**
 * Why a hop was refused. Carried as the `cause` of an HttpClient transport error
 * so it can cross the client's error channel; the fetcher recognises it and turns
 * it into a `rejected` (never retried) `FetcherError` with this `reason`.
 */
export class RedirectRefusal extends Error {
	constructor(
		message: string,
		readonly reason: Extract<
			FetcherErrorReason,
			"redirect-refused" | "scheme-not-allowed" | "host-blocked" | "host-not-allowed"
		>,
	) {
		super(message);
		this.name = "RedirectRefusal";
	}
}

/**
 * Carries a `3xx` response that is not a redirect (300, 304, ...) past
 * `HttpClient.followRedirects`, which would otherwise follow any `3xx` with a
 * `Location`. The fetcher recognises it and handles the response as usual.
 */
export class HeldResponse extends Error {
	readonly response: HttpClientResponse.HttpClientResponse;

	constructor(response: HttpClientResponse.HttpClientResponse) {
		super(`HTTP ${response.status} is not a redirect`);
		this.name = "HeldResponse";
		this.response = response;
	}
}

/**
 * The `cause` of an HttpClient error's `TransportError`, where the package and
 * `asHttpClient` keep their markers; `undefined` for any other error.
 */
export const transportCause = (error: unknown): unknown => {
	if (!HttpClientError.isHttpClientError(error)) return undefined;
	const { reason } = error;
	return reason._tag === "TransportError" ? reason.cause : undefined;
};

/**
 * Returns the {@link RedirectRefusal} behind an HttpClient error, if there is one.
 */
export const redirectRefusalOf = (error: unknown): RedirectRefusal | undefined => {
	const cause = transportCause(error);
	return cause instanceof RedirectRefusal ? cause : undefined;
};

/**
 * Returns the response a {@link HeldResponse} carried past the redirect
 * follower, if `error` is one.
 */
export const heldResponseOf = (
	error: unknown,
): HttpClientResponse.HttpClientResponse | undefined => {
	const cause = transportCause(error);
	return cause instanceof HeldResponse ? cause.response : undefined;
};

/**
 * Releases a response whose body will not be read, so its connection is not
 * held until garbage collection. Bodies that are not `fetch` bodies are left to
 * the HttpClient's own cleanup.
 */
export const releaseBody = (response: HttpClientResponse.HttpClientResponse): Effect.Effect<void> =>
	Effect.sync(() => {
		const web = HttpClientResponse.toWeb(response);
		if (Option.isNone(web)) return;
		const body = web.value.body;
		if (body === null || web.value.bodyUsed) return;
		try {
			body.cancel().catch(() => undefined);
		} catch {
			// A locked stream is already being read by someone else.
		}
	});

const failWith = (
	request: HttpClientRequest.HttpClientRequest,
	cause: RedirectRefusal | HeldResponse,
) =>
	Effect.fail(
		new HttpClientError.HttpClientError({
			reason: new HttpClientError.TransportError({
				request,
				description: cause.message,
				cause,
			}),
		}),
	);

/**
 * Prepares one outgoing request: returns it (possibly with headers added), or a
 * {@link RedirectRefusal} saying why it must not be sent.
 */
export type PrepareRequest = (
	request: HttpClientRequest.HttpClientRequest,
) => HttpClientRequest.HttpClientRequest | RedirectRefusal;

/**
 * A last step for every request the client sends, after {@link PrepareRequest}
 * accepted it: the package's trace headers under `clientSpan: false`. It runs
 * in the send step, so it sees the references Effect's own client reads.
 *
 * @internal
 */
export type FinishRequest = (
	request: HttpClientRequest.HttpClientRequest,
) => Effect.Effect<HttpClientRequest.HttpClientRequest>;

/**
 * Wraps `client` so that every request it sends passes through `prepare` right
 * before the transport sees it, and, with `holdNonRedirects`, so that a `3xx`
 * that is not a redirect skips the redirect follower (see {@link HeldResponse}).
 *
 * The hook sits in the client's send step, not its request preprocessing:
 * `HttpClient.followRedirects` runs preprocessing once for the first request but
 * calls the send step for every hop. The hop it hands over is built from the
 * request as it was before `prepare` ran, so headers added for one origin are not
 * copied onto the next hop. `finish` runs after `prepare` accepted the request,
 * on every hop too.
 */
export const preparingEachRequest = (
	client: HttpClient.HttpClient,
	prepare: PrepareRequest | undefined,
	holdNonRedirects: boolean,
	finish?: FinishRequest,
): HttpClient.HttpClient =>
	HttpClient.makeWith(
		(request) =>
			Effect.flatMap(
				client.postprocess(
					prepare === undefined && finish === undefined
						? request
						: Effect.flatMap(request, (outgoing) => {
								const prepared = prepare === undefined ? outgoing : prepare(outgoing);
								if (prepared instanceof RedirectRefusal) return failWith(outgoing, prepared);
								return finish === undefined ? Effect.succeed(prepared) : finish(prepared);
							}),
				),
				(response) =>
					holdNonRedirects &&
					response.status >= 300 &&
					response.status < 400 &&
					!isRedirectStatus(response.status)
						? failWith(response.request, new HeldResponse(response))
						: Effect.succeed(response),
			),
		client.preprocess,
	);

/**
 * Builds the client that sends one request under `mode`: `follow` adds
 * `HttpClient.followRedirects` on top of the prepared client. The client is
 * used as it is when there is neither a `prepare` nor a `finish` step.
 */
export const clientForMode = (
	client: HttpClient.HttpClient,
	mode: RedirectMode,
	maxRedirects: number,
	prepare: PrepareRequest | undefined,
	finish?: FinishRequest,
): HttpClient.HttpClient => {
	if (mode !== "follow") {
		return prepare === undefined && finish === undefined
			? client
			: preparingEachRequest(client, prepare, false, finish);
	}
	return HttpClient.followRedirects(
		preparingEachRequest(client, prepare, true, finish),
		maxRedirects,
	);
};

/**
 * The mode an attempt outside a page uses: `follow` gives way to
 * `transport` when the caller's `FetchHttpClient.RequestInit` asks `fetch` not to
 * follow (`redirect: "error"` or `"manual"`), so that choice keeps its meaning
 * and no hop is followed by anyone. A `RequestInit` whose `redirect` cannot be
 * read asks nothing.
 *
 * @internal
 */
export const honouringRequestInit = (mode: RedirectMode): Effect.Effect<RedirectMode> =>
	mode !== "follow"
		? Effect.succeed(mode)
		: Effect.map(Effect.serviceOption(FetchHttpClient.RequestInit), (provided) => {
				if (Option.isNone(provided)) return mode;
				let redirect: unknown;
				try {
					redirect = provided.value.redirect;
				} catch {
					return mode;
				}
				return redirect === "error" || redirect === "manual" ? "transport" : mode;
			});

/**
 * Sends `request` through `client` under `mode`.
 *
 * Outside `transport` mode, `fetch` is asked not to follow redirects
 * (`FetchHttpClient.RequestInit` gets `redirect: "manual"`, keeping the
 * caller's other fields), so that the redirect follower sees every hop. The
 * caller's `RequestInit.headers` are moved onto the request (its own headers
 * still win): the transport would otherwise add them to every hop, `Authorization`
 * included, even after a hop leaves the origin, where the follower strips the
 * request's credentials. Their names join the redacted header names while the
 * request is sent: only the transport saw them before, so a span attribute or
 * error that names request headers must not show their values.
 *
 * Clients that are not fetch-based ignore `RequestInit`; Node's `http` client
 * never followed redirects, so in `follow` mode it now follows them, checked.
 */
export const executeWithRedirectMode = <E, R>(
	client: HttpClient.HttpClient.With<E, R>,
	request: HttpClientRequest.HttpClientRequest,
	mode: RedirectMode,
): Effect.Effect<HttpClientResponse.HttpClientResponse, E, R> => {
	if (mode === "transport") return client.execute(request);
	return Effect.flatMap(Effect.serviceOption(FetchHttpClient.RequestInit), (provided) => {
		const { headers: initHeaders, ...init } = Option.getOrElse(provided, (): RequestInit => ({}));
		const manual: RequestInit = { ...init, redirect: "manual" };
		if (initHeaders === undefined) {
			return Effect.provideService(client.execute(request), FetchHttpClient.RequestInit, manual);
		}
		const moved = Headers.fromInput(initHeaders as Headers.Input);
		const outgoing = HttpClientRequest.setHeaders(request, Headers.merge(moved, request.headers));
		return Effect.gen(function* () {
			const names = yield* Headers.CurrentRedactedNames;
			return yield* client
				.execute(outgoing)
				.pipe(
					Effect.provideService(FetchHttpClient.RequestInit, manual),
					Effect.provideService(Headers.CurrentRedactedNames, [...names, ...Object.keys(moved)]),
				);
		});
	});
};
