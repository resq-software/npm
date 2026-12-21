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
"@resq-systems/email-templates": patch
---

Add Retry-After handling, an end-to-end deadline, tracing spans and URL/header redaction (`@resq-systems/http/observability`) to the fetcher, tag its errors with literal `_tag` fields, and type the email `from` address as `Name <address>`
