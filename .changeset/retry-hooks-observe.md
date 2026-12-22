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

Add `onAttemptError` and `onRetry` hooks that observe every failed attempt and every retry

`onAttemptError(error, { attempt, retriesLeft, willRetry })` fires after each attempt that fails, once the retry decision is made, so `willRetry` is exact. `onRetry({ attempt, nextAttempt, delayMs, error })` fires before each wait. Both only observe: a hook may return nothing, a promise or an Effect that needs no services, and the call waits for it. If a hook throws, rejects or fails, the call's outcome does not change, and the package span records only the hook's name (`resq.http.hook_failed`). The deadline and the signal still end a hook, without waiting for it to stop, and a wait that no longer fits once the hooks finish fails at once with the `deadline` error. A hook that is not a function fails pre-flight with `invalid-option`. The new types `AttemptErrorContext`, `RetryEvent` and `FetcherHookResult` are exported.
