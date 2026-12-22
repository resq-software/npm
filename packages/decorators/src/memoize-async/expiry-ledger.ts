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
 * @fileoverview Per-key expiry bookkeeping for `memoizeAsyncFn` with a TTL. It
 * decides whether a cache hit may still be served, and it owns the eviction of each
 * write: retried when the cache's `delete` fails or hangs, followed by a second sweep
 * when a `set` failed (that write may still reach the store), and ordered before the
 * next write of the same key. Internal to the package; the plain-text model of this
 * behaviour is `quint/memoize-async.md`.
 *
 * @module @resq-systems/decorators/memoize-async/expiry-ledger
 */

import { isPromise, TaskExec, unrefTimer } from "../_utils.js";

//#region Policy

/** Timings and bounds for evictions; {@link DEFAULT_EVICTION_POLICY} in production. */
export interface EvictionPolicy {
	/** Delay before the first retry of a failed `delete`, in ms; it doubles per attempt. */
	readonly retryBaseMs: number;
	/** Longest delay between two retries, in ms. */
	readonly retryCapMs: number;
	/** Random spread of each retry delay, as a fraction (`0.2` is ±20%). */
	readonly retryJitter: number;
	/** `delete` attempts per eviction before the eviction is given up. */
	readonly maxDeleteAttempts: number;
	/**
	 * How long one async `delete` may stay unsettled before it counts as failed, in ms;
	 * its outcome, if it ever comes, is then ignored. `Infinity` turns the deadline off.
	 */
	readonly deleteTimeoutMs: number;
	/**
	 * How long after the eviction of a write whose `set` failed a second sweep runs, in
	 * ms; also how long after its rejection such a write is taken to be able to land.
	 */
	readonly lateWriteSweepMs: number;
	/** Longest a write waits for the previous eviction's `delete` to settle, in ms. */
	readonly orderWaitMs: number;
	/**
	 * Most given-up keys whose records are kept. Past it the oldest record is dropped,
	 * and its key goes into the fixed-size filter of refused keys.
	 */
	readonly maxAbandonedKeys: number;
}

/**
 * The production policy. Retries start at 250 ms, which outlasts a connection blip,
 * and back off to a 30 s cap, which notices a recovered store quickly without
 * hammering a dead one; jitter keeps many keys from retrying in lockstep. 20 attempts
 * span about seven minutes, enough for a typical failover. A `delete` still unsettled
 * after 10 s is treated as failed, so a hung connection is retried like a refused one.
 * Reads never depend on a retry succeeding (expired entries are refused regardless),
 * so retries only keep the store clean. A `set` that times out usually lands within
 * seconds if it lands at all, so a rejected write is taken to land within 30 s, and
 * the second sweep waits that long.
 */
export const DEFAULT_EVICTION_POLICY: EvictionPolicy = Object.freeze({
	retryBaseMs: 250,
	retryCapMs: 30_000,
	retryJitter: 0.2,
	maxDeleteAttempts: 20,
	deleteTimeoutMs: 10_000,
	lateWriteSweepMs: 30_000,
	orderWaitMs: 10_000,
	maxAbandonedKeys: 1024,
});

//#endregion

//#region Records

/**
 * Where a write's eviction is: its first `delete` not yet confirmed (`live`), a second
 * sweep pending after that (`sweeping`), or given up after `maxDeleteAttempts`
 * (`abandoned`).
 */
type Stage = "live" | "sweeping" | "abandoned";

/** What the ledger knows about the latest write of one key. Replaced, never mutated. */
interface KeyRecord {
	/** Identifies the write; any timer or `delete` callback of an older write is a no-op. */
	readonly token: symbol;
	/**
	 * `Date.now()` from which a hit is refused. Never later than when the write's `set`
	 * was issued plus the TTL, nor than the moment the value of an earlier rejected
	 * `set` that may still land on top of it expires.
	 */
	readonly expiresAt: number;
	/**
	 * A `set` of this key failed and its write may still reach the store, so the
	 * record outlives its first eviction until a second sweep has removed it.
	 * Inherited by the next write, so retrying after a failed `set` keeps the debt.
	 */
	readonly owesSweep: boolean;
	/**
	 * Rejected `set`s of this key that may still reach the store, oldest first.
	 * Inherited like `owesSweep`; pruned once they can no longer land.
	 */
	readonly landings: readonly PendingLanding[];
	readonly stage: Stage;
	/**
	 * The eviction's `delete` while in flight; settles with it or at its deadline, and
	 * never rejects. The next write waits for it.
	 */
	readonly deleting: Promise<void> | undefined;
}

/**
 * A rejected `set` whose write may still reach the store. It is assumed to land, if
 * ever, within `lateWriteSweepMs` of its rejection; the second sweep, that long after
 * its eviction, removes it from the store even if it lands later.
 */
export interface PendingLanding {
	/** When its `set` was issued plus the TTL: from then on the value it would land is expired. */
	readonly freshUntil: number;
	/** Its rejection plus `lateWriteSweepMs`: it lands before then or never. */
	readonly landsBy: number;
}

/** Most pending landings kept per key; past it the two oldest are merged, conservatively. */
export const MAX_PENDING_LANDINGS = 32;

/** A write's claim on its key, taken after the method resolves and before the `set`. */
export interface Claim {
	readonly token: symbol;
	/** Settles once the previous eviction's `delete` has, or after `orderWaitMs`. */
	readonly wait: Promise<void> | undefined;
}

/** The one cache operation the ledger calls; sync and async caches both qualify. */
interface Deleter {
	readonly delete: (key: string) => unknown;
}

//#endregion

//#region Helpers

/**
 * At most MAX_PENDING_LANDINGS landings: past it the two oldest are merged into one
 * that expires as early and may land as late as either, which only refuses more.
 */
export const boundLandings = (landings: readonly PendingLanding[]): readonly PendingLanding[] => {
	if (landings.length <= MAX_PENDING_LANDINGS) return landings;
	const [first, second, ...rest] = landings;
	if (first === undefined || second === undefined) return landings;
	const merged: PendingLanding = {
		freshUntil: Math.min(first.freshUntil, second.freshUntil),
		landsBy: Math.max(first.landsBy, second.landsBy),
	};
	return boundLandings([merged, ...rest]);
};

/** Settle when `promise` does or after `ms`, whichever comes first; never rejects. */
const waitFor = (promise: Promise<void>, ms: number): Promise<void> =>
	new Promise<void>((resolve) => {
		const timer = setTimeout(resolve, ms);
		const finish = (): void => {
			clearTimeout(timer);
			resolve();
		};
		promise.then(finish, finish);
	});

/**
 * Report an eviction failure without ever throwing. The message never includes the cache
 * key, which may hold user data; the cache's own error is passed along as it is, so a
 * cache that puts keys in its errors has them logged.
 */
const reportEvictionFailure = (message: string, error: unknown): void => {
	try {
		console.error(`[decorators] memoizeAsync: ${message}`, error);
	} catch {
		// Nowhere left to report: a throwing console must not break the eviction.
	}
};

/** Bits in the filter of refused keys: 64 Ki bits (8 KiB), allocated on first use. */
const REFUSED_FILTER_BITS = 1 << 16;
/** Bit positions set per key. */
const REFUSED_FILTER_PROBES = 4;

/** 32-bit FNV-1a over the key's UTF-16 code units, starting from `seed`. */
const fnv1a = (key: string, seed: number): number => {
	let hash = seed;
	for (let i = 0; i < key.length; i++) {
		hash = Math.imul(hash ^ key.charCodeAt(i), 0x01000193);
	}
	return hash >>> 0;
};

/**
 * A Bloom filter of keys in a fixed 8 KiB: it never forgets a key it was given, and
 * in exchange may claim a key it was never given (rarely, until it holds thousands).
 * The ledger only uses it to refuse cache hits, so a false claim costs a recompute,
 * never a wrong value.
 */
class KeyFilter {
	private readonly words = new Uint32Array(REFUSED_FILTER_BITS / 32);

	add(key: string): void {
		for (const bit of this.probes(key)) {
			const word = bit >>> 5;
			this.words[word] = (this.words[word] ?? 0) | (1 << (bit & 31));
		}
	}

	has(key: string): boolean {
		for (const bit of this.probes(key)) {
			if (((this.words[bit >>> 5] ?? 0) & (1 << (bit & 31))) === 0) return false;
		}
		return true;
	}

	/** Double hashing: probe `i` is `h1 + i·h2`, with `h2` odd so the probes differ. */
	private probes(key: string): number[] {
		const h1 = fnv1a(key, 0x811c9dc5);
		const h2 = fnv1a(key, 0x050c5d1f) | 1;
		const bits: number[] = [];
		for (let i = 0; i < REFUSED_FILTER_PROBES; i++) {
			bits.push((h1 + Math.imul(i, h2)) & (REFUSED_FILTER_BITS - 1));
		}
		return bits;
	}
}

//#endregion

//#region Ledger

/**
 * Expiry bookkeeping for one memoized function with a TTL: one record per key with a
 * write of ours on record, freed once that write's eviction is confirmed.
 *
 * Memory: on the normal path a record lives from its write's claim until its
 * `delete` succeeds (the TTL plus one round trip), and the next write of the key
 * replaces it. Only failures keep records longer: until a second sweep after a failed
 * `set`, or until the key is written again after the eviction was given up. At most
 * `maxAbandonedKeys` given-up records are kept; older given-up keys, and keys whose
 * second sweep has run, live on only in an 8 KiB filter of refused keys. A `delete`
 * that never settles counts as failed after `deleteTimeoutMs`, so it cannot pin a
 * record either. A record also lists the rejected `set`s of its key that may still
 * land, pruned as their windows close and never more than MAX_PENDING_LANDINGS.
 *
 * Timers: TTL evictions keep the process alive, as they always have; retries and
 * second sweeps don't.
 */
export class ExpiryLedger {
	private readonly records = new Map<string, KeyRecord>();
	/** Keys whose eviction was given up and whose records are kept, oldest first. */
	private readonly abandoned = new Set<string>();
	/**
	 * Keys with no record whose stored entry may still be one of ours that expired: a
	 * given-up key whose record was dropped past `maxAbandonedKeys`, or a key whose
	 * record was freed while a rejected write of it might still land. A hit on such a
	 * key is refused, recomputed and written again. Created on first use. Once it holds
	 * many thousands of keys it also refuses most hits with no record of ours (entries
	 * another process wrote, or a prefilled cache), which are recomputed the same way.
	 */
	private refused: KeyFilter | undefined;
	private readonly evictions = new TaskExec();
	private readonly followUps = new TaskExec({ unref: true });
	private readonly cache: Deleter | undefined;
	private readonly ttl: number;
	private readonly policy: EvictionPolicy;

	/**
	 * @param cache - The memoizer's cache, or `undefined` when it caches nothing.
	 * @param ttl - The TTL in ms; already checked to be finite.
	 * @param policy - Retry, sweep and ordering timings.
	 */
	constructor(cache: Deleter | undefined, ttl: number, policy: EvictionPolicy) {
		this.cache = cache;
		this.ttl = ttl;
		this.policy = policy;
	}

	/**
	 * Until when a cache hit for `key` may be served: the latest write of ours's serving
	 * deadline; with no write on record, never if the key is refused and always
	 * otherwise. Taken *before* the `get`: a `get` can read the store before an eviction
	 * and return after it has freed the record, and must still be judged by that
	 * record's deadline. Nothing can extend the deadline while the `get` is in flight,
	 * because a write of the key only starts after its read (same-key calls share one
	 * promise). It holds whether or not any `delete` or `set` succeeded, and however
	 * late the eviction timer runs.
	 */
	readDeadline(key: string): number {
		const record = this.records.get(key);
		if (record !== undefined) return record.expiresAt;
		return this.refused?.has(key) === true ? Number.NEGATIVE_INFINITY : Number.POSITIVE_INFINITY;
	}

	/** Whether a cache hit for `key` read now may be served; see {@link readDeadline}. */
	servable(key: string): boolean {
		return Date.now() < this.readDeadline(key);
	}

	/**
	 * Claim `key` for a new write before its `set` is awaited, so an eviction of an
	 * earlier write that falls due meanwhile is already stale. The serving deadline is
	 * never later than the earlier write's (already past for a refused key): if this
	 * `set` fails without landing, the store may still hold that older entry.
	 */
	claim(key: string): Claim {
		const priorDeadline = this.readDeadline(key);
		const prior = this.records.get(key);
		const claimedAt = Date.now();
		const token = Symbol("memoizeAsync write");
		this.abandoned.delete(key);
		this.records.set(key, {
			token,
			expiresAt: Math.min(priorDeadline, claimedAt + this.ttl),
			owesSweep: prior?.owesSweep ?? false,
			landings: prior?.landings ?? [],
			stage: "live",
			deleting: undefined,
		});
		const wait =
			prior?.deleting === undefined ? undefined : waitFor(prior.deleting, this.policy.orderWaitMs);
		return { token, wait };
	}

	/**
	 * Record how the claimed write's `set` settled and schedule its eviction one TTL
	 * later, either way.
	 *
	 * A resolved `set` replaced whatever the store held, so the serving deadline is
	 * when the `set` was issued plus the TTL, except that an earlier rejected `set`
	 * that may still land on top of it caps the deadline at the moment its own value
	 * expires. A rejected `set` keeps the claimed deadline (the store may still hold
	 * the previous entry), owes a second sweep, and is recorded as a pending landing.
	 *
	 * @param issuedAt - `Date.now()` just before the `set` was issued: after the claim's
	 * wait, so time spent waiting for an earlier delete does not age the new entry.
	 */
	settle(key: string, claim: Claim, stored: boolean, issuedAt: number): void {
		const record = this.records.get(key);
		if (record?.token === claim.token) {
			const now = Date.now();
			const pending = record.landings.filter((landing) => landing.landsBy > now);
			if (stored) {
				const expiresAt = record.landings.reduce(
					(deadline, landing) =>
						landing.landsBy > issuedAt ? Math.min(deadline, landing.freshUntil) : deadline,
					issuedAt + this.ttl,
				);
				this.records.set(key, { ...record, expiresAt, landings: pending });
			} else {
				const landing: PendingLanding = {
					freshUntil: issuedAt + this.ttl,
					landsBy: now + this.policy.lateWriteSweepMs,
				};
				this.records.set(key, {
					...record,
					owesSweep: true,
					landings: boundLandings([...pending, landing]),
				});
			}
		}
		this.evictions.exec(() => this.evict(key, claim.token, 0, true), this.ttl);
	}

	/**
	 * Delete the write's entry. A failure is reported and retried. The TTL eviction's
	 * first attempt also rethrows a synchronous throw (after arming the retry), so the
	 * scheduler still evicts every other due entry and then surfaces the error.
	 */
	private evict(key: string, token: symbol, attempt: number, rethrow: boolean): void {
		if (this.records.get(key)?.token !== token) return;
		let pending: PromiseLike<unknown> | undefined;
		try {
			const result = this.cache?.delete(key);
			// Reading `then` may throw; that counts as a failed delete too.
			pending = isPromise(result) ? result : undefined;
		} catch (error) {
			this.fail(key, token, attempt, error);
			if (rethrow) throw error;
			return;
		}
		if (pending === undefined) {
			this.done(key, token);
			return;
		}
		this.update(key, token, { deleting: this.follow(key, token, attempt, pending) });
	}

	/**
	 * Follow an async `delete` to its outcome or to its deadline, whichever comes first;
	 * the other is ignored, so a delete that times out and then succeeds is still
	 * retried (deleting twice is harmless). The returned promise settles at that moment
	 * and never rejects.
	 */
	private follow(
		key: string,
		token: symbol,
		attempt: number,
		pending: PromiseLike<unknown>,
	): Promise<void> {
		return new Promise<void>((resolve) => {
			let deadline: ReturnType<typeof setTimeout> | undefined;
			let open = true;
			const finish = (outcome: () => void): void => {
				if (!open) return;
				open = false;
				clearTimeout(deadline);
				try {
					outcome();
				} catch (error) {
					reportEvictionFailure("eviction bookkeeping failed", error);
				}
				resolve();
			};
			const { deleteTimeoutMs } = this.policy;
			if (Number.isFinite(deleteTimeoutMs)) {
				deadline = setTimeout(() => {
					const timeout = new Error(`cache delete did not settle within ${deleteTimeoutMs} ms`);
					finish(() => this.fail(key, token, attempt, timeout));
				}, deleteTimeoutMs);
				unrefTimer(deadline);
			}
			Promise.resolve(pending).then(
				() => finish(() => this.done(key, token)),
				(error: unknown) => finish(() => this.fail(key, token, attempt, error)),
			);
		});
	}

	/**
	 * The `delete` succeeded: free the record, or run the second sweep it still owes.
	 * A record freed after its second sweep leaves its key refused: a rejected write
	 * that lands even later would otherwise be served with no deadline.
	 */
	private done(key: string, token: symbol): void {
		const record = this.records.get(key);
		if (record?.token !== token) return;
		if (record.stage === "live" && record.owesSweep) {
			this.records.set(key, { ...record, stage: "sweeping", deleting: undefined });
			this.followUps.exec(() => this.evict(key, token, 0, false), this.policy.lateWriteSweepMs);
			return;
		}
		this.records.delete(key);
		if (record.owesSweep) this.refuse(key);
	}

	/**
	 * The `delete` failed (rejected, threw or timed out): retry with backoff, or give up
	 * after `maxDeleteAttempts`. A superseded write needs nothing: the newer write's
	 * `set` replaces the entry. Reported on the first failure, every tenth, and when
	 * given up.
	 */
	private fail(key: string, token: symbol, attempt: number, error: unknown): void {
		const record = this.records.get(key);
		if (record?.token !== token) return;
		const failed = attempt + 1;
		if (failed >= this.policy.maxDeleteAttempts) {
			this.records.set(key, { ...record, stage: "abandoned", deleting: undefined });
			this.keepAbandoned(key);
			reportEvictionFailure(
				`gave up evicting an entry after ${failed} failed delete attempts; it is no longer served, but stays in the cache until the key is written again`,
				error,
			);
			return;
		}
		this.records.set(key, { ...record, deleting: undefined });
		this.followUps.exec(() => this.evict(key, token, failed, false), this.retryDelay(attempt));
		if (failed === 1 || failed % 10 === 0) {
			reportEvictionFailure(`evicting an entry failed (attempt ${failed}); retrying`, error);
		}
	}

	private retryDelay(attempt: number): number {
		const { retryBaseMs, retryCapMs, retryJitter } = this.policy;
		const delay = Math.min(retryCapMs, retryBaseMs * 2 ** attempt);
		return delay * (1 + retryJitter * (2 * Math.random() - 1));
	}

	/**
	 * Keep the records of at most `maxAbandonedKeys` given-up keys. The oldest is dropped
	 * first, and its key is refused so its entry is still not served.
	 */
	private keepAbandoned(key: string): void {
		this.abandoned.delete(key);
		this.abandoned.add(key);
		for (const oldest of this.abandoned) {
			if (this.abandoned.size <= this.policy.maxAbandonedKeys) break;
			this.abandoned.delete(oldest);
			if (this.records.get(oldest)?.stage !== "abandoned") continue;
			this.records.delete(oldest);
			this.refuse(oldest);
		}
	}

	private refuse(key: string): void {
		this.refused ??= new KeyFilter();
		this.refused.add(key);
	}

	private update(key: string, token: symbol, change: Partial<Pick<KeyRecord, "deleting">>): void {
		const record = this.records.get(key);
		if (record?.token === token) this.records.set(key, { ...record, ...change });
	}
}

//#endregion
