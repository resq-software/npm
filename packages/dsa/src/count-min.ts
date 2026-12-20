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

/**
 * @fileoverview Sub-linear-memory frequency estimator (count-min sketch) for
 * heavy-hitter detection, request-rate estimation, and log-rollup counts where
 * exact per-key counters are not affordable.
 *
 * @module @resq-systems/dsa/count-min
 */

import type { Probability } from "./schemas.js";

/** Largest value a `Uint32Array` lane can hold; counters saturate here. */
const UINT32_MAX = 0xffff_ffff;

/**
 * Sub-linear-memory frequency estimator.
 *
 * Estimates the number of times a string has been observed using
 * `O(width × depth)` memory regardless of the cardinality of the keyspace.
 * Estimates satisfy `estimate(x) ≥ trueCount(x)` and, with probability
 * `≥ 1 − delta`, `estimate(x) ≤ trueCount(x) + epsilon · totalCount`.
 *
 * Parameters:
 * - `width = ⌈ e / epsilon ⌉` (columns per row)
 * - `depth = ⌈ ln(1 / delta) ⌉`  (independent hash rows)
 *
 * @example
 * ```ts
 * const sketch = new CountMinSketch(0.001, 0.01); // ~2718 × 5
 * for (const ip of requests) sketch.increment(ip);
 * sketch.estimate("203.0.113.7"); // approximate count
 * ```
 */
export class CountMinSketch {
	readonly #table: Uint32Array[];
	readonly #width: number;
	readonly #depth: number;

	/**
	 * @param epsilon - Additive error bound as a branded {@link Probability}
	 *   in `(0, 1)`. Smaller ⇒ more memory, tighter estimates. Construct with
	 *   `toProbability(...)` so an out-of-range value is rejected at the type
	 *   level; the runtime check below still guards untrusted callers.
	 * @param delta - Probability that the error bound is exceeded, as a branded
	 *   {@link Probability} in `(0, 1)`. Smaller ⇒ more rows.
	 *
	 * @throws {RangeError} If either parameter is outside `(0, 1)`.
	 */
	constructor(epsilon: Probability, delta: Probability) {
		if (!(epsilon > 0 && epsilon < 1)) {
			throw new RangeError(`CountMinSketch: epsilon must be in (0, 1), got ${epsilon}`);
		}
		if (!(delta > 0 && delta < 1)) {
			throw new RangeError(`CountMinSketch: delta must be in (0, 1), got ${delta}`);
		}
		this.#width = Math.ceil(Math.E / epsilon);
		this.#depth = Math.ceil(Math.log(1 / delta));
		this.#table = Array.from({ length: this.#depth }, () => new Uint32Array(this.#width));
	}

	#hash(key: string, seed: number): number {
		let h = (2166136261 ^ seed) >>> 0;
		for (let i = 0; i < key.length; i++) {
			h ^= key.charCodeAt(i);
			h = Math.imul(h, 16777619) >>> 0;
		}
		return h % this.#width;
	}

	/**
	 * Add `count` to the running tally for `key`. Mutates the sketch in place.
	 *
	 * Counters live in unsigned 32-bit lanes and are clamped to
	 * `[0, 2³² − 1]` rather than wrapping: an increment **saturates** at the
	 * ceiling (so `estimate` never wraps to a small value, it simply stops
	 * growing) and a decrement **floors** at `0`. Once a counter has saturated,
	 * the `estimate ≥ trueCount` guarantee no longer holds for keys whose true
	 * count exceeds `2³² − 1`: the estimate is capped at that ceiling.
	 *
	 * @param key - The item being counted.
	 * @param count - Increment amount; defaults to `1`. Must be a finite
	 *   integer (`0` is a no-op); a fractional or non-finite value would
	 *   otherwise be silently truncated. Negative counts are permitted but break
	 *   the `estimate ≥ trueCount` guarantee (a shared lane can be decremented
	 *   below another key's true count).
	 * @throws {RangeError} If `count` is not a finite integer. The sketch is
	 *   left unchanged.
	 */
	increment(key: string, count = 1): void {
		if (!Number.isInteger(count)) {
			throw new RangeError(`CountMinSketch: count must be a finite integer, got ${count}`);
		}
		for (let i = 0; i < this.#depth; i++) {
			const row = this.#table[i]!;
			const idx = this.#hash(key, (i * 0x9e3779b9) >>> 0);
			row[idx] = Math.min(UINT32_MAX, Math.max(0, row[idx]! + count));
		}
	}

	/**
	 * @returns An over-estimate of the number of times `key` has been
	 *   incremented, capped at `2³² − 1`. Never returns less than the true count
	 *   while the true count is at most `2³² − 1` and only non-negative
	 *   increments were used; above that ceiling (saturation) or after negative
	 *   counts the guarantee does not hold.
	 */
	estimate(key: string): number {
		let min = Infinity;
		for (let i = 0; i < this.#depth; i++) {
			const v = this.#table[i]![this.#hash(key, (i * 0x9e3779b9) >>> 0)]!;
			if (v < min) min = v;
		}
		return min === Infinity ? 0 : min;
	}
}
