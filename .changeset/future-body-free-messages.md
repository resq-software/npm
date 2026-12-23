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

Add `future.bodyFreeMessages`, which keeps upstream body text out of error messages and serialised errors, ahead of 4.0

With `future: { bodyFreeMessages: true }`, the message of a non-2xx response names only its status (`HTTP 503`, a `429` included) and that of a `2xx` body that is not JSON only its status and content type (`Response is not valid JSON (status 200, content-type text/html)`), instead of quoting the body, so every error's `message` is the one its `toSafeJSON()` reports and `String(error)`, the stack and `Cause.pretty` hold no body text. Every error the call produces, the call's own failure and every error handed to a hook (`onAttemptError`, `onRetry`, `onError`), also serialises as its `toSafeJSON()`, so `JSON.stringify(error)` leaves out `responseData`, `bodyExcerpt` and a validation error's `problems`; the `toJSON` that does it is an own, non-enumerable property, not part of the class's type. The body stays on `responseData`, `bodyExcerpt` and a validation error's `problems`. A `FetcherError` a custom client raises is handed on as a body-free copy (a `FetcherError` in its `cause` chain included), leaving the client's own object as it was; errors built outside the fetcher are never changed. Without the flag nothing changes, except that the `invalid-option` message for `future` now lists the new flag.
