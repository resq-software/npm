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
 * @fileoverview Inlined type guards, a logger stub, and small FIFO/timed-task
 * helpers. These are minimal copies of monorepo utilities so the package keeps
 * its zero-dependency guarantee rather than importing `@resq-systems/helpers`.
 *
 * @module @resq-systems/decorators/_utils
 */

//#region Type Guards

/**
 * Narrow `value` to a thenable (native `Promise` or a duck-typed then-able).
 *
 * @param value - The value to test.
 * @returns `true` when `value` exposes a callable `then`.
 */
export const isPromise = (value: unknown): value is Promise<unknown> =>
	value instanceof Promise ||
	(typeof value === "object" &&
		value !== null &&
		"then" in value &&
		typeof (value as { then: unknown }).then === "function");

/** Narrow `value` to any callable. */
export const isFunction = (value: unknown): value is (...args: unknown[]) => unknown =>
	typeof value === "function";

/** Narrow `value` to a real number, excluding `NaN`. */
export const isNumber = (value: unknown): value is number =>
	typeof value === "number" && !Number.isNaN(value);

/** Narrow `value` to a string. */
export const isString = (value: unknown): value is string => typeof value === "string";

//#endregion

//#region Memoization Keys

const TAG = "\u0000";
const functionIds = new WeakMap<object, number>();
let nextFunctionId = 0;

/**
 * Replacer for {@link defaultMemoKey}: tags values that `JSON.stringify` would
 * collapse or throw on (`undefined`, `NaN`, `±Infinity`, `bigint`, symbols,
 * functions). Real strings that begin with the tag marker are escaped by doubling
 * it, so the encoding stays injective.
 */
const keyReplacer = (_key: string, value: unknown): unknown => {
	// `JSON.stringify` unboxes `String`/`Number` wrapper objects *after* the
	// replacer runs, which would let a boxed reserved string impersonate a tag (and
	// a boxed `NaN` impersonate `null`). Unbox here so the primitive rules apply.
	if (value instanceof String || value instanceof Number) {
		return keyReplacer(_key, value.valueOf());
	}
	switch (typeof value) {
		case "undefined":
			return `${TAG}undefined`;
		case "number":
			return Number.isFinite(value) ? value : `${TAG}num:${String(value)}`;
		case "bigint":
			return `${TAG}bigint:${value.toString()}`;
		case "symbol":
			return `${TAG}symbol:${String(value)}`;
		case "function": {
			let id = functionIds.get(value);
			if (id === undefined) {
				id = nextFunctionId++;
				functionIds.set(value, id);
			}
			return `${TAG}fn:${id}`;
		}
		case "string":
			return value.startsWith(TAG) ? `${TAG}${value}` : value;
		default:
			return value;
	}
};

/**
 * Build the default memoization key for an argument list: a type-aware
 * `JSON.stringify` that keeps `null`, `undefined`, `NaN`, `Infinity`,
 * `-Infinity`, bigints and functions distinct (plain `JSON.stringify` maps the
 * first five of these to `null` or throws). Functions are keyed by identity;
 * symbols by their description, so distinct symbols sharing a description still
 * collide — supply a `keyResolver` for those.
 *
 * @param args - The call arguments.
 * @returns A string key.
 * @throws {TypeError} When the arguments contain a circular reference.
 */
export const defaultMemoKey = (args: readonly unknown[]): string =>
	JSON.stringify(args, keyReplacer);

//#endregion

//#region Detached Hooks

/**
 * Invoke a fire-and-forget hook so its failure can never alter the outcome of the
 * call that triggered it.
 *
 * Both failure shapes, a synchronous throw and a rejection of a returned
 * thenable, are reported to `console.error` and otherwise contained: the
 * decorated method still runs and returns normally. Nothing is re-raised,
 * because an unobserved rejection is an `unhandledRejection`, which terminates
 * Node 15+ and Bun by default; one broken logging hook must not take the process
 * down. Effectful: runs `hook` synchronously.
 *
 * @param hook - The hook to run, already bound to its receiver.
 */
export const runDetached = (hook: () => unknown): void => {
	try {
		// Thenable inspection reads `then`, which may be a throwing getter, so it
		// stays inside the containment boundary with the hook call itself.
		containRejection(hook());
	} catch (error) {
		reportDetachedFailure(error);
	}
};

/**
 * Report, rather than leave unhandled, the rejection of a value nobody awaits.
 * Non-thenables are ignored. Reading `then` may throw; that throw propagates to
 * the caller (use {@link runDetached} to contain it as well).
 *
 * @param result - A value that may be a thenable.
 */
export const containRejection = (result: unknown): void => {
	if (isPromise(result)) {
		// `Promise.resolve` adopts duck-typed thenables too, and turns a `then`
		// that throws into a rejection instead of a synchronous throw.
		Promise.resolve(result).then(undefined, reportDetachedFailure);
	}
};

/**
 * Report a fire-and-forget hook failure without ever throwing, so the report
 * itself cannot alter the decorated call or become an unhandled rejection.
 *
 * @param error - What the hook threw or rejected with.
 */
const reportDetachedFailure = (error: unknown): void => {
	try {
		console.error(
			"[decorators] fire-and-forget hook failed; the decorated call was unaffected",
			error,
		);
	} catch {
		// Nowhere left to report: a throwing console must not break the caller.
	}
};

//#endregion

//#region Logger

/** Minimal console-backed logger so decorators can report without a dependency. */
export const logger = {
	/**
	 * Log an informational message, appending JSON-encoded `data` when present.
	 *
	 * Writes one line to `console.info` (stdout) — an I/O side effect, not a pure
	 * call. `data` is serialized with `JSON.stringify`, so a circular reference or
	 * a `BigInt` value in it makes the call throw.
	 *
	 * @param message - The human-readable message.
	 * @param data - Optional structured context to serialize alongside `message`.
	 * @throws {TypeError} If `data` cannot be JSON-serialized (circular reference
	 *   or `BigInt` value).
	 */
	info(message: string, data?: Record<string, unknown>): void {
		const suffix = data ? ` ${JSON.stringify(data)}` : "";
		console.info(`INFO [decorators] ${message}${suffix}`);
	},
};

//#endregion

//#region Queue

interface QueueNode<T> {
	next: QueueNode<T> | null;
	value: T;
}

/** A minimal linked-list FIFO queue with O(1) enqueue and dequeue. */
export class Queue<T> {
	private firstItem: QueueNode<T> | null = null;
	private lastItem: QueueNode<T> | null = null;
	private size = 0;

	/** Return the number of queued items. */
	public getSize(): number {
		return this.size;
	}

	/** Return `true` when the queue holds no items. */
	public isEmpty(): boolean {
		return this.size === 0;
	}

	/**
	 * Append an item to the tail of the queue.
	 *
	 * Mutates the queue in place: links a new node at the tail and increments the
	 * size. Not idempotent — each call adds a distinct entry, duplicates included.
	 *
	 * @param item - The value to enqueue.
	 */
	public enqueue(item: T): void {
		const newItem: QueueNode<T> = { next: null, value: item };
		if (this.isEmpty()) {
			this.firstItem = newItem;
			this.lastItem = newItem;
		} else {
			if (this.lastItem) {
				this.lastItem.next = newItem;
			}
			this.lastItem = newItem;
		}
		this.size += 1;
	}

	/**
	 * Remove and return the item at the head of the queue.
	 *
	 * Mutates the queue in place: unlinks the head node and decrements the size.
	 * Signals emptiness by returning the sentinel `null` rather than throwing, so
	 * a stored `null` value is indistinguishable from "empty" — do not enqueue
	 * `null` if you rely on the return to detect drain.
	 *
	 * @returns The dequeued item, or `null` when the queue is empty.
	 */
	public dequeue(): T | null {
		let removedItem: T | null = null;
		if (!this.isEmpty() && this.firstItem) {
			removedItem = this.firstItem.value;
			this.firstItem = this.firstItem.next;
			this.size -= 1;
		}
		return removedItem;
	}
}

//#endregion

//#region Task Scheduler

/** The longest delay `setTimeout` honours (2^31 - 1 ms, about 24.8 days). */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

/**
 * Reject a TTL that cannot be scheduled. A non-finite delay produces a task whose
 * due time never satisfies the drain condition, so the timer would re-arm forever
 * and the entry would never expire.
 *
 * @param ttl - The delay in milliseconds.
 * @param label - Option name used in the error message.
 * @throws {RangeError} When `ttl` is `NaN` or infinite.
 */
export const assertFiniteTtl = (ttl: number, label = "expirationTimeMs"): void => {
	if (typeof ttl !== "number" || !Number.isFinite(ttl)) {
		throw new RangeError(
			`${label} must be a finite number of milliseconds, received ${String(ttl)}`,
		);
	}
};

/**
 * Let the process exit while `handle` is pending, where the runtime supports it
 * (Node and Bun timers have `unref`; browser timer ids are numbers and need nothing).
 *
 * @param handle - A value returned by `setTimeout`.
 */
export const unrefTimer = (handle: unknown): void => {
	if (
		typeof handle === "object" &&
		handle !== null &&
		"unref" in handle &&
		typeof handle.unref === "function"
	) {
		handle.unref();
	}
};

/** Options for {@link TaskExec}. */
export interface TaskExecOptions {
	/**
	 * Don't keep the process alive just for these tasks: for housekeeping that is
	 * pointless once nothing else is running. Defaults to `false`.
	 */
	readonly unref?: boolean;
}

interface TimedTask {
	func: (...args: unknown[]) => unknown;
	execTime: number;
	/** Insertion order, so tasks due at the same instant fire first-in first-out. */
	seq: number;
}

/** Whether `a` must fire before `b`: earlier due time, then earlier insertion. */
const dueBefore = (a: TimedTask, b: TimedTask): boolean =>
	a.execTime < b.execTime || (a.execTime === b.execTime && a.seq < b.seq);

/**
 * A minimal timer-backed scheduler that fires queued tasks in due-time order,
 * keeping a single active `setTimeout` for the nearest pending task.
 *
 * Pending tasks live in a binary min-heap ordered by `(execTime, insertion order)`,
 * so scheduling and firing are O(log n) each. Scheduling one task per cached entry
 * (as TTL memoization does) therefore stays near-linear overall.
 */
export class TaskExec {
	private readonly tasks: TimedTask[] = [];
	private handler: ReturnType<typeof setTimeout> | undefined;
	private nextSeq = 0;
	private readonly unref: boolean;

	/** @param options - See {@link TaskExecOptions}. */
	constructor(options: TaskExecOptions = {}) {
		this.unref = options.unref ?? false;
	}

	/**
	 * Schedule `func` to run after `ttl` milliseconds.
	 *
	 * Effectful: reads the wall clock (`Date.now`), pushes onto the internal
	 * min-heap, and arms a single `setTimeout` for the nearest due task
	 * (rescheduling the shared timer). `ttl` is a relative delay in milliseconds
	 * from the moment of the call, not an absolute timestamp. Tasks fire in
	 * due-time order regardless of insertion order; ties fire in insertion order.
	 *
	 * @param func - The callback to run once its delay elapses.
	 * @param ttl - Delay before execution, in milliseconds from now.
	 * @throws {RangeError} When `ttl` is not a finite number.
	 */
	exec(func: (...args: unknown[]) => unknown, ttl: number): void {
		assertFiniteTtl(ttl, "ttl");
		this.push({ func, execTime: Date.now() + ttl, seq: this.nextSeq++ });
		this.handleNext();
	}

	private push(task: TimedTask): void {
		const heap = this.tasks;
		let i = heap.length;
		heap.push(task);
		while (i > 0) {
			const parent = (i - 1) >> 1;
			const up = heap[parent]!;
			if (!dueBefore(task, up)) break;
			heap[i] = up;
			i = parent;
		}
		heap[i] = task;
	}

	private pop(): TimedTask | undefined {
		const heap = this.tasks;
		const top = heap[0];
		const last = heap.pop();
		if (last === undefined || heap.length === 0) return top;
		let i = 0;
		for (;;) {
			const left = 2 * i + 1;
			if (left >= heap.length) break;
			const right = left + 1;
			const child = right < heap.length && dueBefore(heap[right]!, heap[left]!) ? right : left;
			if (!dueBefore(heap[child]!, last)) break;
			heap[i] = heap[child]!;
			i = child;
		}
		heap[i] = last;
		return top;
	}

	private handleNext(): void {
		if (!this.tasks.length) return;
		const { execTime } = this.tasks[0]!;
		// A longer delay would fire after 1 ms instead (and warn), so a far-off task waits
		// in chunks: the timer fires with nothing due and re-arms for the rest.
		this.execNext(Math.min(Math.max(execTime - Date.now(), 0), MAX_TIMER_DELAY_MS));
	}

	private execNext(ttl: number): void {
		clearTimeout(this.handler);
		this.handler = setTimeout(() => {
			// Drain every task already due, not just the head: entries scheduled for the
			// same instant would otherwise each wait one extra timer hop and outlive
			// their TTL. A throwing task must not strand the tasks behind it, so every
			// due task runs; the first error is rethrown once the drain finishes (it
			// still surfaces as an uncaught error rather than being swallowed). `finally`
			// re-arms the timer for whatever is still pending.
			const failures: unknown[] = [];
			try {
				const now = Date.now();
				while (this.tasks.length && this.tasks[0]!.execTime <= now) {
					try {
						this.pop()!.func();
					} catch (error) {
						failures.push(error);
					}
				}
			} finally {
				this.handleNext();
			}
			if (failures.length > 0) throw failures[0];
		}, ttl);
		if (this.unref) unrefTimer(this.handler);
	}
}

//#endregion
