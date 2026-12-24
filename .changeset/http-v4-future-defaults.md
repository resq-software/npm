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
"@resq-systems/http": major
---

Make the 3.x `future` opt-ins the fetcher's behaviour and deprecate the `future` option

- Retries: only `DEFAULT_RETRY_STATUSES` (`408`, `429`, `500`, `502`, `503`, `504`), transport failures and timeouts are retried by default; `POST` and `PATCH` only when every request sent carried an `Idempotency-Key`; `Retry-After` is read on every listed status; a client's own refusal (`client-error`, `circuit-open`, `rate-limited`) is a final `kind: "rejected"` failure that `retryOn` is not asked about
- `onError` fires once per failed call, with the failure it ends with, and follows the hook rules (awaited, bounded by the deadline and signal, a throw recorded and dropped); a throwing `retryOn` no longer ends the call as a defect; `onError` and `retryOn` must be functions
- Error messages never quote the response body (`HTTP 503`, `Response is not valid JSON (status 200, content-type text/html)`), and `JSON.stringify(error)` gives `toSafeJSON()`; the body stays on `responseData` and `bodyExcerpt`, and a `FetcherError` a custom client raises is handed on as a body-free copy
- Bodies are sent as written or refused: only `undefined` means no body (`null` is sent as JSON), a `GET` or `HEAD` body fails with `body-not-allowed`, a `DELETE` or `OPTIONS` body is sent, and a body JSON would mangle fails with `body-type-mismatch`
- Bounded defaults: `maxResponseBytes` 10 MiB, `maxErrorBodyBytes` 64 KiB, `retryJitter: "full"`, `maxRetryDelay` 30 s, and `retries: Infinity` needs a finite `deadline`
- Outside browser pages the fetcher follows and checks every redirect itself: `maxRedirects` always applies, a loop fails as a final `redirect-limit` carrying the redacted `location`, and a hop to another scheme is refused
- An input naming a scheme other than `http` or `https` fails pre-flight as `scheme-not-allowed` on every runtime
- `future` still accepts flags set to `true`, which change nothing; a flag set to `false` is refused with `invalid-option`, and `FutureOptions` flags are typed `true`
