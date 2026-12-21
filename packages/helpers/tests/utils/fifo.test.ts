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

import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { Fifo } from "../../src/utils/_fifo.js";

/**
 * Node's collector, exposed at runtime so the slot-clearing test needs no CLI
 * flag. `undefined` where the runtime refuses, and that test then skips.
 */
const collectGarbage = ((): (() => void) | undefined => {
	try {
		setFlagsFromString("--expose-gc");
		const candidate: unknown = runInNewContext("gc");
		return typeof candidate === "function" ? () => candidate() : undefined;
	} catch {
		return undefined;
	}
})();

/** Collection rounds to try before deciding a taken item is still referenced. */
const MAX_GC_ROUNDS = 5;

/** Takes every waiting item, in order. */
const drain = <T>(fifo: Fifo<T>): T[] => {
	const taken: T[] = [];
	for (let item = fifo.take(); item !== undefined; item = fifo.take()) taken.push(item);
	return taken;
};

/** `[start, start + 1, …, end - 1]`. */
const range = (start: number, end: number): number[] =>
	Array.from({ length: end - start }, (_, offset) => start + offset);

describe("Fifo", () => {
	it("takes items in insertion order and tracks the waiting count", () => {
		const fifo = new Fifo<string>();

		fifo.push("a");
		fifo.push("b");
		fifo.push("c");

		expect(fifo.size).toBe(3);
		expect(fifo.take()).toBe("a");
		expect(fifo.size).toBe(2);
		expect(drain(fifo)).toEqual(["b", "c"]);
		expect(fifo.size).toBe(0);
	});

	it("returns undefined when empty, before any push and after draining", () => {
		const fifo = new Fifo<number>();

		expect(fifo.take()).toBeUndefined();
		fifo.push(1);
		fifo.take();

		expect(fifo.take()).toBeUndefined();
		expect(fifo.size).toBe(0);
	});

	it("keeps FIFO order across compaction while items are pushed between takes", () => {
		const fifo = new Fifo<number>();
		for (const value of range(0, 3000)) fifo.push(value);

		const firstTakes = range(0, 2000).map(() => fifo.take());
		for (const value of range(3000, 6000)) fifo.push(value);
		const rest = drain(fifo);

		expect(firstTakes).toEqual(range(0, 2000));
		expect(rest).toEqual(range(2000, 6000));
	});

	it("keeps order when the buffer is refilled after being drained", () => {
		const fifo = new Fifo<number>();
		for (const value of range(0, 1500)) fifo.push(value);
		drain(fifo);

		for (const value of range(1500, 1510)) fifo.push(value);

		expect(fifo.size).toBe(10);
		expect(drain(fifo)).toEqual(range(1500, 1510));
	});

	it("returns falsy items that are not undefined", () => {
		const fifo = new Fifo<number | string | boolean | null>();
		const items = [0, "", false, null];

		for (const item of items) fifo.push(item);

		expect(range(0, items.length).map(() => fifo.take())).toEqual(items);
		expect(fifo.size).toBe(0);
	});

	it("compacts exactly when 1,024 slots are taken and they are at least half the buffer", () => {
		const fifo = new Fifo<number>();
		for (const value of range(0, 2000)) fifo.push(value);

		for (const _ of range(0, 1023)) fifo.take();
		expect(fifo.capacity).toBe(2000);

		fifo.take(); // 1,024 taken and 2 × 1,024 >= 2,000.
		expect(fifo.capacity).toBe(976);
		expect(fifo.size).toBe(976);
		expect(drain(fifo)).toEqual(range(1024, 2000));
	});

	it("does not compact while the taken slots are under half the buffer", () => {
		const fifo = new Fifo<number>();
		for (const value of range(0, 4000)) fifo.push(value);

		for (const _ of range(0, 1999)) fifo.take();
		expect(fifo.capacity).toBe(4000);

		fifo.take(); // 2,000 taken: exactly half.
		expect(fifo.capacity).toBe(2000);
		expect(drain(fifo)).toEqual(range(2000, 4000));
	});

	it("drops the backing array once drained", () => {
		const fifo = new Fifo<number>();
		for (const value of range(0, 10)) fifo.push(value);

		drain(fifo);

		expect(fifo.capacity).toBe(0);
	});

	it.skipIf(collectGarbage === undefined)(
		"releases a taken item before the buffer drains or compacts",
		async () => {
			const fifo = new Fifo<object>();
			let taken: WeakRef<object> | undefined;
			// Build the item in a closure so no local keeps it alive past the take.
			(() => {
				const item = {};
				taken = new WeakRef(item);
				fifo.push(item);
				fifo.push({});
				fifo.take();
			})();

			// A WeakRef target survives until the current job ends, so yield first.
			for (let round = 0; round < MAX_GC_ROUNDS && taken?.deref() !== undefined; round++) {
				await new Promise((resolve) => setTimeout(resolve, 0));
				collectGarbage?.();
			}

			expect(fifo.size).toBe(1); // Neither clear() nor compaction ran.
			expect(taken?.deref()).toBeUndefined();
		},
	);

	it("clear drops every waiting item and leaves the buffer usable", () => {
		const fifo = new Fifo<number>();
		for (const value of range(0, 2000)) fifo.push(value);
		fifo.take();

		fifo.clear();
		fifo.push(42);

		expect(fifo.size).toBe(1);
		expect(drain(fifo)).toEqual([42]);
	});
});
