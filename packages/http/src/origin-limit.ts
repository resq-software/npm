/**
 * Copyright 2026 ResQ Systems, Inc.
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
 * A per-origin limit: caps how many attempts every call given it has in flight
 * to one origin at a time, with one `Semaphore` per origin, and how many may
 * wait for a permit. A permit covers one attempt (its redirect hops and the
 * body read included) and is released before the backoff sleep.
 *
 * The state lives in this process: a limit is not shared across processes or
 * machines.
 *
 * @module @resq-systems/http/origin-limit
 */

import { type Brand, unsafeBrand } from "@resq-systems/types";
import { Effect, Exit, Scope, Semaphore } from "effect";
import { describeValue, readPolicyOptions } from "./policy-options.js";

//#region Types

/** What {@link originLimit} accepts. */
export interface OriginLimitOptions {
	/**
	 * The most attempts in flight to one origin at a time, across every call
	 * given the limit. A positive integer.
	 */
	readonly concurrency: number;
	/**
	 * The most calls that may wait for a permit to one origin. Once
	 * `concurrency + maxQueue` calls hold or wait for one, a call is refused at
	 * once as `rejected` with reason `concurrency-limited`, so waiting is bounded
	 * even without a `deadline`. A non-negative integer (`0` refuses instead of
	 * waiting), or `Infinity` for no bound.
	 * @default 1000
	 */
	readonly maxQueue?: number;
}

/** The fields of an {@link OriginLimit}, as {@link originLimit} resolved them. */
export interface OriginLimitFields {
	/** See {@link OriginLimitOptions.concurrency}. */
	readonly concurrency: number;
	/** See {@link OriginLimitOptions.maxQueue}. */
	readonly maxQueue: number;
}

/**
 * A per-origin limit made by {@link originLimit}. Give it as the `originLimit`
 * option of every call that should share it, or once as a `makeFetcher`
 * default. Branded, so an object with the same fields does not type-check as
 * one; at run time, anything {@link originLimit} did not make fails pre-flight.
 *
 * - **A permit covers one attempt**: its redirect hops and the body read
 *   included, so a slow body holds it, and it is released when the attempt
 *   ends, before the backoff sleep. Within an attempt the permit comes first,
 *   then `onAttempt`, then the send.
 * - **Keyed by the first request's origin.** Redirect hops to other origins
 *   are not limited (the permit for the first origin is held through them).
 * - **Waiting counts against `deadline`**, not `timeout`, and ends with the
 *   signal or an interruption like the rest of the call.
 * - **Bounded waiting.** Past `concurrency + maxQueue` calls holding or waiting
 *   for a permit to one origin, a call fails at once as `rejected` with reason
 *   `concurrency-limited`, never retried. That refusal fires only `onError` and
 *   `onSettled`, with the attempt that was about to start; a retry it refuses
 *   gives back its `retryBudget` token.
 * - **Admission comes at the attempt.** A retry takes its permit when its
 *   attempt starts, after `onAttemptError` (`willRetry: true`) and `onRetry`
 *   have announced it, so a retry refused, or ended while it waits, was
 *   announced but never sent; `onSettled`'s `attempts` counts it.
 * - **`onAttempt` runs under the permit.** A call that hook awaits to the same
 *   origin through the same limit needs a second permit, and with every permit
 *   held that way it never gets one: only the deadline, the signal or an
 *   interruption ends the wait. Give such calls their own limit, or none.
 */
export type OriginLimit = Brand<OriginLimitFields, "OriginLimit">;

//#endregion

//#region Construction

const DEFAULT_MAX_QUEUE = 1_000;

const FIELDS: ReadonlyArray<keyof OriginLimitOptions> = ["concurrency", "maxQueue"];

/** One origin's permits, and how many calls hold or wait for one. */
interface OriginEntry {
	readonly semaphore: Semaphore.Semaphore;
	users: number;
}

/** The origins a limit is tracking: only those with a call holding or waiting for a permit. */
interface OriginLimitState {
	readonly origins: Map<string, OriginEntry>;
}

/**
 * Each limit's state, keyed by the limit itself, so only an object
 * {@link originLimit} made is a limit: a look-alike has no entry.
 */
const STATE = new WeakMap<object, OriginLimitState>();

/**
 * Makes a per-origin limit that calls share to cap how many attempts they have
 * in flight to each origin. See {@link OriginLimit} for what a permit covers.
 *
 * ```ts
 * const limit = originLimit({ concurrency: 8 });
 * const api = makeFetcher({ originLimit: limit });
 * ```
 *
 * @param options - The limit's `concurrency` and `maxQueue` (see
 *   {@link OriginLimitOptions}).
 * @throws A `TypeError` naming the field when `options` is not an object (or
 *   one that cannot be read), names a field it does not know, or holds one that
 *   cannot be read, a `concurrency` that is not a positive integer, or a
 *   `maxQueue` that is neither a non-negative integer nor `Infinity`. A field
 *   that could not be read is kept as the `cause`.
 */
export const originLimit = (options: OriginLimitOptions): OriginLimit => {
	const field = readPolicyOptions("originLimit", options, FIELDS);
	const concurrency = field("concurrency");
	if (typeof concurrency !== "number" || !Number.isSafeInteger(concurrency) || concurrency < 1) {
		throw new TypeError(
			`originLimit: invalid option "concurrency": expected a positive integer, got ${describeValue(concurrency)}`,
		);
	}
	const maxQueueValue = field("maxQueue");
	const maxQueue = maxQueueValue === undefined ? DEFAULT_MAX_QUEUE : maxQueueValue;
	if (
		typeof maxQueue !== "number" ||
		!(maxQueue === Number.POSITIVE_INFINITY || (Number.isSafeInteger(maxQueue) && maxQueue >= 0))
	) {
		throw new TypeError(
			`originLimit: invalid option "maxQueue": expected a non-negative integer or Infinity, got ${describeValue(maxQueue)}`,
		);
	}
	// Branded here, the one place a limit is made; `STATE` is what pre-flight
	// checks at run time.
	const limit = unsafeBrand<"OriginLimit", OriginLimitFields>(
		Object.freeze({ concurrency, maxQueue }),
	);
	STATE.set(limit, { origins: new Map() });
	return limit;
};

//#endregion

//#region Use

/** Whether `value` is a limit {@link originLimit} made. */
export const isOriginLimit = (value: unknown): value is OriginLimit =>
	typeof value === "object" && value !== null && STATE.has(value);

/**
 * Checks the `originLimit` option.
 *
 * @param value - The option as passed; `undefined` means "no limit".
 * @returns A message naming the option and what it got, or `undefined` when the
 *   value is absent or a limit.
 * @internal
 */
export const findInvalidOriginLimit = (value: unknown): string | undefined =>
	value === undefined || isOriginLimit(value)
		? undefined
		: `Invalid option "originLimit": expected a limit made by originLimit(), got ${describeValue(value)}`;

/** The limit's state. Only called with a limit pre-flight accepted. */
const stateOf = (limit: OriginLimit): OriginLimitState => {
	const state = STATE.get(limit);
	if (state === undefined) throw new TypeError("originLimit: not a limit made by originLimit()");
	return state;
};

/**
 * How many origins `limit` is tracking: those with a call holding or waiting
 * for a permit. An origin is forgotten once its last call leaves, so a limit
 * used with many origins does not grow without bound.
 *
 * @internal
 */
export const trackedOrigins = (limit: OriginLimit): number => stateOf(limit).origins.size;

/**
 * Runs `effect` holding a permit to `origin`, waiting for one if none is free.
 *
 * The wait is interruptible (the deadline, the signal, the caller), and the
 * permit is always released when `effect` ends, however it ends, unless
 * `keepUntil` is given and `effect` succeeds: the permit is then held until
 * that scope closes (`withResponse`, whose connection stays open while its
 * callback runs). Once `concurrency + maxQueue` calls hold or wait for a
 * permit to `origin`, the call does not wait: it runs `refused` instead.
 *
 * @param limit - A limit pre-flight accepted.
 * @param origin - The key: the first request's origin.
 * @param refused - What a refused call fails with.
 * @param effect - The attempt to run under the permit.
 * @param keepUntil - Where a successful attempt's permit is released, if not
 *   when the attempt ends.
 * @internal
 */
export const withOriginPermit = <A, E, R, E2>(
	limit: OriginLimit,
	origin: string,
	refused: Effect.Effect<never, E2>,
	effect: Effect.Effect<A, E, R>,
	keepUntil?: Scope.Scope,
): Effect.Effect<A, E | E2, R> =>
	// The count goes up and its decrement is armed in one uninterruptible step,
	// so an interruption cannot leave a call counted that has gone.
	Effect.uninterruptibleMask((restore) =>
		Effect.suspend((): Effect.Effect<A, E | E2, R> => {
			const { origins } = stateOf(limit);
			let entry = origins.get(origin);
			if (entry === undefined) {
				entry = { semaphore: Semaphore.makeUnsafe(limit.concurrency), users: 0 };
				origins.set(origin, entry);
			}
			const current = entry;
			if (current.users >= limit.concurrency + limit.maxQueue) return refused;
			current.users += 1;
			const leave = Effect.sync(() => {
				current.users -= 1;
				if (current.users === 0 && origins.get(origin) === current) origins.delete(origin);
			});
			if (keepUntil === undefined) {
				return restore(current.semaphore.withPermit(effect)).pipe(Effect.ensuring(leave));
			}
			const release = Effect.andThen(current.semaphore.release(1), leave);
			// Only the wait for the permit and the attempt are interruptible: once
			// the permit is taken, it is either released or handed to `keepUntil`.
			return Effect.matchCauseEffect(restore(current.semaphore.take(1)), {
				onFailure: (cause): Effect.Effect<never, E | E2> =>
					Effect.andThen(leave, Effect.failCause(cause)),
				onSuccess: () =>
					Effect.flatMap(Effect.exit(restore(effect)), (exit) =>
						Exit.isSuccess(exit)
							? Effect.andThen(Scope.addFinalizer(keepUntil, release), exit)
							: Effect.andThen(release, exit),
					),
			});
		}),
	);

//#endregion
