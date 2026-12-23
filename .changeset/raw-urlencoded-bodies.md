<!--
  Copyright 2026 ResQ Systems, Inc.
  SPDX-License-Identifier: Apache-2.0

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
---
"@resq-systems/http": minor
---

Add `bodyType: "raw"` and `bodyType: "urlencoded"` request bodies

`"raw"` sends a string, `ArrayBuffer`, typed array, `DataView` or `Blob` as it is, with bytes copied when the call runs so every attempt sends the same ones. `"urlencoded"` sends a `URLSearchParams` or a flat record as `application/x-www-form-urlencoded`. New `RawBody` and `UrlEncodedBody` types and overloads on `fetcher`, `post`, `put` and `patch` accept bytes, a `Blob` or a `URLSearchParams` only with the `bodyType` that sends them, so they are never JSON-encoded by mistake. A body the type does not send fails before anything is sent (`body-type-mismatch`), and one that cannot be read fails as `body-encoding`. `bodyType` is now checked and read once in pre-flight, on every call: an unknown value, or a getter that throws, fails with `invalid-option`. Before, an unknown value was ignored on a call without a body and escaped as a defect on one with a body.
