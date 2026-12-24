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
 * @fileoverview Validation of the fetcher's numeric options and its `signal`. A
 * `NaN`, a negative number or an impossible `Infinity` would otherwise retry
 * forever, hang on an infinite sleep or time out instantly, and a `signal` that
 * is not an `AbortSignal` could never cancel anything, so the fetcher rejects
 * them before any request is sent. {@link readOnce} wraps each run's options so
 * every option is read once, and the whole run uses what pre-flight checked.
 *
 * @module @resq-systems/http/options
 */

import type { FetcherOptions, FutureOptions, ResponseType } from "./types.js";

/** The name of an option of {@link FetcherOptions}. */
export type OptionName = keyof FetcherOptions;

/**
 * Every option's name. `satisfies` fails the type check when an option is added
 * to {@link FetcherOptions} and not here, so {@link readOnce} cannot miss one.
 *
 * @internal
 */
export const OPTION_NAMES = Object.keys({
	retries: true,
	retryDelay: true,
	retryJitter: true,
	maxRetryDelay: true,
	retryBudget: true,
	originLimit: true,
	retryOn: true,
	onError: true,
	onAttemptError: true,
	onRetry: true,
	onAttempt: true,
	onSettled: true,
	timeout: true,
	deadline: true,
	respectRetryAfter: true,
	maxRetryAfter: true,
	maxErrorBodyChars: true,
	maxResponseBytes: true,
	maxErrorBodyBytes: true,
	redactedQueryParams: true,
	headers: true,
	originHeaders: true,
	idempotencyKey: true,
	baseUrl: true,
	maxRedirects: true,
	schema: true,
	validation: true,
	tracing: true,
	future: true,
	signal: true,
	bodyType: true,
	responseType: true,
	allowedHosts: true,
	blockedHosts: true,
} satisfies Record<OptionName, true>) as ReadonlyArray<OptionName>;

/**
 * The part of a `makeFetcher` client's defaults that a call's options are
 * checked against on top of its own: the host lists and the query parameter
 * names to redact. Pre-flight and every redirect hop read it from the run's
 * options under {@link CLIENT_POLICY}, so a call that sets its own list, an
 * empty one or one that is not a list, still gets the defaults' checks.
 *
 * @internal
 */
export interface ClientPolicy {
	readonly allowedHosts: NonNullable<FetcherOptions["allowedHosts"]>;
	readonly blockedHosts: NonNullable<FetcherOptions["blockedHosts"]>;
	readonly redactedQueryParams: NonNullable<FetcherOptions["redactedQueryParams"]>;
}

/**
 * The key the run's options carry a {@link ClientPolicy} under. It is not
 * exported from the package, so a caller's own object cannot hold one.
 *
 * @internal
 */
export const CLIENT_POLICY: unique symbol = Symbol("@resq-systems/http/client-policy");

/** {@link readOnce}'s result. */
export interface OptionsReadOnce<O> {
	/**
	 * The options, each property read from the caller's object at most once, on
	 * first use; every later read returns that value.
	 */
	readonly options: O;
	/** Reads every option not read yet, so nothing the caller changes later is seen. */
	readonly readAll: () => void;
}

/**
 * Wraps one run's options so each is read from the caller's object at most once.
 * Reads stay lazy, so pre-flight still stops at the first invalid option without
 * reading the ones after it; pre-flight calls `readAll` before it calls a
 * `baseUrl` function. Every part of the run (pre-flight, the attempts, each
 * redirect hop's host check, the rejection path's `onError`) then sees the
 * values pre-flight saw, whatever a getter or a `baseUrl` function does to the
 * object afterwards. A getter that throws propagates, as a direct read would,
 * and every later read of that option throws the same value again without
 * calling the getter, so no getter runs twice in one run, whatever it returns
 * the second time. An array or object an option holds is not copied.
 *
 * @internal
 */
export const readOnce = <O extends object>(options: O): OptionsReadOnce<O> => {
	const values = new Map<PropertyKey, unknown>();
	// What a getter threw, kept so a later read throws it again.
	const thrown = new Map<PropertyKey, unknown>();
	const read = (key: PropertyKey): unknown => {
		if (values.has(key)) return values.get(key);
		if (thrown.has(key)) throw thrown.get(key);
		let value: unknown;
		try {
			value = Reflect.get(options, key);
		} catch (error) {
			thrown.set(key, error);
			throw error;
		}
		values.set(key, value);
		return value;
	};
	return {
		// Only `get` is trapped: `in`, `Object.keys` and descriptors see the caller's
		// object (the fetcher uses none of them on the options). A caller's object
		// never holds a client policy, so that key is not read from it: an options
		// `Proxy` that throws on keys it does not know keeps working.
		options: new Proxy(options, {
			get: (_target, key) => (key === CLIENT_POLICY ? undefined : read(key)),
		}),
		readAll: () => {
			for (const name of OPTION_NAMES) read(name);
		},
	};
};

/** What a numeric option accepts beyond "a number that is not `NaN` and not negative". */
interface NumericRule {
	/** Whole numbers only (besides `Infinity`, when allowed). */
	readonly integer: boolean;
	/** Whether `Infinity` is meaningful ("no limit" or "never stop"). */
	readonly infinite: boolean;
}

/**
 * Accepted values per option. `retryDelay` must be finite because an infinite
 * backoff sleeps forever; `timeout`, `deadline` and `maxRetryAfter` accept
 * `Infinity` as "no limit".
 */
const NUMERIC_RULES = {
	retries: { integer: true, infinite: true },
	retryDelay: { integer: false, infinite: false },
	maxRetryDelay: { integer: false, infinite: true },
	timeout: { integer: false, infinite: true },
	deadline: { integer: false, infinite: true },
	maxRetryAfter: { integer: false, infinite: true },
	maxErrorBodyChars: { integer: true, infinite: true },
	maxResponseBytes: { integer: true, infinite: true },
	maxErrorBodyBytes: { integer: true, infinite: true },
	maxRedirects: { integer: true, infinite: false },
} as const satisfies Record<string, NumericRule>;

/** The numeric options the fetcher validates. */
export type NumericOptionName = keyof typeof NUMERIC_RULES;

/** The numeric options as pre-flight validated them: each a number, or unset. */
export type NumericOptions = Readonly<Partial<Record<NumericOptionName, number>>>;

const describeRule = (rule: NumericRule): string =>
	`a non-negative ${rule.integer ? "integer" : "number"}${rule.infinite ? " or Infinity" : ""}`;

const describeValue = (value: unknown): string =>
	typeof value === "number" ? String(value) : typeof value;

/** Whether `value` is a number `rule` accepts. */
const isAcceptedNumber = (value: unknown, rule: NumericRule): value is number =>
	typeof value === "number" &&
	!Number.isNaN(value) &&
	value >= 0 &&
	(Number.isFinite(value) ? !rule.integer || Number.isInteger(value) : rule.infinite);

/** {@link readNumericOptions}'s result: the validated values, or why one was refused. */
export type NumericRead =
	| { readonly ok: true; readonly numbers: NumericOptions }
	| { readonly ok: false; readonly message: string };

/**
 * Reads and validates the numeric options in a fixed order, each read once, and
 * stops at the first value that is not accepted, so a later option is never read
 * (a getter there that throws cannot stand in for the refusal). The accepted
 * values go into a frozen record that execution then uses instead of `options`:
 * a getter, or a `baseUrl` function that changes `options` after pre-flight,
 * cannot hand execution a value pre-flight did not check (a `retries: Infinity`
 * it would have refused without a deadline, say). A getter that throws
 * propagates, as it did when pre-flight read it directly.
 *
 * @param options - The options as passed; an option set to `undefined` is unset
 *   and gets its default.
 * @returns The record, or a message naming the first refused option, what it
 *   accepts and what it got.
 * @internal
 */
export const readNumericOptions = (
	options: Readonly<Partial<Record<NumericOptionName, unknown>>>,
): NumericRead => {
	const numbers: Partial<Record<NumericOptionName, number>> = {};
	for (const name of Object.keys(NUMERIC_RULES) as NumericOptionName[]) {
		const value = options[name];
		if (value === undefined) continue;
		const rule: NumericRule = NUMERIC_RULES[name];
		if (!isAcceptedNumber(value, rule)) {
			return {
				ok: false,
				message: `Invalid option "${name}": expected ${describeRule(rule)}, got ${describeValue(value)}`,
			};
		}
		numbers[name] = value;
	}
	return { ok: true, numbers: Object.freeze(numbers) };
};

/** Longest string value quoted in full in an invalid-option message. */
const MAX_SHOWN_STRING = 32;

/** Whether `value` is an array; `false` for a revoked `Proxy`, which throws even here. */
const isArraySafely = (value: unknown): boolean => {
	try {
		return Array.isArray(value);
	} catch {
		return false;
	}
};

/** A value as an invalid-option message shows it: strings quoted and cut, others by type. */
const showValue = (value: unknown): string =>
	typeof value === "string"
		? `${JSON.stringify(value.slice(0, MAX_SHOWN_STRING))}${value.length > MAX_SHOWN_STRING ? "..." : ""}`
		: value === null
			? "null"
			: isArraySafely(value)
				? "array"
				: typeof value;

/** How a schema reports a rejected body: the first issue, or all of them. */
export type ValidationMode = "first" | "all";

/**
 * Checks the `validation` option and reads its mode once, so a getter that
 * throws or answers differently later cannot change the mode after the check.
 * The option itself is read here too, inside the same guard: a getter on
 * `options.validation` that throws is an invalid option, not a defect.
 *
 * @param options - The call's options; a missing `validation` means "use the default".
 * @returns The mode (`"first"` when the option or its `errors` is absent), or a
 *   message naming the option, what it accepts and what it got.
 */
export const resolveValidationMode = (options: {
	readonly validation?: unknown;
}):
	| { readonly ok: true; readonly mode: ValidationMode }
	| { readonly ok: false; readonly message: string } => {
	const expected = 'Invalid option "validation": expected { errors?: "first" | "all" }';
	let value: unknown;
	try {
		value = options.validation;
	} catch {
		return { ok: false, message: `${expected}, got a value that cannot be read` };
	}
	if (value === undefined) return { ok: true, mode: "first" };
	if (typeof value !== "object" || value === null || isArraySafely(value)) {
		return { ok: false, message: `${expected}, got ${showValue(value)}` };
	}
	let errors: unknown;
	try {
		// A getter can throw, and so does every read of a revoked `Proxy`.
		errors = (value as { readonly errors?: unknown }).errors;
	} catch {
		return { ok: false, message: `${expected}, got an object whose errors cannot be read` };
	}
	if (errors === undefined) return { ok: true, mode: "first" };
	if (errors === "first" || errors === "all") return { ok: true, mode: errors };
	return { ok: false, message: `${expected}, got { errors: ${showValue(errors)} }` };
};

/** The keys `FetcherOptions.tracing` accepts. */
const TRACING_KEYS: ReadonlyArray<string> = ["clientSpan"];

/** Most prototypes {@link findUnknownKey} walks before refusing the object. */
const MAX_PROTOTYPE_DEPTH = 32;

/** The keys every root prototype has: `Object.prototype`'s, in any realm. */
const OBJECT_PROTOTYPE_KEYS: ReadonlySet<string> = new Set(
	Object.getOwnPropertyNames(Object.prototype),
);

/**
 * The first key of `value`, own or inherited, enumerable or not, that is not in
 * `allowed`, found without evaluating a getter: `Object.keys` would miss a
 * misspelt getter on a class (`get clientspan()`), a non-enumerable key and an
 * inherited one, and let the typo through as the default. On each prototype a
 * `constructor` is skipped, and on the chain's root (a prototype whose own
 * prototype is `null`) the keys every `Object.prototype` has, so an object from
 * another realm is read like one from this one. Symbol keys are skipped.
 *
 * @returns The key, `undefined` when there is none, or `"unreadable"` when a key
 *   list or prototype cannot be read (a revoked `Proxy`, a trap that throws) or
 *   the chain is longer than {@link MAX_PROTOTYPE_DEPTH}.
 * @internal
 */
export const findUnknownKey = (
	value: object,
	allowed: ReadonlyArray<string>,
): { readonly key: string } | undefined | "unreadable" => {
	try {
		let current: object | null = value;
		for (let depth = 0; current !== null; depth++) {
			if (depth > MAX_PROTOTYPE_DEPTH) return "unreadable";
			const prototype: object | null = Reflect.getPrototypeOf(current);
			const isPrototype = depth > 0;
			const isRoot = isPrototype && prototype === null;
			for (const key of Reflect.ownKeys(current)) {
				if (typeof key !== "string" || allowed.includes(key)) continue;
				if (isPrototype && key === "constructor") continue;
				if (isRoot && OBJECT_PROTOTYPE_KEYS.has(key)) continue;
				return { key };
			}
			current = prototype;
		}
		return undefined;
	} catch {
		// Every operation on a revoked `Proxy` throws, and so can its traps.
		return "unreadable";
	}
};

/**
 * Checks the `tracing` option and reads `clientSpan` once, inside a guard: a
 * getter that throws (on the option or on `clientSpan`) or a revoked `Proxy` is
 * an invalid option rather than a defect, and a later read that answers
 * differently cannot turn Effect's client span back on mid-call.
 *
 * An unknown key, own or inherited, is refused rather than ignored: a misspelt
 * `clientspan: false` would otherwise leave the span, and the raw response in
 * its exit, in place (see {@link findUnknownKey}).
 *
 * @param options - The call's options; a missing `tracing` means the defaults.
 * @returns Whether Effect's client span is made (`true` unless `clientSpan` is
 *   `false`), or a message naming the option, what it accepts and what it got.
 */
export const resolveTracing = (options: {
	readonly tracing?: unknown;
}):
	| { readonly ok: true; readonly clientSpan: boolean }
	| { readonly ok: false; readonly message: string } => {
	const expected = 'Invalid option "tracing": expected { clientSpan?: boolean }';
	let value: unknown;
	try {
		value = options.tracing;
	} catch {
		return { ok: false, message: `${expected}, got a value that cannot be read` };
	}
	if (value === undefined) return { ok: true, clientSpan: true };
	if (typeof value !== "object" || value === null || isArraySafely(value)) {
		return { ok: false, message: `${expected}, got ${showValue(value)}` };
	}
	const unknown = findUnknownKey(value, TRACING_KEYS);
	if (unknown === "unreadable") {
		return { ok: false, message: `${expected}, got an object whose keys cannot be read` };
	}
	if (unknown !== undefined) {
		return {
			ok: false,
			message: `${expected}, got an object with the unknown key ${showValue(unknown.key)}`,
		};
	}
	let clientSpan: unknown;
	try {
		clientSpan = (value as { readonly clientSpan?: unknown }).clientSpan;
	} catch {
		return { ok: false, message: `${expected}, got an object whose clientSpan cannot be read` };
	}
	if (clientSpan === undefined) return { ok: true, clientSpan: true };
	if (typeof clientSpan === "boolean") return { ok: true, clientSpan };
	return { ok: false, message: `${expected}, got { clientSpan: ${showValue(clientSpan)} }` };
};

/**
 * `FetcherOptions.future` as the call reads it: every flag, on or off. Typed
 * from {@link FutureOptions}, so a flag added there must be read here.
 *
 * @internal
 */
export type ResolvedFuture = { readonly [Flag in keyof Required<FutureOptions>]: boolean };

/**
 * The defaults `future.boundedDefaults` gives the options it bounds, each used
 * only when the option is left unset: 10 MiB for a `2xx` body, 64 KiB for an
 * error body, full jitter, and a 30-second cap on the computed backoff.
 *
 * @internal
 */
export const BOUNDED_DEFAULTS = Object.freeze({
	maxResponseBytes: 10 * 1024 * 1024,
	maxErrorBodyBytes: 64 * 1024,
	retryJitter: "full",
	maxRetryDelay: 30_000,
} as const);

/**
 * Under `future.boundedDefaults`, refuses `retries: Infinity` without a finite
 * `deadline` (`deadline: Infinity` is no deadline), which could retry forever.
 *
 * @returns The `invalid-option` message, or `undefined` when the call is
 *   bounded.
 * @internal
 */
export const findUnboundedRetries = (options: {
	readonly retries?: unknown;
	readonly deadline?: unknown;
}): string | undefined =>
	options.retries === Number.POSITIVE_INFINITY &&
	!(typeof options.deadline === "number" && Number.isFinite(options.deadline))
		? 'Invalid option "retries": Infinity needs a finite "deadline" under future.boundedDefaults'
		: undefined;

/** Every flag off: the option left out, or an empty object. */
const FUTURE_OFF: ResolvedFuture = Object.freeze({
	strictRetry: false,
	terminalOnError: false,
	bodyFreeMessages: false,
	strictBody: false,
	boundedDefaults: false,
	checkedRedirects: false,
	strictUrls: false,
});

/**
 * The keys `FetcherOptions.future` accepts, in the order its message lists them.
 * A flag missing here is refused as unknown; one missing from
 * {@link resolveFuture}'s result is a type error.
 *
 * @internal
 */
export const FUTURE_FLAGS: ReadonlyArray<keyof ResolvedFuture> = Object.freeze([
	"strictRetry",
	"terminalOnError",
	"bodyFreeMessages",
	"strictBody",
	"boundedDefaults",
	"checkedRedirects",
	"strictUrls",
]);

/**
 * A refused value as the message names it: by type, never its text.
 *
 * @internal
 */
export const showKind = (value: unknown): string =>
	value === null ? "null" : isArraySafely(value) ? "array" : typeof value;

/**
 * Reads one flag of `future` once, inside a guard: a getter that throws is an
 * invalid option, not a defect; anything but a boolean or `undefined` is
 * refused.
 */
const readFlag = (
	future: object,
	flag: keyof ResolvedFuture,
	expected: string,
):
	| { readonly ok: true; readonly on: boolean }
	| { readonly ok: false; readonly message: string } => {
	let value: unknown;
	try {
		value = Reflect.get(future, flag);
	} catch {
		return { ok: false, message: `${expected}, got an object whose ${flag} cannot be read` };
	}
	if (value === undefined) return { ok: true, on: false };
	if (typeof value === "boolean") return { ok: true, on: value };
	return { ok: false, message: `${expected}, got { ${flag}: ${showKind(value)} }` };
};

/**
 * One `redactedQueryParams` entry as the fetcher keeps it: a name as given, or a
 * new `RegExp` made from a `RegExp`'s own source and flags. Matching (Effect's
 * `isRedactedName` calls `name.search(pattern)`) then cannot throw while a URL
 * is redacted, whatever the caller passed: a `Proxy` around a `RegExp`, an
 * object that only inherits from `RegExp.prototype`, or a `RegExp` whose `exec`
 * was replaced. `new RegExp` copies a real one from its internal slots and
 * throws for the others, so they are refused (`unreadable`), as a revoked
 * `Proxy` is, whose `instanceof` check throws.
 *
 * @internal
 */
export const copyRedactedName = (
	entry: unknown,
):
	| { readonly ok: true; readonly name: string | RegExp }
	| { readonly ok: false; readonly unreadable: boolean } => {
	if (typeof entry === "string") return { ok: true, name: entry };
	try {
		if (!(entry instanceof RegExp)) return { ok: false, unreadable: false };
		return { ok: true, name: new RegExp(entry) };
	} catch {
		return { ok: false, unreadable: true };
	}
};

/**
 * Reads `redactedQueryParams` once, inside a guard, and checks it before any URL
 * is redacted with it: `undefined` or `null` (none), or an array of names and
 * `RegExp`s. A getter that throws, anything but an array, an array that cannot
 * be read and an entry of any other kind are refused, so a mistaken list fails
 * the call as an invalid option rather than as a defect. The array is read by
 * index, never through its iterator, and copied, each `RegExp` too (see
 * {@link copyRedactedName}): the run redacts with the names it checked.
 *
 * @internal
 */
export const readRedactedQueryParams = (options: {
	readonly redactedQueryParams?: unknown;
}):
	| { readonly ok: true; readonly names: ReadonlyArray<string | RegExp> | undefined }
	| { readonly ok: false; readonly message: string } => {
	const invalid = 'Invalid option "redactedQueryParams"';
	let value: unknown;
	try {
		value = options.redactedQueryParams;
	} catch {
		return { ok: false, message: `${invalid}: got a value that cannot be read` };
	}
	if (value === undefined || value === null) return { ok: true, names: undefined };
	let isArray: boolean;
	try {
		isArray = Array.isArray(value);
	} catch {
		// A revoked `Proxy`.
		return { ok: false, message: `${invalid}: got a value that cannot be read` };
	}
	if (!isArray) {
		return {
			ok: false,
			message: `${invalid}: expected an array of names or RegExps, got ${showKind(value)}`,
		};
	}
	const entries: unknown[] = [];
	try {
		const list = value as ArrayLike<unknown>;
		for (let index = 0; index < list.length; index++) entries.push(list[index]);
	} catch {
		return { ok: false, message: `${invalid}: got an array that cannot be read` };
	}
	const names: Array<string | RegExp> = [];
	for (const entry of entries) {
		const copied = copyRedactedName(entry);
		if (!copied.ok) {
			return {
				ok: false,
				message: copied.unreadable
					? `${invalid}: got an entry that cannot be read in the list`
					: `${invalid}: expected names or RegExps, got ${showKind(entry)} in the list`,
			};
		}
		names.push(copied.name);
	}
	return { ok: true, names: Object.freeze(names) };
};

/**
 * Checks the `future` option and reads each flag once, inside a guard, as
 * {@link resolveTracing} does for `tracing`: a getter that throws (on the option
 * or on a flag) or a revoked `Proxy` is an invalid option rather than a defect,
 * and a later read that answers differently cannot switch a flag mid-call.
 *
 * An unknown key, own or inherited, is refused rather than ignored: a misspelt
 * `strictRetries: true` would otherwise leave today's behaviour in place (see
 * {@link findUnknownKey}). A refused value is named by its type, never quoted.
 *
 * @param options - The call's options; a missing `future` turns every flag off.
 * @returns Every flag, on or off, or a message naming the option, what it
 *   accepts and what it got.
 */
export const resolveFuture = (options: {
	readonly future?: unknown;
}):
	| { readonly ok: true; readonly future: ResolvedFuture }
	| { readonly ok: false; readonly message: string } => {
	const accepted = FUTURE_FLAGS.map((flag) => `${flag}?: boolean`).join("; ");
	const expected = `Invalid option "future": expected { ${accepted} }`;
	let value: unknown;
	try {
		value = options.future;
	} catch {
		return { ok: false, message: `${expected}, got a value that cannot be read` };
	}
	if (value === undefined) return { ok: true, future: FUTURE_OFF };
	if (typeof value !== "object" || value === null || isArraySafely(value)) {
		return { ok: false, message: `${expected}, got ${showKind(value)}` };
	}
	const unknown = findUnknownKey(value, FUTURE_FLAGS);
	if (unknown === "unreadable") {
		return { ok: false, message: `${expected}, got an object whose keys cannot be read` };
	}
	if (unknown !== undefined) {
		return {
			ok: false,
			message: `${expected}, got an object with the unknown key ${showValue(unknown.key)}`,
		};
	}
	const strictRetry = readFlag(value, "strictRetry", expected);
	if (!strictRetry.ok) return strictRetry;
	const terminalOnError = readFlag(value, "terminalOnError", expected);
	if (!terminalOnError.ok) return terminalOnError;
	const bodyFreeMessages = readFlag(value, "bodyFreeMessages", expected);
	if (!bodyFreeMessages.ok) return bodyFreeMessages;
	const strictBody = readFlag(value, "strictBody", expected);
	if (!strictBody.ok) return strictBody;
	const boundedDefaults = readFlag(value, "boundedDefaults", expected);
	if (!boundedDefaults.ok) return boundedDefaults;
	const checkedRedirects = readFlag(value, "checkedRedirects", expected);
	if (!checkedRedirects.ok) return checkedRedirects;
	const strictUrls = readFlag(value, "strictUrls", expected);
	if (!strictUrls.ok) return strictUrls;
	return {
		ok: true,
		future: Object.freeze({
			strictRetry: strictRetry.on,
			terminalOnError: terminalOnError.on,
			bodyFreeMessages: bodyFreeMessages.on,
			strictBody: strictBody.on,
			boundedDefaults: boundedDefaults.on,
			checkedRedirects: checkedRedirects.on,
			strictUrls: strictUrls.on,
		}),
	};
};

/** How a request body is sent: `FetcherOptions.bodyType` with its default applied. */
export type BodyType = "json" | "text" | "form" | "raw" | "urlencoded";

const BODY_TYPES: ReadonlyArray<string> = ["json", "text", "form", "raw", "urlencoded"];

/** How a `2xx` body is read: `FetcherOptions.responseType` with its default applied. */
export type { ResponseType };

const RESPONSE_TYPES: ReadonlyArray<string> = [
	"json",
	"text",
	"bytes",
	"void",
] satisfies ReadonlyArray<ResponseType>;

/**
 * Checks the `responseType` option and reads it once, inside a guard, as
 * {@link resolveBodyType} reads `bodyType`.
 *
 * @param options - The call's options; a missing `responseType` means `"json"`.
 * @returns The response type, or a message naming the option, what it accepts
 *   and what it got.
 */
export const resolveResponseType = (options: {
	readonly responseType?: unknown;
}):
	| { readonly ok: true; readonly responseType: ResponseType }
	| { readonly ok: false; readonly message: string } => {
	const expected = 'Invalid option "responseType": expected "json", "text", "bytes" or "void"';
	let value: unknown;
	try {
		value = options.responseType;
	} catch {
		return { ok: false, message: `${expected}, got a value that cannot be read` };
	}
	if (value === undefined) return { ok: true, responseType: "json" };
	return typeof value === "string" && RESPONSE_TYPES.includes(value)
		? { ok: true, responseType: value as ResponseType }
		: { ok: false, message: `${expected}, got ${showValue(value)}` };
};

/**
 * Checks the `bodyType` option and reads it once, inside a guard: a getter that
 * throws is an invalid option rather than a defect, and one that answers
 * differently later cannot change how the body is sent.
 *
 * @param options - The call's options; a missing `bodyType` means `"json"`.
 * @returns The body type, or a message naming the option, what it accepts and
 *   what it got.
 */
export const resolveBodyType = (options: {
	readonly bodyType?: unknown;
}):
	| { readonly ok: true; readonly bodyType: BodyType }
	| { readonly ok: false; readonly message: string } => {
	const expected =
		'Invalid option "bodyType": expected "json", "text", "form", "raw" or "urlencoded"';
	let value: unknown;
	try {
		value = options.bodyType;
	} catch {
		return { ok: false, message: `${expected}, got a value that cannot be read` };
	}
	if (value === undefined) return { ok: true, bodyType: "json" };
	return typeof value === "string" && BODY_TYPES.includes(value)
		? { ok: true, bodyType: value as BodyType }
		: { ok: false, message: `${expected}, got ${showValue(value)}` };
};

/**
 * Checks the `retryJitter` option.
 *
 * @param value - The option as passed; `undefined` means "use the default".
 * @returns A message naming the option, what it accepts and what it got (a
 *   string quoted, and cut past {@link MAX_SHOWN_STRING} characters), or
 *   `undefined` when the value is absent or accepted.
 */
export const findInvalidJitter = (value: unknown): string | undefined => {
	if (value === undefined || value === "none" || value === "full") return undefined;
	const shown =
		typeof value === "string"
			? `${JSON.stringify(value.slice(0, MAX_SHOWN_STRING))}${value.length > MAX_SHOWN_STRING ? "..." : ""}`
			: value === null
				? "null"
				: typeof value;
	return `Invalid option "retryJitter": expected "none" or "full", got ${shown}`;
};

/**
 * Whether `value` can serve as the `signal` option: it has the parts of an
 * `AbortSignal` the fetcher uses. Checked by shape rather than `instanceof`, so a
 * signal from another realm (an iframe, jsdom, a polyfill) is accepted. A value
 * whose properties throw when read (a hostile getter or `Proxy`) is not usable,
 * so it fails pre-flight like any other invalid value instead of throwing.
 */
const isAbortSignalLike = (value: unknown): value is AbortSignal => {
	if (typeof value !== "object" || value === null) return false;
	const candidate = value as Partial<Record<keyof AbortSignal, unknown>>;
	try {
		return (
			typeof candidate.aborted === "boolean" &&
			typeof candidate.addEventListener === "function" &&
			typeof candidate.removeEventListener === "function"
		);
	} catch {
		return false;
	}
};

/**
 * Checks the `signal` option.
 *
 * @param signal - The option as passed; `undefined` means "no signal".
 * @returns A message naming the option and what it got, or `undefined` when the
 *   value is absent or usable.
 */
export const findInvalidSignal = (signal: unknown): string | undefined =>
	signal === undefined || isAbortSignalLike(signal)
		? undefined
		: `Invalid option "signal": expected an AbortSignal, got ${signal === null ? "null" : typeof signal}`;

/**
 * Checks a hook option. A hook that is not a function would only fail when the
 * call first reached it, long after the call started, so it fails pre-flight.
 *
 * @param name - The option's name, for the message.
 * @param hook - The option as passed; `undefined` means "no hook".
 * @returns A message naming the option and what it got, or `undefined` when the
 *   value is absent or a function.
 */
export const findInvalidHook = (
	name: "onAttemptError" | "onRetry" | "onAttempt" | "onSettled" | "onError" | "retryOn",
	hook: unknown,
): string | undefined =>
	hook === undefined || typeof hook === "function"
		? undefined
		: `Invalid option "${name}": expected a function, got ${hook === null ? "null" : typeof hook}`;
