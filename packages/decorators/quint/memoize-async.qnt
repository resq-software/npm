// Copyright 2026 ResQ Systems, Inc.
// SPDX-License-Identifier: Apache-2.0
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

// `memoizeAsyncFn` with an async cache and a TTL, for one key. Generated from
// memoize-async.md; each part quotes the line of that text it comes from. Change the
// text first, then this file.

module memoizeAsync {
  // - CLAIM_TOKEN_BEFORE_SET: the write token is taken before the set is awaited
  const CLAIM_TOKEN_BEFORE_SET: bool
  // - ARM_EVICTION_ON_SET_FAILURE: a rejected set still schedules its eviction
  const ARM_EVICTION_ON_SET_FAILURE: bool

  // - TTL = 3 ms
  pure val TTL = 3
  // - MAX_TIME = 8 ms (the clock stops here)
  pure val MAX_TIME = 8
  // - MAX_WRITES = 3 (calls stop starting once this many write tokens were taken)
  pure val MAX_WRITES = 3

  // - store: Absent | NullValue | RealValue
  type Entry = Absent | NullValue | RealValue
  // - phase: Idle | Getting | Computing | Setting(entry)
  type Phase = Idle | Getting | Computing | Setting(Entry)

  // - now: 0..MAX_TIME = 0 (the fake clock, in ms)
  var now: int
  // - store: ... = Absent (what the async cache really holds)
  var store: Entry
  // - storedAt: int = -1 (when the entry in the store was written; -1 when Absent)
  var storedAt: int
  // - phase: ... = Idle (where the one in-flight computation is)
  var phase: Phase
  // - setApplied: bool = false (whether the in-flight set has reached the store yet)
  var setApplied: bool
  // - writeToken: int = 0 (the latest write token; 0 = none)
  var writeToken: int
  // - pendingToken: int = 0 (the token of the write in flight; 0 = none)
  var pendingToken: int
  // - nextToken: int = 1
  var nextToken: int
  // - timers: set of (token, deadline) = {} (scheduled evictions)
  var timers: Set[(int, int)]
  // - earlyEvictions: int = 0 (history: evictions that removed a non-null entry
  //   younger than TTL)
  var earlyEvictions: int

  pure def isSetting(p: Phase): bool = match p {
    | Setting(_) => true
    | _ => false
  }

  pure def written(p: Phase): Entry = match p {
    | Setting(r) => r
    | _ => Absent
  }

  action init = all {
    now' = 0,
    store' = Absent,
    storedAt' = -1,
    phase' = Idle,
    setApplied' = false,
    writeToken' = 0,
    pendingToken' = 0,
    nextToken' = 1,
    timers' = Set(),
    earlyEvictions' = 0,
  }

  // - call
  //   - Guard: phase is Idle and nextToken <= MAX_WRITES
  //   - Effect: phase = Getting (the code awaits `cache.get`)
  action call = all {
    phase == Idle,
    nextToken <= MAX_WRITES,
    phase' = Getting,
    now' = now,
    store' = store,
    storedAt' = storedAt,
    setApplied' = setApplied,
    writeToken' = writeToken,
    pendingToken' = pendingToken,
    nextToken' = nextToken,
    timers' = timers,
    earlyEvictions' = earlyEvictions,
  }

  // - get resolves
  //   - Guard: phase is Getting
  //   - Effect: a RealValue in the store is a hit, phase = Idle; anything else is a
  //     miss, phase = Computing (the method runs)
  action getResolves = all {
    phase == Getting,
    phase' = if (store == RealValue) Idle else Computing,
    now' = now,
    store' = store,
    storedAt' = storedAt,
    setApplied' = setApplied,
    writeToken' = writeToken,
    pendingToken' = pendingToken,
    nextToken' = nextToken,
    timers' = timers,
    earlyEvictions' = earlyEvictions,
  }

  // - method resolves r (r is NullValue or RealValue)
  //   - Guard: phase is Computing
  //   - Effect: phase = Setting(r), setApplied = false; when CLAIM_TOKEN_BEFORE_SET,
  //     writeToken = pendingToken = nextToken and nextToken + 1
  action methodResolves(r: Entry): bool = all {
    phase == Computing,
    phase' = Setting(r),
    setApplied' = false,
    writeToken' = if (CLAIM_TOKEN_BEFORE_SET) nextToken else writeToken,
    pendingToken' = if (CLAIM_TOKEN_BEFORE_SET) nextToken else 0,
    nextToken' = if (CLAIM_TOKEN_BEFORE_SET) nextToken + 1 else nextToken,
    now' = now,
    store' = store,
    storedAt' = storedAt,
    timers' = timers,
    earlyEvictions' = earlyEvictions,
  }

  // - method rejects
  //   - Guard: phase is Computing
  //   - Effect: phase = Idle (nothing is written; a rejection is never cached)
  action methodRejects = all {
    phase == Computing,
    phase' = Idle,
    now' = now,
    store' = store,
    storedAt' = storedAt,
    setApplied' = setApplied,
    writeToken' = writeToken,
    pendingToken' = pendingToken,
    nextToken' = nextToken,
    timers' = timers,
    earlyEvictions' = earlyEvictions,
  }

  // - set applies
  //   - Guard: phase is Setting(r) and not setApplied
  //   - Effect: store = r, storedAt = now, setApplied = true
  action setApplies = all {
    isSetting(phase),
    not(setApplied),
    store' = written(phase),
    storedAt' = now,
    setApplied' = true,
    now' = now,
    phase' = phase,
    writeToken' = writeToken,
    pendingToken' = pendingToken,
    nextToken' = nextToken,
    timers' = timers,
    earlyEvictions' = earlyEvictions,
  }

  // The eviction a settled set schedules: under the token claimed before the set
  // (CLAIM_TOKEN_BEFORE_SET) or under a fresh one taken now.
  action scheduleEviction = all {
    timers' = timers.union(Set((if (CLAIM_TOKEN_BEFORE_SET) pendingToken else nextToken, now + TTL))),
    writeToken' = if (CLAIM_TOKEN_BEFORE_SET) writeToken else nextToken,
    nextToken' = if (CLAIM_TOKEN_BEFORE_SET) nextToken else nextToken + 1,
  }

  // - set resolves
  //   - Guard: phase is Setting(r) and setApplied
  //   - Effect: the eviction for this write is scheduled at now + TTL, phase = Idle
  action setResolves = all {
    isSetting(phase),
    setApplied,
    scheduleEviction,
    pendingToken' = 0,
    phase' = Idle,
    setApplied' = false,
    now' = now,
    store' = store,
    storedAt' = storedAt,
    earlyEvictions' = earlyEvictions,
  }

  // - set rejects
  //   - Guard: phase is Setting(r) (applied or not)
  //   - Effect: phase = Idle; when ARM_EVICTION_ON_SET_FAILURE the eviction is
  //     scheduled as for a resolved set, otherwise nothing is scheduled
  action setRejects = all {
    isSetting(phase),
    if (ARM_EVICTION_ON_SET_FAILURE) scheduleEviction
    else all {
      timers' = timers,
      writeToken' = writeToken,
      nextToken' = nextToken,
    },
    pendingToken' = 0,
    phase' = Idle,
    setApplied' = false,
    now' = now,
    store' = store,
    storedAt' = storedAt,
    earlyEvictions' = earlyEvictions,
  }

  // - store evicts on its own
  //   - Guard: store is not Absent
  //   - Effect: store = Absent, storedAt = -1 (tokens and timers are untouched)
  action storeEvicts = all {
    store != Absent,
    store' = Absent,
    storedAt' = -1,
    now' = now,
    phase' = phase,
    setApplied' = setApplied,
    writeToken' = writeToken,
    pendingToken' = pendingToken,
    nextToken' = nextToken,
    timers' = timers,
    earlyEvictions' = earlyEvictions,
  }

  // - tick
  //   - Guard: now < MAX_TIME
  //   - Effect: now + 1; every timer whose deadline is now due fires and is removed;
  //     one whose token is still writeToken deletes the entry, and counts as an early
  //     eviction if it removed a RealValue written less than TTL ago
  action tick = {
    val later = now + 1
    val due = timers.filter(tm => tm._2 <= later)
    val fires = writeToken != 0 and due.exists(tm => tm._1 == writeToken)
    val early = fires and store == RealValue and later < storedAt + TTL
    all {
      now < MAX_TIME,
      now' = later,
      timers' = timers.exclude(due),
      store' = if (fires) Absent else store,
      storedAt' = if (fires) -1 else storedAt,
      writeToken' = if (fires) 0 else writeToken,
      earlyEvictions' = if (early) earlyEvictions + 1 else earlyEvictions,
      phase' = phase,
      setApplied' = setApplied,
      pendingToken' = pendingToken,
      nextToken' = nextToken,
    }
  }

  action step = any {
    call,
    getResolves,
    nondet r = oneOf(Set(NullValue, RealValue))
    methodResolves(r),
    methodRejects,
    setApplies,
    setResolves,
    setRejects,
    storeEvicts,
    tick,
  }

  // - no early eviction: earlyEvictions == 0
  val noEarlyEviction = earlyEvictions == 0

  // - no immortal entry: while the store holds an entry, an eviction for the latest
  //   write is scheduled or about to be (a timer for writeToken exists, or a set is
  //   in flight)
  val noImmortalEntry = store != Absent implies (
    isSetting(phase) or (writeToken != 0 and timers.exists(tm => tm._1 == writeToken))
  )

  val safety = noEarlyEviction and noImmortalEntry
}

// The code after the fix: the token is claimed before the set is awaited, and a
// rejected set still schedules its eviction.
module fixed {
  import memoizeAsync(CLAIM_TOKEN_BEFORE_SET = true, ARM_EVICTION_ON_SET_FAILURE = true).*
}

// The code before the fix, kept so the check keeps its teeth: `quint verify` must
// find violations here.
module original {
  import memoizeAsync(CLAIM_TOKEN_BEFORE_SET = false, ARM_EVICTION_ON_SET_FAILURE = false).*
}
