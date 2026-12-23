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

Add `tracing: { clientSpan: false }` to turn off Effect's own HttpClient span

Effect's client span ends with the raw `HttpClientResponse`, whose request carries the unredacted URL and headers, so a tracer that records span exits sees them. With `clientSpan: false` that span is not made, on any attempt or redirect hop (nor for an `HttpClient` request a custom client makes from inside its send step), and the call is traced only by the package's span, whose exit holds nothing from the response. A fetcher call made inside a client's send step follows its own `tracing` option. One exception keeps Effect's span: a client that provides `HttpClient.TracerDisabledWhen` itself, inside its own send step, replaces the package's setting for the requests that predicate does not skip. The package then writes `traceparent` and `b3` from its own span onto every request it sends, as Effect would have written them: not when the tracer is disabled, `Tracer.DisablePropagation` is set, `HttpClient.TracerPropagationEnabled` is `false` or the caller's `HttpClient.TracerDisabledWhen` skips the request. The option is checked and read once in pre-flight; any other value, an unknown key (own or inherited) or a getter that throws fails with `invalid-option`. The default keeps today's spans. `TracingOptions` is exported.
