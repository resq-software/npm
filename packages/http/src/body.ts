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
 * @fileoverview Reads a response body once, counting bytes as they arrive, so a
 * body can be bounded without first buffering all of it. Over its limit, the
 * reader stops and either fails (a `2xx` body) or keeps what it read (an error
 * body); either way the rest of the body is cancelled, which releases the
 * connection.
 *
 * This is the package's only body reader. Effect's own readers (`text`, `json`,
 * `arrayBuffer`) buffer the whole body, and cannot be mixed with `stream`. A
 * body handed out as a stream ({@link boundedStream}) is counted the same way,
 * chunk by chunk as the consumer pulls it.
 *
 * @module @resq-systems/http/body
 */

import { Cause, Effect, Option, Pull, Result, type Scope, Stream } from "effect";
import { Headers as HttpHeaders, HttpClientError, type HttpClientResponse } from "effect/http";
import type { FetcherErrorSizeSource } from "./errors.js";
import { releaseBody } from "./redirect.js";

//#region Types

/** How much of a body to read, and what to do past that. */
export interface BodyLimit {
	/** Most bytes to read. `Infinity` reads the whole body. */
	readonly maxBytes: number;
	/**
	 * - `fail`: stop and fail with {@link BodyTooLarge}. A `Content-Length` above
	 *   the limit fails before a byte is read.
	 * - `truncate`: stop and keep the first `maxBytes` bytes.
	 */
	readonly overflow: "fail" | "truncate";
	/**
	 * Whether the bytes must be a buffer of their own. A body read in one chunk is
	 * otherwise that chunk, which the stream may share (a teed body's branches
	 * get the same chunks) or view inside a larger buffer (a Node `Buffer` from
	 * its pool, whose `slice()` is itself a view).
	 */
	readonly owned?: boolean;
}

/** A body that went over a `fail` limit. */
export class BodyTooLarge {
	readonly _tag = "BodyTooLarge";

	/**
	 * @param limit - The limit it went over.
	 * @param received - The declared length, or the bytes read when reading stopped.
	 * @param source - Whether `received` is the declared length or a count.
	 */
	constructor(
		readonly limit: number,
		readonly received: number,
		readonly source: FetcherErrorSizeSource,
	) {}
}

/** A body read within its limit. */
export interface BodyRead {
	/** The whole body, or its first `maxBytes` bytes when truncated. */
	readonly bytes: Uint8Array;
	/** Whether the body went on past the bytes kept (`truncate` only). */
	readonly truncated: boolean;
}

//#endregion

//#region Helpers

/**
 * A response that carries no body whatever its headers say (RFC 9110 §6.4.1,
 * §9.3.2, §15.4.5): a `HEAD` response, a `204`, `205` or `304`. A `304`'s
 * `Content-Length` describes the representation it stands for, not a body.
 */
const carriesNoBody = (response: HttpClientResponse.HttpClientResponse): boolean =>
	response.request.method === "HEAD" ||
	response.status === 204 ||
	response.status === 205 ||
	response.status === 304;

const DIGITS = /^[0-9]+$/;

/**
 * The body length the server declared, when it counts the bytes the reader will
 * see: absent for a response that carries no body, for a compressed body (the
 * header counts encoded bytes, while the HttpClient hands out decoded ones), and
 * for a value that is not one plain number.
 */
const declaredLength = (response: HttpClientResponse.HttpClientResponse): number | undefined => {
	if (carriesNoBody(response)) return undefined;
	const encoding = Option.getOrElse(HttpHeaders.get(response.headers, "content-encoding"), () => "")
		.trim()
		.toLowerCase();
	if (encoding !== "" && encoding !== "identity") return undefined;
	const declared = Option.getOrUndefined(HttpHeaders.get(response.headers, "content-length"));
	if (declared === undefined) return undefined;
	const digits = declared.trim();
	if (!DIGITS.test(digits)) return undefined;
	const length = Number(digits);
	return Number.isSafeInteger(length) ? length : undefined;
};

/** Effect's body stream fails this way when the response has no body at all. */
const isEmptyBody = (error: HttpClientError.HttpClientError): boolean =>
	error.reason._tag === "EmptyBodyError";

/** The error Effect's own readers report for a body that cannot be read. */
const unreadable = (
	response: HttpClientResponse.HttpClientResponse,
	cause: unknown,
): HttpClientError.HttpClientError =>
	new HttpClientError.HttpClientError({
		reason: new HttpClientError.DecodeError({ request: response.request, response, cause }),
	});

const concat = (chunks: ReadonlyArray<Uint8Array>, length: number, owned: boolean): Uint8Array => {
	const [only] = chunks;
	if (chunks.length === 1 && only !== undefined) return owned ? new Uint8Array(only) : only;
	const bytes = new Uint8Array(length);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return bytes;
};

//#endregion

//#region Public API

/**
 * Reads `response`'s body once, within `limit`.
 *
 * - A response with no body (a `HEAD` response, `204`, `205`, or one whose
 *   stream is absent) reads as empty.
 * - A body that cannot be read, including one a middleware already locked or
 *   consumed, fails with the HttpClient's decode error.
 * - Bytes are counted as the HttpClient hands them out, so a compressed body is
 *   counted after decompression. Reading stops at the chunk that crosses the
 *   limit: at most one chunk past it is ever held.
 * - Stopping early cancels the rest of the body, which releases the connection.
 *   So does a `fail` limit that a `Content-Length` already exceeds.
 *
 * @returns The bytes kept, or fails with {@link BodyTooLarge} (under `fail`) or
 *   the HttpClient's error when the body cannot be read.
 */
export const readBody = (
	response: HttpClientResponse.HttpClientResponse,
	limit: BodyLimit,
): Effect.Effect<BodyRead, HttpClientError.HttpClientError | BodyTooLarge> =>
	Effect.suspend(() => {
		if (limit.overflow === "fail") {
			const declared = declaredLength(response);
			if (declared !== undefined && declared > limit.maxBytes) {
				return Effect.andThen(
					releaseBody(response),
					Effect.fail(new BodyTooLarge(limit.maxBytes, declared, "content-length")),
				);
			}
		}
		const chunks: Uint8Array[] = [];
		let kept = 0;
		let received = 0;
		let over = false;
		return response.stream.pipe(
			Stream.runForEachWhile((chunk: Uint8Array) =>
				Effect.sync(() => {
					received += chunk.byteLength;
					const room = limit.maxBytes - kept;
					if (chunk.byteLength <= room) {
						chunks.push(chunk);
						kept += chunk.byteLength;
						return true;
					}
					over = true;
					if (limit.overflow === "truncate" && room > 0) {
						// A copy, so the rest of the chunk is not kept alive with it.
						chunks.push(chunk.slice(0, room));
						kept += room;
					}
					return false;
				}),
			),
			Effect.catch((error: HttpClientError.HttpClientError) =>
				isEmptyBody(error) ? Effect.void : Effect.fail(error),
			),
			// The stream dies, rather than fails, when the body is already locked or
			// used (taking its reader throws), or when cancelling the rest after an
			// early stop fails. A read that stopped on purpose keeps its outcome; any
			// other death is a body that could not be read.
			Effect.catchDefect((defect) =>
				over ? Effect.void : Effect.fail(unreadable(response, defect)),
			),
			Effect.flatMap(() =>
				over && limit.overflow === "fail"
					? Effect.fail(new BodyTooLarge(limit.maxBytes, received, "stream"))
					: Effect.succeed({
							bytes: concat(chunks, kept, limit.owned === true),
							truncated: over,
						}),
			),
		);
	});

/**
 * A body read in two steps by {@link readBodySplit}.
 *
 * @internal
 */
export interface SplitRead {
	/**
	 * The start of the body, exactly as {@link readBody} with `overflow:
	 * "truncate"` reads it within the first step's limit (what a status failure
	 * keeps), or `undefined` when the body could not be read.
	 */
	readonly prefix: BodyRead | undefined;
	/**
	 * The whole body, the start included, as a `fail` read within `maxBytes`:
	 * a `Content-Length` above it, or a body that turns out longer, fails as
	 * {@link BodyTooLarge}. A body whose start could not be read fails with what
	 * failed it. Read it at most once; the bytes are a fresh copy.
	 */
	readonly rest: (
		maxBytes: number,
	) => Effect.Effect<Uint8Array, HttpClientError.HttpClientError | BodyTooLarge>;
}

/**
 * Reads `response`'s body in two steps, for a status an endpoint declared: its
 * start first, within `prefixBytes`, which is all a response that turns out to
 * be retried, or to fail, ever has read; then, only when the response is the
 * call's result, the rest of it ({@link SplitRead.rest}). The first step pulls
 * on while the body still fits, as `readBody` does, so it knows whether the
 * body went on past the limit; a chunk that crossed it is kept for the second.
 *
 * The body is pulled within the caller's scope, which releases it when it
 * closes, read to the end or not.
 *
 * @internal
 */
export const readBodySplit = (
	response: HttpClientResponse.HttpClientResponse,
	prefixBytes: number,
): Effect.Effect<SplitRead, never, Scope.Scope> =>
	Effect.gen(function* () {
		const pull = yield* Stream.toPull(response.stream);
		// Every byte read so far, in order.
		const chunks: Uint8Array[] = [];
		let received = 0;
		let ended = false;
		// What failed the body, once something did: the second step fails with it.
		let failed: HttpClientError.HttpClientError | undefined;
		// Pulls once, keeping what arrived. An empty body Effect reports as an
		// error ends the body, as `readBody` treats it; a defect is unreadable.
		const pullOnce: Effect.Effect<void, HttpClientError.HttpClientError> = pull.pipe(
			Effect.map((arrived) => {
				for (const chunk of arrived) {
					chunks.push(chunk);
					received += chunk.byteLength;
				}
			}),
			Pull.catchDone(() =>
				Effect.sync(() => {
					ended = true;
				}),
			),
			Effect.catch((error: HttpClientError.HttpClientError) =>
				isEmptyBody(error)
					? Effect.sync(() => {
							ended = true;
						})
					: Effect.fail(error),
			),
			Effect.catchDefect((defect) => Effect.fail(unreadable(response, defect))),
			Effect.tapError((error) =>
				Effect.sync(() => {
					failed = error;
				}),
			),
		);
		// Pulls while the body has not ended and still fits within `limit`.
		const pullWithin = (limit: number): Effect.Effect<void, HttpClientError.HttpClientError> =>
			Effect.whileLoop({
				while: () => !ended && received <= limit,
				body: () => pullOnce,
				step: () => undefined,
			});
		// A copy of the first `limit` bytes read (all of them when fewer arrived).
		const firstBytes = (limit: number): Uint8Array => {
			const length = Math.min(received, limit);
			const bytes = new Uint8Array(length);
			let offset = 0;
			for (const chunk of chunks) {
				if (offset >= length) break;
				const part =
					chunk.byteLength <= length - offset ? chunk : chunk.subarray(0, length - offset);
				bytes.set(part, offset);
				offset += part.byteLength;
			}
			return bytes;
		};

		const started = yield* Effect.exit(pullWithin(prefixBytes));
		const prefix: BodyRead | undefined =
			started._tag === "Failure"
				? undefined
				: { bytes: firstBytes(prefixBytes), truncated: received > prefixBytes };

		let restRead = false;
		const rest = (
			maxBytes: number,
		): Effect.Effect<Uint8Array, HttpClientError.HttpClientError | BodyTooLarge> =>
			Effect.suspend(() => {
				if (failed !== undefined) return Effect.fail(failed);
				if (restRead) return Effect.die(new Error("readBodySplit: the rest was read already"));
				restRead = true;
				const declared = declaredLength(response);
				if (declared !== undefined && declared > maxBytes) {
					return Effect.fail(new BodyTooLarge(maxBytes, declared, "content-length"));
				}
				return Effect.flatMap(pullWithin(maxBytes), () =>
					received > maxBytes
						? Effect.fail(new BodyTooLarge(maxBytes, received, "stream"))
						: Effect.succeed(firstBytes(received)),
				);
			});
		return { prefix, rest };
	});

/**
 * `response`'s body as a stream, bounded as a `fail` read by {@link readBody}
 * is: a `Content-Length` above `maxBytes` fails before a byte is read, and the
 * chunk that takes the count past it fails the stream instead of being handed
 * out. Bytes are counted as the HttpClient hands them out, after any
 * decompression.
 * - A response with no body at all streams nothing.
 * - A body that cannot be read, one a middleware already locked or consumed
 *   included, fails with the HttpClient's decode error, as does a body whose
 *   transport fails partway through.
 * - Chunks are handed on as the HttpClient hands them out, not copied.
 * - Nothing bounds the time between chunks.
 * Ending the stream early (a failure, or a consumer that stops pulling)
 * cancels the rest of the body when the stream's scope closes.
 * @param maxBytes - Most bytes to hand out. `Infinity` hands out the whole body.
 * @internal
 */
export const boundedStream = (
	response: HttpClientResponse.HttpClientResponse,
	maxBytes: number,
): Stream.Stream<Uint8Array, HttpClientError.HttpClientError | BodyTooLarge> =>
	Stream.suspend(() => {
		const declared = declaredLength(response);
		if (declared !== undefined && declared > maxBytes) {
			return Stream.fromEffect(
				Effect.andThen(
					releaseBody(response),
					Effect.fail(new BodyTooLarge(maxBytes, declared, "content-length")),
				),
			);
		}
		let received = 0;
		return response.stream.pipe(
			Stream.catch(
				(
					error: HttpClientError.HttpClientError,
				): Stream.Stream<never, HttpClientError.HttpClientError> =>
					isEmptyBody(error) ? Stream.empty : Stream.fail(error),
			),
			Stream.mapEffect((chunk: Uint8Array) => {
				received += chunk.byteLength;
				return received <= maxBytes
					? Effect.succeed(chunk)
					: Effect.fail(new BodyTooLarge(maxBytes, received, "stream"));
			}),
			// The stream dies, rather than fails, when the body is already locked or
			// used (taking its reader throws), or when cancelling the rest after the
			// limit fails. A typed failure (the limit, or a read that failed) is kept
			// over any such death; a death alone is a body that could not be read.
			// An interruption passes through.
			Stream.catchCause(
				(
					cause: Cause.Cause<HttpClientError.HttpClientError | BodyTooLarge>,
				): Stream.Stream<never, HttpClientError.HttpClientError | BodyTooLarge> => {
					const typed = Cause.findError(cause);
					if (Result.isSuccess(typed)) return Stream.fail(typed.success);
					const died = cause.reasons.find(Cause.isDieReason);
					return died === undefined
						? Stream.failCause(cause)
						: Stream.fail(unreadable(response, died.defect));
				},
			),
		);
	});

/**
 * The UTF-8 decoder `decodeText` falls back to. Shared: a call without
 * `{ stream: true }` keeps no state between calls, and nothing else uses it.
 */
const UTF8 = new TextDecoder();

const isSpace = (char: string | undefined): boolean => char === " " || char === "\t";

/** Where the parameter running through `from` ends: its `;`, or the end of `text`. */
const parameterEnd = (text: string, from: number): number => {
	const next = text.indexOf(";", from);
	return next === -1 ? text.length : next;
};

/**
 * A parameter value starting at `start`: a quoted string with its quoted-pair
 * escapes undone (an unterminated one read to the end, anything after its closing
 * quote ignored), or a token with its surrounding whitespace trimmed. `end` is
 * the parameter's `;`, or the end of `text`.
 */
const parameterValue = (
	text: string,
	start: number,
): { readonly value: string; readonly end: number } => {
	let index = start;
	while (isSpace(text[index])) index++;
	if (text[index] !== '"') {
		const end = parameterEnd(text, index);
		return { value: text.slice(index, end).trim(), end };
	}
	let value = "";
	index++;
	while (index < text.length && text[index] !== '"') {
		if (text[index] === "\\" && index + 1 < text.length) index++;
		value += text[index];
		index++;
	}
	return { value, end: parameterEnd(text, index) };
};

/**
 * The `charset` parameter of a `Content-Type`, read much as the WHATWG MIME type
 * parser reads parameters: split at `;` outside quoted strings, the name
 * compared ignoring case, a quoted value unescaped, and the first non-empty one
 * taken. It is more lenient about whitespace around a name and a value.
 * `undefined` when there is none.
 */
const charsetOf = (contentType: string | undefined): string | undefined => {
	if (contentType === undefined) return undefined;
	let index = contentType.indexOf(";");
	while (index !== -1 && index < contentType.length) {
		let nameEnd = index + 1;
		while (
			nameEnd < contentType.length &&
			contentType[nameEnd] !== "=" &&
			contentType[nameEnd] !== ";"
		) {
			nameEnd++;
		}
		if (contentType[nameEnd] !== "=") {
			index = nameEnd;
			continue;
		}
		const name = contentType
			.slice(index + 1, nameEnd)
			.trim()
			.toLowerCase();
		const { value, end } = parameterValue(contentType, nameEnd + 1);
		if (name === "charset" && value !== "") return value;
		index = end;
	}
	return undefined;
};

/**
 * A `2xx` body as text for `responseType: "text"`: decoded with the charset its
 * `Content-Type` names when `TextDecoder` knows the label, and as UTF-8
 * otherwise (an empty, unknown or `replacement` label included), a leading
 * byte-order mark dropped and malformed bytes replaced.
 */
export const decodeText = (bytes: Uint8Array, contentType: string | undefined): string => {
	const label = charsetOf(contentType);
	let decoder: TextDecoder | undefined;
	if (label !== undefined) {
		try {
			decoder = new TextDecoder(label);
		} catch {
			// Not a label TextDecoder knows: UTF-8, as for no label.
			decoder = undefined;
		}
	}
	return (decoder ?? UTF8).decode(bytes);
};

/**
 * A body as text, decoded as Effect's `text` decodes it: UTF-8, a leading
 * byte-order mark dropped, malformed bytes replaced. When the body was
 * truncated, a character the cut split is dropped rather than replaced.
 */
export const bodyText = (read: BodyRead): string =>
	new TextDecoder().decode(read.bytes, { stream: read.truncated });

//#endregion
