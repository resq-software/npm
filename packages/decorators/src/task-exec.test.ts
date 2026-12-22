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

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { TaskExec, unrefTimer } from "./_utils.js";

describe("TaskExec", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	test("fires tasks in due-time order regardless of insertion order", () => {
		const te = new TaskExec();
		const fired: string[] = [];
		te.exec(() => fired.push("c"), 300);
		te.exec(() => fired.push("a"), 100);
		te.exec(() => fired.push("b"), 200);
		vi.advanceTimersByTime(1000);
		expect(fired).toEqual(["a", "b", "c"]);
	});

	test("tasks due at the same instant fire in insertion order", () => {
		const te = new TaskExec();
		const fired: number[] = [];
		for (let i = 0; i < 50; i++) te.exec(() => fired.push(i), 10);
		vi.advanceTimersByTime(10);
		expect(fired).toEqual(Array.from({ length: 50 }, (_, i) => i));
	});

	test("a throwing task does not strand the tasks behind it", () => {
		const te = new TaskExec();
		const fired: string[] = [];
		te.exec(() => {
			throw new Error("boom");
		}, 5);
		te.exec(() => fired.push("later"), 5);
		expect(() => vi.advanceTimersByTime(5)).toThrow("boom");
		expect(fired).toEqual(["later"]);
	});

	test("waits in chunks for a task further off than setTimeout's limit", () => {
		const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
		const te = new TaskExec();
		const fired: string[] = [];
		const limit = 2 ** 31 - 1;
		const far = 3_000_000_000;

		te.exec(() => fired.push("far"), far);

		// Never a delay past the limit, which would fire after 1 ms, over and over.
		expect(setTimeoutSpy.mock.calls.at(-1)?.[1]).toBe(limit);
		vi.advanceTimersByTime(limit);
		expect(fired).toEqual([]);
		expect(setTimeoutSpy.mock.calls.at(-1)?.[1]).toBe(far - limit);
		vi.advanceTimersByTime(far - limit);
		expect(fired).toEqual(["far"]);
		expect(setTimeoutSpy).toHaveBeenCalledTimes(2);
		setTimeoutSpy.mockRestore();
	});

	test("scheduling many tasks stays near-linear (no sort per insert)", () => {
		vi.useRealTimers();
		const te = new TaskExec();
		const count = 40_000;
		const start = performance.now();
		for (let i = 0; i < count; i++) te.exec(() => {}, 60_000 + (i % 1000));
		const elapsed = performance.now() - start;
		// The sort-per-insert implementation took ~5s for 40k; a heap takes tens of ms.
		expect(elapsed).toBeLessThan(1500);
		// Release the pending timer so the test process can exit.
		clearTimeout((te as unknown as { handler?: ReturnType<typeof setTimeout> }).handler);
	});
});

describe("TaskExec unref option", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	/** Replace the global timer functions with ones returning a handle whose unref is a spy. */
	function fakeTimerHandles(): ReturnType<typeof vi.fn> {
		const unref = vi.fn();
		vi.spyOn(globalThis, "setTimeout").mockImplementation(((): unknown => ({
			unref,
		})) as unknown as typeof setTimeout);
		vi.spyOn(globalThis, "clearTimeout").mockImplementation(() => undefined);
		return unref;
	}

	test("unrefs its timer when asked, so pending tasks don't keep the process alive", () => {
		const unref = fakeTimerHandles();
		const te = new TaskExec({ unref: true });
		te.exec(() => undefined, 100);
		te.exec(() => undefined, 50);
		expect(unref).toHaveBeenCalledTimes(2);
	});

	test("keeps its timer referenced by default", () => {
		const unref = fakeTimerHandles();
		new TaskExec().exec(() => undefined, 100);
		expect(unref).not.toHaveBeenCalled();
	});

	test("unrefTimer ignores handles without unref, such as browser timer ids", () => {
		expect(() => unrefTimer(42)).not.toThrow();
		expect(() => unrefTimer(null)).not.toThrow();
		expect(() => unrefTimer({ unref: "not a function" })).not.toThrow();
	});
});
