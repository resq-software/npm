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

---
"@resq-systems/http": minor
---

Add `future.strictBody`, which sends a request body as written or refuses it before anything is sent, ahead of 4.0

With `future: { strictBody: true }`, only `undefined` means "no body": `null` is sent as the JSON document `null`. A body with `GET` or `HEAD` fails with the new reason `body-not-allowed` instead of being dropped, and a body with `DELETE` or `OPTIONS` is sent instead of being dropped. With `bodyType` `"json"` or `"text"`, a function, a symbol, or an object body that is not a plain object, an array or a `FormData` (a `Blob`, buffer, `URLSearchParams`, `ReadableStream`, `Date`, `Map` or class instance) fails with `body-type-mismatch` instead of being encoded into something else; `"raw"` and `"urlencoded"` still send what they accept. These failures are `rejected`, report attempt 1, reach `onError` and are never retried. `FetcherErrorReason` gains `body-not-allowed`. Without the flag nothing changes, except that the `invalid-option` message for `future` now lists the new flag.
