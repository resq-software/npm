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

## 1.1.0

### Minor Changes

- [#406](https://github.com/resq-software/npm/pull/406) [`d4a3a11`](https://github.com/resq-software/npm/commit/d4a3a11b63794df7b405bc66eb0006ede747e2b6) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Fix Redis reset deleting child identities and restoring blocks from in-flight checks, add explicit Redis timeout policy options, keep calls made inside a leading debounce callback, and drain all satisfiable token bucket waiters per refill

- [#406](https://github.com/resq-software/npm/pull/406) [`d4a3a11`](https://github.com/resq-software/npm/commit/d4a3a11b63794df7b405bc66eb0006ede747e2b6) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Add SlidingWindowCounter.dispose() and unref its cleanup timer so the counter no longer keeps the process alive

### Patch Changes

- [#406](https://github.com/resq-software/npm/pull/406) [`d4a3a11`](https://github.com/resq-software/npm/commit/d4a3a11b63794df7b405bc66eb0006ede747e2b6) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Fix LeakyBucketLimiter releasing without spacing, TokenBucketLimiter dropping queued waiters, debounce ignoring maxWait and discarding flush(), and MemoryRateLimitStore resetting a key's counter when windowMs changes

- [#406](https://github.com/resq-software/npm/pull/406) [`d4a3a11`](https://github.com/resq-software/npm/commit/d4a3a11b63794df7b405bc66eb0006ede747e2b6) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Fix throttle trailing call using stale arguments, debounce leading replay, Redis store reset no-op (reset now clears the key in Redis and the local blocked cache, with glob characters in the key escaped so it cannot wipe other keys) and TokenBucketLimiter tryAcquire jumping the queue
- Updated dependencies [[`d4a3a11`](https://github.com/resq-software/npm/commit/d4a3a11b63794df7b405bc66eb0006ede747e2b6), [`d4a3a11`](https://github.com/resq-software/npm/commit/d4a3a11b63794df7b405bc66eb0006ede747e2b6), [`d4a3a11`](https://github.com/resq-software/npm/commit/d4a3a11b63794df7b405bc66eb0006ede747e2b6), [`d4a3a11`](https://github.com/resq-software/npm/commit/d4a3a11b63794df7b405bc66eb0006ede747e2b6), [`d4a3a11`](https://github.com/resq-software/npm/commit/d4a3a11b63794df7b405bc66eb0006ede747e2b6), [`d4a3a11`](https://github.com/resq-software/npm/commit/d4a3a11b63794df7b405bc66eb0006ede747e2b6)]:
  - @resq-systems/dsa@3.0.1
  - @resq-systems/types@0.2.1

## 1.0.0

### Major Changes

- [#359](https://github.com/resq-software/npm/pull/359) [`e3b7444`](https://github.com/resq-software/npm/commit/e3b7444f09d9fa14b48edbaf00ecee3b4bec9273) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Require effect ^4.0.0 stable and import the HTTP client from the flattened `effect/http` path

### Patch Changes

- Updated dependencies [[`e3b7444`](https://github.com/resq-software/npm/commit/e3b7444f09d9fa14b48edbaf00ecee3b4bec9273)]:
  - @resq-systems/dsa@3.0.0

## 0.4.3

### Patch Changes

- Updated dependencies [[`b43014e`](https://github.com/resq-software/npm/commit/b43014e16296172959680150ad1a31d6cf346b04)]:
  - @resq-systems/types@0.2.0

## 0.4.2

### Patch Changes

- [#195](https://github.com/resq-software/npm/pull/195) [`2860be7`](https://github.com/resq-software/npm/commit/2860be7c0f4a16c3f61952668450553b2e959998) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Reuse @resq-systems/dsa Queue for the FIFO waiter queues in TokenBucketLimiter and LeakyBucketLimiter instead of hand-rolled Array push/shift

- Updated dependencies [[`f2af02b`](https://github.com/resq-software/npm/commit/f2af02b534e9cf86a940fad487032d5453a789ce), [`2860be7`](https://github.com/resq-software/npm/commit/2860be7c0f4a16c3f61952668450553b2e959998)]:
  - @resq-systems/dsa@2.1.0

## 0.4.1

### Patch Changes

- [#179](https://github.com/resq-software/npm/pull/179) [`4a8cf9a`](https://github.com/resq-software/npm/commit/4a8cf9a1d0b8d76e9c380067c446a209117032a2) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Replace `workspace:*` internal dependency ranges with concrete semver so published packages install cleanly outside the monorepo

## 0.4.0

### Minor Changes

- [#171](https://github.com/resq-software/npm/pull/171) [`1f28d41`](https://github.com/resq-software/npm/commit/1f28d4141dbaf389f0096cb93fde02e2a553e3ca) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Add RateLimiter (keyless) and KeyedRateLimiter (per-key) Strategy interfaces so TokenBucketLimiter/LeakyBucketLimiter and SlidingWindowCounter are interchangeable behind a shared type

### Patch Changes

- [#171](https://github.com/resq-software/npm/pull/171) [`1f28d41`](https://github.com/resq-software/npm/commit/1f28d4141dbaf389f0096cb93fde02e2a553e3ca) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Republish with corrected manifests. Earlier releases via the tag-triggered
  `release-package.yml` workflow used `bunx npm publish`, which does not rewrite
  Bun's `workspace:*` protocol, so these packages shipped with unresolvable
  `workspace:*` dependencies (`@resq-systems/types`, `@resq-systems/dsa`,
  `@resq-systems/constants`) that break `bun install` / `npm install` in
  downstream consumers. The workflow now uses `bun publish`, which resolves the
  protocol to concrete versions at pack time.

  `@resq-systems/rate-limiting` additionally re-adds a `@deprecated`
  `RateLimitCheckResult` type alias for the renamed `RateLimitDecision`, restoring
  backward compatibility for consumers written before the rename.

- Updated dependencies [[`1f28d41`](https://github.com/resq-software/npm/commit/1f28d4141dbaf389f0096cb93fde02e2a553e3ca)]:
  - @resq-systems/dsa@2.0.0

## 0.3.0

### Minor Changes

- [#167](https://github.com/resq-software/npm/pull/167) [`c80c8b8`](https://github.com/resq-software/npm/commit/c80c8b8f0eecd3e12af3e74cdd26aac98337675b) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Rebrand to ResQ Systems: rename npm scope `@resq-sw/*` → `@resq-systems/*`

  **BREAKING (npm scope rename):** every package is republished under the new
  `@resq-systems` scope. Consumers must update imports and dependencies from
  `@resq-sw/<pkg>` to `@resq-systems/<pkg>`; the old `@resq-sw/*` packages will be
  deprecated on npm. Also updates the short brand name to "ResQ Systems", email
  copy and From-name to "ResQ Systems", and standardizes copyright/author metadata
  to "ResQ Systems, Inc." Domains (`resq.software`) and the product name
  ("ResQ Tactical OS") are unchanged.

- [#168](https://github.com/resq-software/npm/pull/168) [`1d0f73c`](https://github.com/resq-software/npm/commit/1d0f73c6b8dbb5a09e3260ad78ab1fd7ac5c4636) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Brand limiter capacities as PositiveInt/PositiveMillis and unify rate-limit checks on one RateLimitDecision discriminated union (breaking: renames limited/total/resetTime to allowed/limit/resetAt)

### Patch Changes

- Updated dependencies [[`1d0f73c`](https://github.com/resq-software/npm/commit/1d0f73c6b8dbb5a09e3260ad78ab1fd7ac5c4636), [`1d0f73c`](https://github.com/resq-software/npm/commit/1d0f73c6b8dbb5a09e3260ad78ab1fd7ac5c4636), [`c80c8b8`](https://github.com/resq-software/npm/commit/c80c8b8f0eecd3e12af3e74cdd26aac98337675b)]:
  - @resq-systems/dsa@1.0.0
  - @resq-systems/types@0.1.0

## 0.2.0

### Minor Changes

- [#152](https://github.com/resq-software/npm/pull/152) [`23ce8e3`](https://github.com/resq-software/npm/commit/23ce8e3f59c54a010bff42b3b2a76b6df0b2dc99) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Resolve security, algorithmic consistency, and memory leak issues:
  - @resq-sw/security: Implement recursive prototype pollution protection in `sanitizeJson` and `sanitizeObject`. Integrate DOMPurify for HTML sanitization when `allowHtml` is enabled in `validateUserInput`.
  - @resq-sw/http: Add SSRF protection with optional `allowedHosts` and `blockedHosts` in `FetcherOptions` to restrict requests to internal or untrusted networks.
  - @resq-sw/rate-limiting: Address memory leaks in memory-based rate-limit stores, `KeyedThrottle`, and `KeyedDebounce` by using the LRU cache from `@resq-sw/dsa` with configurable capacity limits.
  - @resq-sw/dsa: Add an optional `onEvict` callback to `LRUCache` to support cleanup tasks like canceling active timers during eviction, and skip expired entries when calling keys(), values(), and entries() iterators.

### Patch Changes

- [#156](https://github.com/resq-software/npm/pull/156) [`52a18eb`](https://github.com/resq-software/npm/commit/52a18eba2e89d17aa6056c802b16fff53bdbfde1) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Correct the `effect` peer ranges to the versions these packages are actually built and tested against.

  Every package here declared `effect: ">=3.0.0"` while pinning `effect@4.0.0-beta.*` in
  devDependencies, so v3 was never exercised. Checked against effect `3.21.4` (the newest v3),
  these runtime symbols do not exist:

  - `@resq-sw/http` — `Schema.Literals`, `Schema.decodeUnknownExit`, `Effect.timeoutOrElse`,
    `Schedule.both`, `Schedule.while`
  - `@resq-sw/dsa` — `Schema.isGreaterThan`, `Schema.isGreaterThanOrEqualTo`, `Schema.isMinLength`
  - `@resq-sw/email-templates` — `Schema.decodeUnknownExit`, `Schema.isPattern`, `Schema.Literals`
  - `@resq-sw/security` — `Schema.decodeUnknownExit`, `Schema.isGreaterThan`, `Schema.isPattern`,
    `Schema.Literals`, `Schema.makeFilter`

  `@resq-sw/rate-limiting` has no such gap on 3.21.4, but `Schema` only entered effect core at
  3.10, so `>=3.0.0` was wrong there too; its range now matches what CI builds against.

  All five move to `effect: ">=4.0.0-beta.78"`.

  `@resq-sw/http` additionally drops its required `@effect/platform` peer. It imports only
  `effect` and `effect/unstable/http` — `@effect/platform` appears nowhere in `src/`, is not even
  a devDependency, and has no v4 release; its v3 line imports `effect/Either` and `effect/FiberRef`,
  which effect v4 removed, so installing it alongside effect v4 yields an unimportable module.
  The optional `@effect/platform-bun` peer moves from `>=0.40.0` to `>=4.0.0-beta.78`, because the
  old range resolved to `0.90.0` — the v3 line — steering Bun consumers into the same broken pairing.

  No runtime or API change in any package: exports, behavior, and types are untouched.

- Updated dependencies [[`52a18eb`](https://github.com/resq-software/npm/commit/52a18eba2e89d17aa6056c802b16fff53bdbfde1), [`23ce8e3`](https://github.com/resq-software/npm/commit/23ce8e3f59c54a010bff42b3b2a76b6df0b2dc99)]:
  - @resq-sw/dsa@0.2.0

## 0.1.2

### Patch Changes

- [#141](https://github.com/resq-software/npm/pull/141) [`2a3c926`](https://github.com/resq-software/npm/commit/2a3c926fc6fb88cae74984f637f99cf37de5da71) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Adopt effect 4.0.0-beta.93: bump the pinned dev version and the root effect override from beta.50, validated against the full build and test suite

- [#145](https://github.com/resq-software/npm/pull/145) [`c6982a6`](https://github.com/resq-software/npm/commit/c6982a6474860ddc400c622c7b9d3e2dfafe58d8) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Add @total-typescript/ts-reset devDependency and reset.d.ts to improve global typing defaults during development, keeping it out of the published library output.

- [#145](https://github.com/resq-software/npm/pull/145) [`c6982a6`](https://github.com/resq-software/npm/commit/c6982a6474860ddc400c622c7b9d3e2dfafe58d8) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Update TypeScript to 7.0.2 across all packages

# @resq-sw/rate-limiting

## 0.1.1

### Patch Changes

- [`43626e2`](https://github.com/resq-software/npm/commit/43626e2616195cf50df5b932054320e2db6c3373) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Initial release with tsdown builds, comprehensive tests, and package READMEs
