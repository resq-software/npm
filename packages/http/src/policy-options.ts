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
 * Reads the options of a resilience policy's constructor (`retryBudget()`,
 * `originLimit()`), so both refuse bad input with the same `TypeError`s:
 * something that is not an options object, a field they do not know, and a
 * field whose value cannot be read (a getter that throws, a revoked `Proxy`),
 * which keeps the original error as its `cause`. Every description of a value
 * is built without reading it, so describing it never throws either.
 *
 * @module @resq-systems/http/policy-options
 * @internal
 */

/** Longest piece of an unknown option's name shown in an error. */
const MAX_SHOWN_NAME = 64;

/** `Array.isArray`, without the throw a revoked `Proxy` gives. */
export const isArraySafely = (value: unknown): boolean => {
	try {
		return Array.isArray(value);
	} catch {
		return false;
	}
};

/**
 * What `value` is, for an error message: a number as itself, `null`, `array`,
 * or its `typeof`. Never throws, whatever it is given.
 */
export const describeValue = (value: unknown): string =>
	typeof value === "number"
		? String(value)
		: value === null
			? "null"
			: isArraySafely(value)
				? "array"
				: typeof value;

/** `"a"`, `"a" or "b"`, `"a", "b" or "c"`. */
const listNames = (names: ReadonlyArray<string>): string => {
	const quoted = names.map((name) => `"${name}"`);
	return quoted.length < 2
		? quoted.join("")
		: `${quoted.slice(0, -1).join(", ")} or ${quoted[quoted.length - 1]}`;
};

/**
 * Checks a policy constructor's options and returns a reader for its fields.
 *
 * @param policy - The constructor's name, which starts every message.
 * @param options - What the caller passed.
 * @param fields - The fields the constructor knows.
 * @returns A reader that gives a field's value as it is (`undefined` when
 *   unset), for the caller to check.
 * @throws A `TypeError` when `options` is not an object (or one whose keys
 *   cannot be read) or names a field not in `fields`; the reader throws one
 *   naming the field when its value cannot be read. Each keeps what was thrown
 *   as its `cause`.
 */
export const readPolicyOptions = <Field extends string>(
	policy: string,
	options: unknown,
	fields: ReadonlyArray<Field>,
): ((name: Field) => unknown) => {
	if (typeof options !== "object" || options === null || isArraySafely(options)) {
		throw new TypeError(`${policy}: expected an options object, got ${describeValue(options)}`);
	}
	let keys: ReadonlyArray<string>;
	try {
		keys = Object.keys(options);
	} catch (error) {
		throw new TypeError(`${policy}: expected an options object, got one that cannot be read`, {
			cause: error,
		});
	}
	const known: ReadonlyArray<string> = fields;
	for (const key of keys) {
		if (!known.includes(key)) {
			const shown = `${JSON.stringify(key.slice(0, MAX_SHOWN_NAME))}${key.length > MAX_SHOWN_NAME ? "..." : ""}`;
			throw new TypeError(`${policy}: unknown option ${shown}: expected ${listNames(fields)}`);
		}
	}
	const record: Readonly<Record<string, unknown>> = options as Readonly<Record<string, unknown>>;
	return (name) => {
		try {
			return record[name];
		} catch (error) {
			throw new TypeError(`${policy}: invalid option "${name}": its value cannot be read`, {
				cause: error,
			});
		}
	};
};
