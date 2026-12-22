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

Add an `idempotencyKey` option and export `DEFAULT_RETRY_STATUSES`

`idempotencyKey` sends an `Idempotency-Key` header: a string as given, or a new v4 UUID for `true`. A call has one key, made when the effect runs, so every retry sends the same one. Outside browsers and workers it goes on the first request and on redirect hops to that request's origin, and the fetcher follows redirects itself so that a hop to another origin goes without it, even when `FetchHttpClient.RequestInit` or a custom client added an `Idempotency-Key` of its own. Two exceptions: in a browser page or worker the browser follows redirects and the key goes with every hop, and a matching `originHeaders` entry still sends the key to the origin it names. A value that is not a usable header value, or that differs from an `Idempotency-Key` set by hand in `headers` or `originHeaders`, fails pre-flight with `invalid-option`. `DEFAULT_RETRY_STATUSES` (`408`, `429`, `500`, `502`, `503`, `504`) is the list 4.0's built-in rule will retry, frozen, for use in `retryOn`.
