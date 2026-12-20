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

import { describe, expect, vi, test } from "vitest";
import { observe, observed } from "./observer.js";

describe("observe decorator", () => {
	test("logs to console when no callback provided", () => {
		const logSpy = vi.fn();
		const originalLog = console.log;
		console.log = logSpy;

		try {
			@observed
			class Component {
				@observe
				count: number = 0;
			}

			const comp = new Component();
			comp.count = 42;

			expect(logSpy).toHaveBeenCalledWith("setting property Component#count = 42");
		} finally {
			console.log = originalLog;
		}
	});

	test("invokes custom callback on property set", () => {
		const cb = vi.fn();

		@observed
		class Component {
			@observe(cb)
			name: string = "";
		}

		const comp = new Component();
		comp.name = "hello";

		expect(cb).toHaveBeenCalledWith("hello");
	});

	test("getter returns the set value", () => {
		class Component {
			@observe(() => {})
			value: number = 0;
		}

		const comp = new Component();
		comp.value = 99;
		expect(comp.value).toBe(99);
	});

	test("calls callback on every assignment", () => {
		const values: number[] = [];

		@observed
		class Component {
			@observe((v: number) => values.push(v))
			counter: number = 0;
		}

		const comp = new Component();
		comp.counter = 1;
		comp.counter = 2;
		comp.counter = 3;

		expect(values).toEqual([1, 2, 3]); // the 3 assignments; the initialiser is not reported
	});

	test("throws TypeError with incorrect parameters", () => {
		expect(() => {
			(observe as unknown as (arg: number) => void)(123);
		}).toThrow(TypeError);
	});
});

describe("observe decorator field semantics", () => {
	test("fires for assignments to an instance that has no own data property shadowing the accessor", () => {
		const cb = vi.fn();
		class Component {
			@observe(cb)
			count!: number;
		}

		const comp = new Component();
		Object.hasOwn(comp, "count") && Reflect.deleteProperty(comp, "count");
		comp.count = 1;

		expect(cb).toHaveBeenCalledWith(1);
	});

	test("documented limitation: an own data property (define semantics) shadows the accessor", () => {
		const cb = vi.fn();
		class Component {
			@observe(cb)
			count!: number;
		}

		const comp = new Component();
		Object.defineProperty(comp, "count", { value: 0, writable: true, configurable: true });
		comp.count = 1;

		expect(cb).not.toHaveBeenCalled();
	});
});

describe("@observed companion class decorator (define semantics)", () => {
	test("fires the callback for every assignment after construction", () => {
		// Arrange: a real initialised field, compiled with define semantics here.
		const values: number[] = [];
		@observed
		class Component {
			@observe((v: number) => values.push(v))
			counter: number = 0;
		}

		// Act
		const comp = new Component();
		comp.counter = 1;
		comp.counter = 2;
		comp.counter = 3;

		// Assert: the initial field value is not an assignment; the three writes are.
		expect(values).toEqual([1, 2, 3]);
		expect(comp.counter).toBe(3);
	});

	test("logs to the console when no callback is provided", () => {
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		try {
			@observed
			class Component {
				@observe
				count: number = 0;
			}

			const comp = new Component();
			comp.count = 42;

			expect(logSpy).toHaveBeenCalledWith("setting property Component#count = 42");
		} finally {
			logSpy.mockRestore();
		}
	});

	test("keeps per-instance values and keeps the property enumerable", () => {
		const seen: string[] = [];
		@observed
		class Component {
			@observe((v: string) => seen.push(v))
			name: string = "initial";
		}

		const a = new Component();
		const b = new Component();
		a.name = "a";

		expect(a.name).toBe("a");
		expect(b.name).toBe("initial");
		expect(Object.keys(a)).toContain("name");
		expect(seen).toEqual(["a"]);
	});

	test("preserves the class identity, name and constructor arguments", () => {
		@observed
		class Component {
			@observe(() => {})
			value: number;
			constructor(value: number) {
				this.value = value;
			}
		}

		const comp = new Component(7);

		expect(Component.name).toBe("Component");
		expect(comp).toBeInstanceOf(Component);
		expect(comp.value).toBe(7);
	});

	test("observes every decorated field, including several on one class", () => {
		const log: string[] = [];
		@observed
		class Component {
			@observe((v: number) => log.push(`x=${v}`))
			x: number = 0;
			@observe((v: number) => log.push(`y=${v}`))
			y: number = 0;
		}

		const comp = new Component();
		comp.x = 1;
		comp.y = 2;

		expect(log).toEqual(["x=1", "y=2"]);
	});

	test("observes fields declared on an observed base class when the subclass is also observed", () => {
		const log: number[] = [];
		@observed
		class Base {
			@observe((v: number) => log.push(v))
			base: number = 0;
		}
		@observed
		class Derived extends Base {
			@observe((v: number) => log.push(v * 10))
			derived: number = 0;
		}

		const d = new Derived();
		d.base = 1;
		d.derived = 2;

		expect(log).toEqual([1, 20]);
	});

	test("throws a TypeError instead of silently not observing a non-configurable field", () => {
		@observed
		class Component {
			@observe(() => {})
			locked: number = 0;
			constructor() {
				Object.defineProperty(this, "locked", { value: 1, writable: true, configurable: false });
			}
		}

		expect(() => new Component()).toThrow(TypeError);
	});

	test("leaves already-working assign semantics untouched", () => {
		// Arrange: emulate assign semantics by applying the decorator by hand to a
		// class that does not declare the field, then assigning in the constructor.
		const values: number[] = [];
		class Component {
			constructor() {
				// Plain [[Set]], exactly what assign semantics emits for an initialiser.
				Reflect.set(this, "counter", 0);
			}
		}
		observe((v: number) => values.push(v))(Component.prototype, "counter");
		const Observed = observed(Component);

		// Act
		const comp = new Observed();
		Reflect.set(comp, "counter", 5);

		// Assert: the construction assignment and the later write both reach the callback.
		expect(values).toEqual([0, 5]);
		expect(Object.hasOwn(comp, "counter")).toBe(false);
	});
});
