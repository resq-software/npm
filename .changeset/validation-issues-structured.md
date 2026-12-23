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

Add structured, log-safe `issues` to `FetcherValidationError` and a `validation: { errors }` option

`FetcherValidationError` gains `issues` and `issuesTruncated`, and `toSafeJSON()` now includes both. Each issue is `{ path, code, expected?, summary }`:
- `code` is one of `invalid_type`, `invalid_value`, `check_failed`, `missing_key`, `unexpected_key`, `forbidden`, `one_of` and `truncated`.
- `expected` comes from the schema: its identifier, a type name, a union's members, or a check's description.
- `summary` is a fixed sentence for the code.

An issue never carries an input value or a custom filter message, and a key the schema does not declare (a record or excess key, or one a custom check built from a value) shows as `[key]`, as does every number in a custom check's own path. The list is bounded: at most 64 issues, 32 issue-tree nodes deep and 8,192 nodes visited. If those limits leave nothing else, a single `truncated` issue says so. The list is empty when the schema throws instead of reporting, and `problems` then holds what it threw. The exported `FetcherValidationErrorSafeJSON` type gains both as optional fields, so code that builds one keeps compiling; `toSafeJSON()` always sets them. Issues passed to the error's constructor are held to the same bounds: only their documented fields, a known code with its fixed summary, `expected` capped at 200 characters, at most 64 path segments and 64 issues, with `issuesTruncated` set when anything is cut or dropped.

`validation: { errors: "all" }` collects every issue instead of the first (the default, `"first"`, is unchanged). In that mode `problems` is capped at 8,192 characters. Any other `validation` value fails pre-flight with `invalid-option`. `problems` and `responseData` are otherwise unchanged.
