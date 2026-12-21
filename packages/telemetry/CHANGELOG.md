# Changelog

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

## 0.5.0

### Minor Changes

- [#406](https://github.com/resq-software/npm/pull/406) [`d4a3a11`](https://github.com/resq-software/npm/commit/d4a3a11b63794df7b405bc66eb0006ede747e2b6) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Add onError option to TelemetrySocket and MqttTelemetrySource (console.error stays the default), isolate throwing subscribers in MQTT, refcount shared socket subscriptions and subscribe static MQTT topics once

### Patch Changes

- [#406](https://github.com/resq-software/npm/pull/406) [`d4a3a11`](https://github.com/resq-software/npm/commit/d4a3a11b63794df7b405bc66eb0006ede747e2b6) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Fix TelemetryProvider dropping onError and factory failures overwriting an intervening close

- [#406](https://github.com/resq-software/npm/pull/406) [`d4a3a11`](https://github.com/resq-software/npm/commit/d4a3a11b63794df7b405bc66eb0006ede747e2b6) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Fix topicMatches matching a zero-length topic or filter, per MQTT 3.1.1 section 4.7.3

- [#406](https://github.com/resq-software/npm/pull/406) [`d4a3a11`](https://github.com/resq-software/npm/commit/d4a3a11b63794df7b405bc66eb0006ede747e2b6) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Fix connect() sticking at "connecting" when the socket or MQTT client factory throws, and fix shared MQTT subscription objects leaking broker subscriptions

## 0.4.1

### Patch Changes

- [#364](https://github.com/resq-software/npm/pull/364) [`eb27f64`](https://github.com/resq-software/npm/commit/eb27f642c5e05aba6219fc0824c3f0acd4a8d3d9) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Fix a throwing subscriber callback starving other subscribers and disabling socket reconnection

## 0.4.0

### Minor Changes

- [#251](https://github.com/resq-software/npm/pull/251) [`dea7787`](https://github.com/resq-software/npm/commit/dea7787279a9725ebb53fa2a9c15cee6e0cabc5c) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Add operator-console panels — PanelFrame, LinkQuality, AlertList, CameraFeed, TelemetryChart, CommandButton, StatusAnnouncer — and frame coalescing

## 0.3.0

### Minor Changes

- [#241](https://github.com/resq-software/npm/pull/241) [`e20c6ba`](https://github.com/resq-software/npm/commit/e20c6bab1904bb8bf22dc988de8f2a836c58094c) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Add MqttTelemetrySource, a topic-addressed transport for MQTT fleets, plus the topicMatches filter matcher

## 0.2.0

### Minor Changes

- [#225](https://github.com/resq-software/npm/pull/225) [`13e2e2f`](https://github.com/resq-software/npm/commit/13e2e2fceb6547529d428d1656f01cb618a972f9) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Add @resq-systems/telemetry — a framework-agnostic reconnecting WebSocket client (single-owner socket, exponential backoff, many-consumer fan-out, open-replay) with optional React bindings (TelemetryProvider, useTelemetry, useTelemetryChannel)

## 0.3.0

### Minor Changes

- [#241](https://github.com/resq-software/npm/pull/241) [`e20c6ba`](https://github.com/resq-software/npm/commit/e20c6bab1904bb8bf22dc988de8f2a836c58094c) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Add MqttTelemetrySource, a topic-addressed transport for MQTT fleets, plus the topicMatches filter matcher

## 0.2.0

### Minor Changes

- [#225](https://github.com/resq-software/npm/pull/225) [`13e2e2f`](https://github.com/resq-software/npm/commit/13e2e2fceb6547529d428d1656f01cb618a972f9) Thanks [@WomB0ComB0](https://github.com/WomB0ComB0)! - Add @resq-systems/telemetry — a framework-agnostic reconnecting WebSocket client (single-owner socket, exponential backoff, many-consumer fan-out, open-replay) with optional React bindings (TelemetryProvider, useTelemetry, useTelemetryChannel)

# @resq-systems/telemetry
