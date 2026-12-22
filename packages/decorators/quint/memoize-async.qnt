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

// `memoizeAsyncFn` and its expiry bookkeeping, with an async cache that can misbehave
// and a TTL, for one key. Generated from memoize-async.md; each part quotes the line
// of that text it comes from. Change the text first, then this file.

module memoizeAsync {
  // - CLAIM_TOKEN_BEFORE_SET: the write token is taken before the set is awaited, or
  //   only once it settles
  const CLAIM_TOKEN_BEFORE_SET: bool
  // - ARM_EVICTION_ON_SET_FAILURE: a rejected set still schedules its eviction
  const ARM_EVICTION_ON_SET_FAILURE: bool
  // - GATE_READS: a hit is refused once the latest write's serving deadline has passed
  const GATE_READS: bool
  // - RETRY_FAILED_DELETES: a failed delete is retried (and given up after
  //   MAX_ATTEMPTS), or the write is forgotten as the old code did
  const RETRY_FAILED_DELETES: bool
  // - SWEEP_FAILED_WRITES: a write whose set rejected gets a second sweep SWEEP after
  //   its first eviction succeeds
  const SWEEP_FAILED_WRITES: bool
  // - INHERIT_SWEEP: a new write of the key takes over a second sweep the previous one
  //   still owes
  const INHERIT_SWEEP: bool
  // - ORDER_WRITES_AFTER_DELETES: a new write waits for the previous write's in-flight
  //   delete
  const ORDER_WRITES_AFTER_DELETES: bool
  // - HOLD_DEADLINE_FOR_LATE_WRITES: a write whose set resolves while an earlier
  //   rejected write may still land is served no longer than that write's value stays
  //   fresh
  const HOLD_DEADLINE_FOR_LATE_WRITES: bool
  // - SNAPSHOT_READ_DEADLINE: a read is judged by the serving deadline in force when it
  //   started, or (as the old code did) by the one in force when it resolves
  const SNAPSHOT_READ_DEADLINE: bool

  // - TTL = 3 ms
  pure val TTL = 3
  // - RETRY = 1 ms (delay before retrying a failed delete)
  pure val RETRY = 1
  // - MAX_ATTEMPTS = 2 (delete attempts per eviction before it is given up)
  pure val MAX_ATTEMPTS = 2
  // - SWEEP = 5 ms (delay of the second sweep after a failed write's eviction, and how
  //   long after its rejection a rejected write is taken to be able to land)
  pure val SWEEP = 5
  // - ORDER_WAIT = 2 ms (longest a write waits for an in-flight delete)
  pure val ORDER_WAIT = 2
  // - LAND_WINDOW = 4 ms (a rejected write that has not reached the store can still
  //   land up to this long after its set rejected, and never later: below SWEEP, as the
  //   code assumes, and above TTL, so it can land after its key's first eviction)
  pure val LAND_WINDOW = 4
  // - MAX_TIME = 12 ms (the clock stops here)
  pure val MAX_TIME = 12
  // - MAX_WRITES = 3 (calls stop starting once this many write tokens were taken)
  pure val MAX_WRITES = 3
  // - NO_DEADLINE = 1000 ms (later than the clock ever gets: the serving deadline of a
  //   key with no record that is not refused)
  pure val NO_DEADLINE = 1000

  // - entry: Absent | NullValue | RealValue
  type Entry = Absent | NullValue | RealValue
  // - phase: Idle | Getting | Computing | Waiting(entry) | Setting(entry)
  type Phase = Idle | Getting | Computing | Waiting(Entry) | Setting(Entry)
  // - stage: Live | Sweeping | Abandoned
  type Stage = Live | Sweeping | Abandoned
  // - store = empty (what the async cache really holds): entry, at (when the set that
  //   wrote it was issued), unknown
  type Stored = { entry: Entry, at: int, unknown: bool }
  // - rec = none (the code's record of the latest write of the key; issuedAt: when its
  //   set was issued, at its claim or when its wait for an earlier delete ended;
  //   lands: the rejected writes of the key that may still land)
  type KeyRecord = {
    token: int, issuedAt: int, expiresAt: int, owesSweep: bool, lands: Set[Bound], stage: Stage,
  }
  // - a pending landing: fresh (its set's issue plus TTL, when the value it would land
  //   expires), by (its rejection plus SWEEP; it lands before then or never)
  type Bound = { fresh: int, by: int }
  // - wait = none (on: the token whose delete the write waits for; until: when it
  //   stops waiting)
  type OrderWait = { on: int, until: int }
  // - timers: set of (token, due, attempt)
  type Timer = { token: int, due: int, attempt: int }
  // - deletes: set of (token, attempt, applied, overdue)
  type Delete = { token: int, attempt: int, applied: bool, overdue: bool }
  // - landings: set of (token, entry, at, until)
  type Landing = { token: int, entry: Entry, at: int, until: int }

  pure val EMPTY: Stored = { entry: Absent, at: -1, unknown: false }
  pure val NO_RECORD: KeyRecord = {
    token: 0, issuedAt: -1, expiresAt: -1, owesSweep: false, lands: Set(), stage: Live,
  }
  pure val NO_WAIT: OrderWait = { on: 0, until: -1 }

  // - now: 0..MAX_TIME = 0 (the fake clock, in ms)
  var now: int
  // - store = empty
  var store: Stored
  // - phase: ... = Idle (where the one in-flight computation is)
  var phase: Phase
  // - setApplied: bool = false (whether the in-flight set has reached the store yet)
  var setApplied: bool
  // - setIssuedAt: int = -1 (when the in-flight set was issued)
  var setIssuedAt: int
  // - rec = none
  var rec: KeyRecord
  // - wait = none
  var wait: OrderWait
  // - nextToken: int = 1
  var nextToken: int
  // - timers: ... = {} (scheduled deletes: the first eviction, retries, second sweeps)
  var timers: Set[Timer]
  // - deletes: ... = {} (deletes in flight; overdue: a write stopped waiting for it)
  var deletes: Set[Delete]
  // - landings: ... = {} (rejected writes that have not reached the store but still
  //   may, up to `until`)
  var landings: Set[Landing]
  // - servedExpired: int = 0 (history: hits served whose entry's set was issued the
  //   TTL or longer ago)
  var servedExpired: int
  // - earlyEvictions: int = 0 (history: deletes that removed a non-null entry whose set
  //   was issued less than the TTL ago, whose outcome was known, and were not overdue)
  var earlyEvictions: int
  // - refused: bool = false (with no record on file, the key is refused: a record that
  //   owed a second sweep was freed, and a write landing even later must not be served.
  //   Within LAND_WINDOW no landing comes that late, so no rule depends on it, and a
  //   read of a refused key with no record never finds an entry here; it keeps the
  //   model's verdicts, and the deadline a write of such a key claims, in step with the
  //   code's)
  var refused: bool
  // - readDeadline: int = -1 (the serving deadline in force when the read in flight
  //   started)
  var readDeadline: int
  // - read = empty (what the read in flight saw in the store, once it has read it)
  var read: Stored
  // - readDone: bool = false (whether the read in flight has read the store yet)
  var readDone: bool

  pure def isSetting(p: Phase): bool = match p {
    | Setting(_) => true
    | _ => false
  }

  pure def isWaiting(p: Phase): bool = match p {
    | Waiting(_) => true
    | _ => false
  }

  pure def written(p: Phase): Entry = match p {
    | Waiting(r) => r
    | Setting(r) => r
    | _ => Absent
  }

  pure def minInt(a: int, b: int): int = if (a < b) a else b

  // - method resolves r ... the write claims the key: rec = a Live record with token
  //   nextToken, issuedAt = now, expiresAt = now + TTL but no later than the previous
  //   record's (already past when there is none and the key is refused), owesSweep
  //   carried over from the previous record when INHERIT_SWEEP, and lands carried over
  //   from it
  def claimed(token: int): KeyRecord = {
    token: token,
    issuedAt: now,
    expiresAt: if (rec.token != 0) minInt(rec.expiresAt, now + TTL) else if (refused) -1 else now + TTL,
    owesSweep: INHERIT_SWEEP and rec.owesSweep,
    lands: rec.lands,
    stage: Live,
  }

  // The settling write's record: claimed before the set (CLAIM_TOKEN_BEFORE_SET), or
  // claimed now.
  val writer: KeyRecord = if (CLAIM_TOKEN_BEFORE_SET) rec else claimed(nextToken)

  val nextTokenAfterSettle: int = if (CLAIM_TOKEN_BEFORE_SET) nextToken else nextToken + 1

  // The serving deadline in force now: the record's, or with no record on file, none
  // at all unless the key is refused (then already past).
  val servingDeadline = if (rec.token != 0) rec.expiresAt else if (refused) -1 else NO_DEADLINE

  action init = all {
    now' = 0,
    store' = EMPTY,
    phase' = Idle,
    setApplied' = false,
    setIssuedAt' = -1,
    rec' = NO_RECORD,
    wait' = NO_WAIT,
    nextToken' = 1,
    timers' = Set(),
    deletes' = Set(),
    landings' = Set(),
    servedExpired' = 0,
    earlyEvictions' = 0,
    refused' = false,
    readDeadline' = -1,
    read' = EMPTY,
    readDone' = false,
  }

  // - call
  //   - Guard: phase is Idle and nextToken <= MAX_WRITES
  //   - Effect: phase = Getting (the code awaits `cache.get`); readDeadline = the serving
  //     deadline in force now: rec.expiresAt, or with no record NO_DEADLINE (-1 when the
  //     key is refused); the read has not read the store yet
  action call = all {
    phase == Idle,
    nextToken <= MAX_WRITES,
    phase' = Getting,
    readDeadline' = servingDeadline,
    read' = EMPTY,
    readDone' = false,
    now' = now, store' = store, setApplied' = setApplied, setIssuedAt' = setIssuedAt, rec' = rec, wait' = wait,
    nextToken' = nextToken, timers' = timers, deletes' = deletes, landings' = landings,
    servedExpired' = servedExpired, earlyEvictions' = earlyEvictions, refused' = refused,
  }

  // - get reads
  //   - Guard: phase is Getting and the read has not read the store yet
  //   - Effect: read = store; it has read the store
  action getReads = all {
    phase == Getting,
    not(readDone),
    read' = store,
    readDone' = true,
    now' = now, store' = store, phase' = phase, setApplied' = setApplied, setIssuedAt' = setIssuedAt,
    rec' = rec, wait' = wait, nextToken' = nextToken, timers' = timers, deletes' = deletes,
    landings' = landings, servedExpired' = servedExpired, earlyEvictions' = earlyEvictions,
    refused' = refused, readDeadline' = readDeadline,
  }

  // - get resolves
  //   - Guard: phase is Getting and the read has read the store
  //   - Effect: a RealValue the read saw is a hit when now is before the deadline:
  //     readDeadline when SNAPSHOT_READ_DEADLINE, otherwise the serving deadline in force
  //     now; or always when not GATE_READS. Then phase = Idle (counted in servedExpired
  //     if that entry's set was issued TTL or more ago). Anything else is a miss, phase =
  //     Computing. The read is over: readDeadline = -1, read = empty, not read
  action getResolves = {
    val deadline = if (SNAPSHOT_READ_DEADLINE) readDeadline else servingDeadline
    val hit = read.entry == RealValue and (now < deadline or not(GATE_READS))
    all {
      phase == Getting,
      readDone,
      phase' = if (hit) Idle else Computing,
      servedExpired' = if (hit and now >= read.at + TTL) servedExpired + 1 else servedExpired,
      readDeadline' = -1,
      read' = EMPTY,
      readDone' = false,
      now' = now, store' = store, setApplied' = setApplied, setIssuedAt' = setIssuedAt, rec' = rec, wait' = wait,
      nextToken' = nextToken, timers' = timers, deletes' = deletes, landings' = landings,
      earlyEvictions' = earlyEvictions, refused' = refused,
    }
  }

  // - method resolves r (r is NullValue or RealValue)
  //   - Guard: phase is Computing
  //   - Effect: when CLAIM_TOKEN_BEFORE_SET, the write claims the key (nextToken + 1).
  //     If ORDER_WRITES_AFTER_DELETES and a delete of the previous record's token is
  //     in flight, phase = Waiting(r) on it until now + ORDER_WAIT; otherwise phase =
  //     Setting(r), its set issued now. setApplied = false
  action methodResolves(r: Entry): bool = {
    val waits = ORDER_WRITES_AFTER_DELETES and rec.token != 0 and deletes.exists(d => d.token == rec.token)
    all {
      phase == Computing,
      rec' = if (CLAIM_TOKEN_BEFORE_SET) claimed(nextToken) else rec,
      nextToken' = if (CLAIM_TOKEN_BEFORE_SET) nextToken + 1 else nextToken,
      phase' = if (waits) Waiting(r) else Setting(r),
      wait' = if (waits) { on: rec.token, until: now + ORDER_WAIT } else NO_WAIT,
      setApplied' = false,
      setIssuedAt' = if (waits) -1 else now,
      now' = now, store' = store, timers' = timers, deletes' = deletes,
      landings' = landings, servedExpired' = servedExpired, earlyEvictions' = earlyEvictions, refused' = refused,
      readDeadline' = readDeadline, read' = read, readDone' = readDone,
    }
  }

  // - method rejects
  //   - Guard: phase is Computing
  //   - Effect: phase = Idle (nothing is written; a rejection is never cached)
  action methodRejects = all {
    phase == Computing,
    phase' = Idle,
    now' = now, store' = store, setApplied' = setApplied, setIssuedAt' = setIssuedAt, rec' = rec, wait' = wait,
    nextToken' = nextToken, timers' = timers, deletes' = deletes, landings' = landings,
    servedExpired' = servedExpired, earlyEvictions' = earlyEvictions, refused' = refused,
    readDeadline' = readDeadline, read' = read, readDone' = readDone,
  }

  // - set applies
  //   - Guard: phase is Setting(r) and not setApplied
  //   - Effect: store = r, issued at setIssuedAt, outcome known; setApplied = true
  action setApplies = all {
    isSetting(phase),
    not(setApplied),
    store' = { entry: written(phase), at: setIssuedAt, unknown: false },
    setApplied' = true,
    now' = now, setIssuedAt' = setIssuedAt, phase' = phase, rec' = rec, wait' = wait, nextToken' = nextToken,
    timers' = timers, deletes' = deletes, landings' = landings,
    servedExpired' = servedExpired, earlyEvictions' = earlyEvictions, refused' = refused,
    readDeadline' = readDeadline, read' = read, readDone' = readDone,
  }

  // - set resolves
  //   - Guard: phase is Setting(r) and setApplied
  //   - Effect: (claiming the key now if not CLAIM_TOKEN_BEFORE_SET) rec.expiresAt =
  //     rec.issuedAt + TTL, but when HOLD_DEADLINE_FOR_LATE_WRITES no later than the
  //     fresh of any of rec.lands whose by is after rec.issuedAt; rec.lands keeps those
  //     whose by is after now. The first eviction is scheduled at now + TTL, phase = Idle
  action setResolves = {
    val held = writer.lands.filter(b => HOLD_DEADLINE_FOR_LATE_WRITES and b.by > writer.issuedAt)
    all {
      isSetting(phase),
      setApplied,
      rec' = writer
        .with("expiresAt", held.fold(writer.issuedAt + TTL, (deadline, b) => minInt(deadline, b.fresh)))
        .with("lands", writer.lands.filter(b => b.by > now)),
      nextToken' = nextTokenAfterSettle,
      timers' = timers.union(Set({ token: writer.token, due: now + TTL, attempt: 0 })),
      phase' = Idle,
      setIssuedAt' = setIssuedAt,
      setApplied' = false,
      now' = now, store' = store, wait' = wait, deletes' = deletes, landings' = landings,
      servedExpired' = servedExpired, earlyEvictions' = earlyEvictions, refused' = refused,
      readDeadline' = readDeadline, read' = read, readDone' = readDone,
    }
  }

  // - set rejects
  //   - Guard: phase is Setting(r) (applied or not)
  //   - Effect: (claiming the key now if not CLAIM_TOKEN_BEFORE_SET) rec.owesSweep =
  //     true, and rec.lands keeps those whose by is after now and gains (setIssuedAt +
  //     TTL, now + SWEEP); when ARM_EVICTION_ON_SET_FAILURE the first eviction is
  //     scheduled at now + TTL. If the write had applied and its entry is still in the store, the entry's
  //     outcome becomes unknown; if it had not applied, it joins landings (issued at
  //     setIssuedAt) until now + LAND_WINDOW. phase = Idle
  action setRejects = all {
    isSetting(phase),
    rec' = writer.with("owesSweep", true).with(
      "lands",
      writer.lands.filter(b => b.by > now).union(Set({ fresh: setIssuedAt + TTL, by: now + SWEEP }))
    ),
    nextToken' = nextTokenAfterSettle,
    timers' = if (ARM_EVICTION_ON_SET_FAILURE)
      timers.union(Set({ token: writer.token, due: now + TTL, attempt: 0 }))
    else timers,
    store' = if (setApplied and store.entry != Absent) store.with("unknown", true) else store,
    landings' = if (setApplied) landings
    else landings.union(Set({ token: writer.token, entry: written(phase), at: setIssuedAt, until: now + LAND_WINDOW })),
    phase' = Idle,
    setIssuedAt' = setIssuedAt,
    setApplied' = false,
    now' = now, wait' = wait, deletes' = deletes,
    servedExpired' = servedExpired, earlyEvictions' = earlyEvictions, refused' = refused,
    readDeadline' = readDeadline, read' = read, readDone' = readDone,
  }

  // - a rejected write lands
  //   - Guard: a landing exists and now <= its until
  //   - Effect: store = its entry, issued at its at, outcome unknown; it leaves landings
  action land(l: Landing): bool = all {
    landings.contains(l),
    now <= l.until,
    store' = { entry: l.entry, at: l.at, unknown: true },
    landings' = landings.exclude(Set(l)),
    now' = now, phase' = phase, setApplied' = setApplied, setIssuedAt' = setIssuedAt, rec' = rec, wait' = wait,
    nextToken' = nextToken, timers' = timers, deletes' = deletes,
    servedExpired' = servedExpired, earlyEvictions' = earlyEvictions, refused' = refused,
    readDeadline' = readDeadline, read' = read, readDone' = readDone,
  }

  // - store evicts on its own
  //   - Guard: store is not Absent
  //   - Effect: store = empty (records, timers and deletes are untouched)
  action storeEvicts = all {
    store.entry != Absent,
    store' = EMPTY,
    now' = now, phase' = phase, setApplied' = setApplied, setIssuedAt' = setIssuedAt, rec' = rec, wait' = wait,
    nextToken' = nextToken, timers' = timers, deletes' = deletes, landings' = landings,
    servedExpired' = servedExpired, earlyEvictions' = earlyEvictions, refused' = refused,
    readDeadline' = readDeadline, read' = read, readDone' = readDone,
  }

  // - delete applies d
  //   - Guard: d is in flight and not applied
  //   - Effect: store = empty, d is applied; counted in earlyEvictions if it removed a
  //     RealValue whose set was issued less than TTL ago, whose outcome was known, and d
  //     is not overdue
  action deleteApplies(d: Delete): bool = {
    val early = store.entry == RealValue and not(store.unknown) and now < store.at + TTL and not(d.overdue)
    all {
      deletes.contains(d),
      not(d.applied),
      store' = EMPTY,
      deletes' = deletes.exclude(Set(d)).union(Set(d.with("applied", true))),
      earlyEvictions' = if (early) earlyEvictions + 1 else earlyEvictions,
      refused' = refused,
      readDeadline' = readDeadline, read' = read, readDone' = readDone,
      now' = now, phase' = phase, setApplied' = setApplied, setIssuedAt' = setIssuedAt, rec' = rec, wait' = wait,
      nextToken' = nextToken, timers' = timers, landings' = landings,
      servedExpired' = servedExpired,
    }
  }

  // - delete resolves d
  //   - Guard: d is in flight and applied
  //   - Effect: d leaves the in-flight set. If d is the record's: when
  //     SWEEP_FAILED_WRITES and the record is Live and owes a sweep, it becomes
  //     Sweeping and the second sweep is scheduled at now + SWEEP; otherwise the
  //     record is freed (and the key refused if the record owed a sweep). A write
  //     waiting on d stops waiting: phase = Setting(r), its set issued now
  action deleteResolves(d: Delete): bool = {
    val mine = rec.token != 0 and d.token == rec.token
    val sweeps = mine and SWEEP_FAILED_WRITES and rec.stage == Live and rec.owesSweep
    val released = isWaiting(phase) and wait.on == d.token
    all {
      deletes.contains(d),
      d.applied,
      deletes' = deletes.exclude(Set(d)),
      rec' = if (sweeps) rec.with("stage", Sweeping)
      else if (mine) NO_RECORD
      else if (released and CLAIM_TOKEN_BEFORE_SET) rec.with("issuedAt", now)
      else rec,
      refused' = if (mine and not(sweeps) and rec.owesSweep) true else refused,
      readDeadline' = readDeadline, read' = read, readDone' = readDone,
      timers' = if (sweeps) timers.union(Set({ token: rec.token, due: now + SWEEP, attempt: 0 })) else timers,
      phase' = if (released) Setting(written(phase)) else phase,
      wait' = if (released) NO_WAIT else wait,
      setIssuedAt' = if (released) now else setIssuedAt,
      now' = now, store' = store, setApplied' = setApplied, nextToken' = nextToken,
      landings' = landings, servedExpired' = servedExpired, earlyEvictions' = earlyEvictions,
    }
  }

  // - delete rejects d
  //   - Guard: d is in flight (applied or not)
  //   - Effect: d leaves the in-flight set. If d is the record's: without
  //     RETRY_FAILED_DELETES the record is freed; with it, a retry is scheduled at now
  //     + RETRY with attempt + 1, or the record becomes Abandoned once MAX_ATTEMPTS
  //     attempts have failed. A write waiting on d stops waiting: phase = Setting(r),
  //     its set issued now
  action deleteRejects(d: Delete): bool = {
    val mine = rec.token != 0 and d.token == rec.token
    val exhausted = d.attempt + 1 >= MAX_ATTEMPTS
    val released = isWaiting(phase) and wait.on == d.token
    all {
      deletes.contains(d),
      deletes' = deletes.exclude(Set(d)),
      rec' = if (mine and not(RETRY_FAILED_DELETES)) NO_RECORD
      else if (mine and exhausted) rec.with("stage", Abandoned)
      else if (released and CLAIM_TOKEN_BEFORE_SET) rec.with("issuedAt", now)
      else rec,
      timers' = if (mine and RETRY_FAILED_DELETES and not(exhausted))
        timers.union(Set({ token: rec.token, due: now + RETRY, attempt: d.attempt + 1 }))
      else timers,
      phase' = if (released) Setting(written(phase)) else phase,
      wait' = if (released) NO_WAIT else wait,
      setIssuedAt' = if (released) now else setIssuedAt,
      now' = now, store' = store, setApplied' = setApplied, nextToken' = nextToken,
      landings' = landings, servedExpired' = servedExpired, earlyEvictions' = earlyEvictions, refused' = refused,
      readDeadline' = readDeadline, read' = read, readDone' = readDone,
    }
  }

  // - tick
  //   - Guard: now < MAX_TIME
  //   - Effect: now + 1; every timer whose due time is now reached is removed, and one
  //     whose token is still the record's starts that delete (in flight, not applied,
  //     with its attempt). A write still waiting at its until stops waiting (phase =
  //     Setting(r), its set issued at now + 1) and the delete it waited for becomes
  //     overdue. Landings whose until has passed can no longer land
  action tick = {
    val later = now + 1
    val due = timers.filter(t => t.due <= later)
    val starts = due.filter(t => rec.token != 0 and t.token == rec.token)
    val timesOut = isWaiting(phase) and wait.until <= later
    val marked = deletes.map(d => if (timesOut and d.token == wait.on) d.with("overdue", true) else d)
    all {
      now < MAX_TIME,
      now' = later,
      timers' = timers.exclude(due),
      deletes' = marked.union(starts.map(t => { token: t.token, attempt: t.attempt, applied: false, overdue: false })),
      phase' = if (timesOut) Setting(written(phase)) else phase,
      wait' = if (timesOut) NO_WAIT else wait,
      setIssuedAt' = if (timesOut) later else setIssuedAt,
      rec' = if (timesOut and CLAIM_TOKEN_BEFORE_SET) rec.with("issuedAt", later) else rec,
      landings' = landings.filter(l => l.until >= later),
      store' = store, setApplied' = setApplied, nextToken' = nextToken,
      servedExpired' = servedExpired, earlyEvictions' = earlyEvictions, refused' = refused,
      readDeadline' = readDeadline, read' = read, readDone' = readDone,
    }
  }

  action step = any {
    call,
    getReads,
    getResolves,
    nondet r = oneOf(Set(NullValue, RealValue))
    methodResolves(r),
    methodRejects,
    setApplies,
    setResolves,
    setRejects,
    all {
      landings != Set(),
      nondet l = landings.oneOf()
      land(l),
    },
    storeEvicts,
    all {
      deletes.exists(d => not(d.applied)),
      nondet d = deletes.filter(d => not(d.applied)).oneOf()
      deleteApplies(d),
    },
    all {
      deletes.exists(d => d.applied),
      nondet d = deletes.filter(d => d.applied).oneOf()
      deleteResolves(d),
    },
    all {
      deletes != Set(),
      nondet d = deletes.oneOf()
      deleteRejects(d),
    },
    tick,
  }

  // - never serve expired: servedExpired == 0
  val neverServeExpired = servedExpired == 0

  // - no early eviction: earlyEvictions == 0
  val noEarlyEviction = earlyEvictions == 0

  val writeInFlight = isSetting(phase) or isWaiting(phase)
  val evictionPending = rec.token != 0 and (
    timers.exists(t => t.token == rec.token) or deletes.exists(d => d.token == rec.token)
  )
  val givenUp = rec.token != 0 and rec.stage == Abandoned

  // - no immortal entry: while the store holds an entry, a write is in flight, or the
  //   record has a timer or a delete in flight, or its eviction was given up
  val noImmortalEntry = store.entry != Absent implies (writeInFlight or evictionPending or givenUp)

  // - no stranded record: a record that is not Abandoned, while no write is in flight,
  //   has a timer or a delete in flight
  val noStrandedRecord = (rec.token != 0 and not(givenUp) and not(writeInFlight)) implies evictionPending

  // - safety: all four
  val safety = neverServeExpired and noEarlyEviction and noImmortalEntry and noStrandedRecord

  // - refused read in flight: refused, rec.token != 0, rec.expiresAt < 0, the store holds a
  //   RealValue, phase = Getting, the read has not read the store (noRefusedReadInFlight
  //   is its negation)
  val noRefusedReadInFlight = not(
    refused and rec.token != 0 and rec.expiresAt < 0 and store.entry == RealValue and phase == Getting
      and not(readDone)
  )

  // - freed read in flight: the read has read a RealValue, the record it started under was
  //   freed since (rec.token == 0, the key is not refused, so there is no deadline now),
  //   and the deadline in force when it started has passed: phase = Getting, the read has
  //   read the store, read holds a RealValue, now >= readDeadline (noFreedReadInFlight is
  //   its negation)
  val noFreedReadInFlight = not(
    phase == Getting and readDone and read.entry == RealValue and rec.token == 0 and not(refused)
      and now >= readDeadline
  )
}

// The code: every fix on. Every rule must hold.
module fixed {
  import memoizeAsync(
    CLAIM_TOKEN_BEFORE_SET = true,
    ARM_EVICTION_ON_SET_FAILURE = true,
    GATE_READS = true,
    RETRY_FAILED_DELETES = true,
    SWEEP_FAILED_WRITES = true,
    INHERIT_SWEEP = true,
    ORDER_WRITES_AFTER_DELETES = true,
    HOLD_DEADLINE_FOR_LATE_WRITES = true,
    SNAPSHOT_READ_DEADLINE = true,
  ).*
}

// The code before any of the fixes. `quint verify` must find violations here.
module original {
  import memoizeAsync(
    CLAIM_TOKEN_BEFORE_SET = false,
    ARM_EVICTION_ON_SET_FAILURE = false,
    GATE_READS = false,
    RETRY_FAILED_DELETES = false,
    SWEEP_FAILED_WRITES = false,
    INHERIT_SWEEP = false,
    ORDER_WRITES_AFTER_DELETES = false,
    HOLD_DEADLINE_FOR_LATE_WRITES = false,
    SNAPSHOT_READ_DEADLINE = false,
  ).*
}

// One fix off at a time: each must break the rule it is for, or the fix has stopped
// mattering to the model (and the check would pass without it).

// The token taken only once the set settles: an older eviction deletes the new value.
module claimLate {
  import memoizeAsync(
    CLAIM_TOKEN_BEFORE_SET = false,
    ARM_EVICTION_ON_SET_FAILURE = true,
    GATE_READS = true,
    RETRY_FAILED_DELETES = true,
    SWEEP_FAILED_WRITES = true,
    INHERIT_SWEEP = true,
    ORDER_WRITES_AFTER_DELETES = true,
    HOLD_DEADLINE_FOR_LATE_WRITES = true,
    SNAPSHOT_READ_DEADLINE = true,
  ).*
}

// No eviction after a rejected set: an applied write never expires.
module noArmOnFailure {
  import memoizeAsync(
    CLAIM_TOKEN_BEFORE_SET = true,
    ARM_EVICTION_ON_SET_FAILURE = false,
    GATE_READS = true,
    RETRY_FAILED_DELETES = true,
    SWEEP_FAILED_WRITES = true,
    INHERIT_SWEEP = true,
    ORDER_WRITES_AFTER_DELETES = true,
    HOLD_DEADLINE_FOR_LATE_WRITES = true,
    SNAPSHOT_READ_DEADLINE = true,
  ).*
}

// No expiry check on reads: an entry whose delete is still in flight is served stale.
module noGate {
  import memoizeAsync(
    CLAIM_TOKEN_BEFORE_SET = true,
    ARM_EVICTION_ON_SET_FAILURE = true,
    GATE_READS = false,
    RETRY_FAILED_DELETES = true,
    SWEEP_FAILED_WRITES = true,
    INHERIT_SWEEP = true,
    ORDER_WRITES_AFTER_DELETES = true,
    HOLD_DEADLINE_FOR_LATE_WRITES = true,
    SNAPSHOT_READ_DEADLINE = true,
  ).*
}

// A failed delete forgotten: the entry stays in the store with nothing to evict it.
module noRetry {
  import memoizeAsync(
    CLAIM_TOKEN_BEFORE_SET = true,
    ARM_EVICTION_ON_SET_FAILURE = true,
    GATE_READS = true,
    RETRY_FAILED_DELETES = false,
    SWEEP_FAILED_WRITES = true,
    INHERIT_SWEEP = true,
    ORDER_WRITES_AFTER_DELETES = true,
    HOLD_DEADLINE_FOR_LATE_WRITES = true,
    SNAPSHOT_READ_DEADLINE = true,
  ).*
}

// No second sweep: a rejected write that lands after its eviction never expires.
module noSweep {
  import memoizeAsync(
    CLAIM_TOKEN_BEFORE_SET = true,
    ARM_EVICTION_ON_SET_FAILURE = true,
    GATE_READS = true,
    RETRY_FAILED_DELETES = true,
    SWEEP_FAILED_WRITES = false,
    INHERIT_SWEEP = true,
    ORDER_WRITES_AFTER_DELETES = true,
    HOLD_DEADLINE_FOR_LATE_WRITES = true,
    SNAPSHOT_READ_DEADLINE = true,
  ).*
}

// The sweep not taken over by the next write: a retry right after a rejected set
// drops it, and the rejected write lands after the retry's eviction.
module noInherit {
  import memoizeAsync(
    CLAIM_TOKEN_BEFORE_SET = true,
    ARM_EVICTION_ON_SET_FAILURE = true,
    GATE_READS = true,
    RETRY_FAILED_DELETES = true,
    SWEEP_FAILED_WRITES = true,
    INHERIT_SWEEP = false,
    ORDER_WRITES_AFTER_DELETES = true,
    HOLD_DEADLINE_FOR_LATE_WRITES = true,
    SNAPSHOT_READ_DEADLINE = true,
  ).*
}

// No wait for an in-flight delete: it lands on the next write's fresh entry.
module noOrdering {
  import memoizeAsync(
    CLAIM_TOKEN_BEFORE_SET = true,
    ARM_EVICTION_ON_SET_FAILURE = true,
    GATE_READS = true,
    RETRY_FAILED_DELETES = true,
    SWEEP_FAILED_WRITES = true,
    INHERIT_SWEEP = true,
    ORDER_WRITES_AFTER_DELETES = false,
    HOLD_DEADLINE_FOR_LATE_WRITES = true,
    SNAPSHOT_READ_DEADLINE = true,
  ).*
}

// No hold: a write that succeeds while an earlier rejected write may still land takes
// a fresh deadline, and the older write, landing on top of it, is served past its TTL.
module noHold {
  import memoizeAsync(
    CLAIM_TOKEN_BEFORE_SET = true,
    ARM_EVICTION_ON_SET_FAILURE = true,
    GATE_READS = true,
    RETRY_FAILED_DELETES = true,
    SWEEP_FAILED_WRITES = true,
    INHERIT_SWEEP = true,
    ORDER_WRITES_AFTER_DELETES = true,
    HOLD_DEADLINE_FOR_LATE_WRITES = false,
    SNAPSHOT_READ_DEADLINE = true,
  ).*
}

// No read snapshot: a read is judged by the deadline in force when it resolves. A read
// that saw a fresh entry and resolves after the eviction freed its record is served
// with no deadline, past the entry's TTL.
module noSnapshot {
  import memoizeAsync(
    CLAIM_TOKEN_BEFORE_SET = true,
    ARM_EVICTION_ON_SET_FAILURE = true,
    GATE_READS = true,
    RETRY_FAILED_DELETES = true,
    SWEEP_FAILED_WRITES = true,
    INHERIT_SWEEP = true,
    ORDER_WRITES_AFTER_DELETES = true,
    HOLD_DEADLINE_FOR_LATE_WRITES = true,
    SNAPSHOT_READ_DEADLINE = false,
  ).*
}
