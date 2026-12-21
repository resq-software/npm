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

Fix `fetcher()` reading the environment when the effect is built, which threw where `process` is undefined and fixed the base URL at build time; it is now read each time the effect runs, keeps bundler `process.env.NAME` substitution working, and leaves relative paths to `location` in web workers as in browsers
