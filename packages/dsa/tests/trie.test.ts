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

import { beforeEach, describe, expect, it } from "vitest";
import { Trie, rabinKarp } from "../src/trie.js";

interface TestData {
	id: string;
	name: string;
}

describe("Trie", () => {
	let trie: Trie<TestData>;

	beforeEach(() => {
		trie = new Trie<TestData>();
	});

	describe("constructor", () => {
		it("creates an empty trie", () => {
			expect(trie.length).toBe(0);
		});

		it("accepts custom options", () => {
			const t = new Trie<string>({ caseInsensitive: false, maxResults: 5 });
			expect(t.length).toBe(0);
		});

		it("throws for invalid maxResults", () => {
			expect(() => new Trie<string>({ maxResults: -1 })).toThrow();
			expect(() => new Trie<string>({ maxResults: 0 })).toThrow();
		});
	});

	describe("insert", () => {
		it("inserts a word with data", () => {
			trie.insert("drone", { id: "1", name: "Drone" });
			expect(trie.length).toBe(1);
		});

		it("silently skips empty string", () => {
			trie.insert("", { id: "1", name: "test" });
			expect(trie.length).toBe(0);
		});

		it("silently skips whitespace-only string", () => {
			trie.insert("   ", { id: "1", name: "test" });
			expect(trie.length).toBe(0);
		});

		it("supports method chaining", () => {
			const result = trie
				.insert("foo", { id: "1", name: "Foo" })
				.insert("bar", { id: "2", name: "Bar" });
			expect(result).toBe(trie);
			expect(trie.length).toBe(2);
		});

		it("updates data for existing word", () => {
			trie.insert("foo", { id: "1", name: "Foo" });
			trie.insert("foo", { id: "2", name: "Foo Updated" });
			expect(trie.length).toBe(1);
			expect(trie.search("foo")?.id).toBe("2");
		});
	});

	describe("insertMany", () => {
		it("inserts multiple entries", () => {
			trie.insertMany([
				["alpha", { id: "1", name: "Alpha" }],
				["beta", { id: "2", name: "Beta" }],
				["gamma", { id: "3", name: "Gamma" }],
			]);
			expect(trie.length).toBe(3);
		});
	});

	describe("search", () => {
		beforeEach(() => {
			trie.insert("drone", { id: "1", name: "Drone" });
			trie.insert("droning", { id: "2", name: "Droning" });
		});

		it("returns data for exact match", () => {
			expect(trie.search("drone")?.id).toBe("1");
		});

		it("returns null for prefix-only match", () => {
			expect(trie.search("dron")).toBeNull();
		});

		it("returns null for non-existent word", () => {
			expect(trie.search("alert")).toBeNull();
		});

		it("is case-insensitive by default", () => {
			expect(trie.search("DRONE")?.id).toBe("1");
		});
	});

	describe("has", () => {
		beforeEach(() => {
			trie.insert("alert", { id: "1", name: "Alert" });
		});

		it("returns true for existing word", () => {
			expect(trie.has("alert")).toBe(true);
		});

		it("returns false for non-existent word", () => {
			expect(trie.has("alarm")).toBe(false);
		});

		it("is case-insensitive by default", () => {
			expect(trie.has("ALERT")).toBe(true);
		});
	});

	describe("startsWith", () => {
		beforeEach(() => {
			trie.insert("alert", { id: "1", name: "Alert" });
			trie.insert("alerting", { id: "2", name: "Alerting" });
		});

		it("returns true for valid prefix", () => {
			expect(trie.startsWith("al")).toBe(true);
			expect(trie.startsWith("alert")).toBe(true);
		});

		it("returns false for non-matching prefix", () => {
			expect(trie.startsWith("xyz")).toBe(false);
		});
	});

	describe("searchByPrefix", () => {
		beforeEach(() => {
			trie.insert("alert", { id: "1", name: "Alert" });
			trie.insert("alerting", { id: "2", name: "Alerting" });
			trie.insert("alarm", { id: "3", name: "Alarm" });
			trie.insert("base", { id: "4", name: "Base" });
		});

		it("returns all words matching prefix", () => {
			const results = trie.searchByPrefix("al");
			expect(results.length).toBe(3);
		});

		it("returns the top-ranked words when the limit is smaller than the match count", () => {
			// Arrange: scores for prefix "a" are ab=1, ac=2, acd=1.
			const ranked = new Trie<TestData>({ caseInsensitive: false });
			ranked.insert("ab", { id: "1", name: "ab" });
			ranked.insert("ac", { id: "2", name: "ac" });
			ranked.insert("acd", { id: "3", name: "acd" });

			// Act
			const results = ranked.searchByPrefix("a", 1);

			// Assert
			expect(results.map((r) => r.word)).toEqual(["ac"]);
		});

		it("does not overflow the stack on a very deep matching chain", () => {
			const deep = new Trie<number>({ caseInsensitive: false });
			deep.insert("a", 1);
			deep.insert(`a${"x".repeat(20_000)}`, 2);

			const results = deep.searchByPrefix("a", 1);

			expect(results.map((r) => r.word)).toEqual(["a"]);
			expect(deep.getAllWords()).toHaveLength(2);
		});

		it("respects limit parameter", () => {
			expect(trie.searchByPrefix("al", 2).length).toBe(2);
		});

		it("returns empty for unknown prefix", () => {
			expect(trie.searchByPrefix("xyz").length).toBe(0);
		});

		it("returns empty for empty prefix", () => {
			expect(trie.searchByPrefix("").length).toBe(0);
		});

		it("results have word, data, and score properties", () => {
			const results = trie.searchByPrefix("al");
			for (const r of results) {
				expect(r).toHaveProperty("word");
				expect(r).toHaveProperty("data");
				expect(r).toHaveProperty("score");
				expect(typeof r.score).toBe("number");
			}
		});
	});

	describe("delete", () => {
		beforeEach(() => {
			trie.insert("foo", { id: "1", name: "Foo" });
			trie.insert("foobar", { id: "2", name: "Foobar" });
		});

		it("deletes words containing astral characters and keeps scores consistent", () => {
			const t = new Trie<number>();
			t.insert("\u{1F600}", 1);
			t.insert("\u{1F600}x", 2);
			t.insert("a\u{1F600}b", 3);
			t.insert("a\u{1F600}c", 4);

			expect(t.delete("\u{1F600}")).toBe(true);
			expect(t.has("\u{1F600}")).toBe(false);
			expect(t.has("\u{1F600}x")).toBe(true);
			expect(t.length).toBe(3);

			expect(t.delete("\u{1F600}x")).toBe(true);
			expect(t.startsWith("\u{1F600}")).toBe(false);
			expect(t.length).toBe(2);

			expect(t.delete("a\u{1F600}b")).toBe(true);
			expect(t.has("a\u{1F600}b")).toBe(false);
			expect(t.has("a\u{1F600}c")).toBe(true);
			expect(t.searchByPrefix("a").map((r) => [r.word, r.score])).toEqual([["a\u{1F600}c", 1]]);
			expect(t.delete("a\u{1F600}b")).toBe(false);
			expect(t.length).toBe(1);
		});

		it("deletes a word", () => {
			trie.delete("foo");
			expect(trie.length).toBe(1);
			expect(trie.search("foo")).toBeNull();
		});

		it("returns false for non-existent word", () => {
			expect(trie.delete("baz")).toBe(false);
		});

		it("returns false for empty string", () => {
			expect(trie.delete("")).toBe(false);
		});

		it("returns true when deleting a word that is a prefix of another word", () => {
			// Arrange: "foo" and "foobar" are both present (see beforeEach).
			// Act
			const deleted = trie.delete("foo");

			// Assert
			expect(deleted).toBe(true);
			expect(trie.has("foo")).toBe(false);
			expect(trie.has("foobar")).toBe(true);
		});

		it("returns true when deleting a leaf word that leaves other words in the trie", () => {
			expect(trie.delete("foobar")).toBe(true);
			expect(trie.has("foo")).toBe(true);
		});

		it("does not corrupt prefix scores when deleting an absent word", () => {
			// Arrange
			const fresh = new Trie<TestData>({ caseInsensitive: false });
			fresh.insert("a", { id: "1", name: "A" });

			// Act: "ab" shares the existing "a" prefix path but was never inserted.
			const deleted = fresh.delete("ab");

			// Assert
			expect(deleted).toBe(false);
			expect(fresh.searchByPrefix("a").map((r) => r.score)).toEqual([1]);
		});

		it("does not corrupt prefix scores on repeated absent deletes", () => {
			const fresh = new Trie<TestData>({ caseInsensitive: false });
			fresh.insert("a", { id: "1", name: "A" });

			fresh.delete("ab");
			fresh.delete("ab");

			expect(fresh.searchByPrefix("a")[0]?.score).toBe(1);
			expect(fresh.length).toBe(1);
		});
	});

	describe("clear", () => {
		it("removes all words", () => {
			trie.insert("foo", { id: "1", name: "Foo" });
			trie.clear();
			expect(trie.length).toBe(0);
			expect(trie.has("foo")).toBe(false);
		});
	});

	describe("getAllWords", () => {
		it("returns all inserted words", () => {
			trie.insert("alpha", { id: "1", name: "Alpha" });
			trie.insert("beta", { id: "2", name: "Beta" });
			const words = trie.getAllWords();
			expect(words.length).toBe(2);
		});
	});

	describe("case sensitivity", () => {
		it("is case-insensitive by default", () => {
			trie.insert("Drone", { id: "1", name: "Drone" });
			expect(trie.search("drone")).not.toBeNull();
			expect(trie.search("DRONE")).not.toBeNull();
		});

		it("is case-sensitive when configured", () => {
			const cs = new Trie<TestData>({ caseInsensitive: false });
			cs.insert("Drone", { id: "1", name: "Drone" });
			expect(cs.search("Drone")).not.toBeNull();
			expect(cs.search("drone")).toBeNull();
		});
	});
});

describe("rabinKarp", () => {
	it("finds matches when text or pattern contains characters below 'a'", () => {
		// Arrange / Act / Assert
		expect(rabinKarp("aAa", "Aa")).toEqual([1]);
		expect(rabinKarp("Hello, World", "World")).toEqual([7]);
		expect(rabinKarp("a b a b", " b")).toEqual([1, 5]);
		expect(rabinKarp("x\u{FFFF}y\u{FFFF}", "\u{FFFF}")).toEqual([1, 3]);
	});

	it("finds single match", () => {
		expect(rabinKarp("hello world", "world")).toEqual([6]);
	});

	it("finds multiple matches", () => {
		expect(rabinKarp("ababab", "ab")).toEqual([0, 2, 4]);
	});

	it("returns empty for no match", () => {
		expect(rabinKarp("hello", "xyz")).toEqual([]);
	});

	it("handles pattern longer than text", () => {
		expect(rabinKarp("hi", "hello")).toEqual([]);
	});
});

describe("Trie duplicate inserts and null data (round 2)", () => {
	it("does not inflate prefix scores when an existing word is re-inserted", () => {
		// Arrange
		const trie = new Trie<number>({ caseInsensitive: false });
		trie.insert("a", 1);

		// Act
		trie.insert("a", 1);

		// Assert
		expect(trie.length).toBe(1);
		expect(trie.searchByPrefix("a").map((r) => r.score)).toEqual([1]);
	});

	it("updates the stored data on re-insert and keeps frequencies symmetric with delete", () => {
		// Arrange
		const trie = new Trie<number>({ caseInsensitive: false });
		trie.insert("ab", 1);
		trie.insert("ac", 2);

		// Act
		trie.insert("ab", 10);
		trie.insert("ab", 11);
		trie.delete("ab");

		// Assert
		expect(trie.search("ab")).toBeNull();
		expect(trie.searchByPrefix("a")).toEqual([{ word: "ac", data: 2, score: 1 }]);
	});

	it("lists words stored with null data in getAllWords and searchByPrefix", () => {
		// Arrange
		const trie = new Trie<number | null>({ caseInsensitive: false });
		trie.insert("a", null);
		trie.insert("ab", 2);

		// Act
		const all = trie.getAllWords().sort((x, y) => x.word.localeCompare(y.word));
		const byPrefix = trie.searchByPrefix("a");

		// Assert
		expect(trie.length).toBe(2);
		expect(trie.has("a")).toBe(true);
		expect(all).toEqual([
			{ word: "a", data: null },
			{ word: "ab", data: 2 },
		]);
		expect(byPrefix.map((r) => r.word).sort()).toEqual(["a", "ab"]);
	});
});

describe("Trie.searchByPrefix bounded top-N (round 2)", () => {
	it("matches a full stable sort for every limit, including ties", () => {
		// Arrange
		const trie = new Trie<number>({ caseInsensitive: false });
		const words = ["pa", "pb", "pc", "pca", "pcb", "pcc", "pd", "pda", "pe", "pf", "pfa", "pfb"];
		words.forEach((w, i) => trie.insert(w, i));
		const full = trie.searchByPrefix("p", 1000);

		// Act / Assert
		expect(full).toHaveLength(words.length);
		for (let limit = 1; limit <= words.length + 2; limit++) {
			expect(trie.searchByPrefix("p", limit)).toEqual(full.slice(0, limit));
		}
		const scores = full.map((r) => r.score);
		expect(scores).toEqual([...scores].sort((a, b) => b - a));
	});

	it("agrees with a reference stable sort on a larger deterministic corpus", () => {
		// Arrange: a seeded LCG keeps the corpus deterministic.
		let state = 12345;
		const next = (): number => {
			state = (Math.imul(state, 1103515245) + 12345) >>> 0;
			return state;
		};
		const trie = new Trie<number>({ caseInsensitive: false });
		for (let i = 0; i < 400; i++) {
			const len = 1 + (next() % 6);
			let word = "k";
			for (let c = 0; c < len; c++) word += String.fromCharCode(97 + (next() % 4));
			trie.insert(word, i);
		}
		const reference = trie.searchByPrefix("k", 10_000);

		// Act / Assert
		for (const limit of [1, 2, 3, 7, 25, 100, 399]) {
			expect(trie.searchByPrefix("k", limit)).toEqual(reference.slice(0, limit));
		}
		expect(reference.map((r) => r.score)).toEqual(
			[...reference.map((r) => r.score)].sort((a, b) => b - a),
		);
	});
});
