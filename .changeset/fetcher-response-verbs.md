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

Add `getResponse`, `postResponse`, `putResponse`, `patchResponse`, `delResponse`, `optionsResponse` and `headResponse`, which resolve to a `FetcherResponse` with the data, the final status and headers, the redacted request and final URLs, whether a redirect was followed, the call's duration, its attempts and its trace ID
