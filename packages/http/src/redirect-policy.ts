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
 * @fileoverview Redirect policy for a fetcher call: whether the fetcher follows
 * redirects itself, refuses them or leaves them to the transport, the hook that
 * checks every hop against the host lists and adds origin-scoped headers, and
 * the message for a redirect that reached the fetcher unfollowed.
 *
 * @module @resq-systems/http/redirect-policy
 */

import { Option } from "effect";
import { Headers as HttpHeaders, HttpClientRequest, type HttpClientResponse } from "effect/http";
import type { FetcherErrorReason } from "./errors.js";
import {
	carriesUsableIdempotencyKey,
	IDEMPOTENCY_KEY_HEADER,
	isIdempotentMethod,
	type KeyWitness,
} from "./idempotency.js";
import { CLIENT_POLICY } from "./options.js";
import { checkHostPolicies, hasHostLists, type PreflightOptions } from "./preflight.js";
import {
	isRedirectStatus,
	type PrepareRequest,
	type RedirectMode,
	RedirectRefusal,
} from "./redirect.js";
import { hasPageContext } from "./runtime.js";
import {
	type CompiledOriginHeaders,
	headersForOrigin,
	isHttpProtocol,
	type RequestTarget,
	resolveLikeTransport,
} from "./url.js";

/**
 * Chooses how redirects are handled. Outside browsers and workers, where a
 * manual redirect exposes its target, every request is followed here, so
 * `maxRedirects` and the hop checks (host lists, origin-scoped headers, the
 * idempotency key, http(s) only) always apply. In a page, a request with origin
 * headers refuses redirects, since its hops cannot be checked; any other keeps
 * the browser's own following (a key is not a credential, so it may go with
 * every hop there).
 *
 * @internal
 */
export const redirectModeFor = (originEntries: CompiledOriginHeaders): RedirectMode => {
	if (!hasPageContext()) return "follow";
	return originEntries.length > 0 ? "refuse" : "transport";
};

/**
 * Builds the per-attempt hook that checks every request the client sends (the
 * first one and each redirect hop) against the host lists and adds the headers
 * scoped to its origin, or `undefined` when neither applies.
 *
 * The first request is checked again because a custom client's request
 * preprocessing (`prependUrl`, a rewrite) runs after the pre-flight check and
 * can change where it goes. A request on the trusted origin (the base URL's or
 * the page's) of an unchecked relative request remains exempt, as that request
 * was; a placeholder origin used only to parse a relative URL on a server is not
 * trusted. Hops to a scheme other
 * than http(s) are refused, as `fetch` refuses them.
 *
 * An idempotency key goes on the first request and on every hop to that
 * request's origin: the origin the client actually sends to, after any rewrite.
 * Each hop is built from the request as it was before this hook ran, so a key
 * set here never carries over to a hop by itself. A key the request already
 * carries does: one from `FetchHttpClient.RequestInit` (merged onto the request
 * before it is sent) or from a custom client's preprocessing. The call's key
 * (the option's, or else the one set in `headers`) is its only key, so such a
 * key is removed from every request before the call's key and then the hop's
 * origin headers are applied: an origin's own `Idempotency-Key` in
 * `originHeaders` overrides the call's on that origin.
 *
 * Where the fetcher follows (`followed`) the hook is made even with nothing
 * else to apply, so a hop is never sent to a scheme other than http(s): Bun's
 * `fetch` reads `file:` URLs.
 *
 * @internal
 */
export const makePrepare = (
	target: RequestTarget,
	originEntries: CompiledOriginHeaders,
	options: PreflightOptions,
	idempotencyKey: string | undefined,
	followed: boolean,
): PrepareRequest | undefined => {
	const checkHosts = hasHostLists(options);
	if (!followed && originEntries.length === 0 && !checkHosts && idempotencyKey === undefined) {
		return undefined;
	}
	// Only a real trusted origin (the base URL's, or the page's) is exempt. On a
	// server with `baseUrl: ""` the relative URL was parsed against a placeholder
	// origin that nobody trusts, so every request, the first included, is checked.
	const exemptOrigin = target.checkHosts ? undefined : target.trustedOrigin;
	let sent = 0;
	let keyOrigin: string | undefined;
	const withKey = (request: HttpClientRequest.HttpClientRequest) =>
		idempotencyKey === undefined
			? request
			: HttpClientRequest.setHeader(request, IDEMPOTENCY_KEY_HEADER, idempotencyKey);
	// Calls without the option keep whatever key the request carries, as before.
	const withoutInheritedKey = (request: HttpClientRequest.HttpClientRequest) =>
		idempotencyKey === undefined
			? request
			: HttpClientRequest.removeHeader(request, IDEMPOTENCY_KEY_HEADER);
	return (request) => {
		sent++;
		const url = resolveLikeTransport(request.url);
		// A first request the transport cannot resolve still goes to the one origin
		// the key is for; an unresolvable later hop gets no key at all.
		if (url === undefined) {
			if (idempotencyKey === undefined) return request;
			return sent === 1
				? withMultipartBoundary(withKey(request))
				: withMultipartBoundary(withoutInheritedKey(request));
		}
		// The exemption covers the host lists only: a `blob:` URL takes the origin
		// of the URL inside it, so it can sit on the exempt origin and still leave
		// http(s).
		if (!isHttpProtocol(url.protocol) || url.origin !== exemptOrigin) {
			const refusal = refuseTarget(url, sent > 1, options);
			if (refusal !== undefined) return refusal;
		}
		if (sent === 1) keyOrigin = url.origin;
		const scoped = headersForOrigin(originEntries, url.origin);
		if (scoped === undefined && idempotencyKey === undefined) return request;
		const base = withoutInheritedKey(request);
		const keyed = idempotencyKey !== undefined && url.origin === keyOrigin;
		// The key first, so an origin's own `Idempotency-Key` in `originHeaders`
		// overrides a key from `headers` on that origin, as origin headers override
		// the call's. The option's key matches any hand-set one (pre-flight refused
		// one that differs), so for it the order changes nothing.
		const withCallKey = keyed ? withKey(base) : base;
		return withMultipartBoundary(
			scoped === undefined ? withCallKey : HttpClientRequest.setHeaders(withCallKey, scoped),
		);
	};
};

/**
 * `request` without a `Content-Type` header when its body is FormData. Only the
 * runtime knows the multipart boundary, and it writes
 * `multipart/form-data; boundary=…` only when no content type is set; a caller's
 * bare `multipart/form-data` would leave the server unable to parse the body.
 *
 * Applied wherever headers are set after the body: the caller's `headers`, and
 * `originHeaders` on every request and redirect hop.
 *
 * @internal
 */
export const withMultipartBoundary = (
	request: HttpClientRequest.HttpClientRequest,
): HttpClientRequest.HttpClientRequest =>
	request.body._tag === "FormData"
		? HttpClientRequest.removeHeader(request, "content-type")
		: request;

/** Why `url` must not be requested, worded for a first request or a redirect hop. */
const refuseTarget = (
	url: URL,
	isHop: boolean,
	options: PreflightOptions,
): RedirectRefusal | undefined => {
	if (!isHttpProtocol(url.protocol)) {
		return isHop
			? new RedirectRefusal(
					`Redirect to a '${url.protocol}' URL is not allowed`,
					"redirect-refused",
				)
			: new RedirectRefusal(`URL scheme '${url.protocol}' is not allowed`, "scheme-not-allowed");
	}
	const verdict = checkHostPolicies(
		url.hostname,
		options[CLIENT_POLICY],
		options.allowedHosts,
		options.blockedHosts,
	);
	if (verdict === undefined) return undefined;
	const outcome = verdict === "blocked" ? "blocked" : "not allowed";
	if (isHop) {
		return new RedirectRefusal(
			`Redirect to host '${url.hostname}' is ${outcome}`,
			"redirect-refused",
		);
	}
	return new RedirectRefusal(
		`Host '${url.hostname}' is ${outcome}`,
		verdict === "blocked" ? "host-blocked" : "host-not-allowed",
	);
};

/**
 * Explains a redirect response that reached the fetcher unfollowed, when the
 * fetcher was responsible for following it: the hop limit was hit, the
 * `Location` was unusable, or the runtime hid the target.
 *
 * @param hop - The call's target and options: a redirect left at the hop limit
 *   whose target a hop could not go to fails as `redirect-refused` (without a
 *   `location`) rather than `redirect-limit`.
 * @returns The failure message and its reason, or `undefined` when `response`
 *   is not such a redirect.
 * @internal
 */
export const unfollowedRedirect = (
	response: HttpClientResponse.HttpClientResponse,
	mode: RedirectMode,
	maxRedirects: number,
	hop: { readonly target: RequestTarget; readonly options: PreflightOptions },
): UnfollowedRedirect | undefined => {
	if (mode === "transport") return undefined;
	if (response.status === 0) {
		return {
			message: "Redirect not followed: the runtime hides where it leads, so it cannot be checked",
			reason: "redirect-unfollowable",
		};
	}
	if (!isRedirectStatus(response.status)) return undefined;
	const location = HttpHeaders.get(response.headers, "location");
	if (Option.isNone(location)) return undefined;
	if (mode === "refuse") {
		return {
			message:
				"Redirect not followed: origin-scoped headers are set and redirects cannot be checked here",
			reason: "redirect-unfollowable",
		};
	}
	// An empty `Location` names no target (Effect's follower does not follow it);
	// resolved, it would be the request's own URL.
	const target =
		location.value === "" ? undefined : resolveLocation(location.value, response.request.url);
	if (target === undefined) {
		return {
			message: "Redirect has an invalid Location header",
			reason: "redirect-invalid-location",
		};
	}
	// The redirect left unfollowed gets the check its hop would have had, so
	// `location` never names a target the fetcher refuses.
	const refusal = refuseHop(target, hop.target, hop.options);
	if (refusal !== undefined) return { message: refusal.message, reason: "redirect-refused" };
	return {
		message: `Redirect limit reached (maxRedirects: ${maxRedirects})`,
		reason: "redirect-limit",
		location: target.href,
	};
};

/**
 * Why a redirect hop to `url` must not be requested, as {@link makePrepare}
 * decides it: a hop to the exempt origin (the trusted origin of an unchecked
 * relative request) skips the host lists, but no hop may leave http(s), not
 * even a `blob:` URL whose inner origin is the exempt one.
 */
const refuseHop = (
	url: URL,
	target: RequestTarget,
	options: PreflightOptions,
): RedirectRefusal | undefined => {
	const exemptOrigin = target.checkHosts ? undefined : target.trustedOrigin;
	return isHttpProtocol(url.protocol) && url.origin === exemptOrigin
		? undefined
		: refuseTarget(url, true, options);
};

/**
 * Why a redirect reached the fetcher unfollowed.
 *
 * @internal
 */
export interface UnfollowedRedirect {
	readonly message: string;
	readonly reason: Extract<
		FetcherErrorReason,
		"redirect-unfollowable" | "redirect-invalid-location" | "redirect-limit" | "redirect-refused"
	>;
	/**
	 * On `redirect-limit`, the absolute URL the redirect pointed at, not yet
	 * redacted.
	 */
	readonly location?: string;
}

const resolveLocation = (location: string, base: string): URL | undefined => {
	try {
		return new URL(location, base);
	} catch {
		return undefined;
	}
};

/**
 * Wraps one attempt's prepare step (or none) so that `witness` records whether
 * every request the attempt sends with a method that is not idempotent carries
 * a usable `Idempotency-Key`, which lets the built-in rule retry a `POST` or
 * `PATCH`. It reads each request as it leaves the prepare step: after the
 * client's own request step (`mapRequest`, which may set, strip or rewrite),
 * after the origin-scoped headers and the call's key are applied, and on every
 * hop the fetcher follows itself, so a hop to another origin, which drops the
 * key, counts against it. A client provided through `asHttpClient` runs its
 * request step inside its send step, but still before this. What a client does
 * to a request inside its send step itself (in `transform`, say) is not seen.
 * Starts the attempt at "nothing prepared" (`undefined`), which a refused
 * request leaves as it is.
 *
 * @internal
 */
export const witnessingKeys = (
	prepare: PrepareRequest | undefined,
	witness: KeyWitness,
): PrepareRequest => {
	witness.keyed = undefined;
	return (request) => {
		const prepared = prepare === undefined ? request : prepare(request);
		if (prepared instanceof RedirectRefusal) return prepared;
		const keyed =
			isIdempotentMethod(prepared.method) || carriesUsableIdempotencyKey(prepared.headers);
		witness.keyed = (witness.keyed ?? true) && keyed;
		return prepared;
	};
};
