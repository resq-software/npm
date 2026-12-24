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

// Cancellation through `options.signal`: an aborted signal ends the call
// wherever it is (before the send, with the headers pending, while the body
// stalls, during a retry wait), cancels the transport request, fails with a
// final `aborted` error carrying the signal's reason, and leaves no listener
// behind.

import { Cause, Effect, Exit, Fiber, Layer, Tracer } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { describe, expect, it, vi } from "vitest";
import {
	FetcherError,
	type FetcherOptions,
	type FetcherValidationError,
	fetcher,
} from "../src/index.js";

//#region Helpers

const TARGET = "https://api.test/resource";

interface Transport {
	/** Requests the client received. */
	requests: number;
	/**
	 * Transport signals Effect handed the client, one per request. Effect aborts
	 * one when its attempt ends, which is how `fetch` lets go of the request and
	 * of a body still arriving.
	 */
	readonly signals: AbortSignal[];
}

type Reply = (
	req: Parameters<Parameters<typeof HttpClient.make>[0]>[0],
	transport: Transport,
) => Effect.Effect<HttpClientResponse.HttpClientResponse>;

const makeTransport = (reply: Reply) => {
	const transport: Transport = { requests: 0, signals: [] };
	const client = HttpClient.make((req, _url, signal) => {
		transport.requests++;
		transport.signals.push(signal);
		return reply(req, transport);
	});
	return { transport, layer: Layer.succeed(HttpClient.HttpClient, client) };
};

const ok: Reply = (req) =>
	Effect.succeed(
		HttpClientResponse.fromWeb(
			req,
			new Response('{"ok":true}', { headers: { "content-type": "application/json" } }),
		),
	);

const statusReply =
	(status: number): Reply =>
	(req) =>
		Effect.succeed(HttpClientResponse.fromWeb(req, new Response(`upstream ${status}`, { status })));

/** A `503` asking for a retry after `seconds`. */
const retryAfter503 =
	(seconds: number): Reply =>
	(req) =>
		Effect.succeed(
			HttpClientResponse.fromWeb(
				req,
				new Response("upstream 503", { status: 503, headers: { "retry-after": String(seconds) } }),
			),
		);

const headersNeverArrive: Reply = () => Effect.never;

/** Headers arrive with `status`, then the body never ends. */
const stalledBodyWith =
	(status: number): Reply =>
	(req) =>
		Effect.succeed(
			HttpClientResponse.fromWeb(
				req,
				new Response(new ReadableStream<Uint8Array>({ start: () => undefined }), { status }),
			),
		);

/** Answers request `n` with `replies[n - 1]`, and any later request with the last reply. */
const inTurn =
	(...replies: ReadonlyArray<Reply>): Reply =>
	(req, transport) => {
		const reply = replies[Math.min(transport.requests, replies.length) - 1];
		if (reply === undefined) throw new Error("no reply");
		return reply(req, transport);
	};

/** Aborts `controller` shortly after the reply is chosen, then never answers. */
const abortingHang =
	(controller: AbortController, reason: unknown): Reply =>
	(req, transport) => {
		abortAfter(controller, 10, reason);
		return headersNeverArrive(req, transport);
	};

const failure = (
	options: FetcherOptions<unknown>,
	layer: Layer.Layer<HttpClient.HttpClient>,
): Promise<FetcherError | FetcherValidationError> =>
	Effect.runPromise(Effect.flip(Effect.provide(fetcher(TARGET, "GET", options), layer)));

const abortAfter = (controller: AbortController, ms: number, reason?: unknown): void => {
	setTimeout(() => controller.abort(reason), ms);
};

/** Counts the listeners added to and removed from `signal`. */
const watchListeners = (signal: AbortSignal) => {
	const added = vi.spyOn(signal, "addEventListener");
	const removed = vi.spyOn(signal, "removeEventListener");
	return {
		added: () => added.mock.calls.filter(([type]) => type === "abort").length,
		removed: () => removed.mock.calls.filter(([type]) => type === "abort").length,
	};
};

interface EndedSpan {
	readonly name: string;
	readonly attributes: ReadonlyMap<string, unknown>;
	readonly exit: Exit.Exit<unknown, unknown>;
}

/** A tracer that keeps every span's attributes and exit, as an exporter would receive them. */
const recordingTracer = () => {
	const ended: EndedSpan[] = [];
	const tracer = Tracer.make({
		span(options) {
			const attributes = new Map<string, unknown>();
			const span: Tracer.Span = {
				_tag: "Span",
				name: options.name,
				spanId: `span-${ended.length}`,
				traceId: "0af7651916cd43dd8448eb211c80319c",
				sampled: true,
				parent: options.parent,
				annotations: options.annotations,
				status: { _tag: "Started", startTime: options.startTime },
				attributes,
				links: [...options.links],
				kind: options.kind,
				end(_endTime, exit) {
					ended.push({ name: options.name, attributes, exit });
				},
				attribute(key, value) {
					attributes.set(key, value);
				},
				event() {},
				addLinks() {},
			};
			return span;
		},
	});
	return { ended, layer: Layer.succeed(Tracer.Tracer, tracer) };
};

const expectAborted = (error: FetcherError | FetcherValidationError, reason: unknown): void => {
	expect(error).toBeInstanceOf(FetcherError);
	expect(error.kind).toBe("aborted");
	expect(error.message).toBe("Request aborted");
	if (!(error instanceof FetcherError)) return;
	expect(error.abortReason).toBe(reason);
	expect(error.status).toBeUndefined();
	expect(error.reason).toBeUndefined();
};

//#endregion

describe("cancellation through signal", () => {
	describe("an aborted signal ends the call", () => {
		it("before anything is sent when it is already aborted", async () => {
			const { transport, layer } = makeTransport(ok);
			const controller = new AbortController();
			controller.abort("user left");
			const onError = vi.fn();

			const error = await failure({ signal: controller.signal, onError }, layer);

			expectAborted(error, "user left");
			expect(error.attempt).toBe(1);
			expect(transport.requests).toBe(0);
			expect(onError).toHaveBeenCalledTimes(1);
			expect(onError.mock.calls[0]?.[0]).toBe(error);
		});

		it("while the headers are pending, cancelling the transport request", async () => {
			const controller = new AbortController();
			const { transport, layer } = makeTransport(abortingHang(controller, "stop"));
			const onError = vi.fn();
			const startedAt = Date.now();

			const error = await failure({ signal: controller.signal, timeout: 10_000, onError }, layer);

			expectAborted(error, "stop");
			expect(error.attempt).toBe(1);
			expect(Date.now() - startedAt).toBeLessThan(2_000);
			expect(transport.requests).toBe(1);
			expect(transport.signals[0]?.aborted).toBe(true);
			expect(onError).toHaveBeenCalledTimes(1);
			expect(onError.mock.calls[0]?.[0]).toBe(error);
		});

		it.each([200, 503])(
			"while a %i body stalls, cancelling the request without another attempt",
			async (status) => {
				const { transport, layer } = makeTransport(stalledBodyWith(status));
				const controller = new AbortController();
				abortAfter(controller, 20, "stop");
				const onError = vi.fn();
				const startedAt = Date.now();

				const error = await failure(
					{ signal: controller.signal, timeout: 10_000, retries: 2, retryDelay: 0, onError },
					layer,
				);

				expectAborted(error, "stop");
				// Well inside `timeout`: the body read itself was cut short.
				expect(Date.now() - startedAt).toBeLessThan(2_000);
				expect(transport.requests).toBe(1);
				expect(transport.signals[0]?.aborted).toBe(true);
				expect(onError).toHaveBeenCalledTimes(1);
				expect(onError.mock.calls[0]?.[0]).toBe(error);
			},
		);

		it("during a retry wait, without another attempt", async () => {
			const { transport, layer } = makeTransport(statusReply(503));
			const controller = new AbortController();
			const onError = vi.fn();
			const startedAt = Date.now();

			const error = await failure(
				{
					signal: controller.signal,
					retries: 3,
					retryDelay: 10_000,
					retryJitter: "none",
					onError,
					// Decided before the wait starts, so the abort lands inside it.
					retryOn: (context) => {
						abortAfter(controller, 10, "stop");
						return context.retryableByDefault;
					},
				},
				layer,
			);

			expectAborted(error, "stop");
			// The attempt that had failed when the wait was cut short.
			expect(error.attempt).toBe(1);
			expect(transport.requests).toBe(1);
			expect(Date.now() - startedAt).toBeLessThan(2_000);
			expect(onError).toHaveBeenCalledTimes(1);
			expect(onError.mock.calls[0]?.[0]).toBe(error);
		});

		it("during a later attempt, reporting that attempt", async () => {
			const controller = new AbortController();
			const { transport, layer } = makeTransport(
				inTurn(statusReply(503), abortingHang(controller, "stop")),
			);

			const error = await failure(
				{ signal: controller.signal, retries: 3, retryDelay: 0, timeout: 10_000 },
				layer,
			);

			expectAborted(error, "stop");
			expect(error.attempt).toBe(2);
			expect(transport.requests).toBe(2);
			expect(transport.signals[1]?.aborted).toBe(true);
		});

		it("during the wait after a later attempt, reporting the attempt that failed", async () => {
			const { transport, layer } = makeTransport(inTurn(statusReply(503), retryAfter503(30)));
			const controller = new AbortController();
			const startedAt = Date.now();

			const error = await failure(
				{
					signal: controller.signal,
					retries: 3,
					retryDelay: 0,
					// The second wait honours `Retry-After: 30`; the abort lands inside it.
					retryOn: (context) => {
						if (context.attempt === 2) abortAfter(controller, 10, "stop");
						return context.retryableByDefault;
					},
				},
				layer,
			);

			expectAborted(error, "stop");
			expect(error.attempt).toBe(2);
			expect(transport.requests).toBe(2);
			expect(Date.now() - startedAt).toBeLessThan(2_000);
		});

		it("with no reason when reading the signal's reason throws", async () => {
			const controller = new AbortController();
			const hostile = new Proxy(controller.signal, {
				get(target, property) {
					if (property === "reason") throw new Error("hostile getter");
					const value: unknown = Reflect.get(target, property, target);
					return typeof value === "function" ? value.bind(target) : value;
				},
			});
			const { layer } = makeTransport(abortingHang(controller, "stop"));

			const error = await failure({ signal: hostile, timeout: 10_000 }, layer);

			expectAborted(error, undefined);
		});

		it("with the runtime's AbortError as the reason when none is given", async () => {
			const { layer } = makeTransport(ok);
			const controller = new AbortController();
			controller.abort();

			const error = await failure({ signal: controller.signal }, layer);

			expect(error.kind).toBe("aborted");
			expect(error instanceof FetcherError ? error.abortReason : undefined).toBe(
				controller.signal.reason,
			);
			expect(controller.signal.reason).toBeInstanceOf(Error);
			expect((controller.signal.reason as Error).name).toBe("AbortError");
		});
	});

	describe("an aborted call", () => {
		// Holds by construction: the abort ends the run from outside the retry loop,
		// so no retry decision is made at all. The built-in rule's own `aborted`
		// verdict (final) is pinned in retry-characterisation.test.ts.
		it("is final: nothing is sent again and retryOn is not asked", async () => {
			const controller = new AbortController();
			const { transport, layer } = makeTransport(abortingHang(controller, "stop"));
			const retryOn = vi.fn(() => true);

			const error = await failure(
				{ signal: controller.signal, retries: 3, retryDelay: 0, timeout: 10_000, retryOn },
				layer,
			);

			expect(error.kind).toBe("aborted");
			expect(retryOn).not.toHaveBeenCalled();
			expect(transport.requests).toBe(1);
		});

		it("comes after a pre-flight rejection, as fetch validates before it checks the signal", async () => {
			const { transport, layer } = makeTransport(ok);
			const controller = new AbortController();
			controller.abort("stop");

			const error = await failure({ signal: controller.signal, blockedHosts: ["api.test"] }, layer);

			expect(error.kind).toBe("rejected");
			expect(error instanceof FetcherError ? error.reason : undefined).toBe("host-blocked");
			expect(transport.requests).toBe(0);
		});

		it("marks the span as aborted, which never sees the reason", async () => {
			const { layer } = makeTransport(headersNeverArrive);
			const { ended, layer: tracer } = recordingTracer();
			const controller = new AbortController();
			abortAfter(controller, 20, { token: "SECRET-REASON" });

			const exit = await Effect.runPromiseExit(
				fetcher(TARGET, "GET", { signal: controller.signal, timeout: 10_000 }).pipe(
					Effect.provide(layer),
					Effect.provide(tracer),
				),
			);

			expect(Exit.isFailure(exit)).toBe(true);
			const span = ended[ended.length - 1];
			expect(span?.name).toBe("GET");
			expect(span?.attributes.get("resq.http.aborted")).toBe(true);
			expect(span?.attributes.get("error.type")).toBe("FetcherAbortedError");
			if (span === undefined || Exit.isSuccess(span.exit)) throw new Error("no failed span");
			expect(Cause.pretty(span.exit.cause)).toContain("request failed");
			expect(Cause.pretty(span.exit.cause)).not.toContain("SECRET-REASON");
		});

		it("is distinct from a timeout", async () => {
			const { layer } = makeTransport(headersNeverArrive);
			const controller = new AbortController();

			const error = await failure({ signal: controller.signal, timeout: 20 }, layer);

			expect(error.kind).toBe("timeout");
		});

		it("is distinct from the deadline, whose failure removes the listener", async () => {
			const { layer } = makeTransport(headersNeverArrive);
			const controller = new AbortController();
			const listeners = watchListeners(controller.signal);

			const error = await failure(
				{ signal: controller.signal, timeout: 10_000, deadline: 30 },
				layer,
			);

			expect(error.kind).toBe("deadline");
			expect(listeners.added()).toBe(1);
			expect(listeners.removed()).toBe(1);
		});

		it("wins over a deadline that has not passed yet", async () => {
			const controller = new AbortController();
			const { transport, layer } = makeTransport(abortingHang(controller, "stop"));

			const error = await failure(
				{ signal: controller.signal, timeout: 10_000, deadline: 10_000 },
				layer,
			);

			expectAborted(error, "stop");
			expect(transport.requests).toBe(1);
		});
	});

	describe("the listener", () => {
		it("is removed when the call succeeds", async () => {
			const { layer } = makeTransport(ok);
			const controller = new AbortController();
			const listeners = watchListeners(controller.signal);

			const value = await Effect.runPromise(
				Effect.provide(fetcher(TARGET, "GET", { signal: controller.signal }), layer),
			);

			expect(value).toEqual({ ok: true });
			expect(listeners.added()).toBe(1);
			expect(listeners.removed()).toBe(listeners.added());
			// Aborting afterwards affects nothing.
			controller.abort("late");
		});

		it("is removed when the call fails for another reason", async () => {
			const { layer } = makeTransport(statusReply(404));
			const controller = new AbortController();
			const listeners = watchListeners(controller.signal);

			const error = await failure({ signal: controller.signal }, layer);

			expect(error.kind).toBe("status");
			expect(listeners.added()).toBe(1);
			expect(listeners.removed()).toBe(1);
		});

		it("is removed when the fiber is interrupted, which stays an interruption", async () => {
			const { transport, layer } = makeTransport(headersNeverArrive);
			const controller = new AbortController();
			const listeners = watchListeners(controller.signal);

			const fiber = Effect.runFork(
				Effect.provide(
					fetcher(TARGET, "GET", { signal: controller.signal, timeout: 10_000 }),
					layer,
				),
			);
			await new Promise((resolve) => setTimeout(resolve, 20));
			const exit = await Effect.runPromise(
				Fiber.interrupt(fiber).pipe(Effect.andThen(Fiber.await(fiber))),
			);

			expect(Exit.hasInterrupts(exit)).toBe(true);
			expect(transport.signals[0]?.aborted).toBe(true);
			expect(listeners.removed()).toBe(listeners.added());
		});

		it("is not added for an already aborted signal", async () => {
			const { layer } = makeTransport(ok);
			const controller = new AbortController();
			controller.abort();
			const listeners = watchListeners(controller.signal);

			await failure({ signal: controller.signal }, layer);

			expect(listeners.added()).toBe(listeners.removed());
		});
	});

	describe("the same effect", () => {
		it("succeeds, then fails at once on a later run after its signal fired", async () => {
			const { transport, layer } = makeTransport(ok);
			const controller = new AbortController();
			const call = Effect.provide(fetcher(TARGET, "GET", { signal: controller.signal }), layer);

			await expect(Effect.runPromise(call)).resolves.toEqual({ ok: true });
			controller.abort("done");
			const error = await Effect.runPromise(Effect.flip(call));

			expectAborted(error, "done");
			expect(transport.requests).toBe(1);
		});
	});

	describe("an invalid signal", () => {
		it.each([
			["a plain object", {}],
			["null", null],
			["a string", "abort"],
		])("is rejected pre-flight when it is %s", async (_label, signal) => {
			const { transport, layer } = makeTransport(ok);

			const error = await failure({ signal: signal as unknown as AbortSignal }, layer);

			expect(error.kind).toBe("rejected");
			expect(error instanceof FetcherError ? error.reason : undefined).toBe("invalid-option");
			expect(error.message).toMatch(/^Invalid option "signal": expected an AbortSignal/);
			expect(transport.requests).toBe(0);
		});

		it("is rejected pre-flight when reading it throws, rather than dying", async () => {
			const { transport, layer } = makeTransport(ok);
			const hostile = {
				get aborted(): boolean {
					throw new Error("hostile getter");
				},
				addEventListener: () => undefined,
				removeEventListener: () => undefined,
			};
			const onError = vi.fn();

			const error = await failure({ signal: hostile as unknown as AbortSignal, onError }, layer);

			expect(error.kind).toBe("rejected");
			expect(error instanceof FetcherError ? error.reason : undefined).toBe("invalid-option");
			expect(error.message).toBe('Invalid option "signal": expected an AbortSignal, got object');
			expect(onError).toHaveBeenCalledTimes(1);
			expect(transport.requests).toBe(0);
		});
	});
});
