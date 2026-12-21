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

/*!
 * Adapted from Microsoft Playwright — packages/isomorphic/semaphore.ts
 * https://github.com/microsoft/playwright
 *
 * Copyright (c) Microsoft Corporation.
 * Licensed under the Apache License, Version 2.0.
 */

/**
 * @fileoverview An async counting semaphore that bounds concurrency, releasing
 * FIFO-ordered waiters as slots free up.
 *
 * @module @resq-systems/helpers/utils/semaphore
 */

import { Fifo } from "./_fifo.js";
import { ManualPromise } from "./manual-promise.js";

/** Reject limits that cannot be honoured: `NaN`, fractions and `-Infinity`. */
function assertValidMax(max: number): void {
	if (!Number.isInteger(max) && max !== Number.POSITIVE_INFINITY) {
		throw new RangeError(`Semaphore max must be an integer or Infinity, received ${max}`);
	}
}

/**
 * An async counting semaphore that caps how many holders may proceed
 * concurrently. A caller `await`s {@link Semaphore.acquire | acquire} before
 * entering the guarded section and must call {@link Semaphore.release | release}
 * exactly once when finished — pair them with `try`/`finally`.
 *
 * Waiters are released in FIFO order.
 *
 * @example
 * ```ts
 * const gate = new Semaphore(2); // at most 2 concurrent fetches
 * await Promise.all(
 *   urls.map(async (url) => {
 *     await gate.acquire();
 *     try {
 *       return await fetch(url);
 *     } finally {
 *       gate.release();
 *     }
 *   }),
 * );
 * ```
 */
export class Semaphore {
	#max: number;
	#acquired = 0;
	#queue = new Fifo<ManualPromise>();

	/**
	 * @param max - Maximum number of holders allowed at once: an integer or
	 *   `Infinity` (unbounded). Integers `<= 0` block every acquirer until
	 *   {@link Semaphore.setMax | setMax} raises the limit.
	 * @throws {RangeError} If `max` is `NaN`, fractional or `-Infinity` — such a
	 *   limit would either block forever (`NaN`) or admit a surprising number of
	 *   holders (`1.5` admits two).
	 */
	constructor(max: number) {
		assertValidMax(max);
		this.#max = max;
	}

	/**
	 * Change the maximum concurrency. Raising it flushes any waiters that now
	 * fit; lowering it only takes effect as in-flight holders release.
	 *
	 * @throws {RangeError} If `max` is `NaN`, fractional or `-Infinity`; the
	 *   previous limit is kept.
	 */
	public setMax(max: number): void {
		assertValidMax(max);
		this.#max = max;
		this.#flush();
	}

	/** Acquire a slot; the returned promise resolves once one is available. */
	public acquire(): Promise<void> {
		const lock = new ManualPromise();
		this.#queue.push(lock);
		this.#flush();
		return lock;
	}

	/**
	 * Release a previously-acquired slot, letting the next waiter proceed.
	 *
	 * Guarded against underflow: a stray release with no matching acquire is
	 * ignored rather than driving the counter negative, which would silently
	 * admit more than `max` concurrent holders. Ignoring (instead of throwing)
	 * keeps `release()` safe to call from a `finally` block.
	 *
	 * The semaphore cannot tell holders apart, so a *double* release by a holder
	 * that did acquire frees a slot that belongs to another holder. Call it
	 * exactly once per successful `acquire()`.
	 */
	public release(): void {
		if (this.#acquired <= 0) {
			return;
		}
		--this.#acquired;
		this.#flush();
	}

	#flush(): void {
		while (this.#acquired < this.#max && this.#queue.size > 0) {
			++this.#acquired;
			this.#queue.take()?.resolve();
		}
	}
}
