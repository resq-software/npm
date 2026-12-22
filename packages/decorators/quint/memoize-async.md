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

# `memoizeAsync` with an async cache and a TTL: model

This is the plain-text model of `memoizeAsyncFn` (`src/memoize-async/memoize-async.fn.ts`)
and its expiry bookkeeping (`src/memoize-async/expiry-ledger.ts`) for one cache key, an
asynchronous cache (`AsyncCache`, e.g. Redis) that can misbehave, and a TTL. The
checkable version is `memoize-async.qnt`, next to this file; every part of it carries
the line of this text it comes from. Review this file; the Quint file is generated from
it and checked by the tools.

The replay test (`src/memoize-async/memoize-async.quint.test.ts`) generates runs of the
model with a fixed seed, plus two runs per witness below (found under different step
limits), and plays each one, step by step, against the real `memoizeAsyncFn` with
model-sized timings, checking after every step that the code is in the state the model
predicts and that the first three rules below hold for the real cache (the fourth is about
the code's records, which the replay does not see).

## Why it exists

The function's contract says an entry is served only while the write that stored it is
younger than the TTL, and a stale eviction never removes a newer entry early. With an
async cache that held only while the cache behaved. Seven ways it broke are now fixed:

- The write token that marks the latest entry was taken only after `await cache.set(...)`
  settled, so an earlier eviction timer firing while the set was in flight still matched
  and deleted the value just written.
- A `set` that applied the write but then rejected (a Redis timeout after the command
  ran) scheduled no eviction at all, so the entry never expired.
- A `delete` that failed was neither awaited nor retried, and the write token was gone,
  so the entry stayed in the store and was served forever.
- A `set` that rejected but reached the store later (the command ran after the client
  gave up) could arrive after its eviction and never expire.
- An eviction's `delete` still in flight when the next write of the key landed could
  remove that newer entry; meanwhile a `get` could still read the expired value.
- A `set` that rejected but reached the store after a newer write of the key succeeded
  replaced the newer value and was served under that write's deadline, past its own TTL.
  (A first fix kept the newer write's claimed deadline instead, which inherited an
  already expired one after a rejection that followed an expiry, and left the key
  uncached for as long as rejections kept coming.)
- A `get` that read the entry before its serving deadline but resolved after the
  eviction had freed the key's record was judged by the deadline in force when it
  resolved. With no record there is none, so the expired entry was served. (A flaw in the
  first version of the read gate; the old code had no gate.)

Each fix has its own switch below. One instance of the model turns them all on and must
keep every rule; for each switch, one instance turns only that fix off and must break the
rule the fix is for, so no fix can stop mattering without the check noticing.

## Constants

- TTL = 3 ms
- RETRY = 1 ms (delay before retrying a failed delete; the code backs off from 250 ms)
- MAX_ATTEMPTS = 2 (delete attempts per eviction before it is given up; the code uses 20)
- SWEEP = 5 ms (delay of the second sweep after a failed write's eviction, and how long
  after its rejection a rejected write is taken to be able to land; the code uses 30 s
  for both)
- ORDER_WAIT = 2 ms (longest a write waits for an in-flight delete; the code uses 10 s)
- LAND_WINDOW = 4 ms (a rejected write that has not reached the store can still land up to
  this long after its set rejected, and never later: below SWEEP, as the code assumes,
  and above TTL, so it can land after its key's first eviction)
- MAX_TIME = 12 ms (the clock stops here)
- MAX_WRITES = 3 (calls stop starting once this many write tokens were taken)
- NO_DEADLINE = 1000 ms (later than the clock ever gets: the serving deadline of a key
  with no record that is not refused)
- CLAIM_TOKEN_BEFORE_SET: the write token is taken before the set is awaited, or only
  once it settles
- ARM_EVICTION_ON_SET_FAILURE: a rejected set still schedules its eviction
- GATE_READS: a hit is refused once the latest write's serving deadline has passed
- RETRY_FAILED_DELETES: a failed delete is retried (and given up after MAX_ATTEMPTS), or
  the write is forgotten as the old code did
- SWEEP_FAILED_WRITES: a write whose set rejected gets a second sweep SWEEP after its
  first eviction succeeds
- INHERIT_SWEEP: a new write of the key takes over a second sweep the previous one still
  owes
- ORDER_WRITES_AFTER_DELETES: a new write waits for the previous write's in-flight delete
- HOLD_DEADLINE_FOR_LATE_WRITES: a write whose set resolves while an earlier rejected
  write may still land is served no longer than that write's value stays fresh
- SNAPSHOT_READ_DEADLINE: a read is judged by the serving deadline in force when it
  started, or (as the first version of the gate did) by the one in force when it resolves

## Variables

- now: 0..MAX_TIME = 0 (the fake clock, in ms)
- store = empty (what the async cache really holds):
  - entry: Absent | NullValue | RealValue
  - at: when the set that wrote the entry was issued (-1 when Absent); an entry's age
    counts from then, as the code's serving deadline does
  - unknown: whether that write's set rejected (it applied before rejecting, or landed
    late), so its outcome was unknown to the code
- phase: Idle | Getting | Computing | Waiting(entry) | Setting(entry) = Idle (where the
  one in-flight computation is; concurrent callers share it, so they add no state)
- setApplied: bool = false (whether the in-flight set has reached the store yet)
- setIssuedAt: int = -1 (when the in-flight set was issued)
- rec = none (the code's record of the latest write of the key):
  - token: the write's token (0 = no record)
  - issuedAt: when the write's set was issued: at its claim, or when its wait for an
    earlier delete ended
  - expiresAt: from when a hit is refused
  - owesSweep: a set of this key rejected and its write may still land, so a second
    sweep is owed
  - lands: the rejected writes of the key that may still land, each as (fresh, by):
    fresh is when its set was issued plus TTL, from when the value it would land is
    expired; by is its rejection plus SWEEP, before which it lands or never
  - stage: Live (first eviction not yet confirmed) | Sweeping (second sweep pending) |
    Abandoned (eviction given up)
- wait = none (on: the token whose delete the write waits for; until: when it stops
  waiting)
- nextToken: int = 1
- timers: set of (token, due, attempt) = {} (scheduled deletes: the first eviction,
  retries, second sweeps)
- deletes: set of (token, attempt, applied, overdue) = {} (deletes in flight; overdue: a
  write stopped waiting for it)
- landings: set of (token, entry, at, until) = {} (rejected writes that have not reached
  the store but still may, up to `until`; at: when their set was issued)
- servedExpired: int = 0 (history: hits served whose entry's set was issued the TTL or
  longer ago)
- earlyEvictions: int = 0 (history: deletes that removed a non-null entry whose set was
  issued less than the TTL ago, whose outcome was known, and were not overdue)
- refused: bool = false (with no record on file, the key is refused: a record that owed a
  second sweep was freed, and a write landing even later must not be served. Within
  LAND_WINDOW no landing comes that late, so no rule depends on it, and a read of a
  refused key with no record never finds an entry here; it keeps the model's verdicts,
  and the deadline a write of such a key claims, in step with the code's)
- readDeadline: int = -1 (the serving deadline in force when the read in flight started)
- read = empty (what the read in flight saw in the store, once it has read it)
- readDone: bool = false (whether the read in flight has read the store yet)

## Actions

- call
  - Guard: phase is Idle and nextToken <= MAX_WRITES
  - Effect: phase = Getting (the code awaits `cache.get`); readDeadline = the serving
    deadline in force now: rec.expiresAt, or with no record NO_DEADLINE (-1 when the key
    is refused); the read has not read the store yet
- get reads
  - Guard: phase is Getting and the read has not read the store yet
  - Effect: read = store; it has read the store
- get resolves
  - Guard: phase is Getting and the read has read the store
  - Effect: a RealValue the read saw is a hit when now is before the deadline:
    readDeadline when SNAPSHOT_READ_DEADLINE, otherwise the serving deadline in force
    now; or always when not GATE_READS. Then phase = Idle (counted in servedExpired if
    that entry's set was issued TTL or more ago). Anything else is a miss, phase =
    Computing. The read is over: readDeadline = -1, read = empty, not read
- method resolves r (r is NullValue or RealValue)
  - Guard: phase is Computing
  - Effect: when CLAIM_TOKEN_BEFORE_SET, the write claims the key: rec = a Live record
    with token nextToken (nextToken + 1), issuedAt = now, expiresAt = now + TTL but no
    later than the previous record's (already past when there is none and the key is
    refused), owesSweep carried over from the previous record when INHERIT_SWEEP, and
    lands carried over from it. If ORDER_WRITES_AFTER_DELETES and a delete of the
    previous record's token is in flight, phase = Waiting(r) on it until now +
    ORDER_WAIT; otherwise phase = Setting(r), its set issued now. setApplied = false
- method rejects
  - Guard: phase is Computing
  - Effect: phase = Idle (nothing is written; a rejection is never cached)
- set applies
  - Guard: phase is Setting(r) and not setApplied
  - Effect: store = r, issued at setIssuedAt, outcome known; setApplied = true
- set resolves
  - Guard: phase is Setting(r) and setApplied
  - Effect: (claiming the key now if not CLAIM_TOKEN_BEFORE_SET) rec.expiresAt =
    rec.issuedAt + TTL, but when HOLD_DEADLINE_FOR_LATE_WRITES no later than the fresh of
    any of rec.lands whose by is after rec.issuedAt; rec.lands keeps those whose by is
    after now. The first eviction is scheduled at now + TTL, phase = Idle
- set rejects
  - Guard: phase is Setting(r) (applied or not)
  - Effect: (claiming the key now if not CLAIM_TOKEN_BEFORE_SET) rec.owesSweep = true,
    and rec.lands keeps those whose by is after now and gains (setIssuedAt + TTL, now +
    SWEEP); when ARM_EVICTION_ON_SET_FAILURE the first eviction is scheduled at now +
    TTL. If the write had applied and its entry is
    still in the store, the entry's outcome becomes unknown; if it had not applied, it
    joins landings (issued at setIssuedAt) until now + LAND_WINDOW. phase = Idle
- a rejected write lands
  - Guard: a landing exists and now <= its until
  - Effect: store = its entry, issued at its at, outcome unknown; it leaves landings
- store evicts on its own
  - Guard: store is not Absent
  - Effect: store = empty (records, timers and deletes are untouched). This also covers a
    delete that reported failure (or that the code timed out) but still reaches the store
    later. It can remove a newer entry before its TTL, which no rule counts: the cache
    interface cannot tell such a delete apart, and the cost is a recompute, never a
    stale value
- delete applies d
  - Guard: d is in flight and not applied
  - Effect: store = empty, d is applied; counted in earlyEvictions if it removed a
    RealValue whose set was issued less than TTL ago, whose outcome was known, and d is
    not overdue
- delete resolves d
  - Guard: d is in flight and applied
  - Effect: d leaves the in-flight set. If d is the record's: when SWEEP_FAILED_WRITES and
    the record is Live and owes a sweep, it becomes Sweeping and the second sweep is
    scheduled at now + SWEEP; otherwise the record is freed (and the key refused if the
    record owed a sweep). A write waiting on d stops waiting: phase = Setting(r), its set
    issued now
- delete rejects d
  - Guard: d is in flight (applied or not)
  - Effect: d leaves the in-flight set. If d is the record's: without RETRY_FAILED_DELETES
    the record is freed; with it, a retry is scheduled at now + RETRY with attempt + 1, or
    the record becomes Abandoned once MAX_ATTEMPTS attempts have failed. A write waiting
    on d stops waiting: phase = Setting(r), its set issued now
- tick
  - Guard: now < MAX_TIME
  - Effect: now + 1; every timer whose due time is now reached is removed, and one whose
    token is still the record's starts that delete (in flight, not applied, with its
    attempt). A write still waiting at its until stops waiting (phase = Setting(r), its
    set issued at now + 1) and the delete it waited for becomes overdue. Landings whose
    until has passed can no longer land

## Properties

### Invariants

- never serve expired: servedExpired == 0
- no early eviction: earlyEvictions == 0 (only a non-null entry with a known outcome
  counts; a null one is never served, and removing an entry whose write or delete had an
  unknown outcome costs one recompute, which nothing can avoid)
- no immortal entry: while the store holds an entry, a write is in flight, or the record
  has a timer or a delete in flight, or its eviction was given up (Abandoned; it is then
  refused by the gate, so never served)
- no stranded record: a record that is not Abandoned, while no write is in flight, has a
  timer or a delete in flight (so it is freed in the end, and the code's per-key memory
  stays bounded by the keys in use)
- safety: all four

### Witnesses

Not rules: states random runs reach too rarely, which the replay asks the simulator for by
checking their negation and keeping the run that breaks it.

- refused read in flight: a read is in flight while the key is refused and its record
  claimed a deadline already past (a write of a refused key with no record, whose set
  rejected), and the store holds an entry the read has yet to reach: refused, rec.token !=
  0, rec.expiresAt < 0, the store holds a RealValue, phase = Getting, the read has not
  read the store. The model refuses that read; after the run ends, the replay has it read
  the entry and resolve, and checks that the code refuses it too.
- freed read in flight: a read saw an entry, the eviction has freed the record it started
  under since (and the key is not refused, so there is no deadline now), and the deadline
  in force when it started has passed: phase = Getting, the read has read the store, read
  holds a RealValue, rec.token == 0, not refused, now >= readDeadline. The model refuses
  that read, judging it by the deadline it started under; the replay resolves it after
  the run ends and checks that the code refuses it too.

Neither rule bounds how *late* an entry goes: an eviction that exists but runs long after
the TTL satisfies them. The TTL's length is checked by the replay test instead. At every
step it compares what the code exposes with the model: the clock, whether the store holds
an entry and when the set that wrote it was issued, the phase of the call, whether the
write has applied, whether a timer is pending, the deletes in flight, and whether the read
in flight has reached the store and what it found there; and every read's hit or miss
against the model's serving deadline. It does not see the ledger's records
directly.

## Considerations

- One key is enough: keys never share state in the code except the timer scheduler,
  which orders evictions by deadline and fires every due one together, and the cap on
  abandoned records (not modelled; past it the oldest given-up key is dropped into a
  fixed-size filter that keeps refusing it, and that can also refuse a few keys it never
  held, which costs a recompute).
- Values are not modelled beyond null versus non-null, which is all the code branches on.
- A tick fires every due timer at once, as the fake timers in the replay test do.
- A `delete` that throws synchronously is a delete that fails before it applies. The
  code rethrows it from the first attempt of a TTL eviction after arming the retry; that
  surfaces as an uncaught error and changes no state the model tracks.
- The timings are model-sized; the replay test runs the code with the same ones, and the
  production timings differ only in scale.

### What the model leaves out

- A rejected write that lands more than LAND_WINDOW after its set rejected. The code
  assumes a rejected write lands within SWEEP (30 s) of its rejection or never, and
  LAND_WINDOW stays below SWEEP to match. Writes that succeed within SWEEP of the
  rejection are served no longer than its value stays fresh; a write issued at or after
  that moment gets its full TTL. A rejected write that lands later still, on top of
  such a newer write, replaces that write's value and is served until the newer write's
  deadline. Landing before its second sweep (at least TTL + SWEEP after the rejection),
  it is then removed; landing after it, it stays in the store, but while the key has no
  write on record it is refused (and a newer write is served by its own deadline). The
  replay never reaches that refusal of a read, since no landing comes that late here;
  the unit tests cover it.
- Another process writing the key, or this one after a restart. The expiry records live in
  memory, so neither the gate nor the evictions cover entries this process did not write
  in its lifetime, and this process's evictions (retries and second sweeps included) can
  remove an entry another writer stored under the same key. Each memoizer must own its
  keys.
- The cap on abandoned records (see above).
- The cap on pending landings. The code keeps at most 32 rejected writes per key that may
  still land; past that it merges the two oldest into one that expires as early and may
  land as late as either, which only shortens serving deadlines, so every rule still
  holds.
- The deadline on each delete attempt. The code counts a delete still unsettled after
  10 s as failed (retrying it and ignoring its late outcome), so a hung delete is retried
  and given up like a rejected one. The model has no deadline, and the replay turns the
  code's off: a delete stays in flight until the model settles it, and the next write
  stops waiting after ORDER_WAIT, which is the same state the code's deadline leads to.
- A delete that reported failure but still lands later (see "store evicts on its own").
