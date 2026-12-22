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

# `memoizeAsync` with an async cache and a TTL — model

This is the plain-text model of `memoizeAsyncFn` (`src/memoize-async/memoize-async.fn.ts`)
for one cache key, an asynchronous cache (`AsyncCache`, e.g. Redis) and a TTL. The
checkable version is `memoize-async.qnt`, next to this file; every part of it carries
the line of this text it comes from. Review this file; the Quint file is generated from
it and checked by the tools.

The replay test (`src/memoize-async/memoize-async.quint.test.ts`) generates runs of the
model with a fixed seed and plays each one, step by step, against the real
`memoizeAsyncFn`, checking after every step that the code is in the state the model
predicts and that the rules below hold for the real cache.

## Why it exists

The function's contract says a write supersedes any earlier pending eviction for the
same key, so a stale TTL timer never removes a newer entry early. With an async cache
that did not hold: the write token that marks the latest entry was taken only *after*
`await cache.set(...)` settled, so an earlier eviction timer firing while the set was
still in flight still matched, and deleted the value that had just been written. A
second gap sat next to it: a `set` that applied the write but then rejected (a Redis
timeout after the command ran) scheduled no eviction at all, so the entry never
expired. Both are reachable only when a key is recomputed while an older eviction is
still pending — after a `null` result (which is never served from cache) or after the
store dropped an entry on its own (LRU, `maxmemory`, another process).

The original ordering is kept as the `original` instance of the model so the check
keeps its teeth: `quint verify` must find both violations there and none in `fixed`.

## Constants

- TTL = 3 ms
- MAX_TIME = 8 ms (the clock stops here)
- MAX_WRITES = 3 (calls stop starting once this many write tokens were taken)
- CLAIM_TOKEN_BEFORE_SET: the write token is taken before the set is awaited
  (`fixed`) or after it settles (`original`)
- ARM_EVICTION_ON_SET_FAILURE: a rejected set still schedules its eviction (`fixed`)
  or schedules nothing (`original`)

## Variables

- now: 0..MAX_TIME = 0 (the fake clock, in ms)
- store: Absent | NullValue | RealValue = Absent (what the async cache really holds)
- storedAt: int = -1 (when the entry in the store was written; -1 when Absent)
- phase: Idle | Getting | Computing | Setting(entry) = Idle (where the one in-flight
  computation is; concurrent callers share it, so they add no state)
- setApplied: bool = false (whether the in-flight set has reached the store yet)
- writeToken: int = 0 (the latest write token; 0 = none)
- pendingToken: int = 0 (the token of the write in flight; 0 = none)
- nextToken: int = 1
- timers: set of (token, deadline) = {} (scheduled evictions)
- earlyEvictions: int = 0 (history: evictions by this memoizer that removed a
  non-null entry younger than TTL)

## Actions

- call
  - Guard: phase is Idle and nextToken <= MAX_WRITES
  - Effect: phase = Getting (the code awaits `cache.get`)
- get resolves
  - Guard: phase is Getting
  - Effect: a RealValue in the store is a hit, phase = Idle; anything else is a miss,
    phase = Computing (the method runs)
- method resolves r (r is NullValue or RealValue)
  - Guard: phase is Computing
  - Effect: phase = Setting(r), setApplied = false; when CLAIM_TOKEN_BEFORE_SET,
    writeToken = pendingToken = nextToken and nextToken + 1
- method rejects
  - Guard: phase is Computing
  - Effect: phase = Idle (nothing is written; a rejection is never cached)
- set applies
  - Guard: phase is Setting(r) and not setApplied
  - Effect: store = r, storedAt = now, setApplied = true
- set resolves
  - Guard: phase is Setting(r) and setApplied
  - Effect: the eviction for this write is scheduled at now + TTL — under the token
    claimed earlier (CLAIM_TOKEN_BEFORE_SET) or under a fresh one taken now — and
    phase = Idle
- set rejects
  - Guard: phase is Setting(r) (applied or not)
  - Effect: phase = Idle; when ARM_EVICTION_ON_SET_FAILURE the eviction is scheduled as
    for a resolved set, otherwise nothing is scheduled
- store evicts on its own
  - Guard: store is not Absent
  - Effect: store = Absent, storedAt = -1 (tokens and timers are untouched)
- tick
  - Guard: now < MAX_TIME
  - Effect: now + 1; every timer whose deadline is now due fires and is removed; one
    whose token is still writeToken deletes the entry (store = Absent, storedAt = -1,
    writeToken = 0), and counts as an early eviction if it removed a RealValue written
    less than TTL ago

## Properties

### Invariants

- no early eviction: earlyEvictions == 0 (only a non-null entry counts; a null one is
  never served, so evicting it early costs nothing)
- no immortal entry: while the store holds an entry, an eviction for the latest write
  is scheduled or about to be (a timer for writeToken exists, or a set is in flight)

Neither rule bounds how *late* an entry goes: an eviction that exists but fires long
after the TTL satisfies both. The TTL's length is checked by the replay test instead,
which compares the clock and the store with the model at every step.

## Considerations

- One key is enough: keys never share state in the code except the timer scheduler,
  which orders evictions by deadline and fires every due one together.
- Values are not modeled beyond null versus non-null, which is all the code branches on.
- A tick fires every due timer at once, as the fake timers in the replay test do.

### What the model assumes about the cache

The rules hold for a cache that keeps the `AsyncCache` contract as written. The model
leaves out three ways a real store can break it; each would let the code violate a
rule, and none is handled by the code today:

- `delete` fails. The eviction drops its write token before it calls `delete`, and
  never awaits or retries it, so a `delete` that rejects (or throws) leaves the entry
  with no eviction: an immortal entry. The model applies `delete` at once and always.
- A rejected `set` lands later. The model ends a write when its `set` settles: if it
  rejects, the write either reached the store before that or never does. A write that
  reaches the store *after* reporting failure (a timeout, then the command runs) can
  be evicted early by the eviction armed at the rejection, or arrive after it and
  never expire.
- A `delete` still in flight when a newer write lands. Evictions are not awaited, so a
  slow `delete` from an old eviction can arrive after the next write and remove it
  early. The model applies `delete` atomically within the tick that fires it.

Covering these needs a decision about what the code should do (retry a failed
`delete`, restore the token, await evictions), not just a bigger model.
