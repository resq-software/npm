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

## 0.2.1

### Patch Changes

- [#406](https://github.com/resq-software/npm/pull/406) [`d4a3a11`](https://github.com/resq-software/npm/commit/d4a3a11b63794df7b405bc66eb0006ede747e2b6) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Fix closestApproach, compareByRisk and derived readouts returning NaN or Infinity for extreme finite inputs

- [#406](https://github.com/resq-software/npm/pull/406) [`d4a3a11`](https://github.com/resq-software/npm/commit/d4a3a11b63794df7b405bc66eb0006ede747e2b6) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Fix closestApproach returning a finite result when the relative speed squared overflows

## 0.2.0

### Minor Changes

- [`e9cbf29`](https://github.com/resq-software/npm/commit/e9cbf290984dd9a8cc5a76fc470d743ee6bd3851) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Add @resq-systems/nav with Earth and vehicle geometry, CPA/TCPA and derived navigation quantities, move the headless geometry out of @resq-systems/ui/adapters behind unchanged re-exports, and fix antimeridian splitting, heading normalisation and position validation in @resq-systems/map
