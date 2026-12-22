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

## 0.43.1

### Patch Changes

- [#419](https://github.com/resq-software/npm/pull/419) [`46568ac`](https://github.com/resq-software/npm/commit/46568ace2dc325b0a4ca18d0977076a835df0bfb) Thanks [@dependabot](https://github.com/apps/dependabot)! - Fix `Calendar` remounting its root, day buttons, chevrons and week-number cells on every re-render, and stop it writing the `week` object onto week-number cells as an attribute

## 0.43.0

### Minor Changes

- [#407](https://github.com/resq-software/npm/pull/407) [`a65863a`](https://github.com/resq-software/npm/commit/a65863ad96a2c3eb07ab5ebd1012725490c6c2e9) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Add DataTable with sortable headers, column visibility, density toggle, expandable rows, row selection and keyboard navigation, plus a CopyButton

## 0.42.3

### Patch Changes

- [#416](https://github.com/resq-software/npm/pull/416) [`76f2b9f`](https://github.com/resq-software/npm/commit/76f2b9f0bccf9e37618fb64441e95f8cfba6d3dd) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Ship THIRD_PARTY_NOTICES.md in the published package and correct the shadcn/ui and Radix UI licence headings to MIT

## 0.42.2

### Patch Changes

- [#406](https://github.com/resq-software/npm/pull/406) [`d4a3a11`](https://github.com/resq-software/npm/commit/d4a3a11b63794df7b405bc66eb0006ede747e2b6) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Fix flattenDelta and stateToErrorSummary throwing on null entries in malformed wire frames

- [#406](https://github.com/resq-software/npm/pull/406) [`d4a3a11`](https://github.com/resq-software/npm/commit/d4a3a11b63794df7b405bc66eb0006ede747e2b6) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Fix getContrastingColor, CommandButton, AttitudeIndicator, TelemetryChart, AlertList, CameraFeed and dial tick maths edge cases found by model checking

- [#406](https://github.com/resq-software/npm/pull/406) [`d4a3a11`](https://github.com/resq-software/npm/commit/d4a3a11b63794df7b405bc66eb0006ede747e2b6) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Fix CommandButton completing a destructive hold after a disabled blip, and toLinearRGB throwing TypeError for Object.prototype key names
- Updated dependencies [[`d4a3a11`](https://github.com/resq-software/npm/commit/d4a3a11b63794df7b405bc66eb0006ede747e2b6), [`d4a3a11`](https://github.com/resq-software/npm/commit/d4a3a11b63794df7b405bc66eb0006ede747e2b6), [`d4a3a11`](https://github.com/resq-software/npm/commit/d4a3a11b63794df7b405bc66eb0006ede747e2b6)]:
  - @resq-systems/nav@0.2.1
  - @resq-systems/types@0.2.1

## 0.42.1

### Patch Changes

- [#366](https://github.com/resq-software/npm/pull/366) [`a544448`](https://github.com/resq-software/npm/commit/a544448c066a7876ff60106ecd4e3c66fb0d2e9f) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Fix CommandSeparator placing a `separator` role inside CommandList's `listbox`, which axe reports as a critical `aria-required-children` violation

## 0.42.0

### Minor Changes

- [`e9cbf29`](https://github.com/resq-software/npm/commit/e9cbf290984dd9a8cc5a76fc470d743ee6bd3851) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Add @resq-systems/nav with Earth and vehicle geometry, CPA/TCPA and derived navigation quantities, move the headless geometry out of @resq-systems/ui/adapters behind unchanged re-exports, and fix antimeridian splitting, heading normalisation and position validation in @resq-systems/map

### Patch Changes

- Updated dependencies [[`e9cbf29`](https://github.com/resq-software/npm/commit/e9cbf290984dd9a8cc5a76fc470d743ee6bd3851)]:
  - @resq-systems/nav@0.2.0

## 0.41.1

### Patch Changes

- Updated dependencies [[`b43014e`](https://github.com/resq-software/npm/commit/b43014e16296172959680150ad1a31d6cf346b04)]:
  - @resq-systems/types@0.2.0

## 0.41.0

### Minor Changes

- [#251](https://github.com/resq-software/npm/pull/251) [`dea7787`](https://github.com/resq-software/npm/commit/dea7787279a9725ebb53fa2a9c15cee6e0cabc5c) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Add operator-console panels — PanelFrame, LinkQuality, AlertList, CameraFeed, TelemetryChart, CommandButton, StatusAnnouncer — and frame coalescing

- [#251](https://github.com/resq-software/npm/pull/251) [`dea7787`](https://github.com/resq-software/npm/commit/dea7787279a9725ebb53fa2a9c15cee6e0cabc5c) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Name every control axe found unnamed: add `thumbAriaLabels`/`thumbAriaLabelledBy` to Slider, default labels to Combobox's icon-only clear and caret buttons, and a `bun run a11y` audit that runs axe over every story

## 0.40.0

### Minor Changes

- [#247](https://github.com/resq-software/npm/pull/247) [`0257d51`](https://github.com/resq-software/npm/commit/0257d51a64b2b3ce4ec7a409564a2c1302dbb341) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Add a `stale` prop to every reading instrument plus `isStale`/`readingAge`/`latestTimestamp` adapters, and rank the ContactScope render cap by CPA risk instead of range

## 0.39.0

### Minor Changes

- [#241](https://github.com/resq-software/npm/pull/241) [`e20c6ba`](https://github.com/resq-software/npm/commit/e20c6bab1904bb8bf22dc988de8f2a836c58094c) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Add the `./adapters` subpath with pure ROS 2, MAVLink, AIS, Signal K and VDA5050 message-to-prop mappers, including CPA/TCPA solving for AIS contacts

- [#241](https://github.com/resq-software/npm/pull/241) [`e20c6ba`](https://github.com/resq-software/npm/commit/e20c6bab1904bb8bf22dc988de8f2a836c58094c) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Add ground and sea vehicle telemetry instruments: TiltIndicator, WheelOdometer, LidarScan, OccupancyGrid, BatteryGauge, TeleopPad, DepthGauge, CompassRose, ThrusterRing and ContactScope

## 0.38.0

### Minor Changes

- [#225](https://github.com/resq-software/npm/pull/225) [`13e2e2f`](https://github.com/resq-software/npm/commit/13e2e2fceb6547529d428d1656f01cb618a972f9) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Add Altimeter, VerticalSpeedIndicator, and TurnCoordinator instruments, completing the basic-six flight instrument set on a shared dial-geometry helper

- [#225](https://github.com/resq-software/npm/pull/225) [`13e2e2f`](https://github.com/resq-software/npm/commit/13e2e2fceb6547529d428d1656f01cb618a972f9) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Add AttitudeIndicator instrument — an SVG artificial horizon with a pitch ladder, rotating bank scale, and an accessible attitude label

- [#225](https://github.com/resq-software/npm/pull/225) [`13e2e2f`](https://github.com/resq-software/npm/commit/13e2e2fceb6547529d428d1656f01cb618a972f9) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Add HeadingIndicator (compass card) and AirspeedIndicator (pointer dial with operating bands and redline) instruments

## 0.37.2

### Patch Changes

- [#195](https://github.com/resq-software/npm/pull/195) [`2860be7`](https://github.com/resq-software/npm/commit/2860be7c0f4a16c3f61952668450553b2e959998) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Extend design-token drift guard to radii, fonts, chart, and surface

- [#197](https://github.com/resq-software/npm/pull/197) [`7269bda`](https://github.com/resq-software/npm/commit/7269bdad52363247477163490a8d8af9b1672316) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Remove file-wide @ts-nocheck from chart.tsx and type recharts 3.x usage properly (scoped @ts-expect-error only where unavoidable)

## 0.40.0

### Minor Changes

- [#247](https://github.com/resq-software/npm/pull/247) [`0257d51`](https://github.com/resq-software/npm/commit/0257d51a64b2b3ce4ec7a409564a2c1302dbb341) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Add a `stale` prop to every reading instrument plus `isStale`/`readingAge`/`latestTimestamp` adapters, and rank the ContactScope render cap by CPA risk instead of range

## 0.39.0

### Minor Changes

- [#241](https://github.com/resq-software/npm/pull/241) [`e20c6ba`](https://github.com/resq-software/npm/commit/e20c6bab1904bb8bf22dc988de8f2a836c58094c) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Add the `./adapters` subpath with pure ROS 2, MAVLink, AIS, Signal K and VDA5050 message-to-prop mappers, including CPA/TCPA solving for AIS contacts

- [#241](https://github.com/resq-software/npm/pull/241) [`e20c6ba`](https://github.com/resq-software/npm/commit/e20c6bab1904bb8bf22dc988de8f2a836c58094c) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Add ground and sea vehicle telemetry instruments: TiltIndicator, WheelOdometer, LidarScan, OccupancyGrid, BatteryGauge, TeleopPad, DepthGauge, CompassRose, ThrusterRing and ContactScope

## 0.38.0

### Minor Changes

- [#225](https://github.com/resq-software/npm/pull/225) [`13e2e2f`](https://github.com/resq-software/npm/commit/13e2e2fceb6547529d428d1656f01cb618a972f9) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Add Altimeter, VerticalSpeedIndicator, and TurnCoordinator instruments, completing the basic-six flight instrument set on a shared dial-geometry helper

- [#225](https://github.com/resq-software/npm/pull/225) [`13e2e2f`](https://github.com/resq-software/npm/commit/13e2e2fceb6547529d428d1656f01cb618a972f9) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Add AttitudeIndicator instrument — an SVG artificial horizon with a pitch ladder, rotating bank scale, and an accessible attitude label

- [#225](https://github.com/resq-software/npm/pull/225) [`13e2e2f`](https://github.com/resq-software/npm/commit/13e2e2fceb6547529d428d1656f01cb618a972f9) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Add HeadingIndicator (compass card) and AirspeedIndicator (pointer dial with operating bands and redline) instruments

## 0.37.2

### Patch Changes

- [#195](https://github.com/resq-software/npm/pull/195) [`2860be7`](https://github.com/resq-software/npm/commit/2860be7c0f4a16c3f61952668450553b2e959998) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Extend design-token drift guard to radii, fonts, chart, and surface

- [#197](https://github.com/resq-software/npm/pull/197) [`7269bda`](https://github.com/resq-software/npm/commit/7269bdad52363247477163490a8d8af9b1672316) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Remove file-wide @ts-nocheck from chart.tsx and type recharts 3.x usage properly (scoped @ts-expect-error only where unavoidable)

## 0.37.1

### Patch Changes

- [#179](https://github.com/resq-software/npm/pull/179) [`4a8cf9a`](https://github.com/resq-software/npm/commit/4a8cf9a1d0b8d76e9c380067c446a209117032a2) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Replace `workspace:*` internal dependency ranges with concrete semver so published packages install cleanly outside the monorepo

## 0.37.0

### Minor Changes

- [#171](https://github.com/resq-software/npm/pull/171) [`1f28d41`](https://github.com/resq-software/npm/commit/1f28d4141dbaf389f0096cb93fde02e2a553e3ca) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Type RGB channels with NumberRange<0,255>, split Rgb from its null failure state, and fix getContrastingColor treating a zero channel as absent

## 0.36.0

### Minor Changes

- [#167](https://github.com/resq-software/npm/pull/167) [`c80c8b8`](https://github.com/resq-software/npm/commit/c80c8b8f0eecd3e12af3e74cdd26aac98337675b) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Rebrand to ResQ Systems: rename npm scope `@resq-sw/*` → `@resq-systems/*`

  **BREAKING (npm scope rename):** every package is republished under the new
  `@resq-systems` scope. Consumers must update imports and dependencies from
  `@resq-sw/<pkg>` to `@resq-systems/<pkg>`; the old `@resq-sw/*` packages will be
  deprecated on npm. Also updates the short brand name to "ResQ Systems", email
  copy and From-name to "ResQ Systems", and standardizes copyright/author metadata
  to "ResQ Systems, Inc." Domains (`resq.software`) and the product name
  ("ResQ Tactical OS") are unchanged.

## 0.35.7

### Patch Changes

- [#145](https://github.com/resq-software/npm/pull/145) [`c6982a6`](https://github.com/resq-software/npm/commit/c6982a6474860ddc400c622c7b9d3e2dfafe58d8) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Add @total-typescript/ts-reset devDependency and reset.d.ts to improve global typing defaults during development, keeping it out of the published library output.

- [#145](https://github.com/resq-software/npm/pull/145) [`c6982a6`](https://github.com/resq-software/npm/commit/c6982a6474860ddc400c622c7b9d3e2dfafe58d8) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Update TypeScript to 7.0.2 across all packages

## [0.35.4](https://github.com/resq-software/npm/compare/0.35.3...0.35.4) (2026-04-10)

## [0.35.3](https://github.com/resq-software/npm/compare/0.35.2...0.35.3) (2026-04-04)

## [0.35.2](https://github.com/resq-software/npm/compare/0.35.1...0.35.2) (2026-04-04)

### Bug Fixes

- **icons:** add missing imports for 36 icons to stories file ([4f2a8b1](https://github.com/resq-software/npm/commit/4f2a8b1785b89678995a20d815f5319556d2f4d1))

## [0.35.1](https://github.com/resq-software/npm/compare/0.35.0...0.35.1) (2026-04-04)

### Bug Fixes

- **ci:** update snapshot key to bun format; add brand-name words to cspell ([ad4de55](https://github.com/resq-software/npm/commit/ad4de5595a674988239c7834e9e7b5035a9b3357))

## [0.35.0](https://github.com/resq-software/npm/compare/0.34.0...0.35.0) (2026-04-04)

### Features

- **icons:** add 267 remaining icons completing full barrel coverage (loop 17) ([e7f4537](https://github.com/resq-software/npm/commit/e7f453748cccfaa074d40316568ed651fcb7d9a5))

## [0.34.0](https://github.com/resq-software/npm/compare/0.33.0...0.34.0) (2026-04-04)

### Features

- **icons:** add 164 M-P icons across all categories (loop 16) ([e5e1f6f](https://github.com/resq-software/npm/commit/e5e1f6f9418eb549924d31ee0fbcf0b7f6f6b029))

## [0.33.0](https://github.com/resq-software/npm/compare/0.32.0...0.33.0) (2026-04-04)

### Features

- **icons:** add 103 H-L icons across all categories (loop 15) ([de262e3](https://github.com/resq-software/npm/commit/de262e330a63f6fa49e1a741f418f6a3dc4d27a8))

## [0.32.0](https://github.com/resq-software/npm/compare/0.31.0...0.32.0) (2026-04-03)

### Features

- **icons:** add 146 D-G icons across all categories (loop 14) ([bea14eb](https://github.com/resq-software/npm/commit/bea14ebafe2c401beb2adee0054dd82439324869))

## [0.31.0](https://github.com/resq-software/npm/compare/0.30.0...0.31.0) (2026-04-03)

### Features

- **icons:** add 79 currency, device, battery & misc icons (loop 13) ([38640d8](https://github.com/resq-software/npm/commit/38640d882dcaaaed0821487ce5af32cea9da5443))

## [0.30.0](https://github.com/resq-software/npm/compare/0.29.0...0.30.0) (2026-04-03)

### Features

- **icons:** add 99 arrow, battery, emergency & status icons (loop 12) ([4b11fb5](https://github.com/resq-software/npm/commit/4b11fb538331257459c4606dcf8e7f3c13ab6286))

## [0.29.0](https://github.com/resq-software/npm/compare/0.28.1...0.29.0) (2026-04-03)

### Features

- **icons:** add 80 arrow, chat, brand, field & data icons (loop iteration 11) ([d4dc5c3](https://github.com/resq-software/npm/commit/d4dc5c3fd5a04b0a2bf8ff5670d827459ef7a91d))

## [0.28.1](https://github.com/resq-software/npm/compare/0.28.0...0.28.1) (2026-04-03)

### Bug Fixes

- **ci:** add Bandaids to cspell dictionary, update export surface snapshot ([73d702f](https://github.com/resq-software/npm/commit/73d702f27b0ebb46f3f5fa6efcae44f88277c812))

## [0.28.0](https://github.com/resq-software/npm/compare/0.27.0...0.28.0) (2026-04-03)

### Features

- **icons:** add 72 arrow, comms, emergency & data icons (loop iteration 10) ([000147f](https://github.com/resq-software/npm/commit/000147f0072123bae861e4faf20b76c0cc86af53))

## [0.27.0](https://github.com/resq-software/npm/compare/0.26.0...0.27.0) (2026-04-03)

### Features

- **icons:** add 66 align, arrow, lifestyle & media icons (loop iteration 9) ([8fc9f5c](https://github.com/resq-software/npm/commit/8fc9f5c2d9439606f58ccd35ba43803fc6fff735))

## [0.26.0](https://github.com/resq-software/npm/compare/0.25.1...0.26.0) (2026-04-03)

### Features

- **icons:** add 62 nav, status, comms, files & dev icons (loop iteration 8) ([31b63e3](https://github.com/resq-software/npm/commit/31b63e3b0dec50cc8cc2f057e2064ac57112e3a5))

## [0.25.1](https://github.com/resq-software/npm/compare/0.25.0...0.25.1) (2026-04-03)

### Bug Fixes

- **ci:** update export surface snapshot and anchor lib/ in root .gitignore ([d7ddae0](https://github.com/resq-software/npm/commit/d7ddae0b42e5499a4f760d1bf085bdc060dbc5f2))

## [0.25.0](https://github.com/resq-software/npm/compare/0.24.0...0.25.0) (2026-04-03)

### Features

- **icons:** add 54 weather, medical, text-format & dev icons (loop iteration 7) ([d8f37fb](https://github.com/resq-software/npm/commit/d8f37fb0833bfe190a57fd30cf73b3a851ea1dd2))

## [0.24.0](https://github.com/resq-software/npm/compare/0.23.0...0.24.0) (2026-04-03)

### Features

- **icons:** add 46 media, buildings, notes & power icons (loop iteration 6) ([99e3008](https://github.com/resq-software/npm/commit/99e3008d824c59e1fb0586fcf3ee6b86d91e8a36))

## [0.23.0](https://github.com/resq-software/npm/compare/0.22.0...0.23.0) (2026-04-03)

### Features

- **icons:** add 46 fleet, medical, schedule & personnel icons (loop iteration 5) ([0980d06](https://github.com/resq-software/npm/commit/0980d0692f73eba3b6d3067c14de64a0a9f90667))

## [0.22.0](https://github.com/resq-software/npm/compare/0.21.0...0.22.0) (2026-04-03)

### Features

- **icons:** add 31 hazmat, rescue & personnel icons (loop iteration 4) ([376913a](https://github.com/resq-software/npm/commit/376913a352c57837856b6e4f477cc31e6c1bff3a))

## [0.21.0](https://github.com/resq-software/npm/compare/0.20.1...0.21.0) (2026-04-03)

### Features

- **icons:** add 25 domain-relevant icons (loop iteration 3) ([9faf324](https://github.com/resq-software/npm/commit/9faf3240c1848497aa09ab28a2f965fb8a810c87))

## [0.20.1](https://github.com/resq-software/npm/compare/0.20.0...0.20.1) (2026-04-03)

### Bug Fixes

- **ci:** correct snapshot key to bun format; add British spellings to cspell ([aac289d](https://github.com/resq-software/npm/commit/aac289db1a31d56221448097da45740b684485a9))

## [0.20.0](https://github.com/resq-software/npm/compare/0.18.2...0.20.0) (2026-04-03)

### Features

- **icons:** domain-driven icon overhaul + SSR subpath ([ef253e5](https://github.com/resq-software/npm/commit/ef253e5b34edd6c65a23e581533f745c29a153a1))

## [0.18.2](https://github.com/resq-software/npm/compare/0.18.1...0.18.2) (2026-04-03)

## [0.18.1](https://github.com/resq-software/npm/compare/0.18.0...0.18.1) (2026-04-03)

### Bug Fixes

- audit corrections — GitHub Packages name, DSA publish, root name, engines ([#18](https://github.com/resq-software/npm/issues/18)) ([30852d0](https://github.com/resq-software/npm/commit/30852d03114c0f4f6e060c110205924add440739)), closes [#10](https://github.com/resq-software/npm/issues/10)

## [0.18.0](https://github.com/resq-software/npm/compare/0.9.0...0.18.0) (2026-04-03)

### Features

- add @resq-sw/dsa package — zero-dependency DSA library ([e0e303c](https://github.com/resq-software/npm/commit/e0e303c9d87b8633844fe1a0f72d4d25cb8853d8))
- **icons:** add @resq-sw/ui/icons subpath export ([89ed7cc](https://github.com/resq-software/npm/commit/89ed7cc8b2b4136b012fcbf69657a9d891735b22))

### Bug Fixes

- **ci:** add DSA CI and release workflows, scope existing workflows to UI ([534d726](https://github.com/resq-software/npm/commit/534d7266d2cb98c8f7f06842847da5b345fe69ef))
- **ci:** add root biome.json to prevent nested-config error ([ab425b4](https://github.com/resq-software/npm/commit/ab425b44bae06b0b0acd17fb498649238acfc51d))
- **ci:** anchor lib/ in .gitignore; align snapshot key for bun test ([4c8ad33](https://github.com/resq-software/npm/commit/4c8ad336a7d8372960a077eda66f677aeb20722a))
- **ci:** commit updated lockfile for @jsheaven/perf dependency ([39faa69](https://github.com/resq-software/npm/commit/39faa69cf7fa93b8287342cd7f2daa7457cb391f))
- **ci:** disable organizeImports assist; biome-ignore unsupported for assists ([c70152e](https://github.com/resq-software/npm/commit/c70152eb99dd257012fcb4587d397a61df1dc0a7))
- **ci:** fix biome formatting and suppress organizeImports for icon barrel ([0195359](https://github.com/resq-software/npm/commit/0195359f96a70a80a50dd8b41f7cbac6ec7e2485))
- **ci:** replace release-it-action with bunx release-it ([#17](https://github.com/resq-software/npm/issues/17)) ([ff29cda](https://github.com/resq-software/npm/commit/ff29cdab3447f06438d2ed0e6e8c14d685d91a03))
- **ci:** resolve all failing CI checks ([c289ae7](https://github.com/resq-software/npm/commit/c289ae717c2be9762969f83f3bb45ee2929f919f))
- **ci:** skip git hooks in release workflow ([2c3d5d4](https://github.com/resq-software/npm/commit/2c3d5d4c31301804a78ecb4f56d24a18fa5e1f38))
- **ci:** update biome schema to 2.4.9; downgrade noExplicitAny to warn ([943fca1](https://github.com/resq-software/npm/commit/943fca1fa525b705c49f191167d465c0e6c25178))
- **icons:** replace non-existent Phosphor icons in stories + barrel ([bb25b25](https://github.com/resq-software/npm/commit/bb25b25f8892a9d0ce3830a8933b053275ecf397))
- **security:** pin oven-sh/setup-bun to SHA hash in CI workflows ([a0fa4da](https://github.com/resq-software/npm/commit/a0fa4da62518c358926b6edb02c5763260c6693b))
- **spelling:** add gltf to cspell words list ([76423ce](https://github.com/resq-software/npm/commit/76423ce09cfec4704025234388924d5300cab466))
- **test:** correct bun snapshot key format ([4e86893](https://github.com/resq-software/npm/commit/4e86893d3c6a527c87adcfc1739b5081033e66f0))
- **test:** use Bun snapshot header format for CI compatibility ([f3b1100](https://github.com/resq-software/npm/commit/f3b1100425861b045cc761b5bfb7ce18efe1a440))

## [0.9.0](https://github.com/resq-software/npm/compare/0.8.3...0.9.0) (2026-03-25)

### Features

- **icons:** add icon gallery stories, MDX conventions page, and docs dark mode ([59cffcb](https://github.com/resq-software/npm/commit/59cffcb04d35eeea875bd739293d7d4defe72d53))

## [0.8.3](https://github.com/resq-software/npm/compare/0.8.2...0.8.3) (2026-03-22)

### Bug Fixes

- **css:** remove Google Fonts [@import](https://github.com/import) from globals.css ([dc3c047](https://github.com/resq-software/npm/commit/dc3c047b08b84904106d92c2856b432eb6b0001e))

## [0.8.2](https://github.com/resq-software/npm/compare/0.8.1...0.8.2) (2026-03-21)

### Bug Fixes

- **release:** resolve TOCTOU race condition in prepare-github-package ([6967fc2](https://github.com/resq-software/npm/commit/6967fc2ea8e57055e0dd2ef59f149fc764745245))

## [0.8.1](https://github.com/resq-software/npm/compare/0.8.0...0.8.1) (2026-03-21)

### Bug Fixes

- **ci:** pin actions to SHA hashes and add permissions ([f99ae32](https://github.com/resq-software/npm/commit/f99ae32891bbf0ba0bd4eb0f1a2b66d52894eb91))

## [0.8.0](https://github.com/resq-software/npm/compare/0.6.2...0.8.0) (2026-03-17)

### Features

- WCAG AA contrast compliance, performance guards, and design token overhaul ([33468a2](https://github.com/resq-software/npm/commit/33468a27507edb70f8a8b750f5a94f0f771fc3f7))

## [0.6.2](https://github.com/resq-software/npm/compare/0.6.1...0.6.2) (2026-03-15)

### Bug Fixes

- **ci:** harden UI release pipeline ([2b586b7](https://github.com/resq-software/npm/commit/2b586b74287a30357e95b29bd7a0c590eedb0b84))

## [0.6.1](https://github.com/resq-software/npm/compare/0.6.0...0.6.1) (2026-03-15)

### Bug Fixes

- **ci:** align release and chromatic config ([e8aeffb](https://github.com/resq-software/npm/commit/e8aeffbfe87ed4cf1bdfa15f420cfbc66cac212f))

## [0.6.0](https://github.com/resq-software/npm/compare/0.2.3...0.6.0) (2026-03-15)

### Features

- **theme:** apply ResQ brand guide across UI library ([9211fbe](https://github.com/resq-software/npm/commit/9211fbef945a249bd2ae789c2aad5b4f341b64fa))

### Bug Fixes

- **ci:** publish release artifact to GitHub Packages ([11bab47](https://github.com/resq-software/npm/commit/11bab47b6a460a75223d55fa28be373877797a26))
- **ci:** resolve lint failures ([1786c4e](https://github.com/resq-software/npm/commit/1786c4ec373d3f3705c39506cece72499387d64a))
- **ci:** stabilize release and chromatic workflows ([465fe94](https://github.com/resq-software/npm/commit/465fe9482c07779849757245a72b3816e8072187))
- **docs:** restore readme lint checks ([9e00736](https://github.com/resq-software/npm/commit/9e00736ad3ffae3825744c36eef6213f52ba05b6))

## [0.2.3](https://github.com/resq-software/npm/compare/0.2.1...0.2.3) (2026-03-15)

### Bug Fixes

- **ci:** align Dependabot and release-it ([a9ec193](https://github.com/resq-software/npm/commit/a9ec1937cd464c860be8a2e29556dc25259e9dc6))
- **ci:** grant contents:write to contributors workflow so it can commit ([5965b64](https://github.com/resq-software/npm/commit/5965b642fad149582e718f825857171b68d80407))
- **ci:** refresh bun lockfile ([3238a95](https://github.com/resq-software/npm/commit/3238a95bb5253007fa8e2c27da60419a60e6b8e5))
- **ci:** restore bun.lock, remove package-lock.json — bun install was failing to resolve storybook versions ([b548302](https://github.com/resq-software/npm/commit/b54830296e6be44d43bb558316f5ca9de81fe504))
- **ci:** restore docs addon and harden release ([a06e971](https://github.com/resq-software/npm/commit/a06e97158ec0f79ca4538411f324d05817048343))
- **ci:** skip copyright gen in CI, fix trailing comma in .all-contributorsrc ([e513065](https://github.com/resq-software/npm/commit/e513065e88d08732a4532f099251939bd80c9a0d))
- **ci:** sync release metadata and storybook pin ([2baac5d](https://github.com/resq-software/npm/commit/2baac5d339c6bfcc73d477fddcbf65955d704950))
- **storybook:** remove addon-essentials and addon-interactions ([4bf1c00](https://github.com/resq-software/npm/commit/4bf1c00f2c7fa1a8d275f457094558be74c1df0e))

## [0.2.1](https://github.com/resq-software/npm/compare/0.2.0...0.2.1) (2026-03-13)

### Bug Fixes

- **ci:** use chromaui/action@v15 — chromatic-com/action does not exist ([0d8a6be](https://github.com/resq-software/npm/commit/0d8a6be0accb21e1d7d4b581669d82f7466db69f))

## 0.2.0 (2026-03-13)

### Features

- add rich Storybook stories for all 55 components + tooling fixes ([f89b7ad](https://github.com/resq-software/npm/commit/f89b7ad5a2947008973ea1f61933f280b9325937))
- enhance Storybook setup with a11y, interactions, and story categories ([49901e9](https://github.com/resq-software/npm/commit/49901e9ca023723f0ab90cc3d88afbf3c1fda611))
- initialize @resq/ui — 55 shadcn components + Storybook ([5365c0a](https://github.com/resq-software/npm/commit/5365c0a4dd873158568158a9279263f476a7fa86))
- migrate to Biome, fix Storybook build, fix CI failures ([ef969eb](https://github.com/resq-software/npm/commit/ef969eb63f2e75cdb6ea58b7605253260eefd971))

### Bug Fixes

- **ci:** update chromatic action to v11 ([caa4504](https://github.com/resq-software/npm/commit/caa450472a565839155576e72ad05b1b0d687943))
- install @storybook/blocks as direct dep for MDX imports ([11d22cc](https://github.com/resq-software/npm/commit/11d22cca8c3160fa2093cc64ee3834256d8c8967))
- **release:** pass npm-token as explicit action input ([42fa366](https://github.com/resq-software/npm/commit/42fa366463a48fad10db19acc43f466d822937b8))
- rename package to @resq-sw/ui to match npm org scope ([15ef7b2](https://github.com/resq-software/npm/commit/15ef7b2463222ca078589cf8f3d09e233ee2e4ff))
- resolve failing CI — bun run build and cspell words ([afb17db](https://github.com/resq-software/npm/commit/afb17db022d83c5a69880c1c3baf5551c9eaf537))
- resolve Storybook 10 addon compatibility issues ([ac8f3c2](https://github.com/resq-software/npm/commit/ac8f3c2fdf8d42937fb55438f70f78119f291a3e))
- use correct @storybook/addon-docs/blocks import in MDX ([9fe4b34](https://github.com/resq-software/npm/commit/9fe4b347a18faa7663b52f0e2757db03141c2fb6))
