// Copyright 2026 ResQ Systems, Inc.
// SPDX-License-Identifier: Apache-2.0

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TelemetrySocket } from "./socket";
import type { WebSocketLike } from "./types";

/** In-memory WebSocket with manual lifecycle triggers for deterministic tests. */
class FakeWebSocket implements WebSocketLike {
	static instances: FakeWebSocket[] = [];

	readyState = 0; // CONNECTING
	onopen: ((event: unknown) => void) | null = null;
	onmessage: ((event: { data: unknown }) => void) | null = null;
	onclose: ((event: unknown) => void) | null = null;
	onerror: ((event: unknown) => void) | null = null;
	readonly sent: string[] = [];

	constructor(readonly url: string) {
		FakeWebSocket.instances.push(this);
	}

	send(data: string): void {
		this.sent.push(data);
	}

	close(): void {
		this.readyState = 3;
		this.onclose?.(undefined);
	}

	triggerOpen(): void {
		this.readyState = 1;
		this.onopen?.(undefined);
	}

	triggerMessage(data: unknown): void {
		this.onmessage?.({ data });
	}

	triggerClose(): void {
		this.readyState = 3;
		this.onclose?.(undefined);
	}
}

function makeSocket(onError?: (error: unknown) => void) {
	return new TelemetrySocket({
		connect: (url) => new FakeWebSocket(url),
		onError,
		url: "wss://host/fleet/ws",
	});
}

describe("TelemetrySocket", () => {
	beforeEach(() => {
		FakeWebSocket.instances = [];
		vi.useFakeTimers();
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it("connects and notifies subscribers on open", () => {
		const socket = makeSocket();
		const onOpen = vi.fn();
		const onStateChange = vi.fn();
		socket.subscribe({ onOpen, onStateChange });

		socket.connect();
		expect(socket.state).toBe("connecting");

		FakeWebSocket.instances[0].triggerOpen();

		expect(socket.state).toBe("open");
		expect(socket.connected).toBe(true);
		expect(onOpen).toHaveBeenCalledTimes(1);
		expect(onStateChange).toHaveBeenCalledWith("open");
	});

	it("replays onOpen for a late subscriber", () => {
		const socket = makeSocket();
		socket.connect();
		FakeWebSocket.instances[0].triggerOpen();

		const onOpen = vi.fn();
		socket.subscribe({ onOpen });

		expect(onOpen).toHaveBeenCalledTimes(1);
	});

	it("dispatches string message frames to subscribers", () => {
		const socket = makeSocket();
		const onMessage = vi.fn();
		socket.subscribe({ onMessage });
		socket.connect();
		FakeWebSocket.instances[0].triggerOpen();

		FakeWebSocket.instances[0].triggerMessage('{"drone_id":"UNIT-1"}');

		expect(onMessage).toHaveBeenCalledWith('{"drone_id":"UNIT-1"}');
	});

	it("sends only when open", () => {
		const socket = makeSocket();
		expect(socket.send("x")).toBe(false); // idle

		socket.connect();
		expect(socket.send("x")).toBe(false); // connecting

		FakeWebSocket.instances[0].triggerOpen();
		expect(socket.send("hello")).toBe(true);
		expect(FakeWebSocket.instances[0].sent).toEqual(["hello"]);
	});

	it("reconnects with backoff after an unexpected close", () => {
		const socket = makeSocket();
		socket.connect();
		FakeWebSocket.instances[0].triggerOpen();

		FakeWebSocket.instances[0].triggerClose();
		expect(socket.state).toBe("reconnecting");

		vi.advanceTimersByTime(1000);
		expect(FakeWebSocket.instances).toHaveLength(2);

		FakeWebSocket.instances[1].triggerOpen();
		expect(socket.state).toBe("open");
	});

	it("does not reconnect after an intentional close", () => {
		const socket = makeSocket();
		const onClose = vi.fn();
		socket.subscribe({ onClose });
		socket.connect();
		FakeWebSocket.instances[0].triggerOpen();

		socket.close();

		expect(socket.state).toBe("closed");
		expect(onClose).toHaveBeenCalledTimes(1);
		vi.advanceTimersByTime(60000);
		expect(FakeWebSocket.instances).toHaveLength(1);
	});

	it("delivers to every subscriber even when one throws", () => {
		const socket = makeSocket(() => {});
		const later = vi.fn();
		socket.subscribe({
			onMessage: () => {
				throw new Error("subscriber is broken");
			},
		});
		socket.subscribe({ onMessage: later });
		socket.connect();
		FakeWebSocket.instances[0].triggerOpen();

		// A Set is iterated in insertion order, so the throwing subscriber above
		// runs first. Without per-subscriber isolation its throw escapes the loop
		// and every consumer registered after it silently stops receiving frames.
		expect(() => FakeWebSocket.instances[0].triggerMessage("frame")).not.toThrow();
		expect(later).toHaveBeenCalledWith("frame");
	});

	it("still reconnects when a subscriber throws from onClose", () => {
		const socket = makeSocket(() => {});
		socket.subscribe({
			onClose: () => {
				throw new Error("subscriber is broken");
			},
		});
		socket.connect();
		FakeWebSocket.instances[0].triggerOpen();

		// The reconnect is scheduled AFTER the onClose fan-out, so an unguarded
		// throw there does not merely skip later subscribers — it skips
		// `#setState("reconnecting")` and `timer.schedule()`, permanently
		// disabling reconnection for the life of the socket.
		expect(() => FakeWebSocket.instances[0].triggerClose()).not.toThrow();
		expect(socket.state).toBe("reconnecting");

		vi.advanceTimersByTime(1000);
		expect(FakeWebSocket.instances).toHaveLength(2);
	});

	it("stops delivering to an unsubscribed consumer", () => {
		const socket = makeSocket();
		const onMessage = vi.fn();
		const unsubscribe = socket.subscribe({ onMessage });
		socket.connect();
		FakeWebSocket.instances[0].triggerOpen();

		unsubscribe();
		FakeWebSocket.instances[0].triggerMessage("x");

		expect(onMessage).not.toHaveBeenCalled();
	});

	it("resets the backoff after a successful reconnect", () => {
		const socket = makeSocket();
		socket.connect();
		FakeWebSocket.instances[0].triggerOpen();

		FakeWebSocket.instances[0].triggerClose(); // schedules 1000
		vi.advanceTimersByTime(1000);
		FakeWebSocket.instances[1].triggerOpen(); // resets the schedule

		FakeWebSocket.instances[1].triggerClose(); // should schedule 1000 again, not 2000
		vi.advanceTimersByTime(999);
		expect(FakeWebSocket.instances).toHaveLength(2);
		vi.advanceTimersByTime(1);
		expect(FakeWebSocket.instances).toHaveLength(3);
	});

	it("returns to idle and allows a retry when the factory throws on first connect", () => {
		// Arrange
		let fail = true;
		const socket = new TelemetrySocket({
			connect: (url) => {
				if (fail) throw new Error("no WebSocket");
				return new FakeWebSocket(url);
			},
			url: "wss://host/fleet/ws",
		});
		const states: string[] = [];
		socket.subscribe({ onStateChange: (s) => states.push(s) });

		// Act
		expect(() => socket.connect()).toThrow("no WebSocket");
		const afterThrow = socket.state;
		fail = false;
		socket.connect();

		// Assert
		expect(afterThrow).toBe("idle");
		expect(socket.state).toBe("connecting");
		expect(FakeWebSocket.instances).toHaveLength(1);
		expect(states.at(-1)).toBe("connecting");
	});

	it("keeps a shared subscription object attached until its last disposer runs", () => {
		const socket = makeSocket();
		const onMessage = vi.fn();
		const shared = { onMessage };
		const offA = socket.subscribe(shared);
		const offB = socket.subscribe(shared);
		socket.connect();
		FakeWebSocket.instances[0].triggerOpen();

		offA();
		FakeWebSocket.instances[0].triggerMessage("still-held");
		expect(onMessage).toHaveBeenCalledTimes(1);

		offB();
		FakeWebSocket.instances[0].triggerMessage("released");
		expect(onMessage).toHaveBeenCalledTimes(1);
	});

	it("treats a repeated call of one disposer as a no-op", () => {
		const socket = makeSocket();
		const onMessage = vi.fn();
		const shared = { onMessage };
		const offA = socket.subscribe(shared);
		socket.subscribe(shared);
		socket.connect();
		FakeWebSocket.instances[0].triggerOpen();

		offA();
		offA();
		FakeWebSocket.instances[0].triggerMessage("held-by-second");

		expect(onMessage).toHaveBeenCalledTimes(1);
	});

	it("routes a throwing subscriber to onError instead of the console", () => {
		const errors: unknown[] = [];
		const boom = new Error("subscriber is broken");
		const socket = new TelemetrySocket({
			connect: (url) => new FakeWebSocket(url),
			onError: (error) => errors.push(error),
			url: "wss://host/fleet/ws",
		});
		const later = vi.fn();
		socket.subscribe({
			onMessage: () => {
				throw boom;
			},
		});
		socket.subscribe({ onMessage: later });
		socket.connect();
		FakeWebSocket.instances[0].triggerOpen();

		FakeWebSocket.instances[0].triggerMessage("frame");

		expect(errors).toEqual([boom]);
		expect(later).toHaveBeenCalledWith("frame");
	});

	// The default must stay non-fatal: a microtask rethrow is an uncaughtException
	// in Node, which would let one broken consumer crash the whole process.
	it("reports a subscriber error to console.error and keeps delivering when no onError is given", () => {
		// Arrange
		const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
		const microtask = vi.spyOn(globalThis, "queueMicrotask");
		const boom = new Error("subscriber is broken");
		const later = vi.fn();
		const socket = makeSocket();
		socket.subscribe({
			onMessage: () => {
				throw boom;
			},
		});
		socket.subscribe({ onMessage: later });
		socket.connect();
		FakeWebSocket.instances[0].triggerOpen();

		// Act
		const deliver = () => FakeWebSocket.instances[0].triggerMessage("frame");

		// Assert
		try {
			expect(deliver).not.toThrow();
			expect(later).toHaveBeenCalledWith("frame");
			expect(consoleError).toHaveBeenCalledWith(
				"[telemetry] subscriber callback threw; continuing delivery",
				boom,
			);
			expect(microtask).not.toHaveBeenCalled();
		} finally {
			consoleError.mockRestore();
			microtask.mockRestore();
		}
	});

	it("reports an onError handler that throws to console.error instead of rethrowing", () => {
		// Arrange
		const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
		const microtask = vi.spyOn(globalThis, "queueMicrotask");
		const handlerFailure = new Error("onError is broken");
		const socket = makeSocket(() => {
			throw handlerFailure;
		});
		socket.subscribe({
			onMessage: () => {
				throw new Error("subscriber is broken");
			},
		});
		socket.connect();
		FakeWebSocket.instances[0].triggerOpen();

		// Act
		const deliver = () => FakeWebSocket.instances[0].triggerMessage("frame");

		// Assert
		try {
			expect(deliver).not.toThrow();
			expect(consoleError).toHaveBeenCalledWith(
				"[telemetry] onError handler threw while reporting a subscriber error",
				handlerFailure,
			);
			expect(microtask).not.toHaveBeenCalled();
		} finally {
			consoleError.mockRestore();
			microtask.mockRestore();
		}
	});
});

describe("TelemetrySocket factory failure vs intervening close()", () => {
	it("keeps the closed state when a subscriber closes during the failed attempt", () => {
		// Arrange
		const socket = new TelemetrySocket({
			connect: () => {
				throw new Error("no WebSocket");
			},
			url: "wss://host/fleet/ws",
		});
		const states: string[] = [];
		socket.subscribe({
			onStateChange: (s) => {
				states.push(s);
				if (s === "connecting") socket.close();
			},
		});

		// Act
		expect(() => socket.connect()).toThrow("no WebSocket");

		// Assert
		expect(socket.state).toBe("closed");
		expect(states).toEqual(["connecting", "closed"]);
	});
});

describe("TelemetrySocket reconnect failure vs intervening close()", () => {
	beforeEach(() => {
		FakeWebSocket.instances = [];
		vi.useFakeTimers();
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it("does not reschedule after a close() issued during a failed reconnect", () => {
		// Arrange
		let calls = 0;
		let failing = false;
		const socket = new TelemetrySocket({
			connect: (url) => {
				calls++;
				if (failing) {
					socket.close();
					throw new Error("transient");
				}
				return new FakeWebSocket(url);
			},
			url: "wss://host/fleet/ws",
		});
		socket.connect();
		FakeWebSocket.instances[0].triggerOpen();
		failing = true;
		FakeWebSocket.instances[0].triggerClose();

		// Act
		vi.advanceTimersByTime(60_000);

		// Assert
		expect(socket.state).toBe("closed");
		expect(calls).toBe(2);
	});
});
