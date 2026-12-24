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
 *
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * The replies the test doubles answer with: {@link json}, {@link text},
 * {@link bytes}, {@link empty}, {@link redirect}, {@link networkError} and
 * {@link hang}. A reply is immutable and holds its body in memory, so
 * `mockHttpClient` can answer without a promise (which `TestClock` cannot see)
 * and the loopback server can write it to a socket. Every helper checks its
 * input when it is called and throws a `TypeError` or `RangeError` naming
 * itself, so a mistake in a test fails where it is written.
 *
 * @module @resq-systems/http/testing/reply
 */

import { describeValue, readPolicyOptions } from "../policy-options.js";

//#region Types

/**
 * What happens once a reply's body has been sent: `complete` ends it,
 * `hang` leaves it open forever (a stalled download), and `reset` drops the
 * connection, which the fetcher reports as `kind: "transport"` with
 * `reason: "body-read"`.
 */
export type MockBodyEnding = "complete" | "hang" | "reset";

/** Headers as a record, a list of name/value pairs, or a `Headers`. */
export type MockHeadersInit =
	Readonly<Record<string, string>> | ReadonlyArray<readonly [string, string]> | Headers;

/** What every response helper accepts besides its body. */
export interface MockReplyInit {
	/** The status, an integer from 200 to 599; each helper has its own default. */
	readonly status?: number | undefined;
	/** Headers to send. A `content-type` here replaces the helper's own. */
	readonly headers?: MockHeadersInit | undefined;
	/**
	 * Milliseconds to wait before the headers arrive. `mockHttpClient` waits
	 * with `Effect.sleep`, so `TestClock` controls it; the loopback server
	 * waits in real time. Defaults to 0.
	 */
	readonly delayMs?: number | undefined;
	/** How the body ends; see {@link MockBodyEnding}. Defaults to `complete`. */
	readonly ending?: MockBodyEnding | undefined;
}

/** What {@link networkError} accepts. */
export interface MockNetworkErrorInit {
	/** The transport error's description. */
	readonly message?: string | undefined;
	/** Milliseconds to wait before failing; see {@link MockReplyInit.delayMs}. */
	readonly delayMs?: number | undefined;
}

/** A response: what {@link json}, {@link text}, {@link bytes}, {@link empty} and {@link redirect} make. */
export interface MockResponse {
	readonly kind: "response";
	readonly status: number;
	/** The headers in the order given, one pair per value (`set-cookie` included). */
	readonly headers: ReadonlyArray<readonly [string, string]>;
	/**
	 * A copy of the body, or `undefined` when it has none (status 204, 205 or
	 * 304). An empty body (`text("")`) is a zero-length array.
	 */
	readonly body: Uint8Array | undefined;
	readonly delayMs: number;
	readonly ending: MockBodyEnding;
}

/** A transport failure before any response: what {@link networkError} makes. */
export interface MockNetworkError {
	readonly kind: "network-error";
	readonly message: string;
	readonly delayMs: number;
}

/** No answer at all: what {@link hang} makes. */
export interface MockHang {
	readonly kind: "hang";
}

/** Anything a test double can answer a request with. */
export type MockReply = MockResponse | MockNetworkError | MockHang;

//#endregion

//#region Brand

/** Marks a reply made here; `Symbol.for` so a second copy of the package agrees. */
const BRAND: unique symbol = Symbol.for("@resq-systems/http/testing/reply") as never;

/** Whether `value` is a reply made by one of the helpers. Never throws. */
export const isMockReply = (value: unknown): value is MockReply => {
	try {
		return (
			typeof value === "object" &&
			value !== null &&
			(value as { readonly [BRAND]?: unknown })[BRAND] === true
		);
	} catch {
		// A getter that throws, or a revoked Proxy.
		return false;
	}
};

const brand = <T extends object>(reply: T): T => {
	Object.defineProperty(reply, BRAND, { value: true });
	return Object.freeze(reply);
};

//#endregion

//#region Checks

/** Statuses a response cannot carry a body with, as `fetch` enforces. */
const NULL_BODY_STATUSES: ReadonlySet<number> = new Set([204, 205, 304]);
const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);
const ENDINGS: ReadonlyArray<MockBodyEnding> = ["complete", "hang", "reset"];
const INIT_FIELDS = ["status", "headers", "delayMs", "ending"] as const;
const NETWORK_FIELDS = ["message", "delayMs"] as const;
const NO_HEADERS: ReadonlyArray<readonly [string, string]> = Object.freeze([]);

/** Whether a response with `status` can carry a body. */
export const statusAllowsBody = (status: number): boolean => !NULL_BODY_STATUSES.has(status);

/**
 * A copy of `view` in a fresh buffer of its own size. `slice()` is not enough:
 * on a Node `Buffer` it returns a view of the same memory, often Node's shared
 * pool, so a caller could change what was recorded or see unrelated bytes
 * through `.buffer`.
 *
 * @internal
 */
export const copyBytes = (view: Uint8Array): Uint8Array<ArrayBuffer> => new Uint8Array(view);

const checkStatus = (helper: string, value: unknown): number => {
	if (typeof value !== "number" || !Number.isInteger(value) || value < 200 || value > 599) {
		throw new RangeError(
			`${helper}: invalid option "status": expected an integer from 200 to 599, got ${describeValue(value)}`,
		);
	}
	return value;
};

const checkDelay = (helper: string, value: unknown): number => {
	if (value === undefined) return 0;
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
		throw new RangeError(
			`${helper}: invalid option "delayMs": expected a finite number of milliseconds, 0 or more, got ${describeValue(value)}`,
		);
	}
	return value;
};

const checkEnding = (helper: string, value: unknown): MockBodyEnding => {
	if (value === undefined) return "complete";
	const ending = ENDINGS.find((known) => known === value);
	if (ending === undefined) {
		throw new TypeError(
			`${helper}: invalid option "ending": expected "complete", "hang" or "reset", got ${describeValue(value)}`,
		);
	}
	return ending;
};

const checkHeaders = (helper: string, value: unknown): ReadonlyArray<readonly [string, string]> => {
	if (value === undefined) return NO_HEADERS;
	if (typeof value !== "object" || value === null) {
		throw new TypeError(
			`${helper}: invalid option "headers": expected a record, a list of pairs or a Headers, got ${describeValue(value)}`,
		);
	}
	try {
		// `Headers` checks every name and value, and splits nothing but `set-cookie`.
		const headers = new Headers(value as HeadersInit);
		return Object.freeze([...headers].map((pair) => Object.freeze([pair[0], pair[1]] as const)));
	} catch (error) {
		throw new TypeError(`${helper}: invalid option "headers": they cannot be sent`, {
			cause: error,
		});
	}
};

/** The checked fields of a response helper's `init`. */
interface ResponseInit {
	readonly status: number;
	readonly headers: ReadonlyArray<readonly [string, string]>;
	readonly delayMs: number;
	readonly ending: MockBodyEnding;
}

const readInit = (helper: string, init: unknown, defaultStatus: number): ResponseInit => {
	if (init === undefined) {
		return { status: defaultStatus, headers: NO_HEADERS, delayMs: 0, ending: "complete" };
	}
	const field = readPolicyOptions(helper, init, INIT_FIELDS);
	const status = field("status");
	return {
		status: checkStatus(helper, status === undefined ? defaultStatus : status),
		headers: checkHeaders(helper, field("headers")),
		delayMs: checkDelay(helper, field("delayMs")),
		ending: checkEnding(helper, field("ending")),
	};
};

/** `headers` with `content-type: type` added unless one is there already. */
const withContentType = (
	headers: ReadonlyArray<readonly [string, string]>,
	type: string | undefined,
): ReadonlyArray<readonly [string, string]> =>
	type === undefined || headers.some(([name]) => name === "content-type")
		? headers
		: Object.freeze([Object.freeze(["content-type", type] as const), ...headers]);

//#endregion

//#region Construction

/**
 * Refuses a declared `content-length` that would let a `hang` or `reset` body
 * be read in full: the reader stops at the declared length, so the ending
 * would never be seen. A length above the body's own still forces it.
 */
const checkFraming = (
	helper: string,
	headers: ReadonlyArray<readonly [string, string]>,
	body: Uint8Array | undefined,
	ending: MockBodyEnding,
): void => {
	if (body === undefined || ending === "complete") return;
	const declared = headers.find(([name]) => name === "content-length")?.[1];
	if (declared === undefined) return;
	if (!/^\d+$/.test(declared)) {
		throw new TypeError(
			`${helper}: invalid option "headers": a content-length of "${declared}" is not a number of bytes`,
		);
	}
	if (Number(declared) <= body.byteLength) {
		throw new TypeError(
			`${helper}: invalid option "headers": a content-length of ${declared} lets the ${body.byteLength}-byte body complete, so ending "${ending}" would never be seen; declare more than ${body.byteLength} or leave it out`,
		);
	}
};

/** Builds a frozen, branded response; `body` must already be a private copy. */
export const makeResponse = (
	helper: string,
	init: ResponseInit,
	body: Uint8Array | undefined,
	contentType: string | undefined,
): MockResponse => {
	const headers = withContentType(init.headers, body === undefined ? undefined : contentType);
	checkFraming(helper, headers, body, init.ending);
	return brand({
		kind: "response" as const,
		status: init.status,
		headers,
		get body(): Uint8Array | undefined {
			return body === undefined ? undefined : copyBytes(body);
		},
		delayMs: init.delayMs,
		ending: init.ending,
	});
};

const withBody = (
	helper: string,
	body: Uint8Array,
	init: MockReplyInit | undefined,
	contentType: string,
): MockResponse => {
	const checked = readInit(helper, init, 200);
	if (!statusAllowsBody(checked.status)) {
		throw new TypeError(
			`${helper}: status ${checked.status} cannot have a body; use empty({ status: ${checked.status} })`,
		);
	}
	return makeResponse(helper, checked, body, contentType);
};

const ENCODER = new TextEncoder();

/**
 * A JSON response: `value` serialized with `JSON.stringify`, and
 * `content-type: application/json`. Status 200 unless `init` says otherwise.
 *
 * @throws A `TypeError` when `value` has no JSON form (`undefined`, a
 *   function, a symbol) or cannot be serialized (a `BigInt`, a cycle), or when
 *   `init` is invalid.
 */
export const json = (value: unknown, init?: MockReplyInit): MockResponse => {
	let serialized: string | undefined;
	try {
		serialized = JSON.stringify(value);
	} catch (error) {
		throw new TypeError("json(): the value cannot be serialized as JSON", { cause: error });
	}
	if (serialized === undefined) {
		throw new TypeError(`json(): a value of type ${describeValue(value)} has no JSON form`);
	}
	return withBody("json()", ENCODER.encode(serialized), init, "application/json");
};

/**
 * A text response with `content-type: text/plain; charset=utf-8`. Status 200
 * unless `init` says otherwise.
 *
 * @throws A `TypeError` when `value` is not a string or `init` is invalid.
 */
export const text = (value: string, init?: MockReplyInit): MockResponse => {
	if (typeof value !== "string") {
		throw new TypeError(`text(): expected a string, got ${describeValue(value)}`);
	}
	return withBody("text()", ENCODER.encode(value), init, "text/plain; charset=utf-8");
};

/**
 * A binary response with `content-type: application/octet-stream`. The bytes
 * are copied, so changing `value` afterwards changes nothing. Status 200
 * unless `init` says otherwise.
 *
 * @throws A `TypeError` when `value` is not a `Uint8Array` or `ArrayBuffer`,
 *   or `init` is invalid.
 */
export const bytes = (value: Uint8Array | ArrayBuffer, init?: MockReplyInit): MockResponse => {
	const copy =
		value instanceof Uint8Array
			? copyBytes(value)
			: value instanceof ArrayBuffer
				? new Uint8Array(value.slice(0))
				: undefined;
	if (copy === undefined) {
		throw new TypeError(
			`bytes(): expected a Uint8Array or an ArrayBuffer, got ${describeValue(value)}`,
		);
	}
	return withBody("bytes()", copy, init, "application/octet-stream");
};

/**
 * A response without content: status 204 unless `init` says otherwise. A
 * 204, 205 or 304 has no body at all, as `fetch` reports it; any other status
 * has an empty one.
 *
 * @throws A `TypeError` when `init` asks a 204, 205 or 304 to `hang` or
 *   `reset`, which needs a body, or is otherwise invalid.
 */
export const empty = (init?: MockReplyInit): MockResponse => {
	const checked = readInit("empty()", init, 204);
	if (!statusAllowsBody(checked.status)) {
		if (checked.ending !== "complete") {
			throw new TypeError(
				`empty(): invalid option "ending": status ${checked.status} has no body to ${checked.ending}`,
			);
		}
		return makeResponse("empty()", checked, undefined, undefined);
	}
	return makeResponse("empty()", checked, new Uint8Array(0), undefined);
};

/**
 * A redirect to `location`, sent as given (relative or absolute, valid or
 * not), with an empty body. Status 302 unless `init` says otherwise.
 *
 * @throws A `TypeError` when `location` is not a string or cannot be a header
 *   value (a line break, say), and a `RangeError` when the status is not 301,
 *   302, 303, 307 or 308.
 */
export const redirect = (location: string, init?: MockReplyInit): MockResponse => {
	if (typeof location !== "string") {
		throw new TypeError(`redirect(): expected a location string, got ${describeValue(location)}`);
	}
	try {
		// Only what a header can carry; the URL itself is not checked.
		new Headers([["location", location]]);
	} catch (error) {
		throw new TypeError("redirect(): the location cannot be sent as a header value", {
			cause: error,
		});
	}
	const checked = readInit("redirect()", init, 302);
	if (!REDIRECT_STATUSES.has(checked.status)) {
		throw new RangeError(
			`redirect(): invalid option "status": expected 301, 302, 303, 307 or 308, got ${checked.status}`,
		);
	}
	const headers = checked.headers.filter(([name]) => name !== "location");
	return makeResponse(
		"redirect()",
		{
			...checked,
			headers: Object.freeze([Object.freeze(["location", location] as const), ...headers]),
		},
		new Uint8Array(0),
		undefined,
	);
};

/**
 * A transport failure before any response arrives, which the fetcher reports
 * as `kind: "transport"` with `reason: "network"`. `mockHttpClient` fails with
 * Effect's `TransportError`;
 * the loopback server drops the connection, so `message` reaches only the mock.
 *
 * @throws A `TypeError` or `RangeError` when `init` is invalid.
 */
export const networkError = (init?: MockNetworkErrorInit): MockNetworkError => {
	if (init === undefined) {
		return brand({ kind: "network-error" as const, message: "Mock network error", delayMs: 0 });
	}
	const field = readPolicyOptions("networkError()", init, NETWORK_FIELDS);
	const message = field("message");
	if (message !== undefined && typeof message !== "string") {
		throw new TypeError(
			`networkError(): invalid option "message": expected a string, got ${describeValue(message)}`,
		);
	}
	return brand({
		kind: "network-error" as const,
		message: message ?? "Mock network error",
		delayMs: checkDelay("networkError()", field("delayMs")),
	});
};

/**
 * No answer, ever: the request waits until it is interrupted, by a `timeout`,
 * a `deadline`, a signal or the test itself.
 */
export const hang = (): MockHang => brand({ kind: "hang" as const });

//#endregion

//#region Web responses

/**
 * A reply from a web `Response` a handler returned, its body read in full.
 * The read is a promise, so it resumes outside `TestClock`.
 *
 * @throws A `RangeError` when its status is outside 200 to 599, which the
 *   handler checks first so that its error can name the request.
 */
export const fromWebResponse = async (response: Response): Promise<MockResponse> => {
	const status = checkStatus("a handler's Response", response.status);
	const headers = checkHeaders("a handler's Response", response.headers);
	const body =
		response.body === null || !statusAllowsBody(status)
			? undefined
			: new Uint8Array(await response.arrayBuffer());
	return makeResponse(
		"a handler's Response",
		{ status, headers, delayMs: 0, ending: "complete" },
		body,
		undefined,
	);
};

//#endregion
