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
 * @fileoverview `Timers` — tracks timeouts, intervals, and animation frames by
 * named context so they can be disposed together, preventing leaks.
 *
 * @module @resq-systems/helpers/utils/timers
 */

/* eslint-disable tldraw/no-restricted-properties */

/**
 * A utility class for managing timeouts, intervals, and animation frames with context-based organization and automatic cleanup.
 * Helps prevent memory leaks by organizing timers into named contexts that can be cleared together.
 *
 * Browser-only: schedules through `window.setTimeout` / `window.setInterval` /
 * `window.requestAnimationFrame`, so it requires a `window` global. Each schedule
 * call mutates the instance's internal per-context registries; {@link dispose} and
 * {@link disposeAll} cancel and forget them.
 * @example
 * ```ts
 * const timers = new Timers()
 *
 * // Set timers with context organization
 * timers.setTimeout('ui', () => console.log('Auto save'), 5000)
 * timers.setInterval('ui', () => console.log('Refresh'), 1000)
 * timers.requestAnimationFrame('ui', () => console.log('Render'))
 *
 * // Clear all timers for a context
 * timers.dispose('ui')
 *
 * // Or get context-bound functions
 * const uiTimers = timers.forContext('ui')
 * uiTimers.setTimeout(() => console.log('Contextual timeout'), 1000)
 * ```
 * @public
 */
export class Timers {
	private timeouts = new Map<string, Set<number>>();
	private intervals = new Map<string, Set<number>>();
	private rafs = new Map<string, Set<number>>();

	/**
	 * Creates a new Timers instance with bound methods for safe callback usage.
	 * @example
	 * ```ts
	 * const timers = new Timers()
	 * // Methods are pre-bound, safe to use as callbacks
	 * element.addEventListener('click', timers.dispose)
	 * ```
	 */
	constructor() {
		this.setTimeout = this.setTimeout.bind(this);
		this.setInterval = this.setInterval.bind(this);
		this.requestAnimationFrame = this.requestAnimationFrame.bind(this);
		this.dispose = this.dispose.bind(this);
	}

	/**
	 * Creates a timeout that will be tracked under the specified context.
	 * @param contextId - The context identifier to group this timer under.
	 * @param handler - The function to execute when the timeout expires.
	 * @param timeout - The delay in milliseconds (default: 0).
	 * @param args - Additional arguments to pass to the handler.
	 * @returns The timer ID that can be used with clearTimeout.
	 * @example
	 * ```ts
	 * const timers = new Timers()
	 * const id = timers.setTimeout('autosave', () => save(), 5000)
	 * // Timer will be automatically cleared when 'autosave' context is disposed
	 * ```
	 * @public
	 */
	setTimeout(
		contextId: string,
		handler: TimerHandler,
		timeout?: number,
		...args: unknown[]
	): number {
		// String handlers are evaluated by the host and cannot be wrapped; their
		// id stays tracked until dispose.
		let id = 0;
		const tracked =
			typeof handler === "function"
				? (...a: unknown[]) => {
						this.forget(this.timeouts, contextId, id);
						return handler(...a);
					}
				: handler;
		id = window.setTimeout(tracked, timeout, ...args);
		this.track(this.timeouts, contextId, id);
		return id;
	}

	/**
	 * Creates an interval that will be tracked under the specified context.
	 * @param contextId - The context identifier to group this timer under.
	 * @param handler - The function to execute repeatedly.
	 * @param timeout - The delay in milliseconds between executions (default: 0).
	 * @param args - Additional arguments to pass to the handler.
	 * @returns The interval ID that can be used with clearInterval.
	 * @example
	 * ```ts
	 * const timers = new Timers()
	 * const id = timers.setInterval('refresh', () => updateData(), 1000)
	 * // Interval will be automatically cleared when 'refresh' context is disposed
	 * ```
	 * @public
	 */
	setInterval(
		contextId: string,
		handler: TimerHandler,
		timeout?: number,
		...args: unknown[]
	): number {
		const id = window.setInterval(handler, timeout, ...args);
		this.track(this.intervals, contextId, id);
		return id;
	}

	/**
	 * Requests an animation frame that will be tracked under the specified context.
	 * @param contextId - The context identifier to group this animation frame under.
	 * @param callback - The function to execute on the next animation frame.
	 * @returns The request ID that can be used with cancelAnimationFrame.
	 * @example
	 * ```ts
	 * const timers = new Timers()
	 * const id = timers.requestAnimationFrame('render', () => draw())
	 * // Animation frame will be automatically cancelled when 'render' context is disposed
	 * ```
	 * @public
	 */
	requestAnimationFrame(contextId: string, callback: FrameRequestCallback): number {
		let id = 0;
		id = window.requestAnimationFrame((time) => {
			this.forget(this.rafs, contextId, id);
			callback(time);
		});
		this.track(this.rafs, contextId, id);
		return id;
	}

	/** Records `id` under `contextId` in place (O(1), no array copy). */
	private track(registry: Map<string, Set<number>>, contextId: string, id: number): void {
		const ids = registry.get(contextId);
		if (ids) ids.add(id);
		else registry.set(contextId, new Set([id]));
	}

	/** Forgets a fired one-shot id, dropping the context entry once empty. */
	private forget(registry: Map<string, Set<number>>, contextId: string, id: number): void {
		const ids = registry.get(contextId);
		if (!ids) return;
		ids.delete(id);
		if (ids.size === 0) registry.delete(contextId);
	}

	/**
	 * Disposes of all timers associated with the specified context.
	 * Clears all timeouts, intervals, and animation frames for the given context ID.
	 * @param contextId - The context identifier whose timers should be cleared.
	 * @example
	 * ```ts
	 * const timers = new Timers()
	 * timers.setTimeout('ui', () => console.log('timeout'), 1000)
	 * timers.setInterval('ui', () => console.log('interval'), 500)
	 *
	 * // Clear all 'ui' context timers
	 * timers.dispose('ui')
	 * ```
	 * @public
	 */
	dispose(contextId: string) {
		this.timeouts.get(contextId)?.forEach((id) => clearTimeout(id));
		this.intervals.get(contextId)?.forEach((id) => clearInterval(id));
		this.rafs.get(contextId)?.forEach((id) => cancelAnimationFrame(id));

		this.timeouts.delete(contextId);
		this.intervals.delete(contextId);
		this.rafs.delete(contextId);
	}

	/**
	 * Disposes of all timers across all contexts.
	 * Clears every timeout, interval, and animation frame managed by this instance.
	 *
	 * Visits every context present in any of the timeout, interval, or animation
	 * frame registries, including contexts that registered only intervals or
	 * animation frames.
	 * @example
	 * ```ts
	 * const timers = new Timers()
	 * timers.setTimeout('ui', () => console.log('ui'), 1000)
	 * timers.setTimeout('background', () => console.log('bg'), 2000)
	 *
	 * // Clear everything
	 * timers.disposeAll()
	 * ```
	 * @public
	 */
	disposeAll() {
		const contextIds = new Set([
			...this.timeouts.keys(),
			...this.intervals.keys(),
			...this.rafs.keys(),
		]);
		for (const contextId of contextIds) {
			this.dispose(contextId);
		}
	}

	/**
	 * Returns an object with timer methods bound to a specific context.
	 * Convenient for getting context-specific timer functions without repeatedly passing the contextId.
	 * @param contextId - The context identifier to bind the returned methods to.
	 * @returns An object with setTimeout, setInterval, requestAnimationFrame, and dispose methods bound to the context.
	 * @example
	 * ```ts
	 * const timers = new Timers()
	 * const uiTimers = timers.forContext('ui')
	 *
	 * // These are equivalent to calling timers.setTimeout('ui', ...)
	 * uiTimers.setTimeout(() => console.log('timeout'), 1000)
	 * uiTimers.setInterval(() => console.log('interval'), 500)
	 * uiTimers.requestAnimationFrame(() => console.log('frame'))
	 *
	 * // Dispose only this context
	 * uiTimers.dispose()
	 * ```
	 * @public
	 */
	forContext(contextId: string) {
		return {
			setTimeout: (handler: TimerHandler, timeout?: number, ...args: unknown[]) =>
				this.setTimeout(contextId, handler, timeout, ...args),
			setInterval: (handler: TimerHandler, timeout?: number, ...args: unknown[]) =>
				this.setInterval(contextId, handler, timeout, ...args),
			requestAnimationFrame: (callback: FrameRequestCallback) =>
				this.requestAnimationFrame(contextId, callback),
			dispose: () => this.dispose(contextId),
		};
	}
}
