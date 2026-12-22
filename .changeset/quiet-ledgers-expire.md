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
"@resq-systems/decorators": patch
---

Fix `memoizeAsync` with a TTL serving expired entries, or leaving them in an async cache for good, when the cache's `delete` fails or hangs, a rejected `set` reaches the store later (within 30 s, even on top of a newer write), a slow `get` overlaps an eviction, or a slow `delete` overtakes the next write; failed and hung deletes are now retried with backoff and logged, an entry is served only while its write is younger than the TTL, counted from when its `set` was issued, and a TTL of 0 or less caches nothing (the cache is neither read nor written)
