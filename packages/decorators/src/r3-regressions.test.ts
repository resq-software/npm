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

import { describe, expect, test, vi } from "vitest";
import { afterFn } from "./after/after.fn.js";
import { beforeFn } from "./before/before.fn.js";
import { memoizeFn } from "./memoize/memoize.fn.js";
import { memoizeAsyncFn } from "./memoize-async/memoize-async.fn.js";
import { observed } from "./observer/observer.js";
import { defaultMemoKey } from "./_utils.js";

/** The slice of Node's `process` event API used below (this package ships no Node typings). */
declare const process: {
	on(event: "unhandledRejection", listener: (reason: unknown) => void): void;
	off(event: "unhandledRejection", listener: (reason: unknown) => void): void;
};

/** An object whose `then` getter throws, built without a literal `then` member. */
const throwingThenable = (): unknown =>
	// biome-ignore lint/suspicious/noThenProperty: the fixture is deliberately a hostile thenable
	Object.defineProperty({}, "then", {
		get(): never {
			throw new Error("boom");
		},
	});

describe("round 3 regressions", () => {
	test("a boxed String keeps its key distinct from undefined", () => {
		const reserved = new String("\u0000undefined");
		expect(defaultMemoKey([reserved])).not.toBe(defaultMemoKey([undefined]));
		expect(defaultMemoKey([new String("a")])).toBe(defaultMemoKey(["a"]));
		expect(defaultMemoKey([new Number(Number.NaN)])).not.toBe(defaultMemoKey([null]));
	});

	test("a throwing then getter on a hook result does not stop the method (before)", async () => {
		const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			const original = vi.fn(() => "ok");
			const fn = beforeFn(original, {
				func: () => throwingThenable(),
			});
			await expect(fn()).resolves.toBe("ok");
			expect(original).toHaveBeenCalledOnce();
			expect(consoleError).toHaveBeenCalled();
		} finally {
			consoleError.mockRestore();
		}
	});

	test("a throwing then getter on a hook result does not reject the call (after)", async () => {
		const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			const fn = afterFn(() => "ok", {
				func: () => throwingThenable(),
			});
			await expect(fn()).resolves.toBe("ok");
			expect(consoleError).toHaveBeenCalled();
		} finally {
			consoleError.mockRestore();
		}
	});

	test.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
		"non-finite TTL %s throws RangeError in both memoizers",
		(ttl) => {
			expect(() => memoizeFn((x: number) => x, ttl)).toThrow(RangeError);
			expect(() => memoizeFn((x: number) => x, { expirationTimeMs: ttl })).toThrow(RangeError);
			expect(() => memoizeAsyncFn(async (x: number) => x, ttl)).toThrow(RangeError);
			expect(() => memoizeAsyncFn(async (x: number) => x, { expirationTimeMs: ttl })).toThrow(
				RangeError,
			);
		},
	);

	test("@observed keeps private static members reachable through static methods and getters", () => {
		// biome-ignore lint/complexity/noStaticOnlyClass: the regression is about static members reached through observed(); instances play no part.
		class Holder {
			static #value = 7;
			static read(this: unknown): number {
				// biome-ignore lint/complexity/noThisInStatic: `this` must resolve to the observed wrapper, not Holder, or the test proves nothing.
				return (this as typeof Holder).#value;
			}
			static get value(): number {
				// biome-ignore lint/complexity/noThisInStatic: `this` must resolve to the observed wrapper, not Holder, or the test proves nothing.
				return this.#value;
			}
		}
		const Wrapped = observed(Holder);
		expect(Wrapped.read()).toBe(7);
		expect(Wrapped.value).toBe(7);
	});

	test("memoizeAsync contains a rejecting async cache delete on eviction", async () => {
		vi.useFakeTimers();
		const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown): void => {
			unhandled.push(reason);
		};
		process.on("unhandledRejection", onUnhandled);
		try {
			const store = new Map<string, number>();
			const fn = memoizeAsyncFn(async (x: number) => x, {
				cache: {
					get: async (k: string) => store.get(k) ?? null,
					set: async (k: string, v: number) => {
						store.set(k, v);
					},
					delete: async () => {
						throw new Error("remote delete failed");
					},
				},
				expirationTimeMs: 10,
			} as never);
			await fn(1);
			await vi.advanceTimersByTimeAsync(50);
			vi.useRealTimers();
			await new Promise((resolve) => setTimeout(resolve, 10));
			expect(unhandled).toEqual([]);
			expect(consoleError).toHaveBeenCalled();
		} finally {
			process.off("unhandledRejection", onUnhandled);
			consoleError.mockRestore();
			vi.useRealTimers();
		}
	});
});
