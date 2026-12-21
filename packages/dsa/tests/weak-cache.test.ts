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

import { describe, expect, it, vi } from "vitest";
import { WeakCache } from "../src/weak-cache.js";

describe("WeakCache", () => {
	it("should compute and cache value on first call, return cached value on subsequent calls", () => {
		const cache = new WeakCache<{ id: number }, string>();
		const key = { id: 1 };
		const callback = vi.fn((item: { id: number }) => `value-${item.id}`);

		const result1 = cache.get(key, callback);
		const result2 = cache.get(key, callback);

		expect(result1).toBe("value-1");
		expect(result2).toBe("value-1");
		expect(result1).toBe(result2); // Same reference
		expect(callback).toHaveBeenCalledTimes(1);
	});

	it("should handle different callbacks for the same key", () => {
		const cache = new WeakCache<{ id: number }, string>();
		const key = { id: 1 };
		const callback1 = vi.fn(() => "first-computation");
		const callback2 = vi.fn(() => "second-computation");

		const result1 = cache.get(key, callback1);
		const result2 = cache.get(key, callback2);

		expect(result1).toBe("first-computation");
		expect(result2).toBe("first-computation");
		expect(callback1).toHaveBeenCalledTimes(1);
		expect(callback2).not.toHaveBeenCalled();
	});

	it("should maintain separate cache entries for different object references", () => {
		const cache = new WeakCache<{ id: number }, string>();
		const key1 = { id: 1 };
		const key2 = { id: 1 }; // Different object with same properties
		const callback = vi.fn((item: { id: number }) => `value-${item.id}`);

		cache.get(key1, callback);
		cache.get(key2, callback);

		expect(callback).toHaveBeenCalledTimes(2);
	});

	it("should handle null and undefined return values", () => {
		const cache = new WeakCache<object, string | null | undefined>();
		const key1 = { type: "null" };
		const key2 = { type: "undefined" };

		const result1 = cache.get(key1, () => null);
		const result2 = cache.get(key2, () => undefined);
		const result3 = cache.get(key1, () => "should-not-be-called");
		const result4 = cache.get(key2, () => "should-not-be-called");

		expect(result1).toBe(null);
		expect(result2).toBe(undefined);
		expect(result3).toBe(null);
		expect(result4).toBe(undefined);
	});

	it("should not cache errors - callbacks that throw should be re-executed", () => {
		const cache = new WeakCache<object, string>();
		const key = { id: 1 };
		const errorCallback = vi.fn(() => {
			throw new Error("Computation failed");
		});

		expect(() => cache.get(key, errorCallback)).toThrow("Computation failed");
		expect(() => cache.get(key, errorCallback)).toThrow("Computation failed");
		expect(errorCallback).toHaveBeenCalledTimes(2);
	});
});

describe("WeakCache re-entrant loader (round 2)", () => {
	it("keeps and returns the value stored by a re-entrant get for the same key", () => {
		// Arrange
		const cache = new WeakCache<object, number>();
		const key = {};
		let calls = 0;
		const loader = (): number => {
			calls += 1;
			if (calls === 1) {
				// Re-enter on the same key; the inner call stores 101.
				cache.get(key, () => 101);
				return 202;
			}
			return -1;
		};

		// Act
		const first = cache.get(key, loader);
		const second = cache.get(key, () => -2);

		// Assert: the value that was stored first wins and is what everyone sees.
		expect(first).toBe(101);
		expect(second).toBe(101);
		expect(cache.items.get(key)).toBe(101);
	});
});
