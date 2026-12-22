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

Add `maxResponseBytes` and `maxErrorBodyBytes` to bound how much of a response body the fetcher reads

Bodies are now read once by a counting reader over the body stream, which counts decoded bytes as they arrive. A `2xx` body over `maxResponseBytes` is cancelled and fails with a final `FetcherError` of kind `too-large`, carrying `limit`, `received` and `source`. A `Content-Length` above the limit fails before a byte is read, unless the body is compressed. A non-2xx body is read up to `maxErrorBodyBytes`, and the rest is cancelled. The call still fails as the status failure; its `bodyExcerpt` and message end in `...`, and a body cut short is not parsed. Responses with no body read as empty. Both options default to `Infinity`, so nothing changes unless they are set.
