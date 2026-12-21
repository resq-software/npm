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
"@resq-systems/http": patch
---

Fix the fetcher span ending with the decoded body or a throwing callback's exception, pre-flight errors ignoring `createHttpRedactionLayer` names, `3xx` responses being retried by default, `bodyType: "text"` serialisation failures escaping as defects, serialisation errors losing their cause, a caller `Content-Type` stripping the `FormData` multipart boundary, and body-encoding failures reporting attempt 0
