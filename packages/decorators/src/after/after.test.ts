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
import { afterFn } from "./after.fn.js";

describe("after", () => {
	describe("afterFn", () => {
		test("calls the after function with args and response", async () => {
			let afterArgs: unknown;
			const fn = afterFn((x: number) => x * 2, {
				func: (ctx: { args: unknown[]; response: unknown }) => {
					afterArgs = ctx;
				},
			});

			const result = await fn(5);
			expect(result).toBe(10);
			expect(afterArgs).toBeDefined();
			expect((afterArgs as { args: unknown[] }).args).toEqual([5]);
			expect((afterArgs as { response: unknown }).response).toBe(10);
		});

		test("returns the original response", async () => {
			const fn = afterFn((x: number) => x + 1, { func: () => {} });

			expect(await fn(5)).toBe(6);
		});

		test("awaits an async method result before invoking the hook", async () => {
			let seen: unknown;
			const fn = afterFn(async (x: number) => x * 3, {
				func: (ctx?: { args: unknown[]; response: unknown }) => {
					seen = ctx?.response;
				},
			});

			const result = await fn(4);
			expect(result).toBe(12);
			// The hook must receive the resolved value, not an unsettled promise.
			expect(seen).toBe(12);
		});
	});
});

/** The slice of Node's `process` event API used below (this package ships no Node typings). */
interface NodeProcessEvents {
	listeners(event: "unhandledRejection"): Array<(reason: unknown) => void>;
	removeAllListeners(event: "unhandledRejection"): void;
	on(event: "unhandledRejection", listener: (reason: unknown) => void): void;
	removeListener(event: "unhandledRejection", listener: (reason: unknown) => void): void;
}

/**
 * Run `fn`, capturing any `unhandledRejection` reasons raised while it (and the
 * microtask queue) settles. Vitest's own listener is detached for the duration so
 * the deliberate rejection does not fail the run.
 */
async function captureUnhandledRejections(fn: () => Promise<void>): Promise<unknown[]> {
	const seen: unknown[] = [];
	const { process } = globalThis as unknown as { process: NodeProcessEvents };
	const saved = process.listeners("unhandledRejection");
	process.removeAllListeners("unhandledRejection");
	const listener = (reason: unknown): void => {
		seen.push(reason);
	};
	process.on("unhandledRejection", listener);
	try {
		await fn();
		// unhandledRejection is dispatched after the microtask queue drains.
		await new Promise<void>((resolve) => setTimeout(resolve, 0));
	} finally {
		process.removeListener("unhandledRejection", listener);
		for (const l of saved) process.on("unhandledRejection", l);
	}
	return seen;
}

describe("afterFn fire-and-forget hook failures", () => {
	test.each([
		[
			"a synchronous throw",
			(boom: Error) => () => {
				throw boom;
			},
		],
		["an async rejection", (boom: Error) => () => Promise.reject(boom)],
	])(
		"with wait:false, %s from the hook keeps the method result and is reported to console.error, not left unhandled",
		async (_label, makeHook) => {
			// Arrange
			const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
			const boom = new Error("hook boom");
			const fn = afterFn((x: number) => x * 2, { func: makeHook(boom) });

			// Act
			let result: number | undefined;
			const unhandled = await captureUnhandledRejections(async () => {
				result = await fn(4);
			});

			// Assert
			try {
				expect(result).toBe(8);
				expect(unhandled).toEqual([]);
				expect(consoleError).toHaveBeenCalledWith(
					"[decorators] fire-and-forget hook failed; the decorated call was unaffected",
					boom,
				);
			} finally {
				consoleError.mockRestore();
			}
		},
	);

	test("a throwing hook with wait:true rejects the call", async () => {
		const fn = afterFn((x: number) => x, {
			func: () => {
				throw new Error("after boom");
			},
			wait: true,
		});

		await expect(fn(1)).rejects.toThrow("after boom");
	});
});
