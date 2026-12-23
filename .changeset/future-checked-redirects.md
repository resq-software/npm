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

Add `future.checkedRedirects`, which applies 4.0's redirect handling ahead of time

With `future: { checkedRedirects: true }`, outside browser pages and workers the fetcher follows every redirect itself, as it already did with host lists, origin-scoped headers or an idempotency key. `maxRedirects` applies to every call and a redirect loop ends as one final `redirect-limit` failure instead of a retried transport error; a client that never followed redirects (a Node `http` client, a test mock) now follows them; a hop to a scheme other than `http(s)` is refused as `redirect-refused`; and a cross-origin hop drops `Authorization`, `Proxy-Authorization`, `Cookie` and `baggage`. A `redirect-limit` failure under the flag carries the new `FetcherError.location`: where the redirect not followed pointed, redacted like the request URL (also in `toSafeJSON()`). A redirect left unfollowed whose target a hop could not go to fails as `redirect-refused` instead, without a `location`. A `FetchHttpClient.RequestInit` with `redirect: "error"` or `"manual"` keeps its meaning. Browser pages keep the browser's own following. Without the flag the only changes are that the `invalid-option` message for `future` lists the new flag; that, wherever the fetcher follows redirects itself, an empty `Location` fails as `redirect-invalid-location` rather than `redirect-limit`; and that the `RequestInit` header names it moves onto the request are redacted wherever request headers are reported.
