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

Make `head()` resolve to the response with no data, as `headResponse()` does, instead of `null`: its `status`, `headers`, URLs, attempts and trace ID. `head()` and a client's `head()` take no `schema`, and one passed anyway (from untyped code or a cast) now fails before anything is sent as an `invalid-option` rejection, as it does on `headResponse()`. `fetcher(url, "HEAD")` and `request({ url, method: "HEAD" })` still resolve a `HEAD` call to `null`
