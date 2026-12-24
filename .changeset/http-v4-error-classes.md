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
"@resq-systems/http": major
---

Report one error class per kind of failure: `FetcherStatusError`, `FetcherTimeoutError`, `FetcherDeadlineError`, `FetcherTransportError`, `FetcherParseError`, `FetcherTooLargeError`, `FetcherAbortedError` and `FetcherRejectedError`, each extending `FetcherError` with its own `_tag` and `name`, and `FetcherValidationError`, which now extends `FetcherError` too. A call's error type is the new `FetcherFailure` union, so `Effect.catchTag("FetcherError", …)` no longer matches: catch the class you mean (`Effect.catchTag("FetcherStatusError", …)`), or test `instanceof FetcherError` / the newly exported `isFetcherError`, which match every class. A deadline error's last attempt failure is on the new `lastFailure` (still on `cause` too), and a parse failure no longer has `responseData` (its body is on `bodyExcerpt`). `FetcherErrorKind` gains `validation`, so an exhaustive `switch` on a `FetcherError`'s `kind` needs that case. `FetcherValidationError.problems` and `getProblemsString()` are deprecated in favour of `issues`. A `FetcherValidationError` a custom client raises now passes on as one, as other nested fetcher errors do, instead of as a `client-error` rejection
