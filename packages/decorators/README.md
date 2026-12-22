<!--
  Copyright 2026 ResQ Systems, Inc.

  Licensed under the Apache License, Version 2.0 (the "License");
  you may not use this file except in compliance with the License.
  You may obtain a copy of the License at

      http://www.apache.org/licenses/LICENSE-2.0

  Unless required by applicable law or agreed to in writing, software
  distributed under the License is distributed on an "AS IS" BASIS,
  WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
  See the License for the specific language governing permissions and
  limitations under the License.
-->

# @resq-systems/decorators

[![npm](https://img.shields.io/npm/v/%40resq-systems%2Fdecorators?style=flat-square)](https://www.npmjs.com/package/@resq-systems/decorators)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue?style=flat-square)](../../LICENSE)
[![deps](https://img.shields.io/badge/runtime%20deps-0-25c68a?style=flat-square)](./package.json)

> TypeScript method and class decorators for caching, rate limiting, control flow, and observability.

## Installation

```bash
bun add @resq-systems/decorators
```

Zero runtime dependencies.

## Quick Start

```ts
import { memoize, throttle, bind, debounce } from "@resq-systems/decorators";

class SearchService {
  @memoize()
  computeExpensive(n: number): number { return n * n; }

  @throttle(200)
  handleScroll(): void { /* at most once per 200ms */ }

  @debounce(300)
  onInput(query: string): void { /* fires after 300ms idle */ }

  @bind
  handleClick(): void { /* `this` always bound to instance */ }
}
```

## API Reference

### `@after(config)`

Executes a function after the decorated method completes.

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `func` | `((data: { args, response }) => void) \| string` | required | Callback or method name on `this` |
| `wait` | `boolean` | `false` | When `true`, awaits `func` (its throw/rejection rejects the call). When `false`, `func` is fire-and-forget: a throw or rejection is reported to `console.error` (never re-raised) and never changes the method's result |

```ts
class Service {
  @after({ func: ({ response }) => console.log(response), wait: true })
  async save(data: string) { return db.save(data); }
}
```

Also exported: `afterFn(method, config)` -- standalone wrapper function.

### `@before(config)`

Executes a function before the decorated method runs.

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `func` | `(() => void) \| string` | required | Callback or method name on `this` |
| `wait` | `boolean` | `false` | When `true`, awaits `func` and a throw/rejection aborts the method (guard). When `false`, `func` is fire-and-forget: a throw or rejection is reported to `console.error` (never re-raised) and the method still runs |

```ts
class Service {
  @before({ func: 'validateState', wait: true })
  process() { /* runs after validateState */ }
}
```

Also exported: `beforeFn(method, config)`.

### `@bind`

Automatically binds a method to its class instance using lazy binding on first access.

```ts
class Component {
  @bind
  handleClick(): void { /* `this` is always correct */ }
}
const fn = new Component().handleClick; // safely detached
```

Also exported: `bindFn(method, context)`.

### `@debounce(delayMs)`

Debounces method calls -- only executes after `delayMs` of inactivity.

- **delayMs** (`number`) -- delay in milliseconds.

```ts
class Editor {
  @debounce(500)
  autoSave(content: string): void { localStorage.setItem("draft", content); }
}
```

Also exported: `debounceFn(method, delayMs)`.

### `@delay(delayMs)`

Delays method execution by `delayMs` milliseconds.

- **delayMs** (`number`) -- delay in milliseconds.

```ts
class Animator {
  @delay(1000)
  fadeOut(el: HTMLElement): void { el.style.opacity = "0"; }
}
```

Also exported: `delayFn(method, delayMs)`.

### `@delegate(keyResolver?)`

Deduplicates concurrent async method calls. Calls with the same key share a single promise.

- **keyResolver** (`(...args) => string`, optional) -- custom key function; defaults to the same type-aware key as `@memoize` (`null`, `undefined`, `NaN`, `Infinity` and bigints stay distinct; symbols are keyed by description).

```ts
class Api {
  @delegate((id: string) => id)
  async fetchUser(id: string): Promise<User> { return fetch(`/users/${id}`).then(r => r.json()); }
}
```

Also exported: `delegateFn(method, keyResolver?)`.

### `@execTime(arg?)`

Measures and reports method execution time. Supports both legacy and Stage 3 decorators.

- **arg** (`ReportFunction | string`, optional) -- custom reporter function, a label string, or a method name on `this`.

```ts
class Monitor {
  @execTime()
  processData(data: unknown[]): void { /* logs execution time */ }

  @execTime("DB Query")
  async query(): Promise<void> { /* logs "DB Query execution time: Xms" */ }

  @execTime((data) => metrics.record(data.execTime))
  compute(): void { /* custom reporter */ }
}
```

Also exported: `execTimeFn(method, arg?)`.

### `@selfExecute`

Class decorator that auto-instantiates the class on load.

```ts
@selfExecute
class Singleton {
  constructor() { console.log("Created"); }
}
// Instance created immediately when module loads
```

### `@memoize(configOrTTL?)`

Caches synchronous method results by arguments.

| Overload | Parameter | Description |
|----------|-----------|-------------|
| `@memoize()` | none | Cache indefinitely |
| `@memoize(60000)` | `number` | Cache with TTL in ms |
| `@memoize({ cache, keyResolver, expirationTimeMs })` | `MemoizeConfig` | Full config |

A TTL (`expirationTimeMs`) must be a finite number of milliseconds; `NaN` or `Infinity` throws a `RangeError` when the memoized function is built (same for `@memoizeAsync`).

```ts
class Calc {
  @memoize(30000)
  fibonacci(n: number): number { return n <= 1 ? n : this.fibonacci(n-1) + this.fibonacci(n-2); }
}
```

Also exported: `memoizeFn(method, configOrTTL?)`.

The default cache key is a type-aware `JSON.stringify` of the arguments, so `null`, `undefined`, `NaN`, `Infinity` and bigints are distinct keys. Symbols are keyed by description; pass a `keyResolver` when that is not enough.

### `@memoizeAsync(configOrTTL?)`

Caches async method results with promise deduplication. Same overloads as `@memoize`.

```ts
class Api {
  @memoizeAsync({ expirationTimeMs: 60000 })
  async getConfig(): Promise<Config> { return fetch("/config").then(r => r.json()); }
}
```

With a TTL, an entry is served only while the write that stored it is younger than the TTL, counted from just before its `set` was issued, even when an async cache (Redis and the like) misbehaves:

- A `delete` that fails, or has not settled after 10 s, is retried with jittered backoff (250 ms, doubling to 30 s, 20 attempts) and logged with `console.error` on the first failure, every tenth, and when it gives up. The entry is refused in the meantime, and after giving up until the key is written again. Retries don't keep the process alive.
- A `set` that rejects gets a second sweep 30 s after its eviction, in case the write still reaches the store. For 30 s after the rejection, a newer write of the key is served no longer than the rejected one would have been, since that write may still land on top of it. So a rejection can leave the key uncached for up to 30 s plus the time its `set` took, minus the TTL, and for longer while rejections keep coming. Once the second sweep has run, the key is refused while it has no write on record, and a newer write is served by its own deadline. Only a rejected write that lands more than 30 s after its rejection, on top of a newer write, can be served past its TTL (until the newer write's deadline).
- A new write waits (up to 10 s) for a `delete` of the same key still in flight, so that delete cannot remove it. A `delete` that reported failure but still reaches the store later can remove the newer entry early; that costs a recompute, never a stale value.

A hit is judged by the serving deadline in force when its `get` started, so a slow read that overlaps an eviction is still refused once that deadline has passed. A TTL of 0 or less caches nothing: the cache is neither read nor written (concurrent calls still share one computation). The expiry records live in memory, so entries another process wrote, or this one before a restart, are not covered. Each memoizer must own its keys in the store: an entry another memoizer, process or client wrote under the same key is served without an expiry record, and this memoizer's evictions (retries and second sweeps included) can remove it, costing that writer a recompute. Eviction failures are reported with `console.error`; the message never includes the key, but the cache's own error is passed along as it is.

Also exported: `memoizeAsyncFn(method, configOrTTL?)`.

### `@observe` / `@observe(callback)`

Property decorator that watches assignments.

Under assign semantics (`useDefineForClassFields: false`, or a target below ES2022) `@observe` works on its own. Under define semantics (the default for ES2022+ targets and Bun/oxc) an initialised field becomes an own property that shadows the prototype accessor, so the callback would never fire. Decorate the class with `@observed` to fix that: it re-installs the observer on every instance right after construction. It is a no-op under assign semantics, so it is safe to always add.

```ts
@observed
class State {
  @observe
  count: number = 0; // logs "setting property State#count = <value>" on later writes

  @observe((val: string) => analytics.track("name", val))
  name: string = "";
}
```

Notes on `@observed`:
- The field's initial value is stored but not reported (an initialiser is not an assignment under define semantics).
- Observed fields converted this way keep per-instance storage and stay enumerable.
- Put `@observed` on every class that declares `@observe`d fields (a subclass needs its own).
- Public static fields behave as on the undecorated class: assigning through the decorated class (even a static added later) is visible to static methods, a subclass assignment shadows on the subclass only, and non-writable statics still reject assignment. Static methods run with the original class as `this` (so `static #x` works). Limits: `delete Decorated.field` only removes the wrapper's view, and `Object.getOwnPropertyDescriptor` shows static fields as accessors.
- A non-configurable or non-writable observed field makes construction throw a `TypeError` instead of silently not observing.

### `@rateLimit(config)`

Limits method calls to a fixed number within a time window.

| Option | Type | Description |
|--------|------|-------------|
| `timeSpanMs` | `number` | Time window in ms |
| `allowedCalls` | `number` | Max calls per window |
| `exceedHandler` | `() => void` | Called when limit exceeded |
| `keyResolver` | `(...args) => string` | Per-key limiting |
| `rateLimitCounter` | `RateLimitCounter` | Custom counter implementation |

```ts
class Api {
  @rateLimit({ timeSpanMs: 1000, allowedCalls: 5 })
  call(): void { /* max 5 per second */ }
}
```

Also exported: `rateLimitFn(method, config)`, `SimpleRateLimitCounter`.

### `@readonly()`

Makes a method non-writable (prevents reassignment).

```ts
class Secure {
  @readonly()
  getSecret(): string { return this.secret; }
}
```

### `@throttle(delayMs)`

Throttles method calls to at most once per `delayMs` milliseconds.

- **delayMs** (`number`) -- throttle interval.

```ts
class Scroll {
  @throttle(100)
  onScroll(): void { /* max once per 100ms */ }
}
```

Also exported: `throttleFn(method, delayMs)`.

### `@throttleAsync(parallelCalls?)`

Limits concurrent async method executions. Excess calls are queued.

- **parallelCalls** (`number`, default `1`) -- max concurrent executions; must be a positive integer (or `Infinity`), otherwise a `RangeError` is thrown instead of calls queuing forever.

```ts
class Processor {
  @throttleAsync(3)
  async process(item: Item): Promise<Result> { /* max 3 concurrent */ }
}
```

Also exported: `throttleAsyncFn(method, parallelCalls?)`, `ThrottleAsyncExecutor`.

## Types

All decorator types are exported: `Method`, `Decorator`, `AsyncMethod`, `AsyncDecorator`. `Decorator` and `AsyncDecorator` are generic over the decorated method and return `TypedPropertyDescriptor<F>`, preserving the original method signature end-to-end instead of erasing it to `Method<any>`.

## Prerequisites

- **Runtime**: Bun 1.1+ or Node.js 20+
- **Compiler Option**: Requires `"experimentalDecorators": true` in your `tsconfig.json`.

## Configuration

- **Decorator Flags**: Configure your TypeScript target to support ES2022 classes.

## Testing

```sh
bun --filter @resq-systems/decorators test
```

## Troubleshooting

- **Legacy Decorators Compiler Warning**: If you get a warning about decorator signatures, ensure `experimentalDecorators` is enabled under `compilerOptions`.


## License

Apache-2.0
