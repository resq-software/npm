# Changelog

<!--
  Copyright 2026 ResQ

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

## 0.5.2

### Patch Changes

- [#431](https://github.com/resq-software/npm/pull/431) [`5ab9e68`](https://github.com/resq-software/npm/commit/5ab9e68fdc8f57ac8c384d9afcf100039c7dcf3a) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Fix `memoize` and `memoizeAsync` with a TTL above about 24.8 days re-arming their eviction timer every millisecond (with a `TimeoutOverflowWarning` each time) instead of waiting

- [#431](https://github.com/resq-software/npm/pull/431) [`5ab9e68`](https://github.com/resq-software/npm/commit/5ab9e68fdc8f57ac8c384d9afcf100039c7dcf3a) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Fix `memoizeAsync` with a TTL serving expired entries, or leaving them in an async cache for good, when the cache's `delete` fails or hangs, a rejected `set` reaches the store later (within 30 s, even on top of a newer write), a slow `get` overlaps an eviction, or a slow `delete` overtakes the next write; failed and hung deletes are now retried with backoff and logged, an entry is served only while its write is younger than the TTL, counted from when its `set` was issued, and a TTL of 0 or less caches nothing (the cache is neither read nor written)

## 0.5.1

### Patch Changes

- [#428](https://github.com/resq-software/npm/pull/428) [`eeb6038`](https://github.com/resq-software/npm/commit/eeb60384970fa28c6d2ef66050e863c12bbc0e41) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Fix `memoizeAsync` with an async cache deleting a freshly written value when an earlier entry's eviction fell due while the `set` was still in flight, and never expiring a value whose `set` applied the write but then rejected

## 0.5.0

### Minor Changes

- [#406](https://github.com/resq-software/npm/pull/406) [`d4a3a11`](https://github.com/resq-software/npm/commit/d4a3a11b63794df7b405bc66eb0006ede747e2b6) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Add observed class decorator so observe works with define-semantics class fields, validate throttleAsync parallelCalls with a RangeError, keep memoize TTL eviction from evicting a newer entry, and contain before/after fire-and-forget hook failures (a sync throw no longer rejects the call, and neither it nor an async rejection is left as a process-crashing unhandled rejection; both go to console.error)

### Patch Changes

- [#406](https://github.com/resq-software/npm/pull/406) [`d4a3a11`](https://github.com/resq-software/npm/commit/d4a3a11b63794df7b405bc66eb0006ede747e2b6) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Fix throttleAsync slot leak on synchronous throws, bind mis-binding after prototype reads, memoize key collisions and stale TTL expiry, and early memoizeAsync eviction

- [#406](https://github.com/resq-software/npm/pull/406) [`d4a3a11`](https://github.com/resq-software/npm/commit/d4a3a11b63794df7b405bc66eb0006ede747e2b6) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Fix boxed-string memoize keys, hook thenable inspection, non-finite TTLs, private static members under observed and async cache eviction rejections

- [#406](https://github.com/resq-software/npm/pull/406) [`d4a3a11`](https://github.com/resq-software/npm/commit/d4a3a11b63794df7b405bc66eb0006ede747e2b6) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Fix observed classes so assigning a public static field through the decorated class is visible to its static methods, as on the undecorated class

- [#406](https://github.com/resq-software/npm/pull/406) [`d4a3a11`](https://github.com/resq-software/npm/commit/d4a3a11b63794df7b405bc66eb0006ede747e2b6) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Fix the delegate default key aliasing undefined, null, NaN and Infinity and throwing on bigint, and schedule TTL evictions with a min-heap instead of sorting on every insert

## 0.4.0

### Minor Changes

- [#201](https://github.com/resq-software/npm/pull/201) [`13ead7e`](https://github.com/resq-software/npm/commit/13ead7ed21c9165b3b13014c1b88f4af02c42c76) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Fix `@execTime`/`execTimeFn` to return the wrapped method's value and stay synchronous for sync methods (was returning `Promise<void>`), and make `@memoize`/`@memoizeAsync`/`@rateLimit`/`@bind` return signature-preserving `Decorator`/`AsyncDecorator` so decorating concretely-typed methods no longer fails under strict `strictFunctionTypes` (TS1241/TS1270); deprecate `Memoizable`/`AsyncMemoizable`/`RateLimitable`

## 0.3.0

### Minor Changes

- [#171](https://github.com/resq-software/npm/pull/171) [`1f28d41`](https://github.com/resq-software/npm/commit/1f28d4141dbaf389f0096cb93fde02e2a553e3ca) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Harden decorator types: make `Decorator`/`AsyncDecorator` generic over the decorated method so its signature is preserved end-to-end instead of erased to `Method<any>`; default Method/AsyncMethod to unknown and drop `any` across the package; narrow the isFunction/isPromise guards and cache reads; await after-hook responses; and resolve rate-limit async counters and key resolvers. Fixes a `memoizeAsync` cache race where a TTL expiry or concurrent delete between `has()` and `get()` returned `null` instead of recomputing.

## 0.2.0

### Minor Changes

- [#167](https://github.com/resq-software/npm/pull/167) [`c80c8b8`](https://github.com/resq-software/npm/commit/c80c8b8f0eecd3e12af3e74cdd26aac98337675b) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Rebrand to ResQ Systems: rename npm scope `@resq-sw/*` → `@resq-systems/*`

  **BREAKING (npm scope rename):** every package is republished under the new
  `@resq-systems` scope. Consumers must update imports and dependencies from
  `@resq-sw/<pkg>` to `@resq-systems/<pkg>`; the old `@resq-sw/*` packages will be
  deprecated on npm. Also updates the short brand name to "ResQ Systems", email
  copy and From-name to "ResQ Systems", and standardizes copyright/author metadata
  to "ResQ Systems, Inc." Domains (`resq.software`) and the product name
  ("ResQ Tactical OS") are unchanged.

## 0.1.2

### Patch Changes

- [#145](https://github.com/resq-software/npm/pull/145) [`c6982a6`](https://github.com/resq-software/npm/commit/c6982a6474860ddc400c622c7b9d3e2dfafe58d8) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Add @total-typescript/ts-reset devDependency and reset.d.ts to improve global typing defaults during development, keeping it out of the published library output.

- [#145](https://github.com/resq-software/npm/pull/145) [`c6982a6`](https://github.com/resq-software/npm/commit/c6982a6474860ddc400c622c7b9d3e2dfafe58d8) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Update TypeScript to 7.0.2 across all packages

# @resq-sw/decorators

## 0.1.1

### Patch Changes

- [`43626e2`](https://github.com/resq-software/npm/commit/43626e2616195cf50df5b932054320e2db6c3373) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Initial release with tsdown builds, comprehensive tests, and package READMEs
