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
 * @fileoverview TelemetrySocket — a single-owner reconnecting WebSocket client.
 *
 * One socket is shared by many consumers: each `subscribe()`s for raw frames
 * and/or lifecycle events, and any consumer may `send()`. The socket owns the
 * connection, reconnects with exponential backoff after an unexpected close,
 * and replays `onOpen` to late subscribers so channel handshakes survive
 * reconnects. Generalises the ResQ fleet dashboard's shared `/fleet/ws` owner.
 *
 * @module @resq-systems/telemetry/socket
 */

import {
	type BackoffOptions,
	createBackoff,
	createReconnectTimer,
	type ReconnectTimer,
} from "./backoff.js";
import { createNotifier, type SubscriberErrorHandler } from "./notify.js";
import type {
	ConnectionState,
	TelemetrySubscription,
	WebSocketFactory,
	WebSocketLike,
} from "./types.js";

/** `WebSocket.OPEN` — the numeric readyState for an open connection. */
const WS_OPEN = 1;

export interface TelemetrySocketOptions {
	/** WebSocket URL to connect to (e.g. `wss://host/fleet/ws`). */
	url: string;
	/**
	 * WebSocket implementation factory. Defaults to the global `WebSocket`;
	 * inject one to run under Node (`ws`) or in tests.
	 */
	connect?: WebSocketFactory;
	/** Reconnect backoff tuning. */
	backoff?: BackoffOptions;
	/**
	 * Receives errors thrown by subscriber callbacks. A throwing subscriber is
	 * always isolated (every other subscriber still gets the event and the
	 * socket's own state is unaffected); this only decides where the error goes.
	 * Defaults to `console.error` (never rethrown, so one broken subscriber cannot
	 * crash the process); an `onError` that throws is reported there too.
	 */
	onError?: SubscriberErrorHandler;
}

/** Default factory: use the platform's global `WebSocket`. */
function defaultFactory(url: string): WebSocketLike {
	if (typeof WebSocket === "undefined") {
		throw new Error(
			"@resq-systems/telemetry: no global WebSocket available — pass options.connect with a WebSocket implementation.",
		);
	}
	return new WebSocket(url) as unknown as WebSocketLike;
}

/**
 * A reconnecting WebSocket shared by many consumers.
 *
 * @example
 * ```ts
 * const socket = new TelemetrySocket({ url: "wss://host/fleet/ws" });
 * const off = socket.subscribe({ onMessage: (raw) => handle(JSON.parse(raw)) });
 * socket.connect();
 * socket.send("subscribe:ops");
 * // later: off(); socket.close();
 * ```
 */
export class TelemetrySocket {
	readonly #url: string;
	readonly #factory: WebSocketFactory;
	readonly #subscribers = new Set<TelemetrySubscription>();
	/** Live `subscribe()` calls per subscription object (an object may be subscribed repeatedly). */
	readonly #registrations = new Map<TelemetrySubscription, number>();
	readonly #notify: <T>(subscriber: T, deliver: (subscriber: T) => void) => void;
	readonly #timer: ReconnectTimer;
	#ws: WebSocketLike | null = null;
	#state: ConnectionState = "idle";
	#closedByUser = false;

	constructor(options: Readonly<TelemetrySocketOptions>) {
		this.#url = options.url;
		this.#factory = options.connect ?? defaultFactory;
		this.#notify = createNotifier(options.onError);
		this.#timer = createReconnectTimer(() => this.#reconnect(), createBackoff(options.backoff));
	}

	/** Current connection state. */
	get state(): ConnectionState {
		return this.#state;
	}

	/** Whether the socket is currently open. */
	get connected(): boolean {
		return this.#state === "open";
	}

	/**
	 * Open the connection (idempotent while already connecting/open).
	 *
	 * If the socket factory throws, the error propagates and the state is
	 * restored to what it was before the attempt, so `connect()` can be retried.
	 */
	connect(): this {
		this.#closedByUser = false;
		if (this.#state === "idle" || this.#state === "closed") {
			this.#open(false);
		}
		return this;
	}

	/** Close intentionally and stop reconnecting. */
	close(): void {
		this.#closedByUser = true;
		this.#timer.cancel();
		const ws = this.#ws;
		if (ws) {
			ws.close();
		} else {
			this.#setState("closed");
		}
	}

	/** Send a frame; returns `false` (no-op) when not open. */
	send(message: string): boolean {
		const ws = this.#ws;
		if (ws && ws.readyState === WS_OPEN) {
			ws.send(message);
			return true;
		}
		return false;
	}

	/**
	 * Attach a consumer. Returns an unsubscribe function.
	 *
	 * The same object may be subscribed more than once (e.g. a shared
	 * module-level subscription used by two components). Each call is one hold:
	 * the object stays attached until every disposer has run, and calling one
	 * disposer repeatedly releases only its own hold.
	 */
	subscribe(subscription: TelemetrySubscription): () => void {
		this.#subscribers.add(subscription);
		this.#registrations.set(subscription, (this.#registrations.get(subscription) ?? 0) + 1);
		// Open-replay: a late subscriber on an already-open socket still gets its
		// onOpen so it can (re)send channel handshakes.
		if (this.#state === "open") {
			this.#notify(subscription, (s) => s.onOpen?.());
		}
		let disposed = false;
		return () => {
			if (disposed) return;
			disposed = true;
			const remaining = (this.#registrations.get(subscription) ?? 1) - 1;
			if (remaining > 0) {
				this.#registrations.set(subscription, remaining);
				return;
			}
			this.#registrations.delete(subscription);
			this.#subscribers.delete(subscription);
		};
	}

	#reconnect(): void {
		try {
			this.#open(true);
		} catch {
			// Factory failed (e.g. transient): keep retrying on the schedule,
			// unless `close()` ran in the meantime.
			if (!this.#closedByUser) this.#timer.schedule();
		}
	}

	#open(reconnecting: boolean): void {
		const previous = this.#state;
		const attempt = reconnecting ? "reconnecting" : "connecting";
		this.#setState(attempt);
		let ws: WebSocketLike;
		try {
			ws = this.#factory(this.#url);
		} catch (error) {
			// No socket exists, so nothing will ever move the state off
			// "connecting". Restore it so `connect()` can be retried, then let the
			// caller (or `#reconnect`, which reschedules) see the failure. Restore
			// only while this attempt still owns the state: a `close()` made by a
			// subscriber or the factory in the meantime must not be overwritten.
			if (this.#state === attempt) this.#setState(previous);
			throw error;
		}
		this.#ws = ws;

		ws.onopen = () => {
			this.#timer.reset();
			this.#setState("open");
			for (const sub of this.#subscribers) this.#notify(sub, (s) => s.onOpen?.());
		};
		ws.onmessage = (event) => {
			const data = typeof event.data === "string" ? event.data : String(event.data);
			for (const sub of this.#subscribers) this.#notify(sub, (s) => s.onMessage?.(data));
		};
		ws.onclose = () => {
			this.#ws = null;
			for (const sub of this.#subscribers) this.#notify(sub, (s) => s.onClose?.());
			if (this.#closedByUser) {
				this.#setState("closed");
				return;
			}
			this.#setState("reconnecting");
			// A subscriber may have called `close()` from the state notification.
			if (!this.#closedByUser) this.#timer.schedule();
		};
		// Errors are followed by a close on every real implementation, so the
		// reconnect runs from onclose; swallow the error event itself.
		ws.onerror = () => {};
	}

	#setState(next: ConnectionState): void {
		if (next === this.#state) return;
		this.#state = next;
		for (const sub of this.#subscribers) this.#notify(sub, (s) => s.onStateChange?.(next));
	}
}
