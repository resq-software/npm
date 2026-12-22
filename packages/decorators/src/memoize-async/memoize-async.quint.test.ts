/**
 * Copyright 2026 ResQ Systems, Inc.
 * SPDX-License-Identifier: Apache-2.0
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

/**
 * @fileoverview Replays runs of the Quint model `quint/memoize-async.qnt` (instance
 * `fixed`) against the real memoizer, run with the model's timings through
 * {@link memoizeAsyncWithPolicy}, over an async cache whose `get`, `set` and `delete`
 * settle only when the run says so (a `set` or `delete` can apply and fail, or fail
 * without applying; a rejected `set` can still land later) and a fake clock for the
 * timers.
 *
 * The runs are generated afresh on every test run with a fixed seed (the TypeScript
 * simulator, so no Java and no download), written to a temp directory and never
 * committed. After every step the test checks that the code is in the state the model
 * predicts — which catches the code drifting from the model, not just a broken rule —
 * and that the real cache obeys the model's rules: no hit serves an entry the TTL has
 * expired, no delete removes a fresh non-null entry the code knew it wrote, and no
 * entry is left without an eviction. Runs for the model's witnesses, states random runs
 * reach too rarely, are generated and replayed too. The plain-text model is
 * `quint/memoize-async.md`; exhaustive checking is `bun run quint:verify`.
 *
 * @module @resq-systems/decorators/memoize-async/memoize-async.quint.test
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeEach, expect, type MockInstance, test, vi } from "vitest";
import type { EvictionPolicy } from "./expiry-ledger.js";
import { memoizeAsyncWithPolicy } from "./memoize-async.fn.js";
import type { AsyncCache } from "./memoize-async.types.js";

//#region Trace generation

const MODEL = fileURLToPath(new URL("../../quint/memoize-async.qnt", import.meta.url));
const QUINT = fileURLToPath(new URL("../../../../node_modules/.bin/quint", import.meta.url));
/** Must equal `TTL` in the model; a mismatch shows up as a state mismatch at a tick. */
const TTL_MS = 3;
/**
 * The model's timings (RETRY, MAX_ATTEMPTS, SWEEP, ORDER_WAIT), without jitter so the
 * retries fall due when the model's do.
 */
const MODEL_POLICY: EvictionPolicy = {
	retryBaseMs: 1,
	retryCapMs: 1,
	retryJitter: 0,
	maxDeleteAttempts: 2,
	// The model has no per-attempt deadline: a delete stays in flight until the model
	// settles it, so the replay turns the deadline off.
	deleteTimeoutMs: Number.POSITIVE_INFINITY,
	lateWriteSweepMs: 5,
	orderWaitMs: 2,
	maxAbandonedKeys: 1024,
};
const SEED = "1";
const MAX_STEPS = 40;
/** Runs generated per test run; quint writes them in about fifteen seconds. */
const GENERATED_RUNS = 2000;
/** The first this-many generated runs are replayed whatever they reach. */
const SAMPLED_RUNS = 100;
/**
 * A witness (see "Witnesses" in the plain-text model): a state random runs reach too
 * rarely, and the steps the model takes from it, the last of which refuses a read.
 */
interface Witness {
	readonly name: string;
	/** The model's `val` that negates the witness state. */
	readonly invariant: string;
	/**
	 * Step limits to search under, one run each. Quint's seed makes no difference to the
	 * run it finds (for the refused-read witness, seeds 1, 2, 3, 4, 5, 7, 11, 42 and 1000
	 * found the same one; for the freed-read witness, seeds 1, 3, 5, 7 and 9 did), but
	 * each of these limits finds a different run.
	 */
	readonly stepLimits: readonly number[];
	readonly reached: (state: ModelState) => boolean;
	readonly next: (last: ModelState) => readonly ModelState[];
}

const WITNESSES: readonly Witness[] = [
	{
		name: "refused",
		invariant: "noRefusedReadInFlight",
		stepLimits: [30, MAX_STEPS],
		reached: refusedReadInFlight,
		// The read reaches the store and finds the entry, then resolves and is refused.
		next: (last) => {
			const read: ModelState = { ...last, action: "getReads", read: last.store, readDone: true };
			return [read, { ...read, action: "getResolves", phase: "Computing" }];
		},
	},
	{
		name: "freed",
		invariant: "noFreedReadInFlight",
		stepLimits: [30, MAX_STEPS],
		reached: freedReadInFlight,
		// The read resolves and is refused.
		next: (last) => [{ ...last, action: "getResolves", phase: "Computing" }],
	},
];
/** Runs Quint samples per witness search before giving up; it needs a few hundred. */
const WITNESS_SAMPLES = 100_000;
const GENERATION_TIMEOUT_MS = 120_000;
const KEY = "key";

/**
 * Ask Quint for a run that reaches a witness. It checks the witness's negation, and on
 * breaking it exits with status 1, reports a violation and writes the run that broke it.
 * Any other outcome, including no run reaching it, is an error.
 */
function generateWitness(dir: string, witness: Witness, steps: number): void {
	try {
		execFileSync(
			QUINT,
			[
				"run",
				MODEL,
				"--main",
				"fixed",
				"--backend",
				"typescript",
				"--invariant",
				witness.invariant,
				"--mbt",
				"--seed",
				SEED,
				"--max-samples",
				String(WITNESS_SAMPLES),
				"--max-steps",
				String(steps),
				"--out-itf",
				join(dir, `witness_${witness.name}_${steps}_{seq}.itf.json`),
			],
			{ stdio: "pipe", timeout: GENERATION_TIMEOUT_MS },
		);
	} catch (error) {
		if (
			error instanceof Error &&
			"status" in error &&
			error.status === 1 &&
			"stdout" in error &&
			String(error.stdout).includes("[violation]")
		) {
			return;
		}
		throw error;
	}
	throw new Error(`no run of up to ${steps} steps reached the ${witness.name} witness`);
}

const traceDir = mkdtempSync(join(tmpdir(), "memoize-async-quint-"));
try {
	execFileSync(
		QUINT,
		[
			"run",
			MODEL,
			"--main",
			"fixed",
			"--backend",
			"typescript",
			"--invariant",
			"safety",
			"--mbt",
			"--seed",
			SEED,
			"--max-samples",
			String(GENERATED_RUNS),
			"--n-traces",
			String(GENERATED_RUNS),
			"--max-steps",
			String(MAX_STEPS),
			"--out-itf",
			join(traceDir, "run_{seq}.itf.json"),
		],
		{ stdio: "pipe", timeout: GENERATION_TIMEOUT_MS },
	);
	for (const witness of WITNESSES) {
		for (const steps of witness.stepLimits) generateWitness(traceDir, witness, steps);
	}
} catch (error) {
	// afterAll is never registered when module evaluation throws; clean up here.
	rmSync(traceDir, { recursive: true, force: true });
	throw error;
}

afterAll(() => {
	rmSync(traceDir, { recursive: true, force: true });
});

//#endregion

//#region ITF decoding

type Entry = "Absent" | "NullValue" | "RealValue";
type Phase = "Idle" | "Getting" | "Computing" | "Waiting" | "Setting";
type Stage = "Live" | "Sweeping" | "Abandoned";

interface Stored {
	readonly entry: Entry;
	readonly at: number;
	readonly unknown: boolean;
}

interface KeyRecord {
	readonly token: number;
	readonly issuedAt: number;
	readonly expiresAt: number;
	readonly owesSweep: boolean;
	readonly stage: Stage;
}

interface Timer {
	readonly token: number;
	readonly due: number;
	readonly attempt: number;
}

interface Delete {
	readonly token: number;
	readonly attempt: number;
	readonly applied: boolean;
	readonly overdue: boolean;
}

interface Landing {
	readonly token: number;
	readonly entry: Entry;
	/** When the write's set was issued. */
	readonly at: number;
	readonly until: number;
}

/** What the action's nondeterministic choices picked (`mbt::nondetPicks`). */
interface Picks {
	readonly r: Entry | undefined;
	readonly l: Landing | undefined;
	readonly d: Delete | undefined;
}

/** One state of a run, after the action named in `action` was taken. */
interface ModelState {
	readonly action: string;
	readonly picks: Picks;
	readonly now: number;
	readonly store: Stored;
	readonly phase: Phase;
	readonly setApplied: boolean;
	readonly rec: KeyRecord;
	readonly timers: readonly Timer[];
	readonly deletes: readonly Delete[];
	readonly landings: readonly Landing[];
	readonly refused: boolean;
	/** The serving deadline in force when the read in flight started. */
	readonly readDeadline: number;
	/** What the read in flight saw in the store, once it has read it. */
	readonly read: Stored;
	/** Whether the read in flight has read the store yet. */
	readonly readDone: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function field(value: unknown, name: string): unknown {
	if (!isRecord(value) || !(name in value)) {
		throw new TypeError(`expected an ITF record with ${name}, got ${JSON.stringify(value)}`);
	}
	return value[name];
}

function decodeInt(value: unknown): number {
	if (isRecord(value) && typeof value["#bigint"] === "string") return Number(value["#bigint"]);
	throw new TypeError(`expected an ITF int, got ${JSON.stringify(value)}`);
}

function decodeBool(value: unknown): boolean {
	if (typeof value === "boolean") return value;
	throw new TypeError(`expected a boolean, got ${JSON.stringify(value)}`);
}

function decodeTag<T extends string>(value: unknown, allowed: readonly T[]): T {
	const tag = field(value, "tag");
	const match = allowed.find((candidate) => candidate === tag);
	if (match === undefined) throw new TypeError(`unexpected variant ${JSON.stringify(tag)}`);
	return match;
}

const ENTRIES = ["Absent", "NullValue", "RealValue"] as const;
const PHASES = ["Idle", "Getting", "Computing", "Waiting", "Setting"] as const;
const STAGES = ["Live", "Sweeping", "Abandoned"] as const;

function decodeSet<T>(value: unknown, decodeItem: (item: unknown) => T): T[] {
	const items = field(value, "#set");
	if (!Array.isArray(items))
		throw new TypeError(`expected an ITF set, got ${JSON.stringify(value)}`);
	return items.map(decodeItem);
}

const decodeEntry = (value: unknown): Entry => decodeTag(value, ENTRIES);

const decodeDelete = (value: unknown): Delete => ({
	token: decodeInt(field(value, "token")),
	attempt: decodeInt(field(value, "attempt")),
	applied: decodeBool(field(value, "applied")),
	overdue: decodeBool(field(value, "overdue")),
});

const decodeLanding = (value: unknown): Landing => ({
	token: decodeInt(field(value, "token")),
	entry: decodeEntry(field(value, "entry")),
	at: decodeInt(field(value, "at")),
	until: decodeInt(field(value, "until")),
});

const decodeTimer = (value: unknown): Timer => ({
	token: decodeInt(field(value, "token")),
	due: decodeInt(field(value, "due")),
	attempt: decodeInt(field(value, "attempt")),
});

/** One nondeterministic pick: `Some(value)` or `None`. */
function decodePick<T>(picks: unknown, name: string, decode: (value: unknown) => T): T | undefined {
	if (!isRecord(picks) || !isRecord(picks[name])) return undefined;
	const pick = picks[name];
	return pick.tag === "Some" ? decode(pick.value) : undefined;
}

/** Read a model variable whatever instance prefix it carries (`fixed::memoizeAsync::now`). */
function variable(state: Record<string, unknown>, name: string): unknown {
	const key = Object.keys(state).find((k) => k === name || k.endsWith(`::${name}`));
	if (key === undefined) throw new TypeError(`state has no variable ${name}`);
	return state[key];
}

function decodeState(raw: unknown): ModelState {
	if (!isRecord(raw)) throw new TypeError("an ITF state must be an object");
	const action = raw["mbt::actionTaken"];
	if (typeof action !== "string") throw new TypeError("state is missing mbt::actionTaken");
	const picks = raw["mbt::nondetPicks"];
	const store = variable(raw, "store");
	const read = variable(raw, "read");
	const rec = variable(raw, "rec");
	return {
		action,
		picks: {
			r: decodePick(picks, "r", decodeEntry),
			l: decodePick(picks, "l", decodeLanding),
			d: decodePick(picks, "d", decodeDelete),
		},
		now: decodeInt(variable(raw, "now")),
		store: {
			entry: decodeEntry(field(store, "entry")),
			at: decodeInt(field(store, "at")),
			unknown: decodeBool(field(store, "unknown")),
		},
		phase: decodeTag(variable(raw, "phase"), PHASES),
		setApplied: decodeBool(variable(raw, "setApplied")),
		rec: {
			token: decodeInt(field(rec, "token")),
			issuedAt: decodeInt(field(rec, "issuedAt")),
			expiresAt: decodeInt(field(rec, "expiresAt")),
			owesSweep: decodeBool(field(rec, "owesSweep")),
			stage: decodeTag(field(rec, "stage"), STAGES),
		},
		refused: decodeBool(variable(raw, "refused")),
		readDeadline: decodeInt(variable(raw, "readDeadline")),
		read: {
			entry: decodeEntry(field(read, "entry")),
			at: decodeInt(field(read, "at")),
			unknown: decodeBool(field(read, "unknown")),
		},
		readDone: decodeBool(variable(raw, "readDone")),
		timers: decodeSet(variable(raw, "timers"), decodeTimer),
		deletes: decodeSet(variable(raw, "deletes"), decodeDelete),
		landings: decodeSet(variable(raw, "landings"), decodeLanding),
	};
}

function loadRun(file: string): ModelState[] {
	const parsed: unknown = JSON.parse(readFileSync(join(traceDir, file), "utf8"));
	if (!isRecord(parsed) || !Array.isArray(parsed.states)) {
		throw new TypeError(`${file} is not an ITF trace`);
	}
	return parsed.states.map(decodeState);
}

const traceFiles: readonly string[] = readdirSync(traceDir)
	.filter((file: string) => file.endsWith(".itf.json"))
	.sort((a: string, b: string) => a.localeCompare(b, "en", { numeric: true }));
const runFiles = traceFiles.filter((file) => file.startsWith("run_"));
const witnessFiles = traceFiles.filter((file) => file.startsWith("witness_"));
const runs: ReadonlyMap<string, readonly ModelState[]> = new Map(
	traceFiles.map((file) => [file, loadRun(file)] as const),
);

/**
 * The refused-read witness: a read in flight, not yet at the store, that will find a
 * non-null entry the model refuses.
 */
function refusedReadInFlight(state: ModelState): boolean {
	return (
		state.refused &&
		state.rec.token !== 0 &&
		state.rec.expiresAt < 0 &&
		state.store.entry === "RealValue" &&
		state.phase === "Getting" &&
		!state.readDone
	);
}

/**
 * The freed-read witness: a read in flight that saw a non-null entry, under a record the
 * eviction has freed since (with no deadline now), past the deadline it started under.
 */
function freedReadInFlight(state: ModelState): boolean {
	return (
		state.phase === "Getting" &&
		state.readDone &&
		state.read.entry === "RealValue" &&
		state.rec.token === 0 &&
		!state.refused &&
		state.now >= state.readDeadline
	);
}

//#endregion

//#region Coverage

/** A step of a run: the state before it and the state its action led to. */
type StepTest = (before: ModelState, after: ModelState) => boolean;

/**
 * An interleaving a fix is about. At seed 1, at least twice `min` of the replayed runs
 * reach each, and at seeds 3 and 5 too (Quint's seeds are not independent: some give
 * the same runs); below `min`, the replay has stopped exercising that fix and its guard
 * test says so. Every run that reaches a `rare` one is replayed.
 */
interface Interleaving {
	readonly name: string;
	readonly min: number;
	readonly rare: boolean;
	readonly step: StepTest;
}

const INTERLEAVINGS: readonly Interleaving[] = [
	{
		// The claim-before-set ordering: time advances while a set whose write has reached
		// the store is in flight, and the eviction scheduled for the *previous* write (the
		// in-flight write has claimed rec.token, so that is rec.token - 1) falls due. Code
		// that took the token only once the set settled would delete the fresh value.
		name: "a stale eviction falls due under an applied, in-flight set",
		min: 4,
		rare: true,
		step: (before, after) =>
			after.action === "tick" &&
			before.phase === "Setting" &&
			before.setApplied &&
			before.store.entry === "RealValue" &&
			before.timers.some((t) => t.due <= before.now + 1 && t.token === before.rec.token - 1),
	},
	{
		name: "a read refuses a non-null entry past its serving deadline",
		min: 83,
		rare: true,
		step: (before, after) =>
			after.action === "getResolves" &&
			before.read.entry === "RealValue" &&
			after.phase === "Computing",
	},
	{
		// The read snapshot: a read saw a non-null entry, and by the time it resolves the
		// eviction has freed the record (the key is not refused, so there is no deadline
		// now), but the deadline in force when the read started has passed. Code that took
		// the deadline when the read resolved would serve the expired entry. Random runs
		// rarely reach it, so the freed-read witness checks it too.
		name: "a read resolves after the record it started under was freed",
		min: 1,
		rare: true,
		step: (before, after) =>
			after.action === "getResolves" &&
			before.read.entry === "RealValue" &&
			before.rec.token === 0 &&
			!before.refused &&
			before.now >= before.readDeadline &&
			after.phase === "Computing",
	},
	{
		name: "a failed delete of the latest write is retried",
		min: 157,
		rare: false,
		step: (before, after) =>
			after.action === "deleteRejects" &&
			after.picks.d?.token === before.rec.token &&
			after.picks.d.attempt === 0,
	},
	{
		name: "an eviction is given up",
		min: 51,
		rare: false,
		step: (before, after) => before.rec.stage !== "Abandoned" && after.rec.stage === "Abandoned",
	},
	{
		name: "a second sweep starts",
		min: 26,
		rare: true,
		step: (before, after) =>
			after.action === "tick" &&
			before.rec.stage === "Sweeping" &&
			after.deletes.length > before.deletes.length,
	},
	{
		name: "a rejected write lands after its key's first eviction",
		min: 3,
		rare: true,
		step: (_before, after) => after.action === "land" && after.rec.stage === "Sweeping",
	},
	{
		name: "a write waits for an in-flight delete",
		min: 131,
		rare: true,
		step: (before, after) => before.phase !== "Waiting" && after.phase === "Waiting",
	},
	{
		name: "a write stops waiting for a delete that is taking too long",
		min: 17,
		rare: true,
		step: (before, after) =>
			after.action === "tick" && before.phase === "Waiting" && after.phase === "Setting",
	},
	{
		name: "an overdue delete applies",
		min: 4,
		rare: true,
		step: (_before, after) => after.action === "deleteApplies" && after.picks.d?.overdue === true,
	},
	{
		// The hold: the write's set resolves while an earlier rejected write may still
		// land on top of it, and that write's value expires before this one's would.
		name: "a write succeeds while an earlier rejected write may still land",
		min: 44,
		rare: false,
		step: (before, after) =>
			after.action === "setResolves" && after.rec.expiresAt < before.rec.issuedAt + TTL_MS,
	},
	{
		name: "a key is refused once a record that owed a sweep is freed",
		min: 5,
		rare: true,
		step: (before, after) => !before.refused && after.refused,
	},
	{
		// A write of a refused key with no write on record claims a deadline already
		// past. That a read of what its rejected set leaves behind is then refused is
		// checked by the witness runs, which random runs reach too rarely.
		name: "a write claims a refused key that has no write on record",
		min: 3,
		rare: true,
		step: (before, after) => before.rec.token === 0 && before.refused && after.rec.token !== 0,
	},
];

function reaches(states: readonly ModelState[], step: StepTest): boolean {
	return states.some((after, i) => {
		const before = states[i - 1];
		return before !== undefined && step(before, after);
	});
}

const reachedBy: ReadonlyMap<string, ReadonlySet<string>> = new Map(
	INTERLEAVINGS.map((interleaving) => [
		interleaving.name,
		new Set(runFiles.filter((file) => reaches(runs.get(file) ?? [], interleaving.step))),
	]),
);

/** The first SAMPLED_RUNS runs, plus every run after them that reaches a rare interleaving. */
const replayed = runFiles.filter(
	(file, index) =>
		index < SAMPLED_RUNS ||
		INTERLEAVINGS.some((i) => i.rare && reachedBy.get(i.name)?.has(file) === true),
);

//#endregion

//#region The real system under replay

interface Deferred<T> {
	readonly promise: Promise<T>;
	readonly resolve: (value: T) => void;
	readonly reject: (reason: Error) => void;
}

function deferred<T>(): Deferred<T> {
	let resolve: ((value: T) => void) | undefined;
	let reject: ((reason: Error) => void) | undefined;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	if (resolve === undefined || reject === undefined) throw new Error("unreachable");
	return { promise, resolve, reject };
}

interface PendingSet {
	readonly value: string | null;
	/** `Date.now()` when the code issued the set. */
	readonly issuedAt: number;
	readonly settle: Deferred<void>;
}

/** A rejected write that may still land: its value and when its set was issued. */
interface QueuedLanding {
	readonly value: string | null;
	readonly issuedAt: number;
}

/**
 * The entry in the real store: when the set that wrote it was issued (its age is
 * measured from then, as the model's is), and whether the code knows its outcome.
 */
interface Arrival {
	readonly at: number;
	readonly unknown: boolean;
}

/** A `get` the code awaits, and what it read once the run has it reach the store. */
interface PendingGet {
	readonly resolve: (value: string | null) => void;
	readonly read?: {
		readonly value: string | null;
		readonly entry: Entry;
		readonly arrival: Arrival | undefined;
	};
}

/** Let every pending promise continuation run (the fake clock does not move). */
async function drainMicrotasks(): Promise<void> {
	for (let i = 0; i < 25; i++) await Promise.resolve();
}

const deleteKey = (d: Pick<Delete, "token" | "attempt">): string => `${d.token}:${d.attempt}`;

/** The deletes in `after` that were not in flight in `before`. */
function startedDeletes(before: ModelState, after: ModelState): string[] {
	const known = new Set(before.deletes.map(deleteKey));
	return after.deletes.map(deleteKey).filter((key) => !known.has(key));
}

/**
 * The real memoizer for one key over an async cache whose `get`, `set`, `delete` and
 * the method itself settle only when the run says so.
 */
function createSystem() {
	const backing = new Map<string, string | null>();
	let arrival: Arrival | undefined;
	let pendingGet: PendingGet | undefined;
	let pendingSet: PendingSet | undefined;
	let pendingMethod: Deferred<string | null> | undefined;
	let setApplied = false;
	let settled = true;
	/** Deletes the code issued that the run has not yet matched to a model delete. */
	let issuedDeletes: Array<Deferred<void>> = [];
	/** In-flight deletes, by model `token:attempt`. */
	const inFlightDeletes = new Map<string, Deferred<void>>();
	/** Rejected writes that may still land, by model token. */
	const queuedLandings = new Map<number, QueuedLanding>();

	const cache: AsyncCache<string | null> = {
		get: () =>
			new Promise((resolve) => {
				pendingGet = { resolve };
			}),
		set: (_key, value) => {
			const settle = deferred<void>();
			pendingSet = { value, issuedAt: Date.now(), settle };
			return settle.promise;
		},
		delete: () => {
			const settle = deferred<void>();
			issuedDeletes = [...issuedDeletes, settle];
			return settle.promise;
		},
		has: async (key) => backing.has(key),
	};

	const memoized = memoizeAsyncWithPolicy(
		(): Promise<string | null> => {
			pendingMethod = deferred<string | null>();
			return pendingMethod.promise;
		},
		{ cache, expirationTimeMs: TTL_MS, keyResolver: () => KEY },
		MODEL_POLICY,
	);

	function take<T>(value: T | undefined, what: string): T {
		if (value === undefined) throw new Error(`the run expects ${what}, but none is pending`);
		return value;
	}

	function storeEntry(): Entry {
		if (!backing.has(KEY)) return "Absent";
		return backing.get(KEY) === null ? "NullValue" : "RealValue";
	}

	function phase(): Phase {
		if (pendingSet !== undefined) return "Setting";
		if (pendingMethod !== undefined) return "Computing";
		if (pendingGet !== undefined) return "Getting";
		// The only await between the method resolving and the set being issued is the
		// wait for an in-flight delete.
		return settled ? "Idle" : "Waiting";
	}

	function write(value: string | null, issuedAt: number, unknown: boolean): void {
		backing.set(KEY, value);
		arrival = { at: issuedAt, unknown };
	}

	function erase(): void {
		backing.delete(KEY);
		arrival = undefined;
	}

	function inFlight(d: Delete | undefined): Deferred<void> {
		const pick = take(d, "a picked delete");
		return take(inFlightDeletes.get(deleteKey(pick)), `delete ${deleteKey(pick)}`);
	}

	/** Take the model's action on the real system. */
	async function perform(before: ModelState, state: ModelState): Promise<void> {
		switch (state.action) {
			case "call": {
				settled = false;
				memoized().then(
					() => {
						settled = true;
					},
					() => {
						settled = true;
					},
				);
				break;
			}
			case "getReads": {
				// The get reaches the store now, and resolves with what it saw later.
				const get = take(pendingGet, "a get");
				pendingGet = {
					...get,
					read: { value: backing.get(KEY) ?? null, entry: storeEntry(), arrival },
				};
				break;
			}
			case "getResolves": {
				const get = take(pendingGet, "a get");
				const read = take(get.read, "a get that has read the store");
				pendingGet = undefined;
				get.resolve(read.value);
				await drainMicrotasks();
				// The rule `neverServeExpired`, on the real cache: a hit serves an entry
				// younger than the TTL (the entry the get read, whatever the store holds now).
				if (phase() === "Idle") {
					expect(read.arrival, "a hit on an entry the get did not see").toBeDefined();
					expect(Date.now() - (read.arrival?.at ?? 0), "served an expired entry").toBeLessThan(
						TTL_MS,
					);
				}
				break;
			}
			case "methodResolves": {
				const method = take(pendingMethod, "a method call");
				pendingMethod = undefined;
				method.resolve(take(state.picks.r, "a picked value") === "NullValue" ? null : "value");
				break;
			}
			case "methodRejects": {
				const method = take(pendingMethod, "a method call");
				pendingMethod = undefined;
				method.reject(new Error("method failed"));
				break;
			}
			case "setApplies": {
				const set = take(pendingSet, "a set");
				write(set.value, set.issuedAt, false);
				setApplied = true;
				break;
			}
			case "setResolves": {
				const set = take(pendingSet, "a set");
				pendingSet = undefined;
				setApplied = false;
				set.settle.resolve();
				break;
			}
			case "setRejects": {
				const set = take(pendingSet, "a set");
				pendingSet = undefined;
				if (setApplied && arrival !== undefined) {
					arrival = { ...arrival, unknown: true };
				}
				if (!setApplied) {
					const known = new Set(before.landings.map((l) => l.token));
					const landing = take(
						state.landings.find((l) => !known.has(l.token)),
						"a new landing",
					);
					queuedLandings.set(landing.token, { value: set.value, issuedAt: set.issuedAt });
				}
				setApplied = false;
				set.settle.reject(new Error("set failed"));
				break;
			}
			case "land": {
				const landing = take(state.picks.l, "a picked landing");
				const queued = queuedLandings.get(landing.token);
				if (queued === undefined) {
					throw new Error(`the run lands write ${landing.token}, which never rejected`);
				}
				write(queued.value, queued.issuedAt, true);
				queuedLandings.delete(landing.token);
				break;
			}
			case "storeEvicts": {
				erase();
				break;
			}
			case "deleteApplies": {
				inFlight(state.picks.d);
				// The rule `noEarlyEviction`, on the real cache: a delete that is not overdue
				// never removes a non-null entry younger than the TTL that the code knows it
				// wrote.
				if (
					storeEntry() === "RealValue" &&
					arrival !== undefined &&
					!arrival.unknown &&
					state.picks.d?.overdue === false
				) {
					expect(Date.now() - arrival.at, "evicted a fresh entry early").toBeGreaterThanOrEqual(
						TTL_MS,
					);
				}
				erase();
				break;
			}
			case "deleteResolves":
			case "deleteRejects": {
				const settle = inFlight(state.picks.d);
				inFlightDeletes.delete(deleteKey(take(state.picks.d, "a picked delete")));
				if (state.action === "deleteResolves") settle.resolve();
				else settle.reject(new Error("delete failed"));
				break;
			}
			case "tick": {
				await vi.advanceTimersByTimeAsync(1);
				await drainMicrotasks();
				const started = startedDeletes(before, state);
				expect(issuedDeletes.length, `deletes issued at ${state.now} ms`).toBe(started.length);
				started.forEach((key, i) => {
					inFlightDeletes.set(key, take(issuedDeletes[i], `the delete for ${key}`));
				});
				issuedDeletes = [];
				break;
			}
			default:
				throw new Error(`the model took an action the replay does not know: ${state.action}`);
		}
		await drainMicrotasks();
		if (state.action !== "tick") {
			expect(issuedDeletes.length, `a delete issued outside a tick (${state.action})`).toBe(0);
		}
	}

	/** The real system's state, in the model's terms. */
	function observe() {
		return {
			now: Date.now(),
			store: storeEntry(),
			storeIssuedAt: arrival?.at ?? -1,
			phase: phase(),
			setApplied,
			readDone: pendingGet?.read !== undefined,
			readEntry: pendingGet?.read?.entry ?? "Absent",
			timersPending: vi.getTimerCount() > 0,
			deletesInFlight: inFlightDeletes.size,
		};
	}

	return { perform, observe };
}

//#endregion

let consoleError: MockInstance<typeof console.error>;

beforeEach(() => {
	vi.useFakeTimers({ now: 0 });
	// Failed deletes are reported; the replay fails them on purpose.
	consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
	consoleError.mockRestore();
	vi.useRealTimers();
});

test("quint generated the runs", () => {
	expect(runFiles).toHaveLength(GENERATED_RUNS);
});

test.each(INTERLEAVINGS.map((i) => [i.name, i.min] as const))(
	"enough replayed runs reach the interleaving: %s",
	(name, min) => {
		// Guards the replay's coverage: if a new seed, Quint version or model change stopped
		// generating the interleaving a fix is about, the replay below would pass without
		// testing it. Counted over the runs actually replayed, not all generated ones.
		const reaching = reachedBy.get(name);
		const replayedReaching = replayed.filter((file) => reaching?.has(file) === true);
		expect(replayedReaching.length).toBeGreaterThanOrEqual(min);
	},
);

type ReplaySystem = ReturnType<typeof createSystem>;

/** Play `states` against `system`, checking the code's state and the rules after each step. */
async function replay(states: readonly ModelState[], system: ReplaySystem): Promise<void> {
	for (const [index, state] of states.entries()) {
		const before = states[index - 1];
		if (before !== undefined) await system.perform(before, state);
		const real = system.observe();

		expect(real, `step ${index} (${state.action})`).toEqual({
			now: state.now,
			store: state.store.entry,
			storeIssuedAt: state.store.at,
			phase: state.phase,
			setApplied: state.setApplied,
			readDone: state.readDone,
			readEntry: state.read.entry,
			timersPending: state.timers.length > 0 || state.phase === "Waiting",
			deletesInFlight: state.deletes.length,
		});
		// The rule `noImmortalEntry`, on the real cache: an entry always has an eviction
		// scheduled or in flight, or a write in flight that will schedule one, or it was
		// given up on (and is then refused, as the replay's reads check).
		if (real.store !== "Absent") {
			expect(
				real.timersPending ||
					real.deletesInFlight > 0 ||
					real.phase === "Setting" ||
					real.phase === "Waiting" ||
					state.rec.stage === "Abandoned",
				`step ${index}: entry has no eviction`,
			).toBe(true);
		}
	}
}

/** Only failed deletes are reported; anything else is the ledger breaking. */
function expectOnlyEvictionFailuresLogged(): void {
	for (const [message] of consoleError.mock.calls) {
		expect(String(message)).toMatch(/evicting an entry failed|gave up evicting an entry/);
	}
}

test.each(replayed)("%s: the code follows the model and keeps its rules", async (file) => {
	await replay(runs.get(file) ?? [], createSystem());
	expectOnlyEvictionFailuresLogged();
});

/** The witness a witness run was generated for. */
function witnessOf(file: string): Witness {
	const witness = WITNESSES.find((w) => file.startsWith(`witness_${w.name}_`));
	if (witness === undefined) throw new Error(`${file} is not a witness run`);
	return witness;
}

test.each(WITNESSES.map((w) => [w.name, w] as const))("quint reached the %s witness", (_, w) => {
	const files = witnessFiles.filter((file) => witnessOf(file) === w);
	expect(files).toHaveLength(w.stepLimits.length);
	for (const file of files) {
		const last = runs.get(file)?.at(-1);
		expect(last !== undefined && w.reached(last), file).toBe(true);
	}
});

test.each(witnessFiles)(
	"%s: the code refuses the read the witness leaves in flight",
	async (file) => {
		const states = runs.get(file) ?? [];
		const system = createSystem();
		await replay(states, system);
		const last = states.at(-1);
		if (last === undefined) throw new Error(`${file} has no states`);

		// The model's next steps, which end with the read refused, so the method runs again.
		let before = last;
		for (const step of witnessOf(file).next(last)) {
			await system.perform(before, step);
			before = step;
		}

		expect(system.observe().phase).toBe("Computing");
		expectOnlyEvictionFailuresLogged();
	},
);
