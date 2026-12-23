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

Add the `future` option with `strictRetry`, which applies 4.0's retry rule ahead of 4.0

`future` holds opt-ins to behaviour that becomes the default in 4.0, each off by default; the option is checked and read once before anything is sent, and an unknown flag, a getter that throws or a value that is not a boolean fails the call with `invalid-option`. `future: { strictRetry: true }` retries by default only `408`, `429`, `500`, `502`, `503` and `504`, transport failures (a `2xx` body that could not be read included) and timeouts that carry no other status, so `501`, `505`, other `4xx`, a `2xx` body that is not JSON and a schema failure fail on the first attempt unless `retryOn` retries them. `POST` and `PATCH` are retried by default only when every request that carried them also carried a usable `Idempotency-Key`, judged on the request as sent (from `idempotencyKey`, `headers`, `originHeaders` or the client), so a redirect to another origin that drops the key stops the retries. `Retry-After` is honoured on every status the rule retries. A failure of the client itself (an open circuit, an exceeded rate limit, a client's own error) ends the call at once as `kind: "rejected"` with the reason it had, without asking `retryOn`. `FutureOptions` is exported. Without the flag nothing changes.
