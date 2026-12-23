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

Add `future.strictUrls`, which applies 4.0's input rule ahead of time

With `future: { strictUrls: true }`, an input that names a scheme other than `http` or `https` (`file:`, `data:`, `blob:`, `javascript:`, ...) fails pre-flight as `scheme-not-allowed` on every runtime, before anything is sent, instead of being joined onto the base URL as a relative path on a server or sent as it is in a browser page. The scheme is read as the URL parser reads it, so `users:search` names one; write `./users:search` for a relative path. Without the flag nothing changes, except that the `invalid-option` message for `future` now lists the new flag.
