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
 * `fixed`) against the real {@link memoizeAsyncFn}, with an async cache whose `get`
 * and `set` settle only when the run says so and a fake clock for the TTL timers.
 *
 * The runs are generated afresh on every test run with a fixed seed (the TypeScript
 * simulator, so no Java and no download), written to a temp directory and never
 * committed. After every step the test checks that the code is in the state the model
 * predicts — which catches the code drifting from the model, not just a broken rule —
 * and that the real cache obeys the model's rules: no eviction removes a non-null
 * entry younger than the TTL, and no entry is left without an eviction. The plain-text
 * model is `quint/memoize-async.md`; exhaustive checking is `bun run quint:verify`.
 *
 * @module @resq-systems/decorators/memoize-async/memoize-async.quint.test
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeEach, expect, test, vi } from "vitest";
import { memoizeAsyncFn } from "./memoize-async.fn.js";
import type { AsyncCache } from "./memoize-async.types.js";

//#region Trace generation

const MODEL = fileURLToPath(new URL("../../quint/memoize-async.qnt", import.meta.url));
const QUINT = fileURLToPath(new URL("../../../../node_modules/.bin/quint", import.meta.url));
/** Must equal `TTL` in the model; a mismatch shows up as a state mismatch at a tick. */
const TTL_MS = 3;
const SEED = "1";
const MAX_STEPS = 25;
/** Runs generated per test run; quint writes them in about two seconds. */
const GENERATED_RUNS = 1000;
/** The first this-many generated runs are replayed whatever they reach. */
const SAMPLED_RUNS = 100;
/**
 * The fewest generated runs that may reach the ordering-sensitive interleaving (see
 * {@link isOrderingSensitive}), all of which are replayed. Seed 1 yields 8 of 1000,
 * and seeds 2 to 5 yield the same; below this, the replay has stopped exercising the
 * stale-eviction race the fix is about, and the guard test says so.
 */
const MIN_ORDERING_SENSITIVE_RUNS = 4;
const GENERATION_TIMEOUT_MS = 120_000;
const KEY = "key";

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
type Phase = "Idle" | "Getting" | "Computing" | "Setting";

/** One state of a run, after the action named in `action` was taken. */
interface ModelState {
	readonly action: string;
	/** The value `methodResolves` picked, when that was the action. */
	readonly pick: Entry | undefined;
	readonly now: number;
	readonly store: Entry;
	readonly phase: Phase;
	readonly setApplied: boolean;
	readonly writeToken: number;
	readonly timers: ReadonlyArray<readonly [token: number, deadline: number]>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function decodeInt(value: unknown): number {
	if (isRecord(value) && typeof value["#bigint"] === "string") return Number(value["#bigint"]);
	throw new TypeError(`expected an ITF int, got ${JSON.stringify(value)}`);
}

function decodeTag(value: unknown): string {
	if (isRecord(value) && typeof value.tag === "string") return value.tag;
	throw new TypeError(`expected an ITF variant, got ${JSON.stringify(value)}`);
}

function decodeEntry(value: unknown): Entry {
	const tag = decodeTag(value);
	if (tag === "Absent" || tag === "NullValue" || tag === "RealValue") return tag;
	throw new TypeError(`unknown entry ${tag}`);
}

function decodePhase(value: unknown): Phase {
	const tag = decodeTag(value);
	if (tag === "Idle" || tag === "Getting" || tag === "Computing" || tag === "Setting") return tag;
	throw new TypeError(`unknown phase ${tag}`);
}

function decodeTimers(value: unknown): Array<readonly [number, number]> {
	if (!isRecord(value) || !Array.isArray(value["#set"])) {
		throw new TypeError(`expected an ITF set, got ${JSON.stringify(value)}`);
	}
	return value["#set"].map((pair: unknown) => {
		if (!isRecord(pair) || !Array.isArray(pair["#tup"]) || pair["#tup"].length !== 2) {
			throw new TypeError(`expected an ITF pair, got ${JSON.stringify(pair)}`);
		}
		return [decodeInt(pair["#tup"][0]), decodeInt(pair["#tup"][1])] as const;
	});
}

/** The `methodResolves` pick, from `mbt::nondetPicks` (`{ r: Some(entry) | None }`). */
function decodePick(picks: unknown): Entry | undefined {
	if (!isRecord(picks) || !isRecord(picks.r)) return undefined;
	return picks.r.tag === "Some" ? decodeEntry(picks.r.value) : undefined;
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
	const setApplied = variable(raw, "setApplied");
	if (typeof setApplied !== "boolean") throw new TypeError("setApplied must be a boolean");
	return {
		action,
		pick: decodePick(raw["mbt::nondetPicks"]),
		now: decodeInt(variable(raw, "now")),
		store: decodeEntry(variable(raw, "store")),
		phase: decodePhase(variable(raw, "phase")),
		setApplied,
		writeToken: decodeInt(variable(raw, "writeToken")),
		timers: decodeTimers(variable(raw, "timers")),
	};
}

function loadRun(file: string): ModelState[] {
	const parsed: unknown = JSON.parse(readFileSync(join(traceDir, file), "utf8"));
	if (!isRecord(parsed) || !Array.isArray(parsed.states)) {
		throw new TypeError(`${file} is not an ITF trace`);
	}
	return parsed.states.map(decodeState);
}

const runFiles: readonly string[] = readdirSync(traceDir)
	.filter((file: string) => file.endsWith(".itf.json"))
	.sort((a: string, b: string) => a.localeCompare(b, "en", { numeric: true }));
const runs: ReadonlyMap<string, readonly ModelState[]> = new Map(
	runFiles.map((file) => [file, loadRun(file)] as const),
);

/**
 * Whether a run reaches the interleaving the claim-before-set ordering is about: time
 * advances while a set is in flight whose write has already reached the store, the
 * store holds a non-null value, and the eviction scheduled for the *previous* write
 * falls due. In the `fixed` model the in-flight write has already claimed
 * `writeToken`, and tokens are claimed one per write in order, so the previous write's
 * token is `writeToken - 1`. Code that took the token only once the set settled would
 * still let that eviction match, and it would delete the fresh value: the replay's
 * early-eviction check fails on exactly these runs.
 */
function isOrderingSensitive(states: readonly ModelState[]): boolean {
	return states.some((state, i) => {
		const before = states[i - 1];
		if (state.action !== "tick" || before === undefined) return false;
		if (before.phase !== "Setting" || !before.setApplied || before.store !== "RealValue") {
			return false;
		}
		return before.timers.some(
			([token, deadline]) => deadline <= before.now + 1 && token === before.writeToken - 1,
		);
	});
}

const orderingSensitive = new Set(
	runFiles.filter((file) => isOrderingSensitive(runs.get(file) ?? [])),
);
/** The first SAMPLED_RUNS runs, plus every ordering-sensitive run after them. */
const replayed = runFiles.filter(
	(file, index) => index < SAMPLED_RUNS || orderingSensitive.has(file),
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
	readonly apply: () => void;
	readonly settle: Deferred<void>;
}

/** Let every pending promise continuation run (the fake clock does not move). */
async function drainMicrotasks(): Promise<void> {
	for (let i = 0; i < 25; i++) await Promise.resolve();
}

/**
 * The real `memoizeAsyncFn` for one key over an async cache whose `get`, `set` and the
 * method itself settle only when the run says so. `delete` applies at once, as in the
 * model.
 */
function createSystem() {
	const backing = new Map<string, string | null>();
	let pendingGet: (() => void) | undefined;
	let pendingSet: PendingSet | undefined;
	let pendingMethod: Deferred<string | null> | undefined;
	let setApplied = false;
	let settled = true;
	/** When the non-null entry now in the store was written; undefined otherwise. */
	let realWrittenAt: number | undefined;

	const cache: AsyncCache<string | null> = {
		get: (key) =>
			new Promise((resolve) => {
				pendingGet = () => resolve(backing.get(key) ?? null);
			}),
		set: (key, value) => {
			const settle = deferred<void>();
			pendingSet = {
				apply: () => {
					backing.set(key, value);
					realWrittenAt = value === null ? undefined : Date.now();
				},
				settle,
			};
			return settle.promise;
		},
		delete: async (key) => {
			backing.delete(key);
		},
		has: async (key) => backing.has(key),
	};

	const memoized = memoizeAsyncFn(
		(): Promise<string | null> => {
			pendingMethod = deferred<string | null>();
			return pendingMethod.promise;
		},
		{ cache, expirationTimeMs: TTL_MS, keyResolver: () => KEY },
	);

	function take<T>(value: T | undefined, what: string): T {
		if (value === undefined) throw new Error(`the run expects ${what}, but none is pending`);
		return value;
	}

	function storeEntry(): Entry {
		if (!backing.has(KEY)) return "Absent";
		return backing.get(KEY) === null ? "NullValue" : "RealValue";
	}

	function phase(): Phase | "Unknown" {
		if (pendingSet !== undefined) return "Setting";
		if (pendingMethod !== undefined) return "Computing";
		if (pendingGet !== undefined) return "Getting";
		return settled ? "Idle" : "Unknown";
	}

	/** Take the model's action on the real system. */
	async function perform(state: ModelState): Promise<void> {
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
			case "getResolves": {
				const resolveGet = take(pendingGet, "a get");
				pendingGet = undefined;
				resolveGet();
				break;
			}
			case "methodResolves": {
				const method = take(pendingMethod, "a method call");
				pendingMethod = undefined;
				method.resolve(take(state.pick, "a picked value") === "NullValue" ? null : "value");
				break;
			}
			case "methodRejects": {
				const method = take(pendingMethod, "a method call");
				pendingMethod = undefined;
				method.reject(new Error("method failed"));
				break;
			}
			case "setApplies": {
				take(pendingSet, "a set").apply();
				setApplied = true;
				break;
			}
			case "setResolves":
			case "setRejects": {
				const set = take(pendingSet, "a set");
				pendingSet = undefined;
				setApplied = false;
				if (state.action === "setResolves") set.settle.resolve();
				else set.settle.reject(new Error("set failed"));
				break;
			}
			case "storeEvicts": {
				backing.delete(KEY);
				realWrittenAt = undefined;
				break;
			}
			case "tick": {
				const before = storeEntry();
				const writtenAt = realWrittenAt;
				await vi.advanceTimersByTimeAsync(1);
				// The rule `noEarlyEviction`, on the real cache: an eviction during this tick
				// must not remove a non-null entry younger than the TTL.
				if (before === "RealValue" && storeEntry() === "Absent" && writtenAt !== undefined) {
					expect(Date.now() - writtenAt, "evicted a fresh entry early").toBeGreaterThanOrEqual(
						TTL_MS,
					);
				}
				if (storeEntry() === "Absent") realWrittenAt = undefined;
				break;
			}
			default:
				throw new Error(`the model took an action the replay does not know: ${state.action}`);
		}
		await drainMicrotasks();
	}

	/** The real system's state, in the model's terms. */
	function observe() {
		return {
			now: Date.now(),
			store: storeEntry(),
			phase: phase(),
			setApplied,
			evictionScheduled: vi.getTimerCount() > 0,
		};
	}

	return { perform, observe };
}

//#endregion

beforeEach(() => {
	vi.useFakeTimers({ now: 0 });
});

afterEach(() => {
	vi.useRealTimers();
});

test("quint generated the runs", () => {
	expect(runs.size).toBe(GENERATED_RUNS);
});

test("enough runs reach a stale eviction falling due under an applied, in-flight set", () => {
	// Guards the replay's coverage: if a new seed, Quint version or model change stopped
	// generating the interleaving the ordering fix is about, the replay below would pass
	// without testing it. (memoize-async.test.ts pins the shortest such interleaving
	// deterministically; this keeps the generated runs honest too.)
	expect(orderingSensitive.size).toBeGreaterThanOrEqual(MIN_ORDERING_SENSITIVE_RUNS);
});

test.each(replayed)("%s: the code follows the model and keeps its rules", async (file) => {
	const states = runs.get(file) ?? [];
	const system = createSystem();

	for (const [index, state] of states.entries()) {
		if (index > 0) await system.perform(state);
		const real = system.observe();

		expect(real, `step ${index} (${state.action})`).toEqual({
			now: state.now,
			store: state.store,
			phase: state.phase,
			setApplied: state.setApplied,
			evictionScheduled: state.timers.length > 0,
		});
		// The rule `noImmortalEntry`, on the real cache: an entry always has an eviction
		// scheduled, or a set in flight that will schedule one.
		if (real.store !== "Absent") {
			expect(
				real.evictionScheduled || real.phase === "Setting",
				`step ${index}: entry has no eviction`,
			).toBe(true);
		}
	}
});
