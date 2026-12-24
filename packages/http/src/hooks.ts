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
 * Runs the hooks that only observe a call (`onAttempt`, `onAttemptError`,
 * `onRetry`, `onSettled` and `onError`) so that nothing they do changes its
 * outcome: a throw, a rejected promise, a failed Effect and a defect are all
 * caught and recorded on the current span by the hook's name alone, since the
 * failure itself can quote a response body. An interruption is never caught:
 * the deadline, the signal and the caller can always end a hook. A throw from
 * `retryOn` is recorded the same way
 * ({@link recordHookFailure}).
 *
 * @module
 * @internal
 */

import { Cause, Clock, Effect, Exit, Fiber, Option } from "effect";
import { withCallerTracing } from "./tracing.js";

//#region Types

/**
 * The hooks run through {@link runObserver}.
 *
 * @internal
 */
export type ObserverName = "onAttempt" | "onAttemptError" | "onRetry" | "onSettled" | "onError";

/**
 * Every name a hook failure is recorded under: the observers, and `retryOn`,
 * whose throw is isolated too.
 *
 * @internal
 */
export type HookName = ObserverName | "retryOn";

/**
 * How {@link runObserver} runs one hook.
 *
 * @internal
 */
export interface ObserverRun {
	/**
	 * Bounds the wait for what the hook returns. When it cuts the wait short,
	 * the hook's fiber is interrupted in the background, as when the caller
	 * interrupts the call. The hook has always been started by then, so its
	 * synchronous part runs whatever the bound. Defaults to waiting until the
	 * hook ends.
	 */
	readonly limitWait?: (wait: Effect.Effect<void>) => Effect.Effect<void>;
	/**
	 * Whether a failure is recorded on the current span (default `true`). Off
	 * where the call has no span of its own, so the mark does not land on a span
	 * of the caller's.
	 */
	readonly record?: boolean;
}

//#endregion

//#region Constants

/** Span attribute holding the name of the last hook that failed. */
const HOOK_FAILED_ATTRIBUTE = "resq.http.hook_failed";

/** Span event added for every hook failure. */
const HOOK_FAILED_EVENT = "resq.http.hook_failed";

/** Attribute of {@link HOOK_FAILED_EVENT} naming the hook. */
const HOOK_NAME_ATTRIBUTE = "resq.http.hook";

//#endregion

//#region Internal

/**
 * Whether `value` is a promise or another thenable. Reading `then` can throw (a
 * hostile getter or `Proxy`); the caller runs this inside the isolated region,
 * so such a throw counts as a hook failure.
 */
const isPromiseLike = (value: unknown): value is PromiseLike<unknown> =>
	(typeof value === "object" || typeof value === "function") &&
	value !== null &&
	typeof (value as { readonly then?: unknown }).then === "function";

/** `cause` without its failures and defects: only its interruptions remain. */
const interruptionsOf = <E>(cause: Cause.Cause<E>): Cause.Cause<never> =>
	Cause.fromReasons(cause.reasons.filter(Cause.isInterruptReason));

/**
 * Runs `effect`, turning any failure or defect into `onFailure` while letting an
 * interruption through. A cause that holds both (a finalizer that fails while
 * the effect is interrupted) runs `onFailure` first, uninterruptibly so the
 * interruption cannot cut it short, then lets the interruption through. A pure
 * interruption is ordinary cancellation, not a failure, and runs nothing.
 */
const isolate = <E, R>(
	effect: Effect.Effect<unknown, E, R>,
	onFailure: Effect.Effect<void, never, R>,
): Effect.Effect<void, never, R> =>
	effect.pipe(
		Effect.asVoid,
		Effect.catchCause((cause) => {
			if (!Cause.hasInterrupts(cause)) return onFailure;
			const interruption = Effect.failCause(interruptionsOf(cause));
			return cause.reasons.every(Cause.isInterruptReason)
				? interruption
				: Effect.andThen(Effect.uninterruptible(onFailure), interruption);
		}),
	);

/**
 * Marks the current span: the attribute names the last hook that failed, and
 * one event per failure keeps the count and the order. A tracer that throws is
 * ignored too, so recording can never change the call either.
 */
const recordFailure = (name: HookName): Effect.Effect<void> =>
	isolate(
		Effect.gen(function* () {
			yield* Effect.annotateCurrentSpan({ [HOOK_FAILED_ATTRIBUTE]: name });
			const span = yield* Effect.option(Effect.currentSpan);
			if (Option.isNone(span)) return;
			const now = yield* Clock.currentTimeNanos;
			span.value.event(HOOK_FAILED_EVENT, now, { [HOOK_NAME_ATTRIBUTE]: name });
		}),
		Effect.void,
	);

/**
 * What waiting for a hook's result means: an Effect is run, a promise awaited,
 * and anything else is ignored.
 */
const waitForResult = (result: unknown): Effect.Effect<unknown, unknown> => {
	if (Effect.isEffect(result)) return result as Effect.Effect<unknown, unknown>;
	if (isPromiseLike(result)) return Effect.tryPromise(() => result);
	return Effect.void;
};

/** Calls `hook` now, and returns the wait for its result, or its synchronous throw as a failure. */
const startHook = <Args extends ReadonlyArray<unknown>>(
	hook: (...args: Args) => unknown,
	args: Args,
): Effect.Effect<unknown, unknown> => {
	try {
		return waitForResult(hook(...args));
	} catch (error) {
		return Effect.fail(error);
	}
};

//#endregion

//#region Public API

/**
 * Runs an observing hook and waits for what it returns: an Effect is run and a
 * promise awaited, both within the call, so their time counts against the
 * deadline; anything else is ignored. Whatever the hook throws, rejects with,
 * fails with or dies with is recorded under `name` and dropped. An interruption
 * propagates.
 *
 * The hook's declared type allows only Effects that need no services. One that
 * needs a service anyway (from untyped code) dies for the missing service, and
 * that defect is dropped like any other.
 *
 * The hook runs on a detached fiber that inherits the call's context (span,
 * tracer, clock, random) and that the call joins. The join can be interrupted,
 * so when the deadline or the signal ends the call, the call interrupts the
 * hook's fiber without waiting for it to stop: a hook that returns an
 * uninterruptible Effect cannot hold the call open, and runs on in the
 * background until it ends. The hook's synchronous part runs before the fork
 * returns, so its order relative to the call is unchanged.
 *
 * @param name - The hook's option name, the only thing recorded on a failure.
 * @param invoke - Calls the hook with its arguments.
 * @param run - How long to wait for it, and whether its failure is recorded.
 * @internal
 */
export const runObserver = (
	name: ObserverName,
	invoke: () => unknown,
	run: ObserverRun = {},
): Effect.Effect<void> => {
	const { limitWait, record = true } = run;
	// The hook itself runs with the caller's tracer setting; the failure is
	// recorded on the call's own span, a no-op one under `tracing: false`.
	const observed = isolate(
		withCallerTracing(Effect.suspend(() => waitForResult(invoke()))),
		record ? recordFailure(name) : Effect.void,
	);
	return Effect.uninterruptibleMask((restore) =>
		Effect.flatMap(Effect.forkDetach(observed, { startImmediately: true }), (fiber) => {
			const join = Fiber.join(fiber);
			// Whatever ends the wait before the hook has (the bound, or an interruption
			// of the call), the call interrupts the hook without waiting for it. This
			// runs outside `restore`, so it also covers an interrupt that arrived while
			// the hook's synchronous part ran (one it caused itself, say): `restore`
			// then ends at once, before the wait has begun.
			return restore(limitWait === undefined ? join : limitWait(join)).pipe(
				Effect.ensuring(
					Effect.suspend(() =>
						fiber.pollUnsafe() === undefined
							? Effect.asVoid(Effect.forkDetach(Fiber.interrupt(fiber), { startImmediately: true }))
							: Effect.void,
					),
				),
			);
		}),
	);
};

/**
 * Records a failure of `name` on the current span, as {@link runObserver} does
 * for a hook it runs: by name only, never the failure itself, and a tracer that
 * throws is ignored. For `retryOn`, which runs synchronously inside the retry
 * decision rather than as an observer.
 *
 * @internal
 */
export const recordHookFailure = (name: HookName): Effect.Effect<void> => recordFailure(name);

/**
 * One observer hook made of two, for a `makeFetcher` client whose defaults and
 * call both set it. Calling it calls `first`, then `second`, at once, so their
 * synchronous parts run in that order, and `second`'s even when `first` throws.
 * The Effect it returns waits for both results together, so a slow `first` does
 * not hold `second` back. It fails when either failed, with every failure, and
 * {@link runObserver} then records it under the hook's name and drops it, as for
 * one hook; an interruption of either passes through the same way.
 *
 * @internal
 */
export const composeObservers =
	<Args extends ReadonlyArray<unknown>>(
		first: (...args: Args) => unknown,
		second: (...args: Args) => unknown,
	) =>
	(...args: Args): Effect.Effect<void, unknown> => {
		const waits = [startHook(first, args), startHook(second, args)];
		return Effect.flatMap(
			Effect.all(
				waits.map((wait) => Effect.exit(wait)),
				{ concurrency: "unbounded" },
			),
			(exits) => {
				const reasons = exits.flatMap((exit) => (Exit.isFailure(exit) ? exit.cause.reasons : []));
				return reasons.length === 0 ? Effect.void : Effect.failCause(Cause.fromReasons(reasons));
			},
		);
	};

//#endregion
