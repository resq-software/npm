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
"@resq-systems/dsa": patch
---

Fix CountMinSketch silently truncating fractional or non-finite counts (now a RangeError) and wrapping lanes past the uint32 bounds (now clamped), Trie re-insert score inflation and null-data words, Graph.toAdjacencyMatrix self-loop diagonal, Queue tail retention, WeakCache re-entrant loaders, LRUCache re-entrant onEvict, NaN BloomFilter and CountMinSketch parameters, and bound Trie.searchByPrefix top-N selection to a heap
