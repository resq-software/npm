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

import { describe, expect, it } from "vitest";
import { Graph } from "../src/graph.js";

/** Deterministic LCG so the random graphs are reproducible. */
const makeRng = (seed: number) => {
	let s = seed;
	return () => {
		s = (s * 1664525 + 1013904223) >>> 0;
		return s / 2 ** 32;
	};
};

const randomGraph = (n: number, degree: number, directed: boolean, seed: number): Graph<number> => {
	const rnd = makeRng(seed);
	const g = new Graph<number>({ directed });
	for (let i = 0; i < n; i++) g.addVertex(i);
	for (let i = 0; i < n; i++) {
		for (let k = 0; k < degree; k++) {
			g.addEdge(i, Math.floor(rnd() * n), 1 + Math.floor(rnd() * 100));
		}
	}
	return g;
};

/** Reference Bellman-Ford distance from `start`, independent of the heap code. */
const referenceDistances = (g: Graph<number>, start: number): Map<number, number> => {
	const dist = new Map<number, number>();
	for (const v of g.getVertices()) dist.set(v, Number.POSITIVE_INFINITY);
	dist.set(start, 0);
	for (let round = 0; round < g.vertexCount; round++) {
		let changed = false;
		for (const v of g.getVertices()) {
			const dv = dist.get(v) ?? Number.POSITIVE_INFINITY;
			for (const e of g.getNeighbors(v)) {
				if (dv + e.weight < (dist.get(e.target) ?? Number.POSITIVE_INFINITY)) {
					dist.set(e.target, dv + e.weight);
					changed = true;
				}
			}
		}
		if (!changed) break;
	}
	return dist;
};

/** Recursive reference DFS (small inputs only) used to pin visit order. */
const referenceDfs = (g: Graph<number>, start: number) => {
	const vertices: number[] = [];
	const parents = new Map<number, number | null>([[start, null]]);
	const distances = new Map<number, number>();
	const visited = new Set<number>();
	const walk = (v: number, depth: number): void => {
		visited.add(v);
		vertices.push(v);
		distances.set(v, depth);
		for (const e of g.getNeighbors(v)) {
			if (!visited.has(e.target)) {
				parents.set(e.target, v);
				walk(e.target, depth + 1);
			}
		}
	};
	walk(start, 0);
	return { vertices, parents, distances };
};

describe("Graph at scale", () => {
	describe("dfs depth", () => {
		it("traverses a 200k-vertex chain without overflowing the stack", () => {
			const n = 200_000;
			const g = new Graph<number>();
			for (let i = 0; i < n - 1; i++) g.addEdge(i, i + 1);
			const result = g.dfs(0);
			expect(result.vertices.length).toBe(n);
			expect(result.vertices[n - 1]).toBe(n - 1);
			expect(result.distances.get(n - 1)).toBe(n - 1);
			expect(result.parents.get(n - 1)).toBe(n - 2);
			expect(result.parents.get(0)).toBeNull();
		});

		it("keeps the recursive visit order, parents and depths on random graphs", () => {
			for (const directed of [true, false]) {
				for (let seed = 1; seed <= 20; seed++) {
					const g = randomGraph(60, 2, directed, seed);
					const got = g.dfs(0);
					const want = referenceDfs(g, 0);
					expect(got.vertices).toEqual(want.vertices);
					expect([...got.parents]).toEqual([...want.parents]);
					expect([...got.distances]).toEqual([...want.distances]);
				}
			}
		});
	});

	describe("findShortestPath / astar", () => {
		it("matches Bellman-Ford distances on random graphs", () => {
			for (let seed = 1; seed <= 10; seed++) {
				const g = randomGraph(120, 3, seed % 2 === 0, seed);
				const ref = referenceDistances(g, 0);
				for (const target of [1, 17, 63, 119]) {
					const expected = ref.get(target) ?? Number.POSITIVE_INFINITY;
					const dj = g.findShortestPath(0, target);
					expect(dj.distance).toBe(expected);
					expect(dj.found).toBe(expected !== Number.POSITIVE_INFINITY);
					const as = g.astar(0, target, () => 0);
					if (expected === Number.POSITIVE_INFINITY) expect(as).toBeNull();
					else {
						expect(as?.cost).toBe(expected);
						expect(as?.path[0]).toBe(0);
						expect(as?.path.at(-1)).toBe(target);
					}
				}
			}
		});

		it("runs Dijkstra on 40k vertices in heap time, not quadratic time", () => {
			const g = randomGraph(40_000, 4, false, 7);
			const start = performance.now();
			const result = g.findShortestPath(0, 39_999);
			const elapsed = performance.now() - start;
			expect(result.found).toBe(true);
			// The sort-per-pop implementation took about 24s here.
			expect(elapsed).toBeLessThan(4000);
		});

		it("runs A* on 40k vertices in heap time, not quadratic time", () => {
			const g = randomGraph(40_000, 4, false, 7);
			const start = performance.now();
			const result = g.astar(0, 39_999, () => 0);
			const elapsed = performance.now() - start;
			expect(result).not.toBeNull();
			// The sort-per-pop implementation took about 16s here.
			expect(elapsed).toBeLessThan(4000);
		});

		it("A* re-opens a vertex when an inconsistent heuristic finds a cheaper route", () => {
			const g = new Graph<string>();
			g.addEdge("S", "A", 1);
			g.addEdge("S", "B", 2);
			g.addEdge("B", "A", 0.5);
			g.addEdge("A", "T", 10);
			const h: Record<string, number> = { S: 0, A: 0, B: 0, T: 0 };
			const result = g.astar("S", "T", (v) => h[v] ?? 0);
			expect(result?.cost).toBe(11);
		});
	});

	describe("queue-based traversals", () => {
		it("bfs, topologicalSort and getConnectedComponents handle 300k vertices", () => {
			const n = 300_000;
			const g = new Graph<number>();
			for (let i = 0; i < n - 1; i++) g.addEdge(i, i + 1);
			const start = performance.now();
			expect(g.bfs(0).vertices.length).toBe(n);
			expect(g.topologicalSort()?.length).toBe(n);
			expect(g.getConnectedComponents().length).toBe(1);
			// shift()-based queues made each of these several times slower.
			expect(performance.now() - start).toBeLessThan(6000);
		});
	});
});
