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
 * {@link startLoopbackServer} and {@link loopbackServer}: a real HTTP server on
 * `127.0.0.1` that answers with the same replies as `mockHttpClient`, for tests
 * that need a real socket (a real transport, redirects over the wire, a body
 * cut off mid-read).
 *
 * `node:http` is imported when a server starts, not when this module loads,
 * so the rest of `@resq-systems/http/testing` works where it does not exist.
 * Everything here runs in real time: delays are real timers, so `TestClock`
 * does not apply.
 *
 * @module @resq-systems/http/testing/loopback
 */

import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { Cause, Effect, Exit, Fiber, type Scope } from "effect";
import {
	type Answerer,
	type CheckedOptions,
	type InFlight,
	type MockAnswer,
	type RecordedRequest,
	type TestDoubleOptions,
	enter,
	readTestDoubleOptions,
	recordRequest,
	toAnswerer,
} from "./handler.js";
import type { MockReply, MockResponse } from "./reply.js";

//#region Types

/** A running loopback server and what it has seen; see {@link startLoopbackServer}. */
export interface LoopbackServer {
	/** Its origin, `http://127.0.0.1:<port>`, with no trailing slash. */
	readonly url: string;
	/** The port it listens on. */
	readonly port: number;
	/** The requests recorded so far, in the order their bodies finished (a frozen copy). */
	readonly requests: ReadonlyArray<RecordedRequest>;
	/**
	 * What the handler threw, rejected with or returned instead of a reply, in
	 * order (a frozen copy). Each such request was answered with a 500.
	 */
	readonly errors: ReadonlyArray<unknown>;
	/** How many requests are being answered now, until their response ends. */
	readonly inFlight: number;
	/** The most requests answered at once since start or `reset()`. */
	readonly peakInFlight: number;
	/**
	 * Forgets the requests and errors, starts the request index (and so a list
	 * of replies) over, and sets `peakInFlight` to the requests in flight now.
	 * A request recorded before it still gets its answer, but an error its
	 * handler ends with afterwards is not kept: its request is no longer there.
	 */
	reset(): void;
	/**
	 * Interrupts the handlers still running, cancels reply delays, drops every
	 * open connection (`hang` replies included) and stops listening, so no timer
	 * or handler outlives it. Calling it again returns the same promise.
	 */
	close(): Promise<void>;
}

//#endregion

//#region Requests

const OWNER = "startLoopbackServer()";
/** Marks a request body over `maxRequestBodyBytes`. */
const TOO_LARGE = Symbol("too large");

/**
 * The headers as one string per lower-case name, repeated names joined with
 * `", "` as `fetch`'s `Headers` joins them. Read from `rawHeaders`, which keeps
 * every header as sent: Node's `headers` record drops a `__proto__` header and
 * keeps only the first of some repeated names.
 */
const flatHeaders = (raw: ReadonlyArray<string>): Record<string, string> => {
	// No prototype, so a header named `__proto__` or `constructor` is kept as sent.
	const flat: Record<string, string> = Object.create(null);
	for (let index = 0; index + 1 < raw.length; index += 2) {
		const name = (raw[index] ?? "").toLowerCase();
		const value = raw[index + 1] ?? "";
		const existing = flat[name];
		flat[name] = existing === undefined ? value : `${existing}, ${value}`;
	}
	return flat;
};

/**
 * The request's body: its bytes, `undefined` when it declared none (no
 * `content-length` or `transfer-encoding` and nothing sent), or
 * {@link TOO_LARGE} once it passes `max`.
 */
const readBody = (
	request: IncomingMessage,
	max: number,
): Promise<Uint8Array | undefined | typeof TOO_LARGE> =>
	new Promise((resolve, reject) => {
		const chunks: Uint8Array[] = [];
		let total = 0;
		let over = false;
		request.on("data", (chunk: Uint8Array) => {
			if (over) return;
			total += chunk.byteLength;
			if (total > max) {
				over = true;
				resolve(TOO_LARGE);
				return;
			}
			chunks.push(chunk);
		});
		request.on("end", () => {
			if (over) return;
			const declared =
				request.headers["content-length"] !== undefined ||
				request.headers["transfer-encoding"] !== undefined;
			if (total === 0 && !declared) {
				resolve(undefined);
				return;
			}
			const body = new Uint8Array(total);
			let offset = 0;
			for (const chunk of chunks) {
				body.set(chunk, offset);
				offset += chunk.byteLength;
			}
			resolve(body);
		});
		request.on("error", reject);
	});

//#endregion

//#region Replies

/**
 * Waits `ms` before a reply, ending early when the response closes (the client
 * went away) or the server does, so no timer outlives either.
 */
const sleep = (state: ServerState, response: ServerResponse, ms: number): Promise<void> =>
	ms === 0
		? Promise.resolve()
		: new Promise((resolve) => {
				const done = (): void => {
					clearTimeout(timer);
					state.waits.delete(done);
					response.off("close", done);
					resolve();
				};
				const timer = setTimeout(done, ms);
				state.waits.add(done);
				response.once("close", done);
			});

/**
 * The reply's headers for `writeHead`, with a `content-length` for a body
 * that completes unless the reply sets its own (which is sent as given, so a
 * test can declare a length the body does not have).
 */
const nodeHeaders = (
	reply: MockResponse,
	body: Uint8Array | undefined,
): Record<string, string | string[]> => {
	// No prototype, so a header named `__proto__` or `constructor` is sent as given.
	const headers: Record<string, string | string[]> = Object.create(null);
	for (const [name, value] of reply.headers) {
		const existing = headers[name];
		headers[name] =
			existing === undefined
				? value
				: [...(Array.isArray(existing) ? existing : [existing]), value];
	}
	if (
		body !== undefined &&
		reply.ending === "complete" &&
		headers["content-length"] === undefined
	) {
		headers["content-length"] = String(body.byteLength);
	}
	return headers;
};

/** Sends `body` and then drops the connection, once what was written has left. */
const writeThenReset = (response: ServerResponse, body: Uint8Array): void => {
	const drop = () => response.socket?.destroy();
	response.flushHeaders();
	if (body.byteLength === 0) {
		setImmediate(drop);
		return;
	}
	response.write(body, () => setImmediate(drop));
};

const writeResponse = async (
	state: ServerState,
	request: IncomingMessage,
	response: ServerResponse,
	reply: MockResponse,
): Promise<void> => {
	await sleep(state, response, reply.delayMs);
	if (state.closing || response.destroyed) return;
	// A HEAD response carries no body, whatever the reply holds.
	const body = request.method === "HEAD" ? undefined : reply.body;
	response.writeHead(reply.status, nodeHeaders(reply, body));
	if (body === undefined) {
		response.end();
		return;
	}
	switch (reply.ending) {
		case "complete":
			response.end(body);
			return;
		case "hang":
			// Headers and bytes now; the body never ends until the server closes.
			response.flushHeaders();
			if (body.byteLength > 0) response.write(body);
			return;
		case "reset":
			writeThenReset(response, body);
			return;
	}
};

const writeReply = async (
	state: ServerState,
	request: IncomingMessage,
	response: ServerResponse,
	reply: MockReply,
): Promise<void> => {
	switch (reply.kind) {
		case "hang":
			return;
		case "network-error":
			await sleep(state, response, reply.delayMs);
			request.socket.destroy();
			return;
		case "response":
			await writeResponse(state, request, response, reply);
			return;
	}
};

const failWith = (response: ServerResponse, status: number, message: string): void => {
	if (response.headersSent || response.destroyed) {
		response.destroy();
		return;
	}
	response
		.writeHead(status, { "content-type": "text/plain; charset=utf-8", connection: "close" })
		.end(message);
};

//#endregion

//#region The server

/** What one server keeps between requests. */
interface ServerState {
	readonly answerer: Answerer;
	readonly options: CheckedOptions;
	readonly origin: () => string;
	readonly requests: RecordedRequest[];
	readonly errors: unknown[];
	readonly counter: InFlight;
	/** Reply delays waiting now; each ends its wait when called. */
	readonly waits: Set<() => void>;
	/** Handlers running now. */
	readonly handlers: Set<Fiber.Fiber<MockReply>>;
	next: number;
	/** Bumped by `reset()`, so a handler's late error is kept only by its own generation. */
	generation: number;
	closing: boolean;
}

/**
 * The URL a request target names. An origin-form target (`/path`, even
 * `//host/path`) is a path on this server; only an absolute-form target
 * (`http://host/path`) names its own origin.
 */
const targetUrl = (target: string, origin: string): URL =>
	target.startsWith("/") ? new URL(origin + target) : new URL(target, origin);

/** Answers one request; never rejects, so the server never sees an unhandled error. */
const handle = async (
	state: ServerState,
	request: IncomingMessage,
	response: ServerResponse,
): Promise<void> => {
	const leave = enter(state.counter);
	response.once("close", leave);
	try {
		const body = await readBody(request, state.options.maxRequestBodyBytes);
		if (state.closing) {
			// close() has begun: a handler forked now would outlive it.
			response.destroy();
			return;
		}
		if (body === TOO_LARGE) {
			failWith(response, 413, "The request body is over maxRequestBodyBytes");
			return;
		}
		const recorded = recordRequest({
			index: state.next,
			method: request.method ?? "GET",
			url: targetUrl(request.url ?? "/", state.origin()),
			headers: flatHeaders(request.rawHeaders),
			body,
			formData: undefined,
		});
		state.next += 1;
		state.requests.push(recorded);
		const generation = state.generation;
		const handler = Effect.runFork(state.answerer(recorded));
		state.handlers.add(handler);
		const exit = await Effect.runPromise(Fiber.await(handler));
		state.handlers.delete(handler);
		if (Exit.isFailure(exit)) {
			if (state.closing) {
				// close() interrupted it: there is no one left to answer.
				response.destroy();
				return;
			}
			if (generation === state.generation) state.errors.push(Cause.squash(exit.cause));
			failWith(response, 500, "The loopback handler failed");
			return;
		}
		await writeReply(state, request, response, exit.value);
	} catch {
		// The client went away mid-request; there is no one left to answer.
		response.destroy();
	}
};

const listen = (server: Server): Promise<number> =>
	new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			server.off("error", reject);
			const address = server.address();
			if (address === null || typeof address === "string") {
				reject(new Error(`${OWNER}: the server has no port`));
				return;
			}
			resolve(address.port);
		});
	});

const start = async (answerer: Answerer, options: CheckedOptions): Promise<LoopbackServer> => {
	const { createServer } = await import("node:http");
	let port = 0;
	const state: ServerState = {
		answerer,
		options,
		origin: () => `http://127.0.0.1:${port}`,
		requests: [],
		errors: [],
		counter: { current: 0, peak: 0 },
		waits: new Set(),
		handlers: new Set(),
		next: 0,
		generation: 0,
		closing: false,
	};
	const sockets = new Set<Socket>();
	const server = createServer((request, response) => {
		void handle(state, request, response);
	});
	server.on("connection", (socket: Socket) => {
		sockets.add(socket);
		socket.once("close", () => sockets.delete(socket));
	});
	port = await listen(server);
	let closing: Promise<void> | undefined;
	return Object.freeze({
		url: state.origin(),
		port,
		get requests(): ReadonlyArray<RecordedRequest> {
			return Object.freeze([...state.requests]);
		},
		get errors(): ReadonlyArray<unknown> {
			return Object.freeze([...state.errors]);
		},
		get inFlight(): number {
			return state.counter.current;
		},
		get peakInFlight(): number {
			return state.counter.peak;
		},
		reset: (): void => {
			state.requests.length = 0;
			state.errors.length = 0;
			state.next = 0;
			state.generation += 1;
			state.counter.peak = state.counter.current;
		},
		close: (): Promise<void> => {
			closing ??= (async () => {
				state.closing = true;
				for (const socket of sockets) socket.destroy();
				for (const done of [...state.waits]) done();
				await Effect.runPromise(Fiber.interruptAll([...state.handlers]));
				await new Promise<void>((resolve) => server.close(() => resolve()));
			})();
			return closing;
		},
	});
};

/**
 * Starts an HTTP server on `127.0.0.1`, on a free port, that answers each
 * request with `answer`: a handler, one reply for every request, or a list of
 * replies in order.
 *
 * ```ts
 * const server = await startLoopbackServer(json({ ok: true }));
 * try {
 *   await Effect.runPromise(get(`${server.url}/health`).pipe(Effect.provide(FetchHttpClient.layer)));
 * } finally {
 *   await server.close();
 * }
 * ```
 *
 * Each request is recorded once its body is read, before the handler runs. A
 * body over `maxRequestBodyBytes` gets a 413 and is neither recorded nor
 * handled. A handler that throws, rejects or returns something other than a
 * reply, and a request past the end of a list, get a 500, and the error is
 * kept in `errors`. A request is recorded once its body has arrived, so the
 * request index follows the order bodies finish. `networkError()` drops the
 * connection before answering; an `ending` of `reset` drops it after the
 * body's bytes.
 *
 * @throws A `TypeError` or `RangeError`, before any server starts, when
 *   `answer` or `options` is invalid.
 */
export const startLoopbackServer = (
	answer: MockAnswer,
	options?: TestDoubleOptions,
): Promise<LoopbackServer> =>
	start(toAnswerer(OWNER, answer), readTestDoubleOptions(OWNER, options));

/**
 * {@link startLoopbackServer} as a scoped Effect: the server closes when the
 * scope does.
 *
 * @throws A `TypeError` or `RangeError` when `answer` or `options` is invalid,
 *   when it is called rather than when the Effect runs.
 */
export const loopbackServer = (
	answer: MockAnswer,
	options?: TestDoubleOptions,
): Effect.Effect<LoopbackServer, never, Scope.Scope> => {
	const answerer = toAnswerer("loopbackServer()", answer);
	const checked = readTestDoubleOptions("loopbackServer()", options);
	return Effect.acquireRelease(
		Effect.promise(() => start(answerer, checked)),
		(server) => Effect.promise(() => server.close()),
	);
};

//#endregion
