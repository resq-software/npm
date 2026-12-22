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

Add `bodyExcerpt` to status and parse failures and a body-free `toSafeJSON()` to both error classes for logging

`bodyExcerpt` holds the body as text, cleaned of control characters and capped at `maxErrorBodyChars`, for JSON and non-JSON bodies alike. A `429` gets one too, although its message leaves the body out. A deadline error carries the last failure's. `toSafeJSON()` returns a plain object with the kind, a message without body text, the redacted URL and the failure's diagnostic fields. It never includes `responseData`, `bodyExcerpt`, `cause`, `abortReason` or `problems`. Error messages are unchanged.
