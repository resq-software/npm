/**
 * Copyright 2026 ResQ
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

// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { Timers } from "../../src/utils/timers.js";

describe("Timers", () => {
	it("tracks timers by context and disposes them correctly", () => {
		const timers = new Timers();
		const mockClearTimeout = vi.fn();
		const mockClearInterval = vi.fn();
		const mockCancelAnimationFrame = vi.fn();

		// Mock only the clear functions since those are what we need to verify
		vi.stubGlobal("setTimeout", vi.fn().mockReturnValueOnce(1).mockReturnValueOnce(2));
		vi.stubGlobal("setInterval", vi.fn().mockReturnValue(3));
		vi.stubGlobal("requestAnimationFrame", vi.fn().mockReturnValue(4));
		vi.stubGlobal("clearTimeout", mockClearTimeout);
		vi.stubGlobal("clearInterval", mockClearInterval);
		vi.stubGlobal("cancelAnimationFrame", mockCancelAnimationFrame);

		// Create timers in different contexts
		timers.setTimeout("context1", () => {}, 1000);
		timers.setTimeout("context1", () => {}, 2000);
		timers.setInterval("context1", () => {}, 500);
		timers.requestAnimationFrame("context2", () => {});

		// Dispose one context
		timers.dispose("context1");

		// Should clear timers for context1 but not context2
		expect(mockClearTimeout).toHaveBeenCalledWith(1);
		expect(mockClearTimeout).toHaveBeenCalledWith(2);
		expect(mockClearInterval).toHaveBeenCalledWith(3);
		expect(mockCancelAnimationFrame).not.toHaveBeenCalled();

		vi.unstubAllGlobals();
	});

	it("disposes all contexts with disposeAll", () => {
		const timers = new Timers();
		const mockClearTimeout = vi.fn();
		const mockClearInterval = vi.fn();

		vi.stubGlobal("setTimeout", vi.fn().mockReturnValueOnce(1).mockReturnValueOnce(2));
		vi.stubGlobal("setInterval", vi.fn().mockReturnValue(3));
		vi.stubGlobal("clearTimeout", mockClearTimeout);
		vi.stubGlobal("clearInterval", mockClearInterval);

		timers.setTimeout("context1", () => {}, 1000);
		timers.setTimeout("context2", () => {}, 2000);
		timers.setInterval("context1", () => {}, 500);

		timers.disposeAll();

		expect(mockClearTimeout).toHaveBeenCalledWith(1);
		expect(mockClearTimeout).toHaveBeenCalledWith(2);
		expect(mockClearInterval).toHaveBeenCalledWith(3);

		vi.unstubAllGlobals();
	});

	it("provides context-bound methods via forContext", () => {
		const timers = new Timers();
		const mockClearTimeout = vi.fn();

		vi.stubGlobal("setTimeout", vi.fn().mockReturnValue(1));
		vi.stubGlobal("clearTimeout", mockClearTimeout);

		const contextTimers = timers.forContext("test-context");
		contextTimers.setTimeout(() => {}, 1000);
		contextTimers.dispose();

		expect(mockClearTimeout).toHaveBeenCalledWith(1);

		vi.unstubAllGlobals();
	});

	it("forwards handler args individually to window.setTimeout", () => {
		const timers = new Timers();
		const mockSetTimeout = vi.fn().mockReturnValue(1);
		const handler = () => {};

		vi.stubGlobal("setTimeout", mockSetTimeout);

		timers.setTimeout("context1", handler, 1000, "a", 2, { c: 3 });

		expect(mockSetTimeout).toHaveBeenCalledWith(handler, 1000, "a", 2, { c: 3 });

		vi.unstubAllGlobals();
	});

	it("forwards handler args individually to window.setInterval via forContext", () => {
		const timers = new Timers();
		const mockSetInterval = vi.fn().mockReturnValue(1);
		const handler = () => {};

		vi.stubGlobal("setInterval", mockSetInterval);

		const contextTimers = timers.forContext("context1");
		contextTimers.setInterval(handler, 500, "x", "y");

		expect(mockSetInterval).toHaveBeenCalledWith(handler, 500, "x", "y");

		vi.unstubAllGlobals();
	});

	it("disposeAll clears contexts that registered only intervals or animation frames", () => {
		const timers = new Timers();
		const mockClearInterval = vi.fn();
		const mockCancelAnimationFrame = vi.fn();
		vi.stubGlobal("setInterval", vi.fn().mockReturnValue(11));
		vi.stubGlobal("requestAnimationFrame", vi.fn().mockReturnValue(12));
		vi.stubGlobal("clearInterval", mockClearInterval);
		vi.stubGlobal("cancelAnimationFrame", mockCancelAnimationFrame);
		timers.setInterval("only-interval", () => {}, 10);
		timers.requestAnimationFrame("only-raf", () => {});

		timers.disposeAll();

		expect(mockClearInterval).toHaveBeenCalledWith(11);
		expect(mockCancelAnimationFrame).toHaveBeenCalledWith(12);

		vi.unstubAllGlobals();
	});
});
