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
 * @fileoverview `@observe` property decorator — intercepts assignments to a class
 * property and runs a callback (default: log to the console; optional custom
 * handler) for each new value.
 *
 * @module @resq-systems/decorators/observer/observer
 */

import { isFunction } from "../_utils.js";
import type { ObserverCallback } from "./index.js";

/** Notifier for one observed property: runs the callback or the default log. */
type Notify = (newValue: unknown) => void;

/**
 * Observed properties per prototype, so {@link observed} can find the fields
 * that define semantics turned into shadowing own data properties.
 */
const observedProperties = new WeakMap<object, Map<string | symbol, Notify>>();

/**
 * Builds a property decorator that observes assignments to the decorated
 * property, invoking `cb` (or logging) on each new value.
 *
 * The single `value` closure is shared by the prototype, so every instance reads
 * and writes the same backing slot. The property is also recorded so the
 * companion {@link observed} class decorator can re-install the observer on
 * instances whose field initialiser shadowed the prototype accessor.
 *
 * @template T - The type of the property value.
 * @param cb - Callback to invoke on each assignment; when omitted, assignments
 * are logged to the console.
 * @returns The property decorator.
 */
function factory<T>(cb?: ObserverCallback<T>): PropertyDecorator {
	return (target: object, propertyKey: string | symbol) => {
		let value: T;
		const { name } = target.constructor;
		const notify: Notify = (newValue) => {
			if (cb) {
				cb(newValue as T);
			} else {
				console.log(`setting property ${name}#${String(propertyKey)} = ${newValue}`);
			}
		};
		Object.defineProperty(target, propertyKey, {
			set(newValue: T) {
				value = newValue;
				notify(newValue);
			},
			get() {
				return value;
			},
		});
		const registered = observedProperties.get(target) ?? new Map<string | symbol, Notify>();
		registered.set(propertyKey, notify);
		observedProperties.set(target, registered);
	};
}

/**
 * Convert every observed own data property of `instance` into an own accessor
 * with per-instance storage that notifies on assignment.
 *
 * Walks the instance's prototype chain for registered observed properties. A
 * property that is not an own data property (assign semantics left it to the
 * prototype accessor, or it is already an own accessor) is skipped, which makes
 * the conversion idempotent.
 *
 * @param instance - The freshly constructed instance.
 * @throws {TypeError} When an observed own property cannot be converted because it
 * is non-configurable or non-writable, so observation would silently not work.
 */
function observeOwnProperties(instance: object): void {
	for (
		let proto = Object.getPrototypeOf(instance);
		proto !== null;
		proto = Object.getPrototypeOf(proto)
	) {
		const registered = observedProperties.get(proto);
		if (!registered) continue;
		for (const [propertyKey, notify] of registered) {
			const descriptor = Object.getOwnPropertyDescriptor(instance, propertyKey);
			if (!descriptor || !("value" in descriptor)) continue;
			if (!descriptor.configurable || !descriptor.writable) {
				throw new TypeError(
					`@observed: cannot observe ${String(propertyKey)} because the own property is non-${
						descriptor.configurable ? "writable" : "configurable"
					}`,
				);
			}
			let current: unknown = descriptor.value;
			Object.defineProperty(instance, propertyKey, {
				configurable: true,
				enumerable: descriptor.enumerable,
				get() {
					return current;
				},
				set(newValue: unknown) {
					current = newValue;
					notify(newValue);
				},
			});
		}
	}
}

/**
 * Wrap `original` in a transparent prototype layer for the wrapper class.
 *
 * Assigning a static property through the wrapper that the wrapper does not own
 * would otherwise create a shadowing own property on the wrapper, invisible to
 * static methods (which run with the original class as `this`). This layer sends
 * such an assignment to the original instead. An assignment whose receiver is
 * anything else (a subclass) takes the default path, so it shadows on that
 * subclass only, exactly as in plain JavaScript. A newly created static is also
 * mirrored on the wrapper as an own forwarder (see {@link forwardStaticKey}).
 */
const forwardingBase = (original: object, wrapperRef: () => object): object =>
	new Proxy(original, {
		set(target, key, value, receiver) {
			const wrapper = wrapperRef();
			if (receiver !== wrapper) return Reflect.set(target, key, value, receiver);
			const ok = Reflect.set(target, key, value);
			// Mirror a newly created static as an own forwarder so own-key
			// enumeration and `hasOwn` match the undecorated class.
			if (ok && !Object.hasOwn(wrapper, key)) forwardStaticKey(wrapper, target, key);
			return ok;
		},
	});

/**
 * Re-expose the original class's own static members on `wrapper` so a call made
 * through the wrapper runs with the original constructor as `this`. Inherited
 * statics would otherwise receive the wrapper, and private static members
 * (`static #x`) belong only to the original constructor, so reading them through
 * the wrapper would throw a `TypeError`.
 *
 * - Methods and accessors run with the original as `this` when the receiver is the
 *   wrapper; any other receiver (a subclass) is kept.
 * - Own static data fields become accessors that read and write the original's
 *   slot, so the original and the wrapper never diverge. A write whose receiver is
 *   not the wrapper (a subclass) defines an own data property on that receiver, as
 *   plain assignment would. A non-writable field gets no setter, so assignment
 *   still throws in strict mode. Enumerability is preserved.
 */
const forwardStaticReceivers = (wrapper: object, original: object): void => {
	for (const key of Reflect.ownKeys(original)) forwardStaticKey(wrapper, original, key);
};

/** Install the forwarder for one own static `key` of `original` on `wrapper`. */
function forwardStaticKey(wrapper: object, original: object, key: string | symbol): void {
	if (key === "prototype" || key === "name" || key === "length") return;
	const swap = (self: unknown): unknown => (self === wrapper ? original : self);
	const descriptor = Object.getOwnPropertyDescriptor(original, key);
	if (!descriptor) return;
	if (descriptor.get || descriptor.set) {
		if (!descriptor.configurable) return;
		const { get, set } = descriptor;
		Object.defineProperty(wrapper, key, {
			configurable: true,
			enumerable: descriptor.enumerable,
			get: get
				? function (this: unknown) {
						return get.call(swap(this));
					}
				: undefined,
			set: set
				? function (this: unknown, value: unknown) {
						set.call(swap(this), value);
					}
				: undefined,
		});
	} else if (typeof descriptor.value === "function" && !descriptor.enumerable) {
		if (!descriptor.configurable) return;
		const method = descriptor.value as (...args: unknown[]) => unknown;
		Object.defineProperty(wrapper, key, {
			configurable: true,
			enumerable: false,
			writable: descriptor.writable,
			value: function (this: unknown, ...args: unknown[]) {
				return method.apply(swap(this), args);
			},
		});
	} else {
		Object.defineProperty(wrapper, key, {
			configurable: true,
			enumerable: descriptor.enumerable,
			get: () => Reflect.get(original, key),
			set: descriptor.writable
				? function (this: unknown, value: unknown) {
						if (this === wrapper) {
							Reflect.set(original, key, value);
							return;
						}
						Object.defineProperty(this as object, key, {
							value,
							writable: true,
							enumerable: true,
							configurable: true,
						});
					}
				: undefined,
		});
	}
}

/**
 * Companion class decorator that makes {@link observe} work when class fields use
 * define semantics (`useDefineForClassFields`, or any ES2022+ target).
 *
 * Under define semantics an initialised (or even bare) field is created as an own
 * data property on each instance, which shadows the accessor `@observe` installs
 * on the prototype, so assignments are never reported. `@observed` wraps the
 * class so that, right after construction, every `@observe`d own data property is
 * replaced by an own accessor (same enumerability, per-instance storage) that
 * reports each later assignment. It is a no-op for properties that assign
 * semantics already routed through the prototype accessor, so it is safe under
 * both settings.
 *
 * Differences and limits:
 * - The field's initial value is stored, not reported: under define semantics an
 *   initialiser is not an assignment, and a bare field is indistinguishable from
 *   one initialised to `undefined`.
 * - Apply it to every class that declares `@observe`d fields; a subclass's own
 *   fields are defined after the base wrapper has run, so an observed subclass
 *   needs its own `@observed`.
 * - The returned subclass keeps the original `name`, prototype chain and static
 *   members. Static methods and accessors invoked on it run with the original
 *   class as `this`, so private static members stay reachable (a static method
 *   that returns `this` therefore returns the original class). Public static
 *   fields behave as on the undecorated class: assigning through the decorated
 *   class (including a property added after decoration) updates the original, so
 *   static methods see it, and a subclass assignment shadows on the subclass only.
 *   Limits: `delete Decorated.field` removes only the wrapper's view, and
 *   `Object.getOwnPropertyDescriptor` reports static fields as accessors. Inside the class
 *   body, TypeScript's legacy decorators rebind the class name to the wrapper, so
 *   write `this.#x` rather than `ClassName.#x` in static members.
 * - A property that is non-configurable or non-writable cannot be observed and
 *   makes construction throw a `TypeError` rather than silently not observing.
 *
 * @template C - The decorated class constructor type.
 * @param target - The class to wrap.
 * @returns A subclass of `target` that installs the observers after construction.
 * @example
 * ```ts
 * @observed
 * class Counter {
 *   @observe((v: number) => metrics.gauge("counter", v))
 *   value: number = 0; // Works even with useDefineForClassFields.
 * }
 *
 * const counter = new Counter();
 * counter.value = 5; // Reports 5.
 * ```
 */
export function observed<C extends new (...args: never[]) => object>(target: C): C {
	const Base = forwardingBase(target, () => Observed) as unknown as new (
		...args: unknown[]
	) => object;
	class Observed extends Base {
		constructor(...args: unknown[]) {
			super(...args);
			observeOwnProperties(this);
		}
	}
	Object.defineProperty(Observed, "name", { value: target.name, configurable: true });
	forwardStaticReceivers(Observed, target);
	return Observed as unknown as C;
}

/**
 * Observe every assignment to a property, logging each new value to the console.
 *
 * Redefines the property on `target` (the prototype) with a getter/setter pair via
 * `Object.defineProperty`, and writes to `console.log` on every assignment. The
 * backing value is held in a single closure shared by the prototype, so all
 * instances read and write the same slot rather than getting per-instance storage.
 *
 * Works as-is under assign semantics for class fields (`useDefineForClassFields:
 * false`, or a target below ES2022 with `experimentalDecorators`). Under define
 * semantics an initialised field is created as an own data property on each
 * instance, which shadows the prototype accessor, so the setter and callback never
 * run — a legacy property decorator cannot prevent that, so also decorate the class
 * with {@link observed}, which re-installs the observer on each instance after
 * construction.
 *
 * @param target - The class prototype.
 * @param propertyKey - The property key.
 * @example
 * ```ts
 * class Counter {
 *   @observe
 *   value: number = 0;
 * }
 *
 * const counter = new Counter();
 * counter.value = 5; // Logs: "setting property Counter#value = 5".
 * counter.value = 10; // Logs: "setting property Counter#value = 10".
 * ```
 */
export function observe(target: object, propertyKey: string | symbol): void;

/**
 * Observe every assignment to a property and invoke `cb` with each new value.
 *
 * The returned decorator redefines the property on the prototype via
 * `Object.defineProperty`; `cb` runs synchronously inside the setter, so a throw
 * from `cb` propagates to the assigning code. As with the default form, the
 * backing value lives in one closure shared across all instances of the class.
 *
 * @template T - The type of the property value.
 * @param cb - Callback to run on each assignment of the observed property.
 * @returns The property decorator.
 * @example
 * ```ts
 * class User {
 *   @observe((value) => {
 *     console.log("Email changed:", value);
 *     validateEmail(value);
 *   })
 *   email: string = "";
 *
 *   @observe((value) => {
 *     metrics.gauge("user.age", value);
 *   })
 *   age: number = 0;
 * }
 *
 * const user = new User();
 * user.email = "test@example.com"; // Logs and validates.
 * user.age = 25; // Records a metric.
 * ```
 */
export function observe<T>(cb: ObserverCallback<T>): PropertyDecorator;

/**
 * Implementation for the {@link observe} overloads: usable directly as a
 * decorator or as a decorator factory that takes a custom callback.
 *
 * @template T - The type of the property value.
 * @param targetOrCb - Either the class prototype (direct decorator use) or a
 * callback function (factory use).
 * @param propertyKey - The property key, present only for direct decorator use.
 * @returns Nothing for direct use, or the property decorator for factory use.
 * @throws {TypeError} If called with an unsupported argument combination.
 */
export function observe<T>(
	targetOrCb: object | ObserverCallback<T>,
	propertyKey?: string | symbol,
) {
	if (propertyKey && !isFunction(targetOrCb)) {
		const decorator = factory();
		return decorator(targetOrCb, propertyKey);
	}
	if (isFunction(targetOrCb)) {
		return factory(targetOrCb as ObserverCallback<T>);
	}
	throw new TypeError("@observe not used with correct parameters!");
}
