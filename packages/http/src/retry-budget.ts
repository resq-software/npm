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
 * A retry budget: a token bucket shared by every call given it, so that many
 * calls failing together cannot multiply the load on a service that is already
 * struggling. Each retry takes one token and an empty bucket vetoes the retry;
 * a call that ends with an answer the service gave properly earns `ratio`
 * tokens back, up to `max`.
 *
 * The state lives in one Effect `Ref` per budget, in this process: a budget is
 * not shared across processes or machines.
 *
 * @module @resq-systems/http/retry-budget
 */

import { type Brand, unsafeBrand } from "@resq-systems/types";
import { type Effect, Ref } from "effect";

//#region Types

/**
 * What {@link retryBudget} accepts. Every field is optional; each must be a
 * finite, non-negative number, and `initial` may not exceed `max`.
 */
export interface RetryBudgetOptions {
	/**
	 * Tokens a call earns when it ends with an answer the service gave
	 * properly (see {@link RetryBudget}).
	 * @default 0.1
	 */
	readonly ratio?: number;
	/**
	 * Tokens the budget starts with, so a burst of failures right after start-up
	 * can still retry.
	 * @default 10
	 */
	readonly initial?: number;
	/**
	 * The most tokens the budget holds, however many calls succeed.
	 * @default 100
	 */
	readonly max?: number;
}

/** What a {@link RetryBudget} shows: its settings and the tokens it holds now. */
export interface RetryBudgetFields {
	/** Tokens a call earns; see {@link RetryBudgetOptions.ratio}. */
	readonly ratio: number;
	/** Tokens the budget started with. */
	readonly initial: number;
	/** The most tokens the budget holds. */
	readonly max: number;
	/**
	 * The tokens available now, for metrics. Kept exactly, so it can show
	 * floating-point error (ten earnings of `0.1` read `0.9999999999999999`,
	 * which pays for a retry).
	 */
	readonly tokens: number;
}

/**
 * A retry budget made by {@link retryBudget}. Give it as the `retryBudget`
 * option of every call that should share it, or once as a `makeFetcher`
 * default. Branded, so an object with the same fields does not type-check as
 * one; at run time, anything {@link retryBudget} did not make fails pre-flight.
 *
 * - **A retry takes one token.** The budget is asked once the retry decision
 *   (`retryOn`, `maxRetryAfter` and the deadline check included) says to retry,
 *   before `onAttemptError`. With less than one token left the retry is vetoed:
 *   `onAttemptError` sees `willRetry: false`, and the call fails with that
 *   attempt's own error, noted on the span as
 *   `resq.http.retry_budget_exhausted`. A budget can only remove retries,
 *   never add one, and `retryOn` cannot override it.
 * - **A token comes back when its retry never sends**: when the deadline, the
 *   signal or an interruption ends the call during the hooks or the wait
 *   before it or during the retry's own `onAttempt`, or the wait no longer
 *   fits in the deadline after the hooks. Once the retry's attempt starts its
 *   send, the token is spent.
 * - **A call earns `ratio` tokens**, up to `max`, once it has its outcome (and,
 *   under `future.terminalOnError`, its `onError` has run; always before
 *   `onSettled`), when it succeeds or fails with an answer the service gave
 *   properly: a status the built-in retry rule does not retry (a `404`, say),
 *   or a `2xx` body that was not JSON or did not match the schema. One that ends with a `429` or a `5xx` (under
 *   `future.strictRetry`, a status in its retry list), with no answer at all,
 *   refused, at the deadline, by the signal or by an interruption earns
 *   nothing: those are the failures a struggling service gives, or ones that
 *   say nothing about it.
 */
export type RetryBudget = Brand<RetryBudgetFields, "RetryBudget">;

//#endregion

//#region Construction

const DEFAULTS = { ratio: 0.1, initial: 10, max: 100 } as const;

const FIELDS: ReadonlyArray<string> = ["ratio", "initial", "max"];

/** Longest piece of an unknown option's name shown in an error. */
const MAX_SHOWN_NAME = 64;

/**
 * Each budget's tokens, keyed by the budget itself, so only an object
 * {@link retryBudget} made is a budget: a look-alike has no entry.
 */
const STATE = new WeakMap<object, Ref.Ref<number>>();

/**
 * How close to a whole token a count must come to pay for a retry. Counts are
 * kept exactly, so no fraction is lost however small (a `ratio` of `1e-10`
 * still adds up); this only absorbs floating-point error at the boundary, so
 * ten earnings of `0.1` (`0.9999999999999999`) pay for a retry.
 */
const WHOLE_TOKEN_TOLERANCE = 1e-9;

/** `Array.isArray`, without the throw a revoked `Proxy` gives. */
const isArraySafely = (value: unknown): boolean => {
	try {
		return Array.isArray(value);
	} catch {
		return false;
	}
};

/** What `value` is, for an error message; never throws, whatever it is given. */
const describe = (value: unknown): string =>
	typeof value === "number"
		? String(value)
		: value === null
			? "null"
			: isArraySafely(value)
				? "array"
				: typeof value;

/** `options`' own keys, or a `TypeError` when they cannot be read (a revoked `Proxy`, say). */
const keysOf = (options: object): ReadonlyArray<string> => {
	try {
		return Object.keys(options);
	} catch (error) {
		throw new TypeError("retryBudget: expected an options object, got one that cannot be read", {
			cause: error,
		});
	}
};

/**
 * Makes a retry budget: a token bucket that calls share to limit how many
 * retries they make together. See {@link RetryBudget} for how it takes and
 * earns tokens.
 *
 * ```ts
 * const budget = retryBudget({ ratio: 0.1, initial: 10, max: 100 });
 * const api = makeFetcher({ retries: 3, retryBudget: budget });
 * ```
 *
 * @param options - The budget's `ratio`, `initial` and `max`; each defaults as
 *   {@link RetryBudgetOptions} says.
 * @throws A `TypeError` naming the field when `options` is not an object (or
 *   one that cannot be read), names a field it does not know, or holds one that
 *   cannot be read or is not a finite, non-negative number, or when `initial`
 *   exceeds `max`. A field that could not be read is kept as the `cause`.
 */
export const retryBudget = (options: RetryBudgetOptions = {}): RetryBudget => {
	if (typeof options !== "object" || options === null || isArraySafely(options)) {
		throw new TypeError(`retryBudget: expected an options object, got ${describe(options)}`);
	}
	for (const key of keysOf(options)) {
		if (!FIELDS.includes(key)) {
			const shown = `${JSON.stringify(key.slice(0, MAX_SHOWN_NAME))}${key.length > MAX_SHOWN_NAME ? "..." : ""}`;
			throw new TypeError(
				`retryBudget: unknown option ${shown}: expected "ratio", "initial" or "max"`,
			);
		}
	}
	const read = (name: keyof typeof DEFAULTS): number => {
		let value: unknown;
		try {
			value = options[name];
		} catch (error) {
			throw new TypeError(`retryBudget: invalid option "${name}": its value cannot be read`, {
				cause: error,
			});
		}
		if (value === undefined) return DEFAULTS[name];
		if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
			throw new TypeError(
				`retryBudget: invalid option "${name}": expected a finite, non-negative number, got ${describe(value)}`,
			);
		}
		return value;
	};
	const ratio = read("ratio");
	const initial = read("initial");
	const max = read("max");
	if (initial > max) {
		throw new TypeError(
			`retryBudget: invalid option "initial": expected at most "max" (${max}), got ${initial}`,
		);
	}
	const state = Ref.makeUnsafe(initial);
	// Branded here, the one place a budget is made; `STATE` is what pre-flight
	// checks at run time.
	const budget = unsafeBrand<"RetryBudget", RetryBudgetFields>(
		Object.freeze({
			ratio,
			initial,
			max,
			get tokens() {
				return Ref.getUnsafe(state);
			},
		}),
	);
	STATE.set(budget, state);
	return budget;
};

//#endregion

//#region Use

/** Whether `value` is a budget {@link retryBudget} made. */
export const isRetryBudget = (value: unknown): value is RetryBudget =>
	typeof value === "object" && value !== null && STATE.has(value);

/**
 * Checks the `retryBudget` option.
 *
 * @param value - The option as passed; `undefined` means "no budget".
 * @returns A message naming the option and what it got, or `undefined` when the
 *   value is absent or a budget.
 * @internal
 */
export const findInvalidRetryBudget = (value: unknown): string | undefined =>
	value === undefined || isRetryBudget(value)
		? undefined
		: `Invalid option "retryBudget": expected a budget made by retryBudget(), got ${describe(value)}`;

/** The budget's tokens. Only called with a budget pre-flight accepted. */
const stateOf = (budget: RetryBudget): Ref.Ref<number> => {
	const state = STATE.get(budget);
	if (state === undefined) throw new TypeError("retryBudget: not a budget made by retryBudget()");
	return state;
};

/**
 * Takes one token for a retry: `true` when there was one (within
 * {@link WHOLE_TOKEN_TOLERANCE}), `false` when the retry is vetoed. One step, so
 * concurrent calls cannot both take the last token. A count never drops below
 * zero.
 *
 * @internal
 */
export const takeRetryToken = (budget: RetryBudget): Effect.Effect<boolean> =>
	Ref.modify(stateOf(budget), (tokens) =>
		tokens + WHOLE_TOKEN_TOLERANCE >= 1 ? [true, Math.max(0, tokens - 1)] : [false, tokens],
	);

/**
 * Gives back a token taken for a retry that never sent, up to `max`.
 *
 * @internal
 */
export const returnRetryToken = (budget: RetryBudget): Effect.Effect<void> =>
	Ref.update(stateOf(budget), (tokens) => Math.min(budget.max, tokens + 1));

/**
 * Gives a call's earnings to the budget: `ratio` tokens, up to `max`.
 *
 * @internal
 */
export const earnRetryTokens = (budget: RetryBudget): Effect.Effect<void> =>
	Ref.update(stateOf(budget), (tokens) => Math.min(budget.max, tokens + budget.ratio));

//#endregion
