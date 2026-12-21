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

Fix host allow/block lists being bypassed by relative paths that resolve to another host in a browser (`//host`, `/\host`, leading whitespace), by `file:` and `data:` URLs, by custom clients that rewrite the URL, and, outside browsers, by redirects: requests with host lists or origin headers now follow `301`/`302`/`303`/`307`/`308` themselves, check every hop and release unfollowed redirect bodies
