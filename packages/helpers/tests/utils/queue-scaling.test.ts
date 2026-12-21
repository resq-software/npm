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
 * Performance guards: draining a large backlog must stay linear.
 *
 * Both classes used to dequeue with `Array#shift`, which re-indexes the whole
 * array. On Node that made a drain quadratic: about 1.3 s for 50,000 entries and
 * 12 s for 200,000, against about 0.3 s for 200,000 with the head-index buffer.
 * The budget leaves a wide margin for slow CI runners and still fails the
 * quadratic version several times over.
 */

import { describe, expect, it } from "vitest";
import { ExecutionQueue } from "../../src/utils/execution-queue.js";
import { Semaphore } from "../../src/utils/semaphore.js";

/** Entries queued before the drain starts. */
const BACKLOG = 200_000;

/** Budget for draining the whole backlog, awaits included. */
const DRAIN_BUDGET_MS = 2_000;

describe("queue scaling", () => {
	it("Semaphore drains a large waiter backlog in linear time", { retry: 2 }, async () => {
		const gate = new Semaphore(1);
		let entered = 0;

		const started = performance.now();
		await Promise.all(
			Array.from({ length: BACKLOG }, async () => {
				await gate.acquire();
				entered += 1;
				gate.release();
			}),
		);
		const elapsed = performance.now() - started;

		expect(entered).toBe(BACKLOG);
		expect(elapsed).toBeLessThan(DRAIN_BUDGET_MS);
	});

	it("ExecutionQueue drains a large task backlog in linear time", { retry: 2 }, async () => {
		const queue = new ExecutionQueue();

		const started = performance.now();
		const results = await Promise.all(
			Array.from({ length: BACKLOG }, (_, index) => queue.push(() => index)),
		);
		const elapsed = performance.now() - started;

		expect(results[BACKLOG - 1]).toBe(BACKLOG - 1);
		expect(elapsed).toBeLessThan(DRAIN_BUDGET_MS);
	});
});
