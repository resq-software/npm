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

---
"@resq-systems/http": minor
---

Honour the `signal` option: an aborted signal cancels the call wherever it is and fails it with a final `FetcherError` of kind `aborted` whose new `abortReason` is the signal's reason

**Behaviour change:** `signal` was accepted but ignored until now. A call whose signal has already fired, or fires while the call runs, now fails instead of completing. Before the first send, the call sends nothing. With the headers pending, a body arriving or a retry wait running, the transport request is cancelled and no further attempt is made. Pre-flight checks still come first. The listener is removed when the call ends. A `signal` that is not an `AbortSignal` now fails pre-flight as `rejected` with reason `invalid-option`.
