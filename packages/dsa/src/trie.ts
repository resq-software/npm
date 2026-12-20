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
 * @fileoverview Trie (prefix tree) for efficient prefix-based search with
 * generic data storage, plus a standalone Rabin-Karp substring matcher.
 * Provides O(k) lookup where k is the prefix length.
 *
 * @module @resq-systems/dsa/trie
 */

import {
	TrieInsertSchema,
	type TrieOptions,
	TrieOptionsSchema,
	TrieSearchSchema,
	validateSafe,
} from "./schemas.js";

//#region Types

/**
 * Represents a node in the Trie
 * @template T - Type of data stored at word endings
 */
interface TrieNode<T> {
	/** Child nodes mapped by character */
	children: Map<string, TrieNode<T>>;
	/** Whether this node marks the end of a word */
	isEndOfWord: boolean;
	/** Data associated with the word (if end of word) */
	data: T | null;
	/** Number of words passing through this node (for ranking) */
	frequency: number;
}

/**
 * Search result with relevance score
 * @template T - Type of stored data
 */
export interface TrieSearchResult<T> {
	/** The matched word */
	word: string;
	/** Associated data */
	data: T;
	/** Relevance score based on frequency */
	score: number;
}

// Re-export TrieOptions from schemas for consumers
export type { TrieOptions };

/**
 * Bounded top-N selector for prefix search. Keeps the `limit` best results in a
 * binary heap whose root is the current worst, so selecting from `M` matches
 * costs `O(M log limit)` time and `O(limit)` memory. Ordering is identical to a
 * stable full sort by descending score: ties keep traversal (DFS) order.
 */
class TopResults<T> {
	private readonly heap: Array<{ result: TrieSearchResult<T>; seq: number }> = [];
	private seq = 0;

	constructor(private readonly limit: number) {}

	/** `true` when `a` ranks strictly worse than `b` (lower score, or later on a tie). */
	private static isWorse<U>(
		a: { result: TrieSearchResult<U>; seq: number },
		b: { result: TrieSearchResult<U>; seq: number },
	): boolean {
		return a.result.score < b.result.score || (a.result.score === b.result.score && a.seq > b.seq);
	}

	offer(result: TrieSearchResult<T>): void {
		const entry = { result, seq: this.seq++ };
		if (this.limit <= 0) return;
		if (this.heap.length < this.limit) {
			this.heap.push(entry);
			this.siftUp(this.heap.length - 1);
		} else if (TopResults.isWorse(this.heap[0]!, entry)) {
			this.heap[0] = entry;
			this.siftDown(0);
		}
	}

	toSorted(): TrieSearchResult<T>[] {
		return [...this.heap]
			.sort((a, b) => b.result.score - a.result.score || a.seq - b.seq)
			.map((e) => e.result);
	}

	private siftUp(start: number): void {
		let i = start;
		while (i > 0) {
			const parent = (i - 1) >> 1;
			// The root holds the worst entry, so bubble up while `i` is worse.
			if (!TopResults.isWorse(this.heap[i]!, this.heap[parent]!)) break;
			[this.heap[parent], this.heap[i]] = [this.heap[i]!, this.heap[parent]!];
			i = parent;
		}
	}

	private siftDown(start: number): void {
		let i = start;
		const n = this.heap.length;
		for (;;) {
			let worst = i;
			const l = 2 * i + 1;
			const r = l + 1;
			if (l < n && TopResults.isWorse(this.heap[l]!, this.heap[worst]!)) worst = l;
			if (r < n && TopResults.isWorse(this.heap[r]!, this.heap[worst]!)) worst = r;
			if (worst === i) return;
			[this.heap[worst], this.heap[i]] = [this.heap[i]!, this.heap[worst]!];
			i = worst;
		}
	}
}

//#endregion

//#region Public API

/**
 * Trie (Prefix Tree) for efficient prefix-based autocomplete
 *
 * Time Complexity:
 * - insert: O(k) where k is word length
 * - search: O(k) for exact match
 * - startsWith: O(k + m) where m is number of results
 * - delete: O(k)
 *
 * Space Complexity: O(ALPHABET_SIZE * k * n) where n is number of words
 *
 * @template T - Type of data stored with each word
 *
 * @example
 * ```ts
 * const trie = new Trie<{ id: string }>();
 * trie.insert('hello', { id: '1' });
 * const results = trie.searchByPrefix('hel');
 * ```
 */
export class Trie<T> {
	private root: TrieNode<T>;
	private readonly caseInsensitive: boolean;
	private readonly maxResults: number;
	private size: number;

	/**
	 * Creates a new Trie instance.
	 *
	 * @param options - Configuration options.
	 * @throws {Error} If options validation fails.
	 */
	constructor(options: TrieOptions = {}) {
		const validation = validateSafe(TrieOptionsSchema, options);
		if (!validation.success) {
			throw new Error(`Invalid Trie options: ${validation.error}`);
		}
		const validatedOptions = validation.data;

		this.root = this.createNode();
		this.caseInsensitive = validatedOptions.caseInsensitive ?? true;
		this.maxResults = validatedOptions.maxResults ?? 10;
		this.size = 0;
	}

	private createNode(): TrieNode<T> {
		return { children: new Map(), isEndOfWord: false, data: null, frequency: 0 };
	}

	private normalizeKey(key: string): string {
		return this.caseInsensitive ? key.toLowerCase() : key;
	}

	/**
	 * Inserts a word with associated data into the Trie. Invalid (empty) words
	 * are silently ignored rather than throwing.
	 *
	 * Re-inserting an existing word replaces its stored data but does **not**
	 * change `length` or any prefix score: only a new word increments the
	 * frequencies along its path, mirroring {@link Trie.delete}, which decrements
	 * them once. `null` is a valid payload when `T` includes it; the word is
	 * still counted, found by {@link Trie.has}, and listed by
	 * {@link Trie.getAllWords} / {@link Trie.searchByPrefix} (note
	 * {@link Trie.search} returns `null` both for absent words and `null` data,
	 * so use `has` to tell them apart).
	 *
	 * @returns This Trie instance, for chaining.
	 */
	insert(word: string, data: T): this {
		const validation = validateSafe(TrieInsertSchema, { word: word?.trim() || "" });
		if (!validation.success) return this;

		const normalizedWord = this.normalizeKey(validation.data.word);
		let current = this.root;
		const path: TrieNode<T>[] = [];

		for (const char of normalizedWord) {
			let next = current.children.get(char);
			if (!next) {
				next = this.createNode();
				current.children.set(char, next);
			}
			current = next;
			path.push(current);
		}

		// Only a NEW word counts towards prefix frequencies, so re-inserting an
		// existing word never inflates scores and insert/delete stay symmetric.
		if (!current.isEndOfWord) {
			for (const node of path) node.frequency++;
			this.size++;
		}
		current.isEndOfWord = true;
		current.data = data;

		return this;
	}

	/**
	 * Bulk-inserts multiple `[word, data]` entries.
	 *
	 * @returns This Trie instance, for chaining.
	 */
	insertMany(entries: Array<[string, T]>): this {
		for (const [word, data] of entries) {
			this.insert(word, data);
		}
		return this;
	}

	/**
	 * Searches for an exact word match.
	 *
	 * @returns The associated data, or `null` if the word is not present.
	 */
	search(word: string): T | null {
		const node = this.findNode(word);
		return node?.isEndOfWord ? node.data : null;
	}

	/**
	 * Checks whether an exact word exists in the Trie.
	 */
	has(word: string): boolean {
		const node = this.findNode(word);
		return node?.isEndOfWord ?? false;
	}

	/**
	 * Checks whether any stored word starts with the given prefix.
	 */
	startsWith(prefix: string): boolean {
		return this.findNode(prefix) !== null;
	}

	/**
	 * Finds all words starting with the given prefix, ranked by frequency.
	 *
	 * Cost: `O(S log limit)` time, where `S` is the number of nodes in the
	 * prefix's subtree. The top `limit` results are kept in a bounded heap
	 * (`O(limit)` result storage) rather than sorting every match; the
	 * traversal itself is iterative, with an explicit stack bounded by the
	 * subtree's branching (not by call-stack depth), so deep keys are safe. Ties keep traversal
	 * order, identical to a stable full sort.
	 *
	 * @param prefix - The prefix to search for.
	 * @param limit - Maximum number of results. Defaults to the `maxResults`
	 *   constructor option.
	 * @returns Search results sorted by descending relevance score.
	 */
	searchByPrefix(prefix: string, limit?: number): TrieSearchResult<T>[] {
		const validation = validateSafe(TrieSearchSchema, {
			prefix: prefix?.trim() || "",
			limit,
		});
		if (!validation.success) return [];

		const maxCount = validation.data.limit ?? this.maxResults;
		const normalizedPrefix = this.normalizeKey(validation.data.prefix);

		if (!normalizedPrefix) return [];

		const prefixNode = this.findNode(prefix);
		if (!prefixNode) return [];

		// Visit every match (truncating during traversal would pick an arbitrary
		// DFS-order subset) but retain only the best `maxCount` in a bounded heap.
		const top = new TopResults<T>(maxCount);
		this.collectWords(prefixNode, normalizedPrefix, (word, data, score) =>
			top.offer({ word, data, score }),
		);

		return top.toSorted();
	}

	/**
	 * Deletes a word from the Trie, pruning now-empty nodes.
	 *
	 * @returns `true` if the word existed and was deleted.
	 */
	delete(word: string): boolean {
		const normalizedWord = this.normalizeKey(word.trim());
		if (!normalizedWord) return false;
		return this.deleteRecursive(this.root, Array.from(normalizedWord), 0).removed;
	}

	/**
	 * Returns the number of words in the Trie.
	 */
	get length(): number {
		return this.size;
	}

	/**
	 * Clears all words from the Trie.
	 */
	clear(): void {
		this.root = this.createNode();
		this.size = 0;
	}

	/**
	 * Gets every word in the Trie with its associated data, unordered.
	 */
	getAllWords(): Array<{ word: string; data: T }> {
		const results: Array<{ word: string; data: T }> = [];
		this.collectWords(this.root, "", (word, data) => results.push({ word, data }));
		return results;
	}

	// Private helpers.

	private findNode(word: string): TrieNode<T> | null {
		const normalizedWord = this.normalizeKey(word.trim());
		if (!normalizedWord) return null;

		let current = this.root;
		for (const char of normalizedWord) {
			const next = current.children.get(char);
			if (!next) return null;
			current = next;
		}
		return current;
	}

	/**
	 * Visits every stored word at or below `node` in depth-first, insertion
	 * order. Iterative (explicit stack) so a very deep chain of nodes cannot
	 * exhaust the native call stack.
	 */
	private collectWords(
		node: TrieNode<T>,
		currentWord: string,
		visit: (word: string, data: T, score: number) => void,
	): void {
		const stack: Array<{ node: TrieNode<T>; word: string }> = [{ node, word: currentWord }];
		for (let frame = stack.pop(); frame !== undefined; frame = stack.pop()) {
			// A word is marked by `isEndOfWord`, never by `data !== null`: `null` is a
			// legal payload when `T` includes it, and `length`/`has` already count it.
			if (frame.node.isEndOfWord) {
				visit(frame.word, frame.node.data as T, frame.node.frequency);
			}
			// Push children reversed so they pop in map (insertion) order.
			const children = Array.from(frame.node.children);
			for (let i = children.length - 1; i >= 0; i--) {
				const [char, child] = children[i]!;
				stack.push({ node: child, word: frame.word + char });
			}
		}
	}

	/**
	 * Removes the word spelled by `chars[index..]` below `node`. Works on a
	 * code-point array so it walks exactly the same edges as `insert` and
	 * `findNode` (which iterate by code point), including astral characters.
	 *
	 * @returns `removed` — whether a stored word was actually deleted — and
	 *   `prune` — whether `node` is now empty and its parent should drop it.
	 */
	private deleteRecursive(
		node: TrieNode<T>,
		chars: readonly string[],
		index: number,
	): { removed: boolean; prune: boolean } {
		if (index === chars.length) {
			if (!node.isEndOfWord) return { removed: false, prune: false };
			node.isEndOfWord = false;
			node.data = null;
			this.size--;
			return { removed: true, prune: node.children.size === 0 };
		}

		const char = chars[index];
		if (char === undefined) return { removed: false, prune: false };

		const childNode = node.children.get(char);
		if (!childNode) return { removed: false, prune: false };

		const result = this.deleteRecursive(childNode, chars, index + 1);
		if (!result.removed) return { removed: false, prune: false };

		if (result.prune) {
			node.children.delete(char);
			return { removed: true, prune: !node.isEndOfWord && node.children.size === 0 };
		}

		// Only decrement prefix frequencies when a word was really removed.
		childNode.frequency--;
		return { removed: true, prune: false };
	}
}

//#endregion

//#region Rabin-Karp String Search

/**
 * Finds all occurrences of a pattern in text using the Rabin-Karp rolling hash
 * algorithm. Matching is exact and case-sensitive.
 *
 * @param text - The text to search in.
 * @param pattern - The pattern to search for.
 * @returns The zero-based starting indices of every occurrence, in ascending
 *   order. Returns an empty array when `pattern` is empty or longer than
 *   `text` — the sentinel for "no matches".
 */
export function rabinKarp(text: string, pattern: string): number[] {
	const n = text.length;
	const m = pattern.length;
	const matches: number[] = [];
	if (m > n || m === 0) return matches;

	const BASE = 31;
	const MOD = 1_000_000_007;
	const pow = Array.from({ length: m }, () => 0);
	pow[0] = 1;
	for (let i = 1; i < m; i++) pow[i] = (pow[i - 1]! * BASE) % MOD;

	// Digits are always >= 1 so every intermediate value stays non-negative and
	// the window hash and pattern hash live in the same residue class [0, MOD).
	const cv = (s: string, i: number) => s.charCodeAt(i) + 1;

	let patHash = 0;
	let winHash = 0;
	for (let i = 0; i < m; i++) {
		patHash = (patHash + cv(pattern, i) * pow[m - 1 - i]!) % MOD;
		winHash = (winHash + cv(text, i) * pow[m - 1 - i]!) % MOD;
	}
	if (winHash === patHash && text.slice(0, m) === pattern) matches.push(0);

	for (let i = 1; i <= n - m; i++) {
		winHash = (winHash - ((cv(text, i - 1) * pow[m - 1]!) % MOD) + MOD) % MOD;
		winHash = (winHash * BASE + cv(text, i + m - 1)) % MOD;
		if (winHash === patHash && text.slice(i, i + m) === pattern) matches.push(i);
	}
	return matches;
}
//#endregion
