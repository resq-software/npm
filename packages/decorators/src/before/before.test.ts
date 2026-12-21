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
import { beforeFn } from "./before.fn.js";

describe("before", () => {
	describe("beforeFn", () => {
		test("calls the before function before the original", async () => {
			const order: string[] = [];
			const fn = beforeFn(
				() => {
					order.push("original");
					return "result";
				},
				{
					func: () => {
						order.push("before");
					},
				},
			);

			const result = await fn();
			expect(order).toEqual(["before", "original"]);
			expect(result).toBe("result");
		});

		test("original return value is preserved", async () => {
			const fn = beforeFn((x: number) => x * 2, { func: () => {} });

			expect(await fn(5)).toBe(10);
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

describe("beforeFn fire-and-forget hook failures", () => {
	// A fire-and-forget hook must never alter the call, and must never crash the
	// process: an unhandled rejection is fatal by default in Node 15+ and Bun.
	test.each([
		[
			"a synchronous throw",
			(boom: Error) => () => {
				throw boom;
			},
		],
		["an async rejection", (boom: Error) => () => Promise.reject(boom)],
	])(
		"with wait:false, %s from the hook does not stop the method and is reported to console.error, not left unhandled",
		async (_label, makeHook) => {
			// Arrange
			const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
			const boom = new Error("hook boom");
			let ran = false;
			const fn = beforeFn(
				() => {
					ran = true;
					return "ok";
				},
				{ func: makeHook(boom) },
			);

			// Act
			let result: string | undefined;
			const unhandled = await captureUnhandledRejections(async () => {
				result = await fn();
			});

			// Assert: the method ran regardless; the failure is reported, not swallowed.
			try {
				expect(ran).toBe(true);
				expect(result).toBe("ok");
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

	test("a throwing hook with wait:true still aborts the method", async () => {
		let ran = false;
		const fn = beforeFn(
			() => {
				ran = true;
			},
			{
				func: () => {
					throw new Error("guard");
				},
				wait: true,
			},
		);

		await expect(fn()).rejects.toThrow("guard");
		expect(ran).toBe(false);
	});
});
