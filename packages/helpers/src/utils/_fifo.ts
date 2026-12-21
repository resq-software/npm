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

/**
 * @fileoverview `Fifo` — the first-in, first-out buffer behind `Semaphore` and
 * `ExecutionQueue`. Shared internal; not re-exported from the package barrel.
 *
 * @module @resq-systems/helpers/utils/_fifo
 */

/**
 * How many consumed slots may pile up at the front of the backing array before
 * {@link Fifo.take} copies the live tail into a fresh array. Below this the copy
 * would cost more than the slots it frees.
 */
const MIN_COMPACT_HEAD = 1024;

/**
 * A first-in, first-out buffer whose {@link Fifo.take} is O(1) amortized.
 *
 * `Array#shift` re-indexes every remaining element, so draining `n` items with it
 * costs O(n²) on engines that cannot shift in place: on Node 26, releasing 200,000
 * `Semaphore` waiters that way took about 12 s. This buffer reads from a head index
 * instead, clears each taken slot so the item can be collected, and compacts only
 * when the consumed prefix is both at least {@link MIN_COMPACT_HEAD} long and at
 * least half the array, which keeps the copying linear overall.
 *
 * `undefined` is reserved as the "empty" result of {@link Fifo.take}, so do not
 * store it as an item.
 *
 * @typeParam T - The item type. Must not include `undefined`.
 * @internal
 */
export class Fifo<T> {
	/** Backing store; slots before `#head` were already taken and cleared. */
	#items: (T | undefined)[] = [];
	#head = 0;

	/** Number of items waiting to be taken. */
	get size(): number {
		return this.#items.length - this.#head;
	}

	/**
	 * Length of the backing array: the waiting items plus taken slots that have
	 * not been compacted away yet. Exposed so tests can pin when compaction runs.
	 */
	get capacity(): number {
		return this.#items.length;
	}

	/**
	 * Append an item at the back.
	 *
	 * @param item - The item to enqueue.
	 */
	push(item: T): void {
		this.#items.push(item);
	}

	/**
	 * Remove and return the oldest item.
	 *
	 * @returns The oldest item, or `undefined` when the buffer is empty.
	 */
	take(): T | undefined {
		if (this.#head >= this.#items.length) {
			return undefined;
		}
		const item = this.#items[this.#head];
		// Clear the slot so a taken item is not kept alive until the next compaction.
		this.#items[this.#head] = undefined;
		this.#head += 1;
		if (this.#head === this.#items.length) {
			this.clear();
		} else if (this.#head >= MIN_COMPACT_HEAD && this.#head * 2 >= this.#items.length) {
			this.#items = this.#items.slice(this.#head);
			this.#head = 0;
		}
		return item;
	}

	/** Drop every waiting item. */
	clear(): void {
		this.#items = [];
		this.#head = 0;
	}
}
