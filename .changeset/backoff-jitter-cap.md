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

Add `maxRetryDelay` and `retryJitter` to shape the retry backoff

`maxRetryDelay` caps the computed backoff (`retryDelay × 2ⁿ`). `retryJitter: "full"` then waits a random share of the capped value, drawn from Effect's `Random` service, so tests can seed it. A server's `Retry-After` is never capped or jittered, and `maxRetryAfter` keeps its meaning. The deadline check uses the shaped wait. The defaults (`Infinity` and `"none"`) keep today's backoff, except that a `retryDelay` of `0` no longer turns into `NaN` after more than 1023 retries.
