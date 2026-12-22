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

## 3.2.1

### Patch Changes

- [#425](https://github.com/resq-software/npm/pull/425) [`fdd159e`](https://github.com/resq-software/npm/commit/fdd159e59c1cfdaf511ceb14efac27f3fb8f3f93) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Fix the fetcher span ending with the decoded body or a throwing callback's exception, pre-flight errors ignoring `createHttpRedactionLayer` names, `3xx` responses being retried by default, `bodyType: "text"` serialisation failures escaping as defects, serialisation errors losing their cause, a caller `Content-Type` stripping the `FormData` multipart boundary, and body-encoding failures reporting attempt 0

## 3.2.0

### Minor Changes

- [#421](https://github.com/resq-software/npm/pull/421) [`58cb5a1`](https://github.com/resq-software/npm/commit/58cb5a1be106993ab0e7166b564648bf8c6db5cf) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Add `baseUrl`, `originHeaders`, `retryOn`, `maxRedirects` and `maxErrorBodyChars` options to the fetcher, so callers can set the base URL per call or per run, send headers to one exact origin only, and replace the retry rule

### Patch Changes

- [#421](https://github.com/resq-software/npm/pull/421) [`58cb5a1`](https://github.com/resq-software/npm/commit/58cb5a1be106993ab0e7166b564648bf8c6db5cf) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Fix `retries: NaN` retrying forever and `retryDelay: Infinity` hanging; `NaN`, negative, fractional-where-whole and unusable infinite numeric options now fail with a `FetcherError` before anything is sent

- [#421](https://github.com/resq-software/npm/pull/421) [`58cb5a1`](https://github.com/resq-software/npm/commit/58cb5a1be106993ab0e7166b564648bf8c6db5cf) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Fix `fetcher()` reading the environment when the effect is built, which threw where `process` is undefined and fixed the base URL at build time; it is now read each time the effect runs, keeps bundler `process.env.NAME` substitution working, and leaves relative paths to `location` in web workers as in browsers

- [#421](https://github.com/resq-software/npm/pull/421) [`58cb5a1`](https://github.com/resq-software/npm/commit/58cb5a1be106993ab0e7166b564648bf8c6db5cf) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Fix query parameters being appended with a second `?` to a URL that already has a query, and being lost inside a `#fragment`

- [#421](https://github.com/resq-software/npm/pull/421) [`58cb5a1`](https://github.com/resq-software/npm/commit/58cb5a1be106993ab0e7166b564648bf8c6db5cf) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Fix `Authorization` and other headers from a provided `FetchHttpClient.RequestInit` being sent to a cross-origin redirect target when the fetcher follows redirects itself

- [#421](https://github.com/resq-software/npm/pull/421) [`58cb5a1`](https://github.com/resq-software/npm/commit/58cb5a1be106993ab0e7166b564648bf8c6db5cf) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Fix host allow/block lists being bypassed by relative paths that resolve to another host in a browser (`//host`, `/\host`, leading whitespace), by `file:` and `data:` URLs, by custom clients that rewrite the URL, and, outside browsers, by redirects: requests with host lists or origin headers now follow `301`/`302`/`303`/`307`/`308` themselves, check every hop and release unfollowed redirect bodies

- [#421](https://github.com/resq-software/npm/pull/421) [`58cb5a1`](https://github.com/resq-software/npm/commit/58cb5a1be106993ab0e7166b564648bf8c6db5cf) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Reject a `baseUrl` with a query or fragment and an `originHeaders` key whose path the URL parser would collapse, release every response of an attempt when it ends on any HttpClient backend, and stop error-body caps from splitting surrogate pairs

- [#421](https://github.com/resq-software/npm/pull/421) [`58cb5a1`](https://github.com/resq-software/npm/commit/58cb5a1be106993ab0e7166b564648bf8c6db5cf) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Fix quadratic-time trimming of trailing dots in hostnames checked against `blockedHosts`, which let a URL with a long run of dots block the event loop

- [#421](https://github.com/resq-software/npm/pull/421) [`58cb5a1`](https://github.com/resq-software/npm/commit/58cb5a1be106993ab0e7166b564648bf8c6db5cf) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Cap upstream body text kept on fetcher errors at 2,000 characters, replace control characters in error messages, and keep `Retry-After` on a timeout error when a 429 or 503 body stalls

## 3.1.0

### Minor Changes

- [#416](https://github.com/resq-software/npm/pull/416) [`76f2b9f`](https://github.com/resq-software/npm/commit/76f2b9f0bccf9e37618fb64441e95f8cfba6d3dd) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Add an end-to-end request deadline, OpenTelemetry tracing spans and the `@resq-systems/http/observability` subpath with URL and header redaction to the fetcher

- [#416](https://github.com/resq-software/npm/pull/416) [`76f2b9f`](https://github.com/resq-software/npm/commit/76f2b9f0bccf9e37618fb64441e95f8cfba6d3dd) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Raise the peer dependency minimums to `effect` ^4.2.1 and `@effect/platform-bun` ^4.2.1

- [#416](https://github.com/resq-software/npm/pull/416) [`76f2b9f`](https://github.com/resq-software/npm/commit/76f2b9f0bccf9e37618fb64441e95f8cfba6d3dd) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Carry the redacted URL in `FetcherError.url` and error messages, and tag `FetcherError` and `FetcherValidationError` with literal `_tag` fields

- [#416](https://github.com/resq-software/npm/pull/416) [`76f2b9f`](https://github.com/resq-software/npm/commit/76f2b9f0bccf9e37618fb64441e95f8cfba6d3dd) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Honour Retry-After on 429 and 503 by default, waiting up to `maxRetryAfter` and failing fast when the server asks for longer (opt out with `respectRetryAfter: false`)

## 3.0.1

### Patch Changes

- [#406](https://github.com/resq-software/npm/pull/406) [`d4a3a11`](https://github.com/resq-software/npm/commit/d4a3a11b63794df7b405bc66eb0006ede747e2b6) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Fix fetcher per-attempt timeout to also cover the response body read (slow bodies now time out), onError skipping pre-flight failures, trailing-dot hosts bypassing blockedHosts, and shouldRedirectToHttps being case-sensitive

- [#406](https://github.com/resq-software/npm/pull/406) [`d4a3a11`](https://github.com/resq-software/npm/commit/d4a3a11b63794df7b405bc66eb0006ede747e2b6) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Fix createPaginatedSchema and createApiResponseSchema returning schemas that could not be passed to Schema.decodeUnknown or the fetcher schema option under effect 4 typing (any schema is still accepted, and the result is now typed from the argument)

- [#406](https://github.com/resq-software/npm/pull/406) [`d4a3a11`](https://github.com/resq-software/npm/commit/d4a3a11b63794df7b405bc66eb0006ede747e2b6) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Fix a stalled response body after a non-429 4xx status being retried instead of failing with the received status

- [#406](https://github.com/resq-software/npm/pull/406) [`d4a3a11`](https://github.com/resq-software/npm/commit/d4a3a11b63794df7b405bc66eb0006ede747e2b6) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Fix allow-list matching of hosts with repeated trailing dots, refuse non-upgradable schemes in shouldRedirectToHttps, and treat an all-https x-forwarded-proto chain as secure
- Updated dependencies [[`d4a3a11`](https://github.com/resq-software/npm/commit/d4a3a11b63794df7b405bc66eb0006ede747e2b6)]:
  - @resq-systems/types@0.2.1

## 3.0.0

### Major Changes

- [#359](https://github.com/resq-software/npm/pull/359) [`e3b7444`](https://github.com/resq-software/npm/commit/e3b7444f09d9fa14b48edbaf00ecee3b4bec9273) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Require effect ^4.0.0 stable and import the HTTP client from the flattened `effect/http` path

## 2.1.0

### Minor Changes

- [#347](https://github.com/resq-software/npm/pull/347) [`7b48c29`](https://github.com/resq-software/npm/commit/7b48c29093410e0e3e0af5e4bb3d5b614d657166) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Replace the `Schedule.both` retry cap removed in effect 4.0.0-rc.117 with `Schedule.upTo` and raise the effect peer range to `>=4.0.0-rc.117`, since `Schedule.upTo` does not exist below it

## 2.0.2

### Patch Changes

- Updated dependencies [[`b43014e`](https://github.com/resq-software/npm/commit/b43014e16296172959680150ad1a31d6cf346b04)]:
  - @resq-systems/types@0.2.0

## 2.0.1

### Patch Changes

- [#179](https://github.com/resq-software/npm/pull/179) [`4a8cf9a`](https://github.com/resq-software/npm/commit/4a8cf9a1d0b8d76e9c380067c446a209117032a2) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Replace `workspace:*` internal dependency ranges with concrete semver so published packages install cleanly outside the monorepo

## 2.0.0

### Major Changes

- [#171](https://github.com/resq-software/npm/pull/171) [`1f28d41`](https://github.com/resq-software/npm/commit/1f28d4141dbaf389f0096cb93fde02e2a553e3ca) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Type SSRF allowedHosts/blockedHosts as a template-literal HostPattern union so malformed host entries fail to compile, and make fetcher body-type handling exhaustive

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

## 1.0.0

### Major Changes

- [#168](https://github.com/resq-software/npm/pull/168) [`1d0f73c`](https://github.com/resq-software/npm/commit/1d0f73c6b8dbb5a09e3260ad78ab1fd7ac5c4636) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Replace RequestBody `any` with a JSON/FormData union and brand request IDs as sanitized RequestId

### Minor Changes

- [#167](https://github.com/resq-software/npm/pull/167) [`c80c8b8`](https://github.com/resq-software/npm/commit/c80c8b8f0eecd3e12af3e74cdd26aac98337675b) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Rebrand to ResQ Systems: rename npm scope `@resq-sw/*` → `@resq-systems/*`

  **BREAKING (npm scope rename):** every package is republished under the new
  `@resq-systems` scope. Consumers must update imports and dependencies from
  `@resq-sw/<pkg>` to `@resq-systems/<pkg>`; the old `@resq-sw/*` packages will be
  deprecated on npm. Also updates the short brand name to "ResQ Systems", email
  copy and From-name to "ResQ Systems", and standardizes copyright/author metadata
  to "ResQ Systems, Inc." Domains (`resq.software`) and the product name
  ("ResQ Tactical OS") are unchanged.

### Patch Changes

- Updated dependencies [[`1d0f73c`](https://github.com/resq-software/npm/commit/1d0f73c6b8dbb5a09e3260ad78ab1fd7ac5c4636)]:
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

## 0.1.2

### Patch Changes

- [#141](https://github.com/resq-software/npm/pull/141) [`2a3c926`](https://github.com/resq-software/npm/commit/2a3c926fc6fb88cae74984f637f99cf37de5da71) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Adopt effect 4.0.0-beta.93: bump the pinned dev version and the root effect override from beta.50, validated against the full build and test suite

- [#145](https://github.com/resq-software/npm/pull/145) [`c6982a6`](https://github.com/resq-software/npm/commit/c6982a6474860ddc400c622c7b9d3e2dfafe58d8) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Add @total-typescript/ts-reset devDependency and reset.d.ts to improve global typing defaults during development, keeping it out of the published library output.

- [#145](https://github.com/resq-software/npm/pull/145) [`c6982a6`](https://github.com/resq-software/npm/commit/c6982a6474860ddc400c622c7b9d3e2dfafe58d8) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Update TypeScript to 7.0.2 across all packages

# @resq-sw/http

## 0.1.1

### Patch Changes

- [`43626e2`](https://github.com/resq-software/npm/commit/43626e2616195cf50df5b932054320e2db6c3373) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Initial release with tsdown builds, comprehensive tests, and package READMEs
