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

Add `future.terminalOnError`, which makes `onError` fire once per failed call and follow the hook rules, ahead of 4.0

With `future: { terminalOnError: true }`, `onError` fires exactly once for a call that fails with a `FetcherError` or `FetcherValidationError`, with the failure the call ends with (pre-flight rejections included), after the last `onAttemptError`; it no longer fires for each schema failure inside the retry cycle, so a final schema failure is not reported twice. It follows the rules of `onAttemptError` and `onRetry`: a promise it returns is awaited and an Effect run within the call, its wait counts against `deadline` (the call never outlives it) and ends with `signal`, and a throw, rejection or failure of it is recorded on the package span by name only (`resq.http.hook_failed`) instead of ending the call as a defect. A throw from `retryOn` is isolated the same way: the attempt is not retried and the call fails with that attempt's own error. Under the flag, `onError` and `retryOn` must be functions when set, or the call fails pre-flight with `invalid-option`. Without the flag nothing changes.
