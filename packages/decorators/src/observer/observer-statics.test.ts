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

// biome-ignore-all lint/complexity/noStaticOnlyClass: the fixtures are static-only classes by design
// biome-ignore-all lint/complexity/noThisInStatic: `this` is the receiver under test

import { describe, expect, test } from "vitest";
import { observe, observed } from "./observer.js";

/** Builds the same class twice: undecorated (the oracle) and wrapped by `observed`. */
const pair = () => {
	class Counter {
		static value = 1;
		static read(this: { value: number }): number {
			return this.value;
		}
		static get doubled(): number {
			return this.value * 2;
		}
	}
	class Plain {
		static value = 1;
		static read(this: { value: number }): number {
			return this.value;
		}
		static get doubled(): number {
			return this.value * 2;
		}
	}
	return { Decorated: observed(Counter), Plain };
};

describe("@observed preserves public static-field behaviour", () => {
	test("assignment through the class is visible to static methods and getters", () => {
		const { Decorated, Plain } = pair();
		Decorated.value = 2;
		Plain.value = 2;
		expect(Decorated.read()).toBe(Plain.read());
		expect(Decorated.read()).toBe(2);
		expect(Decorated.doubled).toBe(4);
		expect(Decorated.value).toBe(2);
	});

	test("a subclass assignment shadows on the subclass only", () => {
		const { Decorated, Plain } = pair();
		class Sub extends Decorated {}
		class PlainSub extends Plain {}
		Sub.value = 3;
		PlainSub.value = 3;
		expect(Sub.value).toBe(3);
		expect(Sub.read()).toBe(PlainSub.read());
		expect(Decorated.value).toBe(1);
		expect(Decorated.read()).toBe(1);
		expect(Object.hasOwn(Sub, "value")).toBe(Object.hasOwn(PlainSub, "value"));
	});

	test("a subclass without its own value tracks the base class's latest value", () => {
		const { Decorated } = pair();
		class Sub extends Decorated {}
		Decorated.value = 9;
		expect(Sub.value).toBe(9);
		expect(Sub.read()).toBe(9);
	});

	test("non-writable static fields still reject assignment", () => {
		class Frozen {
			static limit = 5;
			static {
				Object.defineProperty(this, "limit", { writable: false });
			}
		}
		const Wrapped = observed(Frozen);
		expect(() => {
			Wrapped.limit = 6;
		}).toThrow(TypeError);
		expect(Wrapped.limit).toBe(5);
		class Sub extends Wrapped {}
		expect(() => {
			Sub.limit = 7;
		}).toThrow(TypeError);
	});

	test("enumerability of static fields matches the undecorated class", () => {
		const { Decorated, Plain } = pair();
		expect(Object.keys(Decorated)).toEqual(Object.keys(Plain));
		expect(Object.hasOwn(Decorated, "value")).toBe(true);
	});

	test("private statics and private static methods keep working", () => {
		class Holder {
			static #n = 7;
			static open = 1;
			static #bump(): number {
				return ++this.#n;
			}
			static run(this: unknown): number {
				return (this as typeof Holder).#bump() + (this as typeof Holder).open;
			}
		}
		const Wrapped = observed(Holder);
		Wrapped.open = 10;
		expect(Wrapped.run()).toBe(18);
	});

	test("static properties added after decoration are visible to static methods", () => {
		class Late {
			static read(this: Record<string, unknown>): unknown {
				return this.extra;
			}
		}
		const Wrapped = observed(Late) as typeof Late & { extra?: number };
		Wrapped.extra = 5;
		expect(Wrapped.read()).toBe(5);
		expect(Wrapped.extra).toBe(5);
	});

	test("a subclass of a decorated class shadows added statics on the subclass only", () => {
		class Late {
			static read(this: Record<string, unknown>): unknown {
				return this.extra;
			}
		}
		const Wrapped = observed(Late) as typeof Late & { extra?: number };
		class Sub extends Wrapped {}
		(Sub as typeof Sub & { extra?: number }).extra = 4;
		expect(Sub.read()).toBe(4);
		expect(Wrapped.read()).toBeUndefined();
	});
});

describe("@observed edge cases", () => {
	test("observed(observed(C)) preserves statics, instances and observation", () => {
		const seen: number[] = [];
		class Box {
			static value = 1;
			static read(this: { value: number }): number {
				return this.value;
			}
			@observe((v: number) => seen.push(v))
			n = 0;
		}
		const Twice = observed(observed(Box));
		Twice.value = 5;
		expect(Twice.read()).toBe(5);
		expect(Twice.value).toBe(5);
		const b = new Twice();
		b.n = 3;
		expect(seen).toEqual([3]);
		expect(Twice.name).toBe("Box");
	});

	test("symbol-keyed static fields and methods behave as on the undecorated class", () => {
		const field = Symbol("field");
		const method = Symbol("method");
		const build = () => {
			class K {
				static [field] = 1;
				static [method](this: Record<symbol, number>): number {
					return this[field] as number;
				}
			}
			return K;
		};
		const Plain = build();
		const Decorated = observed(build());
		expect(Object.hasOwn(Decorated, field)).toBe(true);
		expect(Decorated[field]).toBe(1);
		Decorated[field] = 8;
		Plain[field] = 8;
		expect(Decorated[method]()).toBe(Plain[method]());
		expect(Decorated[method]()).toBe(8);
		expect(Reflect.ownKeys(Decorated).includes(field)).toBe(true);
		expect(Reflect.ownKeys(Decorated).includes(method)).toBe(true);
	});

	test("a symbol-keyed static added after decoration reaches static methods", () => {
		const late = Symbol("late");
		class L {
			static read(this: Record<symbol, unknown>): unknown {
				return this[late];
			}
		}
		const W = observed(L) as typeof L & Record<symbol, unknown>;
		W[late] = 4;
		expect(W.read()).toBe(4);
		expect(Object.hasOwn(W, late)).toBe(true);
	});
});
