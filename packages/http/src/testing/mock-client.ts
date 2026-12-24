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
 * {@link mockHttpClient}: an in-process `HttpClient` that records each request
 * and answers it with a reply.
 *
 * Its responses come from Effect's own `HttpClientResponse.fromWeb`, so status,
 * headers, `url` and `toWeb` behave as a real fetch response's do, but their
 * body is read from memory through an Effect `Stream` rather than a web
 * `ReadableStream`. A web stream resumes from a promise, outside the fibers
 * `TestClock` waits for; an in-memory body keeps every step of a call, the
 * body read included, where `TestClock.adjust` can see it.
 *
 * @module @resq-systems/http/testing/mock-client
 */

import { Duration, Effect, Layer, Stream } from "effect";
import {
	type HttpBody,
	HttpClient,
	HttpClientError,
	type HttpClientRequest,
	HttpClientResponse,
} from "effect/http";
import {
	type InFlight,
	type MockAnswer,
	type RecordedRequest,
	type TestDoubleOptions,
	enter,
	readTestDoubleOptions,
	recordRequest,
	toAnswerer,
} from "./handler.js";
import { copyBytes, type MockBodyEnding, type MockReply, type MockResponse } from "./reply.js";

//#region Types

/** An in-process client and what it has seen; see {@link mockHttpClient}. */
export interface MockHttpClient {
	/** The client itself, for `HttpClient` code or `provideHttpClient`. */
	readonly client: HttpClient.HttpClient;
	/** The client as the `HttpClient` service: `Effect.provide(mock.layer)`. */
	readonly layer: Layer.Layer<HttpClient.HttpClient>;
	/** The requests received so far, in arrival order (a frozen copy). */
	readonly requests: ReadonlyArray<RecordedRequest>;
	/** How many requests are being answered now, their delay included. */
	readonly inFlight: number;
	/** The most requests answered at once since creation or `reset()`. */
	readonly peakInFlight: number;
	/**
	 * Forgets the requests received, starts the request index (and so a list of
	 * replies) over, and sets `peakInFlight` to the requests in flight now.
	 */
	reset(): void;
}

//#endregion

//#region Request bodies

/** What a request's body was read as. */
interface ReadBody {
	readonly bytes: Uint8Array | undefined;
	readonly formData: FormData | undefined;
}

const NO_BODY: ReadBody = { bytes: undefined, formData: undefined };
const ENCODER = new TextEncoder();
const OWNER = "mockHttpClient()";

const tooLarge = (max: number): Effect.Effect<never> =>
	Effect.die(new RangeError(`${OWNER}: the request body is over maxRequestBodyBytes (${max})`));

const capped = (bytes: Uint8Array, max: number): Effect.Effect<ReadBody> =>
	bytes.byteLength > max ? tooLarge(max) : Effect.succeed({ bytes, formData: undefined });

const concatBytes = (chunks: ReadonlyArray<Uint8Array>, total: number): Uint8Array => {
	const out = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		out.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return out;
};

/** A chunk of a web stream as bytes; anything else is a mistake in the test. */
const chunkBytes = (chunk: unknown): Uint8Array => {
	if (typeof chunk === "string") return ENCODER.encode(chunk);
	if (ArrayBuffer.isView(chunk)) {
		return new Uint8Array(
			chunk.buffer.slice(chunk.byteOffset, chunk.byteOffset + chunk.byteLength),
		);
	}
	throw new TypeError(`${OWNER}: a request body stream gave a chunk that is not bytes or text`);
};

/** A web stream's bytes, or `undefined` once it passes `max` (it is then cancelled). */
const readWebStream = async (
	stream: ReadableStream<unknown>,
	max: number,
): Promise<Uint8Array | undefined> => {
	const reader = stream.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) return concatBytes(chunks, total);
		const chunk = chunkBytes(value);
		total += chunk.byteLength;
		if (total > max) {
			await reader.cancel();
			return undefined;
		}
		chunks.push(chunk);
	}
};

/**
 * The bytes of a raw body, whatever it holds. A `Blob` or a web stream is read
 * through a promise; a value the mock cannot read is kept without bytes.
 */
const readRaw = (value: unknown, max: number): Effect.Effect<ReadBody> => {
	if (typeof value === "string") return capped(ENCODER.encode(value), max);
	if (value instanceof ArrayBuffer) return capped(new Uint8Array(value.slice(0)), max);
	if (ArrayBuffer.isView(value)) return capped(chunkBytes(value), max);
	if (value instanceof URLSearchParams) return capped(ENCODER.encode(value.toString()), max);
	if (typeof FormData === "function" && value instanceof FormData) {
		return Effect.succeed({ bytes: undefined, formData: value });
	}
	if (typeof Blob === "function" && value instanceof Blob) {
		return value.size > max
			? tooLarge(max)
			: Effect.flatMap(
					Effect.promise(() => value.arrayBuffer()),
					(buffer) => capped(new Uint8Array(buffer), max),
				);
	}
	if (typeof ReadableStream === "function" && value instanceof ReadableStream) {
		return Effect.flatMap(
			Effect.promise(() => readWebStream(value, max)),
			(read) => (read === undefined ? tooLarge(max) : capped(read, max)),
		);
	}
	return Effect.succeed(NO_BODY);
};

/** An Effect stream body's bytes; its own failure fails the request as an encode error. */
const collectStream = (
	request: HttpClientRequest.HttpClientRequest,
	stream: Stream.Stream<Uint8Array, unknown>,
	max: number,
): Effect.Effect<ReadBody, HttpClientError.HttpClientError> =>
	stream.pipe(
		Stream.runFold(
			(): { readonly chunks: Uint8Array[]; total: number } => ({ chunks: [], total: 0 }),
			(read, chunk) => {
				read.total += chunk.byteLength;
				if (read.total > max) {
					throw new RangeError(`${OWNER}: the request body is over maxRequestBodyBytes (${max})`);
				}
				read.chunks.push(copyBytes(chunk));
				return read;
			},
		),
		Effect.map(
			(read): ReadBody => ({ bytes: concatBytes(read.chunks, read.total), formData: undefined }),
		),
		Effect.mapError(
			(cause) =>
				new HttpClientError.HttpClientError({
					reason: new HttpClientError.EncodeError({
						request,
						cause,
						description: "The request body stream failed",
					}),
				}),
		),
	);

const readRequestBody = (
	request: HttpClientRequest.HttpClientRequest,
	max: number,
): Effect.Effect<ReadBody, HttpClientError.HttpClientError> => {
	const body: HttpBody.HttpBody = request.body;
	switch (body._tag) {
		case "Empty":
			return Effect.succeed(NO_BODY);
		case "Uint8Array":
			return capped(copyBytes(body.body), max);
		case "FormData":
			return Effect.succeed({ bytes: undefined, formData: body.formData });
		case "Raw":
			return readRaw(body.body, max);
		case "Stream":
			return collectStream(request, body.stream, max);
	}
};

//#endregion

//#region Responses

const transportError = (
	request: HttpClientRequest.HttpClientRequest,
	description: string,
): HttpClientError.HttpClientError =>
	new HttpClientError.HttpClientError({
		reason: new HttpClientError.TransportError({ request, description }),
	});

const resetError = (
	request: HttpClientRequest.HttpClientRequest,
	response: HttpClientResponse.HttpClientResponse,
): HttpClientError.HttpClientError =>
	new HttpClientError.HttpClientError({
		reason: new HttpClientError.DecodeError({
			request,
			response,
			description: "The mock connection was reset while the body was read",
		}),
	});

/**
 * The web body behind `toWeb` and `formData`, ending as the reply says: a
 * stream that never closes for `hang`, one that errors after the bytes for
 * `reset`.
 */
const webBody = (body: Uint8Array, ending: MockBodyEnding): BodyInit => {
	if (ending === "complete") return body as BodyInit;
	let sent = body.byteLength === 0;
	return new ReadableStream<Uint8Array>({
		pull: (controller) => {
			if (!sent) {
				sent = true;
				controller.enqueue(copyBytes(body));
				return;
			}
			if (ending === "reset") controller.error(new TypeError("The mock connection was reset"));
			// `hang`: never enqueue or close, so a read waits forever.
			return new Promise<void>(() => {});
		},
	});
};

/** The body as an Effect stream, read from memory. */
const bodyStream = (
	request: HttpClientRequest.HttpClientRequest,
	response: HttpClientResponse.HttpClientResponse,
	body: Uint8Array,
	ending: MockBodyEnding,
): Stream.Stream<Uint8Array, HttpClientError.HttpClientError> => {
	const bytes = Stream.suspend(() =>
		body.byteLength === 0 ? Stream.empty : Stream.make(copyBytes(body)),
	);
	switch (ending) {
		case "complete":
			return bytes;
		case "hang":
			return Stream.concat(bytes, Stream.never);
		case "reset":
			return Stream.concat(
				bytes,
				Stream.suspend(() => Stream.fail(resetError(request, response))),
			);
	}
};

/** The body as one buffer, read from memory. */
const bodyBuffer = (
	request: HttpClientRequest.HttpClientRequest,
	response: HttpClientResponse.HttpClientResponse,
	body: Uint8Array,
	ending: MockBodyEnding,
): Effect.Effect<ArrayBuffer, HttpClientError.HttpClientError> => {
	switch (ending) {
		case "complete":
			return Effect.sync(() => copyBytes(body).buffer);
		case "hang":
			return Effect.never;
		case "reset":
			return Effect.suspend(() => Effect.fail(resetError(request, response)));
	}
};

/**
 * `response` with its body served from memory. Only `stream` and
 * `arrayBuffer` are replaced: `text`, `json` and `urlParamsBody` read
 * `arrayBuffer` through the receiver, which is the proxy, so they follow.
 */
const withMemoryBody = (
	response: HttpClientResponse.HttpClientResponse,
	request: HttpClientRequest.HttpClientRequest,
	body: Uint8Array | undefined,
	ending: MockBodyEnding,
): HttpClientResponse.HttpClientResponse =>
	new Proxy(response, {
		get: (target, property, receiver: HttpClientResponse.HttpClientResponse) => {
			if (body === undefined) {
				// No body: `stream` already fails at once, as fetch's does; only the
				// buffer is replaced, as fetch reads an empty one through a promise.
				return property === "arrayBuffer"
					? Effect.sync(() => new ArrayBuffer(0))
					: Reflect.get(target, property, receiver);
			}
			if (property === "stream") return bodyStream(request, receiver, body, ending);
			if (property === "arrayBuffer") return bodyBuffer(request, receiver, body, ending);
			return Reflect.get(target, property, receiver);
		},
	});

const toClientResponse = (
	request: HttpClientRequest.HttpClientRequest,
	reply: MockResponse,
): HttpClientResponse.HttpClientResponse => {
	// A HEAD response has no body, whatever the reply holds, as fetch reports it.
	const body = request.method === "HEAD" ? undefined : reply.body;
	const web = new Response(body === undefined ? null : webBody(body, reply.ending), {
		status: reply.status,
		headers: reply.headers.map(([name, value]): [string, string] => [name, value]),
	});
	return withMemoryBody(HttpClientResponse.fromWeb(request, web), request, body, reply.ending);
};

const wait = (ms: number): Effect.Effect<void> =>
	ms === 0 ? Effect.void : Effect.sleep(Duration.millis(ms));

const respond = (
	request: HttpClientRequest.HttpClientRequest,
	reply: MockReply,
): Effect.Effect<HttpClientResponse.HttpClientResponse, HttpClientError.HttpClientError> => {
	switch (reply.kind) {
		case "hang":
			return Effect.never;
		case "network-error":
			return Effect.andThen(
				wait(reply.delayMs),
				Effect.suspend(() => Effect.fail(transportError(request, reply.message))),
			);
		case "response":
			return Effect.andThen(
				wait(reply.delayMs),
				Effect.sync(() => toClientResponse(request, reply)),
			);
	}
};

//#endregion

//#region The client

/**
 * An in-process `HttpClient` that answers each request with `answer`: a
 * handler, one reply for every request, or a list of replies in order.
 *
 * ```ts
 * const mock = mockHttpClient([text("busy", { status: 503 }), json({ id: 1 })]);
 * const user = await Effect.runPromise(get("https://api.test/users/1").pipe(Effect.provide(mock.layer)));
 * expect(mock.requests.map((request) => request.path)).toEqual(["/users/1", "/users/1"]);
 * ```
 *
 * Each request is recorded once its body is read (up to
 * `maxRequestBodyBytes`), before the handler runs. Delays use `Effect.sleep`
 * and bodies are read from memory, so the whole call runs under `TestClock`
 * unless the handler returns a promise or a web `Response`. A HEAD response
 * has no body, as fetch reports it. A handler that throws, rejects or returns
 * something other than a reply, and a request past the end of a list, end the
 * call with a defect naming the request: a mistake in the test, never a
 * response.
 *
 * @throws A `TypeError` or `RangeError` when `answer` or `options` is invalid.
 */
export const mockHttpClient = (answer: MockAnswer, options?: TestDoubleOptions): MockHttpClient => {
	const answerer = toAnswerer(OWNER, answer);
	const { maxRequestBodyBytes } = readTestDoubleOptions(OWNER, options);
	const requests: RecordedRequest[] = [];
	const counter: InFlight = { current: 0, peak: 0 };
	let next = 0;
	const client = HttpClient.make((request, url) =>
		Effect.flatMap(readRequestBody(request, maxRequestBodyBytes), (body) =>
			Effect.suspend(() => {
				const recorded = recordRequest({
					index: next,
					method: request.method,
					url,
					headers: request.headers,
					body: body.bytes,
					formData: body.formData,
				});
				next += 1;
				requests.push(recorded);
				return Effect.acquireUseRelease(
					Effect.sync(() => enter(counter)),
					() => Effect.flatMap(answerer(recorded), (reply) => respond(request, reply)),
					(leave) => Effect.sync(leave),
				);
			}),
		),
	);
	return Object.freeze({
		client,
		layer: Layer.succeed(HttpClient.HttpClient, client),
		get requests(): ReadonlyArray<RecordedRequest> {
			return Object.freeze([...requests]);
		},
		get inFlight(): number {
			return counter.current;
		},
		get peakInFlight(): number {
			return counter.peak;
		},
		reset: (): void => {
			requests.length = 0;
			next = 0;
			counter.peak = counter.current;
		},
	});
};

//#endregion
