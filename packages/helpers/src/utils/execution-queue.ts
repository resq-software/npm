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
 * @fileoverview `ExecutionQueue` — runs async tasks one at a time in FIFO order,
 * with an optional delay between tasks for rate limiting or flow control.
 *
 * @module @resq-systems/helpers/utils/execution-queue
 */

import { Fifo } from "./_fifo.js";
import { sleep } from "./control";

/**
 * A queue that executes tasks sequentially with optional delay between tasks.
 *
 * ExecutionQueue ensures that tasks are executed one at a time in the order they were added,
 * with an optional timeout delay between each task execution. This is useful for rate limiting,
 * preventing race conditions, or controlling the flow of asynchronous operations.
 *
 * @example
 * ```ts
 * // Create a queue with 100ms delay between tasks
 * const queue = new ExecutionQueue(100)
 *
 * // Add tasks to the queue
 * const result1 = await queue.push(() => fetch('/api/data'))
 * const result2 = await queue.push(async () => {
 *   const data = await processData()
 *   return data
 * })
 *
 * // Check if queue is empty
 * if (queue.isEmpty()) {
 *   console.log('All tasks completed')
 * }
 *
 * // Clean up
 * queue.close()
 * ```
 *
 * @internal
 */
export class ExecutionQueue {
	private readonly queue = new Fifo<() => Promise<unknown>>();
	private running = false;

	/**
	 * Creates a new ExecutionQueue.
	 *
	 * Creates a new execution queue that will process tasks sequentially.
	 * If a timeout is provided, there will be a delay between each task execution,
	 * which is useful for rate limiting or controlling execution flow.
	 *
	 * @param timeout - Optional delay in milliseconds between task executions.
	 * @example
	 * ```ts
	 * // Create queue without delay
	 * const fastQueue = new ExecutionQueue()
	 *
	 * // Create queue with 500ms delay between tasks
	 * const slowQueue = new ExecutionQueue(500)
	 * ```
	 */
	constructor(private readonly timeout?: number) {}

	/**
	 * Checks if the queue is empty and not currently running a task.
	 *
	 * Determines whether the execution queue has completed all tasks and is idle.
	 * Returns true only when there are no pending tasks in the queue AND no task is currently being executed.
	 *
	 * @returns True if the queue has no pending tasks and is not currently executing
	 * @example
	 * ```ts
	 * const queue = new ExecutionQueue()
	 *
	 * console.log(queue.isEmpty()) // true - queue is empty
	 *
	 * queue.push(() => console.log('task'))
	 * console.log(queue.isEmpty()) // false - task is running/pending
	 * ```
	 */
	isEmpty() {
		return this.queue.size === 0 && !this.running;
	}

	private async run() {
		if (this.running) return;
		try {
			this.running = true;
			for (let task = this.queue.take(); task !== undefined; task = this.queue.take()) {
				await task();
				if (this.timeout) {
					await sleep(this.timeout);
				}
			}
		} finally {
			// Tasks are wrapped so they never throw here, but the finally guard
			// still resets `running` even if that assumption ever breaks.
			this.running = false;
		}
	}

	/**
	 * Adds a task to the queue and returns a promise that resolves with the task's result.
	 *
	 * Enqueues a task for sequential execution. The task will be executed after all
	 * previously queued tasks have completed. If a timeout was specified in the constructor,
	 * there will be a delay between this task and the next one.
	 *
	 * A failing task never strands the queue: whether `task` throws synchronously
	 * or its promise rejects, only that task's returned promise rejects (with the
	 * thrown value) and the queue proceeds to the next task. Failure is surfaced as
	 * a rejected promise, not a synchronous throw from `push`.
	 *
	 * @param task - The function to execute (can be sync or async)
	 * @returns Promise that resolves with the task's return value, or rejects with
	 *   whatever `task` threw / rejected with.
	 * @example
	 * ```ts
	 * const queue = new ExecutionQueue(100)
	 *
	 * // Add async task
	 * const result = await queue.push(async () => {
	 *   const response = await fetch('/api/data')
	 *   return response.json()
	 * })
	 *
	 * // Add sync task
	 * const number = await queue.push(() => 42)
	 * ```
	 */
	async push<T>(task: () => T): Promise<Awaited<T>> {
		return new Promise<Awaited<T>>((resolve, reject) => {
			this.queue.push(() => {
				try {
					// A synchronous throw from `task()` must reject this promise
					// rather than propagate out of `run()` and strand the rest of
					// the queue. Async rejections are handled by `.catch(reject)`.
					return Promise.resolve(task()).then(resolve).catch(reject);
				} catch (error) {
					reject(error);
					return Promise.resolve();
				}
			});
			this.run();
		});
	}

	/**
	 * Clears all pending tasks from the queue.
	 *
	 * Immediately removes all pending tasks from the queue. Any currently
	 * running task will complete normally, but no additional tasks will be executed.
	 * This method does not wait for the current task to finish.
	 *
	 * Discarded tasks are dropped without settling: the promise returned by the
	 * `push` that enqueued each cleared task never resolves nor rejects, so any
	 * `await` on it hangs forever. Only call `close()` when those pending results
	 * are known to be unawaited.
	 *
	 * @example
	 * ```ts
	 * const queue = new ExecutionQueue()
	 *
	 * // Add several tasks
	 * queue.push(() => console.log('task 1'))
	 * queue.push(() => console.log('task 2'))
	 * queue.push(() => console.log('task 3'))
	 *
	 * // Clear all pending tasks
	 * queue.close()
	 * // Only 'task 1' will execute if it was already running
	 * ```
	 */
	close() {
		this.queue.clear();
	}
}
