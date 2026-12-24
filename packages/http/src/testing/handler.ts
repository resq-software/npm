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
 * What the two test doubles share: the {@link RecordedRequest} each request
 * is kept as, the {@link MockAnswer} a test gives them, and the checks of
 * both. A handler's mistakes (a throw, a rejected promise, something that is
 * not a reply) become defects, so the test fails with the handler's own error
 * instead of a response it never meant to send.
 *
 * @module @resq-systems/http/testing/handler
 */

import { Effect } from "effect";
import { describeValue, isArraySafely, readPolicyOptions } from "../policy-options.js";
import { copyBytes, fromWebResponse, isMockReply, type MockReply } from "./reply.js";

//#region Recorded requests

/** A request as a test double received it, frozen. */
export interface RecordedRequest {
	/**
	 * Its place in the order requests were recorded, from 0: once each body
	 * was read in full, so a request with a slow body can come after one sent
	 * later. A list of replies is used in this order. `reset()` starts it over.
	 */
	readonly index: number;
	/** The method, upper case as sent. */
	readonly method: string;
	/** The URL as sent, query included and fragment removed. */
	readonly url: string;
	/** The URL's path, without its query. */
	readonly path: string;
	/** The headers, names in lower case, in a record with no prototype. */
	readonly headers: Readonly<Record<string, string>>;
	/** A copy of the body's bytes, or `undefined` when it has none (or is form data). */
	readonly body: Uint8Array | undefined;
	/** The body decoded as UTF-8, or `undefined` when it has none. */
	readonly text: string | undefined;
	/**
	 * A copy of the form data a `FormData` body held, taken when the request
	 * was recorded and copied again on each read; only `mockHttpClient` sees
	 * one.
	 */
	readonly formData: FormData | undefined;
	/**
	 * The body parsed as JSON.
	 *
	 * @throws A `TypeError` when there is no body, and a `SyntaxError` when it
	 *   is not JSON.
	 */
	json(): unknown;
}

/** What a recorded request is made from. */
export interface RequestParts {
	readonly index: number;
	readonly method: string;
	readonly url: URL;
	readonly headers: Readonly<Record<string, string>>;
	readonly body: Uint8Array | undefined;
	readonly formData: FormData | undefined;
}

const DECODER = new TextDecoder();

/** A copy of `form`: its entries are strings or immutable `File`s, so this is a full copy. */
const copyForm = (form: FormData): FormData => {
	const copy = new FormData();
	for (const [name, value] of form) copy.append(name, value);
	return copy;
};

/**
 * `headers` in a frozen record with no prototype, so names such as
 * `constructor` or `__proto__` are kept as they came and absent ones read as
 * `undefined`. String keys only: Effect's `Headers` record can carry a symbol
 * brand.
 */
const copyHeaders = (
	headers: Readonly<Record<string, string>>,
): Readonly<Record<string, string>> => {
	const copy: Record<string, string> = Object.create(null);
	for (const [name, value] of Object.entries(headers)) copy[name] = value;
	return Object.freeze(copy);
};

/** Freezes `parts` into a {@link RecordedRequest}; `parts.body` must be a private copy. */
export const recordRequest = (parts: RequestParts): RecordedRequest => {
	const sent = new URL(parts.url.href);
	sent.hash = "";
	const { body } = parts;
	const text = body === undefined ? undefined : DECODER.decode(body);
	const formData = parts.formData === undefined ? undefined : copyForm(parts.formData);
	return Object.freeze({
		index: parts.index,
		method: parts.method,
		url: sent.href,
		path: sent.pathname,
		headers: copyHeaders(parts.headers),
		get body(): Uint8Array | undefined {
			return body === undefined ? undefined : copyBytes(body);
		},
		text,
		get formData(): FormData | undefined {
			return formData === undefined ? undefined : copyForm(formData);
		},
		json: (): unknown => {
			if (text === undefined) throw new TypeError("json(): the request has no body");
			return JSON.parse(text);
		},
	});
};

//#endregion

//#region Answers

/**
 * Answers one request. It may return the reply itself, a web `Response`, a
 * promise of either, or an `Effect` that succeeds with either. A plain reply
 * or an `Effect` keeps `mockHttpClient` under `TestClock`; a promise, or a
 * `Response` (whose body is read through one), resumes outside it.
 */
export type MockHandler = (
	request: RecordedRequest,
) => MockReply | Response | PromiseLike<MockReply | Response> | Effect.Effect<MockReply | Response>;

/**
 * What a test double answers with: a {@link MockHandler}; one reply, for
 * every request; or a list of replies, the first for the first request and so
 * on. A request past the end of the list is a mistake in the test.
 */
export type MockAnswer = MockHandler | MockReply | ReadonlyArray<MockReply>;

/** A checked answer: the reply for one recorded request, defects for mistakes. */
export type Answerer = (request: RecordedRequest) => Effect.Effect<MockReply>;

const describeRequest = (request: RecordedRequest): string =>
	`request ${request.index} (${request.method} ${request.url})`;

const isPromiseLike = (value: unknown): value is PromiseLike<unknown> =>
	typeof value === "object" &&
	value !== null &&
	typeof (value as { readonly then?: unknown }).then === "function";

const isWebResponse = (value: unknown): value is Response =>
	typeof Response === "function" && value instanceof Response;

/** The reply `value` stands for, or a defect naming what it was instead. */
const toReply = (
	owner: string,
	request: RecordedRequest,
	value: unknown,
): Effect.Effect<MockReply> => {
	if (isMockReply(value)) return Effect.succeed(value);
	if (isWebResponse(value)) {
		// `Response.error()` has status 0; no other status outside 200 to 599 can be built.
		if (!Number.isInteger(value.status) || value.status < 200 || value.status > 599) {
			return Effect.die(
				new RangeError(
					`${owner}: the handler answered ${describeRequest(request)} with a Response of status ${value.status}, which cannot be sent; answer networkError() for a failed request`,
				),
			);
		}
		return Effect.promise(() => fromWebResponse(value));
	}
	return Effect.die(
		new TypeError(
			`${owner}: the handler answered ${describeRequest(request)} with ${describeValue(value)}, not a reply from json(), text(), bytes(), empty(), redirect(), networkError() or hang()`,
		),
	);
};

/** Runs `handler`, turning what it returns into a reply and what it throws into a defect. */
const runHandler =
	(owner: string, handler: MockHandler): Answerer =>
	(request) =>
		Effect.suspend(() => {
			const result: unknown = handler(request);
			if (Effect.isEffect(result)) {
				return Effect.flatMap(result as Effect.Effect<unknown>, (value) =>
					toReply(owner, request, value),
				);
			}
			if (isPromiseLike(result)) {
				return Effect.flatMap(
					Effect.promise(() => Promise.resolve(result)),
					(value) => toReply(owner, request, value),
				);
			}
			return toReply(owner, request, result);
		});

/**
 * Checks `answer` and returns what answers each request with it.
 *
 * @throws A `TypeError` naming `owner` when `answer` is none of a handler, a
 *   reply or a non-empty list of replies.
 */
export const toAnswerer = (owner: string, answer: unknown): Answerer => {
	if (typeof answer === "function") return runHandler(owner, answer as MockHandler);
	if (isMockReply(answer)) return () => Effect.succeed(answer);
	if (isArraySafely(answer)) {
		const replies: ReadonlyArray<unknown> = [...(answer as ReadonlyArray<unknown>)];
		const invalid = replies.findIndex((reply) => !isMockReply(reply));
		if (replies.length === 0 || invalid !== -1) {
			throw new TypeError(
				replies.length === 0
					? `${owner}: expected at least one reply in the list`
					: `${owner}: reply ${invalid} in the list is ${describeValue(replies[invalid])}, not a reply from json(), text(), bytes(), empty(), redirect(), networkError() or hang()`,
			);
		}
		const checked = replies as ReadonlyArray<MockReply>;
		return (request) => {
			const reply = checked[request.index];
			return reply === undefined
				? Effect.die(
						new RangeError(
							`${owner}: no reply left for ${describeRequest(request)}; the list has ${checked.length}`,
						),
					)
				: Effect.succeed(reply);
		};
	}
	throw new TypeError(
		`${owner}: expected a handler function, a reply or a list of replies, got ${describeValue(answer)}`,
	);
};

//#endregion

//#region Options

/** The default {@link TestDoubleOptions.maxRequestBodyBytes}: 16 MiB. */
export const DEFAULT_MAX_REQUEST_BODY_BYTES = 16 * 1024 * 1024;

/** What both test doubles accept besides their answer. */
export interface TestDoubleOptions {
	/**
	 * The largest request body read, in bytes: a positive integer, or
	 * `Infinity`. A larger one is a mistake in the test (a defect from
	 * `mockHttpClient`, a 413 from the loopback server). Defaults to 16 MiB.
	 */
	readonly maxRequestBodyBytes?: number | undefined;
}

/** The checked options. */
export interface CheckedOptions {
	readonly maxRequestBodyBytes: number;
}

/**
 * Checks a test double's options.
 *
 * @throws A `TypeError` for anything but an options object with known
 *   fields, and a `RangeError` for an invalid `maxRequestBodyBytes`.
 */
export const readTestDoubleOptions = (owner: string, options: unknown): CheckedOptions => {
	if (options === undefined) return { maxRequestBodyBytes: DEFAULT_MAX_REQUEST_BODY_BYTES };
	const field = readPolicyOptions(owner, options, ["maxRequestBodyBytes"]);
	const max = field("maxRequestBodyBytes");
	if (max === undefined) return { maxRequestBodyBytes: DEFAULT_MAX_REQUEST_BODY_BYTES };
	if (
		typeof max !== "number" ||
		!(max === Number.POSITIVE_INFINITY || (Number.isInteger(max) && max > 0))
	) {
		throw new RangeError(
			`${owner}: invalid option "maxRequestBodyBytes": expected a positive integer or Infinity, got ${describeValue(max)}`,
		);
	}
	return { maxRequestBodyBytes: max };
};

//#endregion

//#region Counting

/** How many requests a test double is answering, and the most at once. */
export interface InFlight {
	current: number;
	peak: number;
}

/** Counts one request in, returning what counts it out (once, however often it runs). */
export const enter = (counter: InFlight): (() => void) => {
	counter.current += 1;
	counter.peak = Math.max(counter.peak, counter.current);
	let left = false;
	return () => {
		if (left) return;
		left = true;
		counter.current -= 1;
	};
};

//#endregion
