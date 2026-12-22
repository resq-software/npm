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
 * @fileoverview Unit tests for {@link ExpiryLedger} with the production timings: the
 * serving deadline, retries with backoff and jitter, giving up, the second sweep after
 * a rejected write, waiting for an in-flight delete, the cap on given-up keys, and
 * freeing records. The interleavings themselves are covered by the model replay in
 * `memoize-async.quint.test.ts`.
 *
 * @module @resq-systems/decorators/memoize-async/expiry-ledger.test
 */

import { afterEach, beforeEach, describe, expect, type MockInstance, test, vi } from "vitest";
import {
	boundLandings,
	DEFAULT_EVICTION_POLICY,
	type EvictionPolicy,
	ExpiryLedger,
	MAX_PENDING_LANDINGS,
} from "./expiry-ledger.js";

const TTL = 100;
const KEY = "k";

/** How the fake cache answers one `delete`. */
type Outcome = "ok" | "throw" | "resolve" | "reject" | "hang";

interface Deleter {
	readonly delete: (key: string) => unknown;
	/** When each `delete` was called, in `Date.now()` ms. */
	readonly calls: number[];
	/** Settles the latest `hang` delete. */
	release: (outcome: "resolve" | "reject") => void;
}

/** A cache whose `delete` answers with `outcomes` in turn, then with the last one forever. */
function deleter(...outcomes: Outcome[]): Deleter {
	const calls: number[] = [];
	const self: Deleter = {
		calls,
		release: () => {
			throw new Error("no delete is hanging");
		},
		delete: () => {
			const outcome = outcomes[Math.min(calls.length, outcomes.length - 1)] ?? "ok";
			calls.push(Date.now());
			switch (outcome) {
				case "ok":
					return true;
				case "throw":
					throw new Error("delete boom");
				case "resolve":
					return Promise.resolve();
				case "reject":
					return Promise.reject(new Error("delete failed"));
				case "hang":
					return new Promise<void>((resolve, reject) => {
						self.release = (how) => {
							if (how === "resolve") resolve();
							else reject(new Error("delete failed late"));
						};
					});
			}
		},
	};
	return self;
}

/** Claim `key` now and settle the write at once, as a resolved (`stored`) or rejected set. */
function write(ledger: ExpiryLedger, key: string, stored: boolean): void {
	ledger.settle(key, ledger.claim(key), stored, Date.now());
}

let consoleError: MockInstance<typeof console.error>;

beforeEach(() => {
	vi.useFakeTimers({ now: 0 });
	// No jitter unless a test asks for it: a factor of exactly 1.
	vi.spyOn(Math, "random").mockReturnValue(0.5);
	consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.useRealTimers();
});

describe("ExpiryLedger: serving", () => {
	test("serves a key with no write on record, and a write until the TTL from when its set was issued", () => {
		const ledger = new ExpiryLedger(deleter("ok"), TTL, DEFAULT_EVICTION_POLICY);
		expect(ledger.servable(KEY)).toBe(true);

		const claim = ledger.claim(KEY);
		const issuedAt = Date.now();
		// The set takes 40 ms; the TTL still runs from when it was issued.
		vi.setSystemTime(40);
		ledger.settle(KEY, claim, true, issuedAt);

		vi.setSystemTime(99);
		expect(ledger.servable(KEY)).toBe(true);
		vi.setSystemTime(100);
		expect(ledger.servable(KEY)).toBe(false);
	});

	test("a TTL of 0 never serves", () => {
		const ledger = new ExpiryLedger(deleter("ok"), 0, DEFAULT_EVICTION_POLICY);
		write(ledger, KEY, true);
		expect(ledger.servable(KEY)).toBe(false);
	});

	test("a new write is not served past the previous write's deadline until its set resolves", () => {
		// The store may still hold the older entry if the new set fails without landing.
		const ledger = new ExpiryLedger(deleter("hang"), TTL, DEFAULT_EVICTION_POLICY);
		write(ledger, KEY, true);
		vi.setSystemTime(100);
		const claim = ledger.claim(KEY);
		expect(ledger.servable(KEY)).toBe(false);
		ledger.settle(KEY, claim, true, Date.now());
		expect(ledger.servable(KEY)).toBe(true);
	});
});

describe("ExpiryLedger: evictions", () => {
	test("frees the record when a synchronous delete succeeds", () => {
		const cache = deleter("ok");
		const ledger = new ExpiryLedger(cache, TTL, DEFAULT_EVICTION_POLICY);
		write(ledger, KEY, true);

		vi.advanceTimersByTime(TTL);

		expect(cache.calls).toEqual([100]);
		expect(ledger.servable(KEY)).toBe(true);
		expect(vi.getTimerCount()).toBe(0);
	});

	test("frees the record when an async delete resolves", async () => {
		const cache = deleter("resolve");
		const ledger = new ExpiryLedger(cache, TTL, DEFAULT_EVICTION_POLICY);
		write(ledger, KEY, true);

		await vi.advanceTimersByTimeAsync(TTL);

		expect(cache.calls).toEqual([100]);
		expect(ledger.servable(KEY)).toBe(true);
		expect(vi.getTimerCount()).toBe(0);
	});

	test("a stale eviction leaves a newer write alone", () => {
		const cache = deleter("ok");
		const ledger = new ExpiryLedger(cache, TTL, DEFAULT_EVICTION_POLICY);
		write(ledger, KEY, true);
		vi.setSystemTime(50);
		write(ledger, KEY, true);

		vi.advanceTimersByTime(50);
		expect(cache.calls).toEqual([]);
		expect(ledger.servable(KEY)).toBe(true);
		vi.advanceTimersByTime(100);
		expect(cache.calls).toEqual([150]);
	});

	test("a synchronous throw on the TTL eviction is rethrown after arming a retry 250 ms later", () => {
		const cache = deleter("throw", "ok");
		const ledger = new ExpiryLedger(cache, TTL, DEFAULT_EVICTION_POLICY);
		write(ledger, KEY, true);

		expect(() => vi.advanceTimersByTime(TTL)).toThrow("delete boom");
		expect(ledger.servable(KEY)).toBe(false);
		vi.advanceTimersByTime(249);
		expect(cache.calls).toEqual([100]);
		vi.advanceTimersByTime(1);

		expect(cache.calls).toEqual([100, 350]);
		expect(ledger.servable(KEY)).toBe(true);
		expect(vi.getTimerCount()).toBe(0);
		// Reported as well as rethrown, like any first failure.
		expect(consoleError).toHaveBeenCalledTimes(1);
		expect(consoleError).toHaveBeenCalledWith(
			expect.stringContaining("(attempt 1); retrying"),
			expect.objectContaining({ message: "delete boom" }),
		);
	});

	test("a `then` getter that throws counts as a failed delete", () => {
		const cache = {
			calls: 0,
			delete() {
				this.calls++;
				if (this.calls > 1) return true;
				// biome-ignore lint/suspicious/noThenProperty: the test needs a thenable whose `then` getter throws
				return Object.defineProperty({}, "then", {
					get() {
						throw new Error("hostile thenable");
					},
				});
			},
		};
		const ledger = new ExpiryLedger(cache, TTL, DEFAULT_EVICTION_POLICY);
		write(ledger, KEY, true);

		expect(() => vi.advanceTimersByTime(TTL)).toThrow("hostile thenable");
		vi.advanceTimersByTime(250);

		expect(cache.calls).toBe(2);
		expect(ledger.servable(KEY)).toBe(true);
	});

	test("retries a rejecting delete with doubling delays capped at 30 s, then gives up after 20 attempts", async () => {
		const cache = deleter("reject");
		const ledger = new ExpiryLedger(cache, TTL, DEFAULT_EVICTION_POLICY);
		write(ledger, KEY, true);

		await vi.runAllTimersAsync();

		const expected = [TTL];
		for (let attempt = 0; expected.length < 20; attempt++) {
			const delay = Math.min(30_000, 250 * 2 ** attempt);
			expected.push((expected.at(-1) ?? 0) + delay);
		}
		expect(cache.calls).toEqual(expected);
		expect(vi.getTimerCount()).toBe(0);
		// Given up: still refused, until the key is written again.
		expect(ledger.servable(KEY)).toBe(false);
		write(ledger, KEY, true);
		expect(ledger.servable(KEY)).toBe(true);
	});

	test("reports the first failure, every tenth, and giving up, without the cache key", async () => {
		const secretKey = "user:42:email";
		const ledger = new ExpiryLedger(deleter("reject"), TTL, DEFAULT_EVICTION_POLICY);
		write(ledger, secretKey, true);

		await vi.runAllTimersAsync();

		const messages = consoleError.mock.calls.map(([message]) => String(message));
		expect(messages).toEqual([
			expect.stringContaining("(attempt 1); retrying"),
			expect.stringContaining("(attempt 10); retrying"),
			expect.stringContaining("gave up evicting an entry after 20 failed delete attempts"),
		]);
		for (const call of consoleError.mock.calls) {
			expect(JSON.stringify(call.map(String))).not.toContain(secretKey);
		}
	});

	test("spreads retries by the jitter fraction", async () => {
		vi.spyOn(Math, "random").mockReturnValue(0);
		const cache = deleter("reject", "ok");
		const ledger = new ExpiryLedger(cache, TTL, DEFAULT_EVICTION_POLICY);
		write(ledger, KEY, true);

		await vi.advanceTimersByTimeAsync(TTL);
		await vi.advanceTimersByTimeAsync(200);

		// 250 ms less 20%.
		expect(cache.calls).toEqual([100, 300]);
	});

	test("a console.error that throws does not stop the retries", async () => {
		consoleError.mockImplementation(() => {
			throw new Error("console is broken");
		});
		const cache = deleter("reject", "ok");
		const ledger = new ExpiryLedger(cache, TTL, DEFAULT_EVICTION_POLICY);
		write(ledger, KEY, true);

		await vi.advanceTimersByTimeAsync(TTL + 250);

		expect(cache.calls).toEqual([100, 350]);
		expect(ledger.servable(KEY)).toBe(true);
	});
});

describe("ExpiryLedger: rejected writes", () => {
	test("a rejected set owes a second sweep 30 s after its eviction, and its key stays refused", async () => {
		const cache = deleter("resolve");
		const ledger = new ExpiryLedger(cache, TTL, DEFAULT_EVICTION_POLICY);
		write(ledger, KEY, false);

		await vi.advanceTimersByTimeAsync(TTL);
		expect(cache.calls).toEqual([100]);
		// A late landing in between would be refused.
		expect(ledger.servable(KEY)).toBe(false);
		await vi.advanceTimersByTimeAsync(30_000);

		expect(cache.calls).toEqual([100, 30_100]);
		expect(vi.getTimerCount()).toBe(0);
		// The record is freed, but a write landing even later is still refused.
		expect(ledger.servable(KEY)).toBe(false);
		vi.advanceTimersByTime(3_600_000);
		expect(ledger.servable(KEY)).toBe(false);
	});

	test("a refused key stays refused when a rewrite's set rejects, and is served once one resolves", async () => {
		const ledger = new ExpiryLedger(deleter("resolve"), TTL, DEFAULT_EVICTION_POLICY);
		write(ledger, KEY, false);
		await vi.runAllTimersAsync();
		expect(ledger.servable(KEY)).toBe(false);

		// A rewrite whose set rejects: the store may still hold the late write.
		write(ledger, KEY, false);
		expect(ledger.servable(KEY)).toBe(false);
		// Its own sweeps run and its record is freed; a rewrite that succeeds is served.
		await vi.runAllTimersAsync();
		write(ledger, KEY, true);
		expect(ledger.servable(KEY)).toBe(true);
	});

	test("the next write takes over the second sweep a rejected write still owes", async () => {
		const cache = deleter("resolve");
		const ledger = new ExpiryLedger(cache, TTL, DEFAULT_EVICTION_POLICY);
		write(ledger, KEY, false);
		vi.setSystemTime(1);
		write(ledger, KEY, true);

		await vi.runAllTimersAsync();

		// The rejected write's own eviction at 100 is stale; the retry's at 101 sweeps
		// again 30 s later, and the key stays refused after that.
		expect(cache.calls).toEqual([101, 30_101]);
		expect(ledger.servable(KEY)).toBe(false);
	});
});

describe("ExpiryLedger: writes that succeed while an earlier one may still land", () => {
	test("are served no longer than the earlier write's value stays fresh", () => {
		const ledger = new ExpiryLedger(deleter("resolve"), TTL, DEFAULT_EVICTION_POLICY);
		// A rejected set issued at 0: its value expires at 100, and it may land until 30 000.
		write(ledger, KEY, false);
		vi.setSystemTime(50);
		write(ledger, KEY, true);

		vi.setSystemTime(99);
		expect(ledger.servable(KEY)).toBe(true);
		// Alone, the new write would be served until 150; the old one may land on it.
		vi.setSystemTime(100);
		expect(ledger.servable(KEY)).toBe(false);
	});

	test("are capped by when the earlier write's set was issued, not when it rejected", () => {
		const ledger = new ExpiryLedger(deleter("resolve"), TTL, DEFAULT_EVICTION_POLICY);
		// Its set was issued at 0 and took 50 ms to reject: its value expires at 100.
		const rejected = ledger.claim(KEY);
		vi.setSystemTime(50);
		ledger.settle(KEY, rejected, false, 0);
		vi.setSystemTime(60);
		write(ledger, KEY, true);

		vi.setSystemTime(99);
		expect(ledger.servable(KEY)).toBe(true);
		vi.setSystemTime(100);
		expect(ledger.servable(KEY)).toBe(false);
	});

	test("are capped when their set was issued inside the window, even if it resolved after", () => {
		const ledger = new ExpiryLedger(deleter("resolve"), TTL, DEFAULT_EVICTION_POLICY);
		write(ledger, KEY, false);
		// Issued at 29 990, while the rejected write could still land; resolved at 30 010.
		vi.setSystemTime(29_990);
		const late = ledger.claim(KEY);
		vi.setSystemTime(30_010);
		ledger.settle(KEY, late, true, 29_990);

		// The rejected write may have landed on top of it before 30 000.
		expect(ledger.servable(KEY)).toBe(false);
	});

	test("take their own deadline once it can no longer land", () => {
		const ledger = new ExpiryLedger(deleter("resolve"), TTL, DEFAULT_EVICTION_POLICY);
		write(ledger, KEY, false);
		vi.setSystemTime(30_000);
		write(ledger, KEY, true);

		vi.setSystemTime(30_099);
		expect(ledger.servable(KEY)).toBe(true);
		vi.setSystemTime(30_100);
		expect(ledger.servable(KEY)).toBe(false);
	});

	test("are capped by every earlier rejected set that may still land", () => {
		const ledger = new ExpiryLedger(deleter("resolve"), TTL, DEFAULT_EVICTION_POLICY);
		write(ledger, KEY, false);
		vi.setSystemTime(20_000);
		write(ledger, KEY, false);
		vi.setSystemTime(29_999);
		write(ledger, KEY, true);

		// The first rejected value expired at 100 and may still land until 30 000.
		expect(ledger.servable(KEY)).toBe(false);
		vi.setSystemTime(30_000);
		write(ledger, KEY, true);
		// Only the second may still land; its value is fresh until 20 100.
		expect(ledger.servable(KEY)).toBe(false);
		vi.setSystemTime(50_000);
		write(ledger, KEY, true);
		expect(ledger.servable(KEY)).toBe(true);
	});

	test("are not held to an expired deadline when the rejected write followed an expiry", () => {
		// The window for late landings is shorter than the TTL here, so a rejection costs
		// one early recompute at most.
		const policy: EvictionPolicy = { ...DEFAULT_EVICTION_POLICY, lateWriteSweepMs: 50 };
		const ledger = new ExpiryLedger(deleter("hang"), TTL, policy);
		write(ledger, KEY, true);
		// The entry expired at 100; its recompute's set is rejected at 150.
		vi.setSystemTime(150);
		write(ledger, KEY, false);
		vi.setSystemTime(160);
		write(ledger, KEY, true);

		// Capped at 250, when the rejected value would expire, not at the old 100.
		vi.setSystemTime(249);
		expect(ledger.servable(KEY)).toBe(true);
		vi.setSystemTime(250);
		expect(ledger.servable(KEY)).toBe(false);
		// The rejected write could land only until 200: the next write gets its full TTL.
		write(ledger, KEY, true);
		vi.setSystemTime(349);
		expect(ledger.servable(KEY)).toBe(true);
	});

	test("keep at most 32 pending landings, merging the oldest so that they only refuse more", () => {
		const landings = Array.from({ length: 40 }, (_, i) => ({
			freshUntil: 100 + i * 10,
			landsBy: 30_000 + i * 10,
		}));

		const bounded = boundLandings(landings);

		expect(bounded).toHaveLength(MAX_PENDING_LANDINGS);
		// The first nine became one: as early to expire and as late to land as any of them.
		expect(bounded[0]).toEqual({ freshUntil: 100, landsBy: 30_080 });
		expect(bounded.slice(1)).toEqual(landings.slice(9));
		expect(boundLandings(landings.slice(0, 32))).toEqual(landings.slice(0, 32));
	});
});

describe("ExpiryLedger: ordering", () => {
	test("a write waits for the previous write's in-flight delete", async () => {
		const cache = deleter("hang");
		const ledger = new ExpiryLedger(cache, TTL, DEFAULT_EVICTION_POLICY);
		write(ledger, KEY, true);
		await vi.advanceTimersByTimeAsync(TTL);

		const claim = ledger.claim(KEY);
		let waited = false;
		void claim.wait?.then(() => {
			waited = true;
		});
		await vi.advanceTimersByTimeAsync(5);
		expect(waited).toBe(false);
		cache.release("resolve");
		await vi.advanceTimersByTimeAsync(0);

		expect(waited).toBe(true);
		expect(vi.getTimerCount()).toBe(0);
	});

	test("a write stops waiting after 10 s for a delete that never settles", async () => {
		const ledger = new ExpiryLedger(deleter("hang"), TTL, DEFAULT_EVICTION_POLICY);
		write(ledger, KEY, true);
		await vi.advanceTimersByTimeAsync(TTL);

		const claim = ledger.claim(KEY);
		let waited = false;
		void claim.wait?.then(() => {
			waited = true;
		});
		await vi.advanceTimersByTimeAsync(9_999);
		expect(waited).toBe(false);
		await vi.advanceTimersByTimeAsync(1);

		expect(waited).toBe(true);
	});

	test("a write with no delete in flight does not wait", () => {
		const ledger = new ExpiryLedger(deleter("ok"), TTL, DEFAULT_EVICTION_POLICY);
		write(ledger, KEY, true);
		expect(ledger.claim(KEY).wait).toBeUndefined();
	});

	test("a superseded write's failed delete is not retried", async () => {
		const cache = deleter("hang", "ok");
		const ledger = new ExpiryLedger(cache, TTL, DEFAULT_EVICTION_POLICY);
		write(ledger, KEY, true);
		await vi.advanceTimersByTimeAsync(TTL);
		const claim = ledger.claim(KEY);

		cache.release("reject");
		await claim.wait;
		ledger.settle(KEY, claim, true, Date.now());
		await vi.advanceTimersByTimeAsync(TTL);

		// Only the newer write's eviction ran after the superseded one failed, and the
		// superseded failure was neither reported nor left a retry behind.
		expect(cache.calls).toEqual([100, 200]);
		expect(consoleError).not.toHaveBeenCalled();
		expect(vi.getTimerCount()).toBe(0);
	});
});

describe("ExpiryLedger: deletes that hang", () => {
	test("a delete that does not settle within 10 s counts as failed and is retried", async () => {
		const cache = deleter("hang", "resolve");
		const ledger = new ExpiryLedger(cache, TTL, DEFAULT_EVICTION_POLICY);
		write(ledger, KEY, true);

		await vi.advanceTimersByTimeAsync(TTL + 9_999);
		expect(consoleError).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(consoleError).toHaveBeenCalledWith(
			expect.stringContaining("(attempt 1); retrying"),
			expect.objectContaining({ message: "cache delete did not settle within 10000 ms" }),
		);
		await vi.advanceTimersByTimeAsync(250);

		expect(cache.calls).toEqual([100, 10_350]);
		expect(ledger.servable(KEY)).toBe(true);
		expect(vi.getTimerCount()).toBe(0);
	});

	test.each(["reject", "resolve"] as const)(
		"the late outcome of a timed-out delete is ignored (it does %s before the retry)",
		async (late) => {
			const cache = deleter("hang", "resolve");
			const ledger = new ExpiryLedger(cache, TTL, DEFAULT_EVICTION_POLICY);
			write(ledger, KEY, true);
			// The first attempt times out at 10 100; its retry is due at 10 350.
			await vi.advanceTimersByTimeAsync(TTL + 10_000 + 100);
			expect(consoleError).toHaveBeenCalledTimes(1);

			cache.release(late);
			await vi.runAllTimersAsync();

			// The retry still ran, and the late outcome neither reported nor retried again.
			expect(cache.calls).toEqual([100, 10_350]);
			expect(consoleError).toHaveBeenCalledTimes(1);
			expect(ledger.servable(KEY)).toBe(true);
			expect(vi.getTimerCount()).toBe(0);
		},
	);

	test("deletes that keep hanging are given up after 20 attempts, like failing ones", async () => {
		const cache = deleter("hang");
		const ledger = new ExpiryLedger(cache, TTL, DEFAULT_EVICTION_POLICY);
		write(ledger, KEY, true);

		await vi.runAllTimersAsync();

		expect(cache.calls).toHaveLength(20);
		expect(consoleError).toHaveBeenLastCalledWith(
			expect.stringContaining("gave up evicting an entry after 20 failed delete attempts"),
			expect.any(Error),
		);
		expect(ledger.servable(KEY)).toBe(false);
		expect(vi.getTimerCount()).toBe(0);
	});

	test("a write waiting on a hung delete stops at its deadline", async () => {
		const policy: EvictionPolicy = { ...DEFAULT_EVICTION_POLICY, deleteTimeoutMs: 3_000 };
		const ledger = new ExpiryLedger(deleter("hang"), TTL, policy);
		write(ledger, KEY, true);
		await vi.advanceTimersByTimeAsync(TTL);

		const claim = ledger.claim(KEY);
		let waited = false;
		void claim.wait?.then(() => {
			waited = true;
		});
		await vi.advanceTimersByTimeAsync(2_999);
		expect(waited).toBe(false);
		await vi.advanceTimersByTimeAsync(1);

		expect(waited).toBe(true);
	});
});

describe("ExpiryLedger: timers", () => {
	test("a TTL eviction keeps the process alive; a retry does not", async () => {
		// Record every timer handle; the fake timers' handles support hasRef like Node's.
		const handles: unknown[] = [];
		const fakeSetTimeout = setTimeout;
		vi.spyOn(globalThis, "setTimeout").mockImplementation(((handler: () => void, ms?: number) => {
			const handle = fakeSetTimeout(handler, ms);
			handles.push(handle);
			return handle;
		}) as unknown as typeof setTimeout);
		const hasRef = (handle: unknown): boolean => (handle as { hasRef: () => boolean }).hasRef();
		const ledger = new ExpiryLedger(deleter("reject", "ok"), TTL, DEFAULT_EVICTION_POLICY);

		write(ledger, KEY, true);
		const eviction = handles.at(-1);
		await vi.advanceTimersByTimeAsync(TTL);
		const retry = handles.at(-1);

		expect(hasRef(eviction)).toBe(true);
		expect(retry).not.toBe(eviction);
		expect(hasRef(retry)).toBe(false);
	});
});

describe("ExpiryLedger: memory", () => {
	test("keeps refusing given-up keys after their records are dropped past maxAbandonedKeys", async () => {
		const policy: EvictionPolicy = {
			...DEFAULT_EVICTION_POLICY,
			maxDeleteAttempts: 1,
			maxAbandonedKeys: 2,
		};
		const ledger = new ExpiryLedger(deleter("reject"), TTL, policy);
		write(ledger, "a", true);
		write(ledger, "b", true);
		write(ledger, "c", true);

		await vi.runAllTimersAsync();

		// a's record was dropped; the filter still refuses it.
		expect(ledger.servable("a")).toBe(false);
		expect(ledger.servable("b")).toBe(false);
		expect(ledger.servable("c")).toBe(false);
		expect(ledger.servable("never-written")).toBe(true);
	});

	test("a dropped key written again is served until its TTL", async () => {
		const policy: EvictionPolicy = {
			...DEFAULT_EVICTION_POLICY,
			maxDeleteAttempts: 1,
			maxAbandonedKeys: 0,
		};
		const ledger = new ExpiryLedger(deleter("reject"), TTL, policy);
		write(ledger, KEY, true);
		await vi.advanceTimersByTimeAsync(TTL);
		expect(ledger.servable(KEY)).toBe(false);

		write(ledger, KEY, true);
		expect(ledger.servable(KEY)).toBe(true);
		await vi.advanceTimersByTimeAsync(TTL);
		expect(ledger.servable(KEY)).toBe(false);
	});

	test("a dropped key whose replacement set rejects stays refused", async () => {
		const policy: EvictionPolicy = {
			...DEFAULT_EVICTION_POLICY,
			maxDeleteAttempts: 1,
			maxAbandonedKeys: 0,
		};
		const ledger = new ExpiryLedger(deleter("reject"), TTL, policy);
		write(ledger, KEY, true);
		await vi.advanceTimersByTimeAsync(TTL);

		write(ledger, KEY, false);

		// The store may still hold the given-up entry.
		expect(ledger.servable(KEY)).toBe(false);
	});

	test("the filter refuses every dropped key and few others", async () => {
		const policy: EvictionPolicy = {
			...DEFAULT_EVICTION_POLICY,
			maxDeleteAttempts: 1,
			maxAbandonedKeys: 0,
		};
		const ledger = new ExpiryLedger(deleter("reject"), TTL, policy);
		const dropped = Array.from({ length: 2_000 }, (_, i) => `user:${i}`);
		for (const key of dropped) write(ledger, key, true);

		await vi.runAllTimersAsync();

		expect(dropped.filter((key) => ledger.servable(key))).toEqual([]);
		// 2000 keys in 64 Ki bits with 4 probes: about 0.02% of other keys are refused.
		const others = Array.from({ length: 2_000 }, (_, i) => `other:${i}`);
		expect(others.filter((key) => !ledger.servable(key)).length).toBeLessThanOrEqual(5);
	});

	test("frees every record once its eviction succeeds", async () => {
		const ledger = new ExpiryLedger(deleter("resolve"), TTL, DEFAULT_EVICTION_POLICY);
		const keys = Array.from({ length: 50 }, (_, i) => `key-${i}`);
		for (const key of keys) write(ledger, key, true);

		await vi.runAllTimersAsync();

		// A lingering record would be past its deadline, so not servable.
		expect(keys.every((key) => ledger.servable(key))).toBe(true);
		expect(vi.getTimerCount()).toBe(0);
	});
});
