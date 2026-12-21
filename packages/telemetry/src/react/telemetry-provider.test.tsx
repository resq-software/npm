// Copyright 2026 ResQ Systems, Inc.
// SPDX-License-Identifier: Apache-2.0

import { beforeEach, describe, expect, it, vi } from "vitest";

const socketOptions: unknown[] = [];

vi.mock("../socket.js", () => ({
	TelemetrySocket: class {
		state = "idle";
		constructor(options: unknown) {
			socketOptions.push(options);
		}
		subscribe() {
			return () => {};
		}
		connect() {}
		close() {}
	},
}));

vi.mock("react", async (importOriginal) => {
	const actual = await importOriginal<typeof import("react")>();
	return {
		...actual,
		useEffect: () => {},
		useMemo: <T,>(factory: () => T) => factory(),
		useRef: <T,>(initial: T) => ({ current: initial }),
		useState: <T,>(initial: T) => [initial, () => {}] as const,
	};
});

import { TelemetryProvider } from "./telemetry-provider";

describe("TelemetryProvider", () => {
	beforeEach(() => {
		socketOptions.length = 0;
	});

	it("forwards onError to the socket it creates", () => {
		// Arrange
		const onError = vi.fn();

		// Act
		TelemetryProvider({ children: null, onError, url: "wss://host/ws" });

		// Assert
		expect(socketOptions).toHaveLength(1);
		expect((socketOptions[0] as { onError?: unknown }).onError).toBe(onError);
	});
});
