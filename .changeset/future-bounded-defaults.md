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

Add `future.boundedDefaults`, which applies 4.0's bounded defaults ahead of time

With `future: { boundedDefaults: true }`, an option left unset gets 4.0's default: `maxResponseBytes` 10 MiB (a larger `2xx` body fails as `too-large`), `maxErrorBodyBytes` 64 KiB (a longer error body is cut short and not parsed), `retryJitter: "full"` and `maxRetryDelay` 30 seconds (on the computed backoff only; `Retry-After` is still honoured up to `maxRetryAfter`). `retries: Infinity` without a finite `deadline` fails pre-flight with `invalid-option`. Any value the caller sets, `Infinity` included, is used as it is. With or without the flag, each numeric option (`retries`, `deadline`, `timeout`, ...) and `retryJitter` is now read once per run, before any `baseUrl` function is called, validated, and used as read, so a getter or a `baseUrl` function that changes the options cannot hand the call a value pre-flight did not check; a change a `baseUrl` function makes applies from the next run. Otherwise nothing changes without the flag, except that the `invalid-option` message for `future` now lists the new flag.
