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

Add `kind` to `FetcherError` and `FetcherValidationError` (`status`, `timeout`, `deadline`, `transport`, `parse`, `rejected`, `validation`), with `reason` for rejected and transport failures and `timeoutMs`, `deadlineMs` and `contentType` where they apply; the built-in retry rule now decides by `kind`, with unchanged results for every failure the fetcher produces (a `FetcherError` that a custom client raises is now classified by its own `kind`)
