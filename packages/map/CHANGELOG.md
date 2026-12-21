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

## 4.0.1

### Patch Changes

- [#406](https://github.com/resq-software/npm/pull/406) [`d4a3a11`](https://github.com/resq-software/npm/commit/d4a3a11b63794df7b405bc66eb0006ede747e2b6) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Fix toTrackGeoJSON drawing a globe-spanning line or duplicate vertices around consecutive +180 and -180 longitude fixes
- Updated dependencies [[`d4a3a11`](https://github.com/resq-software/npm/commit/d4a3a11b63794df7b405bc66eb0006ede747e2b6), [`d4a3a11`](https://github.com/resq-software/npm/commit/d4a3a11b63794df7b405bc66eb0006ede747e2b6), [`d4a3a11`](https://github.com/resq-software/npm/commit/d4a3a11b63794df7b405bc66eb0006ede747e2b6), [`d4a3a11`](https://github.com/resq-software/npm/commit/d4a3a11b63794df7b405bc66eb0006ede747e2b6), [`d4a3a11`](https://github.com/resq-software/npm/commit/d4a3a11b63794df7b405bc66eb0006ede747e2b6), [`d4a3a11`](https://github.com/resq-software/npm/commit/d4a3a11b63794df7b405bc66eb0006ede747e2b6)]:
  - @resq-systems/nav@0.2.1
  - @resq-systems/telemetry@0.5.0

## 4.0.0

### Major Changes

- [`e9cbf29`](https://github.com/resq-software/npm/commit/e9cbf290984dd9a8cc5a76fc470d743ee6bd3851) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Make `Asset.heading` optional so an asset that reports no heading is drawn with a non-directional mark instead of an arrow pointing due north

## 3.1.0

### Minor Changes

- [`e9cbf29`](https://github.com/resq-software/npm/commit/e9cbf290984dd9a8cc5a76fc470d743ee6bd3851) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Add @resq-systems/nav with Earth and vehicle geometry, CPA/TCPA and derived navigation quantities, move the headless geometry out of @resq-systems/ui/adapters behind unchanged re-exports, and fix antimeridian splitting, heading normalisation and position validation in @resq-systems/map

### Patch Changes

- Updated dependencies [[`e9cbf29`](https://github.com/resq-software/npm/commit/e9cbf290984dd9a8cc5a76fc470d743ee6bd3851)]:
  - @resq-systems/nav@0.2.0

## 3.0.0

### Patch Changes

- Updated dependencies [[`dea7787`](https://github.com/resq-software/npm/commit/dea7787279a9725ebb53fa2a9c15cee6e0cabc5c)]:
  - @resq-systems/telemetry@0.4.0

## 2.0.0

### Patch Changes

- Updated dependencies [[`e20c6ba`](https://github.com/resq-software/npm/commit/e20c6bab1904bb8bf22dc988de8f2a836c58094c)]:
  - @resq-systems/telemetry@0.3.0

## 1.0.0

### Minor Changes

- [#225](https://github.com/resq-software/npm/pull/225) [`13e2e2f`](https://github.com/resq-software/npm/commit/13e2e2fceb6547529d428d1656f01cb618a972f9) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Add @resq-systems/map — MapLibre + react-map-gl telemetry primitives: TelemetryMap (token-free themeable shell), AssetMarker (heading arrow or custom children), TrackLayer (GeoJSON breadcrumb), and useAssetPositions binding @resq-systems/telemetry frames to live positions

### Patch Changes

- Updated dependencies [[`13e2e2f`](https://github.com/resq-software/npm/commit/13e2e2fceb6547529d428d1656f01cb618a972f9)]:
  - @resq-systems/telemetry@0.2.0

## 2.0.0

### Patch Changes

- Updated dependencies [[`e20c6ba`](https://github.com/resq-software/npm/commit/e20c6bab1904bb8bf22dc988de8f2a836c58094c)]:
  - @resq-systems/telemetry@0.3.0

## 1.0.0

### Minor Changes

- [#225](https://github.com/resq-software/npm/pull/225) [`13e2e2f`](https://github.com/resq-software/npm/commit/13e2e2fceb6547529d428d1656f01cb618a972f9) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Add @resq-systems/map — MapLibre + react-map-gl telemetry primitives: TelemetryMap (token-free themeable shell), AssetMarker (heading arrow or custom children), TrackLayer (GeoJSON breadcrumb), and useAssetPositions binding @resq-systems/telemetry frames to live positions

### Patch Changes

- Updated dependencies [[`13e2e2f`](https://github.com/resq-software/npm/commit/13e2e2fceb6547529d428d1656f01cb618a972f9)]:
  - @resq-systems/telemetry@0.2.0

# @resq-systems/map
