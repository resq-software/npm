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
 * @fileoverview A `makeFetcher` client's defaults: checked and copied once, when
 * the client is made, then merged into each call's options before pre-flight.
 * The merge is per option, and a call cannot take away what the defaults
 * protect: the host lists and redaction names apply on top of the call's own
 * (see {@link ClientPolicy}), `future` flags only turn on, observer hooks compose
 * and signals combine. Every other option is the call's when it sets one.
 *
 * @module @resq-systems/http/defaults
 */

import { Headers as HttpHeaders } from "effect/http";
import { composeObservers } from "./hooks.js";
import { IDEMPOTENCY_KEY_HEADER } from "./idempotency.js";
import { DEFAULT_REDACTED_QUERY_PARAMS, redactUrlWithPatterns } from "./observability.js";
import {
	CLIENT_POLICY,
	type ClientPolicy,
	copyRedactedName,
	FUTURE_FLAGS,
	findInvalidHook,
	findInvalidJitter,
	findInvalidSignal,
	findUnknownKey,
	OPTION_NAMES,
	type OptionName,
	readNumericOptions,
	type ResolvedFuture,
	resolveFuture,
	resolveTracing,
	resolveValidationMode,
} from "./options.js";
import { findInvalidOriginLimit } from "./origin-limit.js";
import { findInvalidRetryBudget } from "./retry-budget.js";
import type { FetcherOptions } from "./types.js";
import { compileOriginHeaders, resolveBaseUrl } from "./url.js";

//#region Types

/** The options that type one call's result or body, so a client cannot default them. */
const PER_CALL_OPTIONS = Object.freeze(["schema", "responseType", "bodyType"] as const);

type PerCallOption = (typeof PER_CALL_OPTIONS)[number];

/** The name of an option a client can default. */
type DefaultName = Exclude<OptionName, PerCallOption>;

/**
 * What `makeFetcher` takes: every option of {@link FetcherOptions} except
 * `schema`, `responseType` and `bodyType`, which type one call's result or body,
 * and with `idempotencyKey` limited to `true`, a new key for every call. A fixed
 * key would be shared by every call, and a server would answer them all with the
 * first one's response.
 */
export type FetcherDefaults = Omit<FetcherOptions, PerCallOption | "idempotencyKey"> & {
	idempotencyKey?: true;
};

/**
 * A client's defaults as {@link compileDefaults} checked and copied them.
 *
 * @internal
 */
export interface ClientDefaults {
	/** Each option the defaults set, other than the host lists and redaction names. */
	readonly values: ReadonlyMap<DefaultName, unknown>;
	/** The host lists and redaction names, applied on top of each call's own. */
	readonly policy: ClientPolicy;
}

/**
 * A run's options with a client's defaults merged in, as {@link mergeDefaults}
 * returns them.
 *
 * @internal
 */
export interface MergedOptions<O> {
	readonly options: O & { readonly [CLIENT_POLICY]: ClientPolicy };
	/** Removes what the run added to the caller's signals. Call it when the run ends. */
	readonly release: () => void;
}

/** A header record as a client keeps it: lowercase names, string values, frozen. */
type HeaderRecord = Readonly<Record<string, string>>;

/** An observer hook as the merge sees it: called with its arguments, whatever it returns. */
type Observer = (...args: ReadonlyArray<unknown>) => unknown;

//#endregion

//#region Constants

const PER_CALL: ReadonlySet<string> = new Set(PER_CALL_OPTIONS);

/**
 * What `request()` takes beside the options, and `del()` and `options()` take as
 * `options.body`: one call's request, so never a default.
 */
const REQUEST_FIELDS: ReadonlySet<string> = new Set(["url", "method", "params", "body"]);

const isDefaultName = (key: PropertyKey): key is DefaultName =>
	typeof key === "string" && OPTION_NAMES.includes(key as OptionName) && !PER_CALL.has(key);

const DEFAULT_NAMES: ReadonlyArray<DefaultName> = Object.freeze(OPTION_NAMES.filter(isDefaultName));

/** Options that act through the {@link ClientPolicy}, not as a value a call can replace. */
const POLICY_OPTIONS: ReadonlySet<DefaultName> = new Set<DefaultName>([
	"allowedHosts",
	"blockedHosts",
	"redactedQueryParams",
]);

/** A header name: an RFC 9110 token. */
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

/** What no header value may hold: a line break would start a new header, and fetch refuses NUL. */
const HEADER_VALUE_FORBIDDEN = /[\r\n\0]/;

/** The longest key or name a refusal quotes. */
const MAX_SHOWN = 64;

const NO_POLICY: ClientPolicy = Object.freeze({
	allowedHosts: Object.freeze([]),
	blockedHosts: Object.freeze([]),
	redactedQueryParams: Object.freeze([]),
});

//#endregion

//#region Creation

/** Why the defaults were refused, as `makeFetcher` throws it. */
const refusal = (message: string): TypeError => new TypeError(`makeFetcher: ${message}`);

/** A value as a refusal names it: by kind, never by content. */
const kindOf = (value: unknown): string => {
	if (value === null) return "null";
	try {
		if (Array.isArray(value)) return "an array";
	} catch {
		return "an object that cannot be read";
	}
	const type = typeof value;
	if (type === "undefined") return type;
	return `${/^[aeiou]/.test(type) ? "an" : "a"} ${type}`;
};

/** A key or name as a refusal quotes it, cut to {@link MAX_SHOWN} characters. */
const shown = (text: string): string => JSON.stringify(text.slice(0, MAX_SHOWN));

/** Whether `value` is a plain object: `{}`, or one made with `Object.create(null)`. */
const isPlainRecord = (value: unknown): value is Readonly<Record<string, unknown>> => {
	if (typeof value !== "object" || value === null) return false;
	try {
		const prototype: unknown = Reflect.getPrototypeOf(value);
		return prototype === Object.prototype || prototype === null;
	} catch {
		return false;
	}
};

/** The own enumerable entries of `value`, each read once; a hostile object is refused. */
const entriesOf = (label: string, value: object): ReadonlyArray<readonly [string, unknown]> => {
	try {
		return Object.entries(value);
	} catch {
		throw refusal(`Invalid option ${label}: got an object that cannot be read`);
	}
};

/** An array's entries, each read once. */
const arrayEntries = (option: string, expected: string, value: unknown): ReadonlyArray<unknown> => {
	let isArray: boolean;
	try {
		isArray = Array.isArray(value);
	} catch {
		isArray = false;
	}
	if (!isArray) {
		throw refusal(`Invalid option "${option}": expected ${expected}, got ${kindOf(value)}`);
	}
	try {
		return Array.from(value as ArrayLike<unknown>);
	} catch {
		throw refusal(`Invalid option "${option}": got an array that cannot be read`);
	}
};

/**
 * Checks a header record and copies it with lowercase names. A value is never
 * quoted, since it may be a credential.
 */
const checkHeaders = (label: string, value: unknown): HeaderRecord => {
	if (!isPlainRecord(value)) {
		throw refusal(
			`Invalid option ${label}: expected an object of header names and values, got ${kindOf(value)}`,
		);
	}
	const seen = new Set<string>();
	const copied: Array<readonly [string, string]> = [];
	for (const [name, headerValue] of entriesOf(label, value)) {
		const lower = name.toLowerCase();
		if (!HEADER_NAME.test(name)) {
			throw refusal(`Invalid option ${label}: ${shown(name)} is not a header name`);
		}
		if (typeof headerValue !== "string") {
			throw refusal(
				`Invalid option ${label}: the value of ${shown(name)} must be a string, got ${kindOf(headerValue)}`,
			);
		}
		if (HEADER_VALUE_FORBIDDEN.test(headerValue)) {
			throw refusal(
				`Invalid option ${label}: the value of ${shown(name)} holds a line break or NUL`,
			);
		}
		if (lower === IDEMPOTENCY_KEY_HEADER) {
			throw refusal(
				`Invalid option ${label}: a default cannot set ${IDEMPOTENCY_KEY_HEADER}, because every call would share the key; use idempotencyKey: true for a new key per call`,
			);
		}
		if (seen.has(lower)) {
			throw refusal(`Invalid option ${label}: ${shown(name)} is set twice, in different cases`);
		}
		seen.add(lower);
		copied.push([lower, headerValue]);
	}
	return Object.freeze(Object.fromEntries(copied));
};

/** Checks `originHeaders` and copies it keyed by origin, its headers as {@link checkHeaders} copies them. */
const checkOriginHeaders = (value: unknown): Readonly<Record<string, HeaderRecord>> => {
	if (!isPlainRecord(value)) {
		throw refusal(
			`Invalid option "originHeaders": expected an object keyed by origin, got ${kindOf(value)}`,
		);
	}
	const byOrigin = new Map<string, HeaderRecord>();
	for (const [key, headers] of entriesOf('"originHeaders"', value)) {
		const compiled = compileOriginHeaders({ [key]: {} });
		const origin = compiled.ok ? compiled.entries[0]?.[0] : undefined;
		if (origin === undefined) {
			const safeKey = redactUrlWithPatterns(key, DEFAULT_REDACTED_QUERY_PARAMS);
			throw refusal(
				`Invalid option "originHeaders": the key ${shown(safeKey)} is not a bare http(s) origin such as "https://app.example.com"`,
			);
		}
		const checked = checkHeaders(`"originHeaders" for ${shown(origin)}`, headers);
		const earlier = byOrigin.get(origin);
		byOrigin.set(
			origin,
			earlier === undefined ? checked : Object.freeze({ ...earlier, ...checked }),
		);
	}
	return Object.freeze(Object.fromEntries(byOrigin));
};

const checkHostList = (
	option: "allowedHosts" | "blockedHosts",
	value: unknown,
): ReadonlyArray<string> => {
	const entries = arrayEntries(option, "an array of host names", value);
	for (const entry of entries) {
		if (typeof entry !== "string") {
			throw refusal(
				`Invalid option "${option}": expected host names, got ${kindOf(entry)} in the list`,
			);
		}
	}
	return Object.freeze(entries as ReadonlyArray<string>);
};

const checkRedactedNames = (value: unknown): ReadonlyArray<string | RegExp> => {
	const entries = arrayEntries("redactedQueryParams", "an array of names or RegExps", value);
	const names: Array<string | RegExp> = [];
	for (const entry of entries) {
		// Each `RegExp` is copied, so matching cannot throw on any call (see
		// `copyRedactedName`).
		const copied = copyRedactedName(entry);
		if (!copied.ok) {
			throw refusal(
				copied.unreadable
					? 'Invalid option "redactedQueryParams": got an entry that cannot be read in the list'
					: `Invalid option "redactedQueryParams": expected names or RegExps, got ${kindOf(entry)} in the list`,
			);
		}
		names.push(copied.name);
	}
	return Object.freeze(names);
};

const checkBaseUrl = (value: unknown): unknown => {
	if (typeof value === "function") return value;
	if (typeof value !== "string") {
		throw refusal(`Invalid option "baseUrl": expected a URL or a function, got ${kindOf(value)}`);
	}
	const base = resolveBaseUrl(value);
	if (!base.ok) throw refusal(`Invalid option "baseUrl": ${base.reason}`);
	return value;
};

/** Throws `message` when there is one, else keeps `value`. */
const keepUnless = (message: string | undefined, value: unknown): unknown => {
	if (message !== undefined) throw refusal(message);
	return value;
};

/** Numeric options are checked together, by `readNumericOptions`, before the others. */
const checkedTogether = (value: unknown): unknown => value;

/**
 * How each option is checked and copied. Typed by every option a client can
 * default, so an option added to {@link FetcherOptions} is a type error here
 * until it has a check.
 */
const CHECKS: { readonly [Name in DefaultName]: (value: unknown) => unknown } = {
	retries: checkedTogether,
	retryDelay: checkedTogether,
	maxRetryDelay: checkedTogether,
	timeout: checkedTogether,
	deadline: checkedTogether,
	maxRetryAfter: checkedTogether,
	maxErrorBodyChars: checkedTogether,
	maxResponseBytes: checkedTogether,
	maxErrorBodyBytes: checkedTogether,
	maxRedirects: checkedTogether,
	retryJitter: (value) => keepUnless(findInvalidJitter(value), value),
	signal: (value) => keepUnless(findInvalidSignal(value), value),
	retryBudget: (value) => keepUnless(findInvalidRetryBudget(value), value),
	originLimit: (value) => keepUnless(findInvalidOriginLimit(value), value),
	// Checked as functions even where a call's are not (outside
	// `future.terminalOnError`): a default that is not one would fail every call.
	retryOn: (value) => keepUnless(findInvalidHook("retryOn", value), value),
	onError: (value) => keepUnless(findInvalidHook("onError", value), value),
	onAttemptError: (value) => keepUnless(findInvalidHook("onAttemptError", value), value),
	onRetry: (value) => keepUnless(findInvalidHook("onRetry", value), value),
	onAttempt: (value) => keepUnless(findInvalidHook("onAttempt", value), value),
	onSettled: (value) => keepUnless(findInvalidHook("onSettled", value), value),
	respectRetryAfter: (value) => {
		if (typeof value === "boolean") return value;
		throw refusal(`Invalid option "respectRetryAfter": expected a boolean, got ${kindOf(value)}`);
	},
	validation: (value) => {
		const validation = resolveValidationMode({ validation: value });
		if (!validation.ok) throw refusal(validation.message);
		return Object.freeze({ errors: validation.mode });
	},
	tracing: (value) => {
		const tracing = resolveTracing({ tracing: value });
		if (!tracing.ok) throw refusal(tracing.message);
		return Object.freeze({ clientSpan: tracing.clientSpan });
	},
	future: (value) => {
		const future = resolveFuture({ future: value });
		if (!future.ok) throw refusal(future.message);
		return Object.freeze({ ...future.future });
	},
	idempotencyKey: (value) => {
		if (value === true) return value;
		throw refusal(
			`Invalid option "idempotencyKey": a default can only be true, a new key for every call; got ${kindOf(value)}`,
		);
	},
	baseUrl: checkBaseUrl,
	headers: (value) => checkHeaders('"headers"', value),
	originHeaders: checkOriginHeaders,
	allowedHosts: (value) => checkHostList("allowedHosts", value),
	blockedHosts: (value) => checkHostList("blockedHosts", value),
	redactedQueryParams: checkRedactedNames,
};

/**
 * Checks a client's defaults and copies them, so nothing done to the object
 * later changes the client. Each option is read once; a getter that throws
 * propagates.
 *
 * @throws TypeError - When the defaults are not an options object, or hold an
 *   option a client cannot default, one that does not exist or an invalid value.
 *   The message names the option and never quotes a header value.
 * @internal
 */
export const compileDefaults = (defaults: unknown): ClientDefaults => {
	if (defaults === undefined) {
		return Object.freeze({ values: new Map<DefaultName, unknown>(), policy: NO_POLICY });
	}
	// `kindOf` is "an object" only for a readable non-null, non-array object.
	const kind = kindOf(defaults);
	if (typeof defaults !== "object" || defaults === null || kind !== "an object") {
		throw refusal(`the defaults must be an options object, got ${kind}`);
	}
	const unknown = findUnknownKey(defaults, DEFAULT_NAMES);
	if (unknown === "unreadable") throw refusal("the defaults cannot be read");
	if (unknown !== undefined) {
		throw refusal(
			PER_CALL.has(unknown.key)
				? `${shown(unknown.key)} types one call's result or body, so it is set on the call, not as a default`
				: REQUEST_FIELDS.has(unknown.key)
					? `${shown(unknown.key)} is part of one call's request, so it is set on the call, not as a default`
					: `unknown option ${shown(unknown.key)}`,
		);
	}
	const read = new Map<DefaultName, unknown>();
	for (const name of DEFAULT_NAMES) {
		const value: unknown = Reflect.get(defaults, name);
		if (value !== undefined) read.set(name, value);
	}
	const numeric = readNumericOptions(Object.fromEntries(read));
	if (!numeric.ok) throw refusal(numeric.message);
	const values = new Map<DefaultName, unknown>();
	for (const [name, value] of read) values.set(name, CHECKS[name](value));
	const policy: ClientPolicy = Object.freeze({
		allowedHosts: (values.get("allowedHosts") as ClientPolicy["allowedHosts"] | undefined) ?? [],
		blockedHosts: (values.get("blockedHosts") as ClientPolicy["blockedHosts"] | undefined) ?? [],
		redactedQueryParams:
			(values.get("redactedQueryParams") as ClientPolicy["redactedQueryParams"] | undefined) ?? [],
	});
	for (const name of POLICY_OPTIONS) values.delete(name);
	return Object.freeze({ values, policy });
};

//#endregion

//#region Merge

/**
 * A call's headers with lowercase names, as Effect sets them on a request, or
 * `undefined` when they are not an object it can read.
 */
const lowercaseHeaders = (
	value: unknown,
): ReadonlyArray<readonly [string, unknown]> | undefined => {
	if (typeof value !== "object" || value === null) return undefined;
	try {
		return Object.entries(HttpHeaders.fromInput(value as HttpHeaders.Input));
	} catch {
		return undefined;
	}
};

/** The defaults' headers, then the call's, names compared ignoring case: the call's win. */
const mergeHeaders = (defaults: HeaderRecord, call: unknown): unknown => {
	const own = lowercaseHeaders(call);
	// What cannot be read as headers goes to pre-flight and the request as it is.
	if (own === undefined) return call;
	return Object.freeze(Object.fromEntries([...Object.entries(defaults), ...own]));
};

/**
 * The defaults' origin headers, then the call's. A call key written as a
 * default's origin merges with it, names compared ignoring case; any other call
 * key follows the defaults' entries, which origin headers merge in order, so the
 * call's headers win there too. A key pre-flight refuses is kept for it to refuse.
 */
const mergeOriginHeaders = (
	defaults: Readonly<Record<string, HeaderRecord>>,
	call: unknown,
): unknown => {
	if (typeof call !== "object" || call === null) return call;
	let entries: ReadonlyArray<readonly [string, unknown]>;
	try {
		entries = Object.entries(call);
	} catch {
		return call;
	}
	const merged = new Map<string, unknown>(Object.entries(defaults));
	for (const [key, headers] of entries) {
		const own = lowercaseHeaders(headers);
		if (own === undefined) {
			merged.set(key, headers);
			continue;
		}
		const base = merged.get(key);
		const earlier = typeof base === "object" && base !== null ? Object.entries(base) : [];
		merged.set(key, Object.freeze(Object.fromEntries([...earlier, ...own])));
	}
	return Object.freeze(Object.fromEntries(merged));
};

/**
 * Each flag on when either side turns it on. A call's `future` pre-flight would
 * refuse is kept for it to refuse. The flags are copied, so pre-flight and the
 * merge read the same values.
 */
const mergeFuture = (
	defaults: ResolvedFuture | undefined,
	call: unknown,
): { readonly value: unknown; readonly flags: ResolvedFuture | undefined } => {
	if (call === undefined) return { value: defaults, flags: defaults };
	const resolved = resolveFuture({ future: call });
	if (!resolved.ok) return { value: call, flags: undefined };
	const flags = Object.freeze(
		Object.fromEntries(
			FUTURE_FLAGS.map((flag) => [flag, resolved.future[flag] || defaults?.[flag] === true]),
		) as Record<keyof ResolvedFuture, boolean>,
	);
	return { value: flags, flags };
};

/**
 * One signal that aborts when either does, with that one's reason. When both
 * have already aborted, the call's reason is used.
 */
const combineSignals = (
	call: AbortSignal,
	defaults: AbortSignal,
): { readonly signal: AbortSignal; readonly release: () => void } => {
	const controller = new AbortController();
	const fired = [call, defaults].find((source) => source.aborted);
	if (fired !== undefined) {
		controller.abort(fired.reason);
		return { signal: controller.signal, release: () => {} };
	}
	let released = false;
	const listeners = [call, defaults].map((source) => {
		const listener = () => {
			release();
			controller.abort(source.reason);
		};
		source.addEventListener("abort", listener, { once: true });
		return [source, listener] as const;
	});
	const release = () => {
		if (released) return;
		released = true;
		for (const [source, listener] of listeners) source.removeEventListener("abort", listener);
	};
	return { signal: controller.signal, release };
};

/**
 * Merges a client's defaults into one run's options, lazily: each option is
 * merged on its first read, from the call's value as the run read it, and every
 * later read returns that result, so the run sees one set of values throughout.
 * A call that leaves an option unset, or sets it to `undefined`, gets the
 * default; otherwise:
 *
 * - `headers` merge with names compared ignoring case, and `originHeaders` per
 *   origin; the call wins a clash.
 * - `future` flags turn on when either side turns them on.
 * - `onAttempt`, `onAttemptError`, `onRetry` and `onSettled` compose: the default's runs first, then the
 *   call's (see `composeObservers`); the default's own function runs once.
 *   `onError` composes too when the merged `future` has `terminalOnError`, under
 *   which it follows the hook rules; otherwise the call's replaces the default's.
 * - `signal`s combine, so either one aborts the call.
 * - The host lists and redaction names are not merged here: the run's options
 *   carry the defaults' under {@link CLIENT_POLICY}, and pre-flight, every
 *   redirect hop and the redaction apply them on top of the call's own.
 * - Every other option is replaced by the call's.
 *
 * A call value of the wrong shape is passed on as it is, so pre-flight refuses
 * it as it would without defaults.
 *
 * @param call - The run's options, as `readOnce` returns them: each read once.
 * @internal
 */
export const mergeDefaults = <O extends object>(
	call: O,
	client: ClientDefaults,
): MergedOptions<O> => {
	const merged = new Map<DefaultName, unknown>();
	const releases: Array<() => void> = [];
	let futureFlags: ResolvedFuture | undefined;

	const valueOf = (name: DefaultName): unknown => {
		if (!merged.has(name)) merged.set(name, merge(name));
		return merged.get(name);
	};

	const runsOnErrorAsHook = (): boolean => {
		valueOf("future");
		return futureFlags?.terminalOnError === true;
	};

	const merge = (name: DefaultName): unknown => {
		const own: unknown = Reflect.get(call, name);
		const fallback = client.values.get(name);
		if (name === "future") {
			const future = mergeFuture(fallback as ResolvedFuture | undefined, own);
			futureFlags = future.flags;
			return future.value;
		}
		if (own === undefined) return fallback;
		switch (name) {
			case "headers":
				return mergeHeaders(fallback as HeaderRecord, own);
			case "originHeaders":
				return mergeOriginHeaders(fallback as Readonly<Record<string, HeaderRecord>>, own);
			// The same function as the default's runs once, not twice.
			case "onAttempt":
			case "onAttemptError":
			case "onRetry":
			case "onSettled":
				return typeof own === "function" && own !== fallback
					? composeObservers(fallback as Observer, own as Observer)
					: own;
			case "onError":
				return typeof own === "function" && own !== fallback && runsOnErrorAsHook()
					? composeObservers(fallback as Observer, own as Observer)
					: own;
			case "signal": {
				if (own === fallback || findInvalidSignal(own) !== undefined) return own;
				const combined = combineSignals(own as AbortSignal, fallback as AbortSignal);
				releases.push(combined.release);
				return combined.signal;
			}
			default:
				return own;
		}
	};

	// A fresh target, not the caller's object: with a frozen options object,
	// returning a merged value would break the `Proxy` invariants.
	const options = new Proxy(Object.create(null) as O, {
		get: (_target, key) => {
			if (key === CLIENT_POLICY) return client.policy;
			if (isDefaultName(key) && (key === "future" || client.values.has(key))) {
				return valueOf(key);
			}
			return Reflect.get(call, key);
		},
	}) as O & { readonly [CLIENT_POLICY]: ClientPolicy };

	return {
		options,
		release: () => {
			for (const release of releases) release();
		},
	};
};

//#endregion
