#!/usr/bin/env node
/**
 *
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
 *
 */

/**
 * @fileoverview Self-test for the repo-local Biome GritQL plugins in `biome-plugins/`.
 *
 * Biome reports a plugin that stops matching exactly like a plugin with nothing to
 * report, so an engine upgrade could switch a rule off without anyone noticing.
 * This script runs every rule, on its own, against snippets that must be flagged and
 * snippets that must not, in a throwaway directory with a minimal config. It also
 * checks that the root `biome.json` registers every rule file and nothing else.
 *
 * Exits 0 when every expectation holds, 1 otherwise. Run it with
 * `node scripts/check-biome-plugins.mjs`; the root `lint` script and CI run it too.
 *
 * @module scripts/check-biome-plugins
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";

//#region Constants

const REPO_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const PLUGIN_DIR = join(REPO_ROOT, "biome-plugins");
const BIOME_BIN = join(REPO_ROOT, "node_modules", ".bin", "biome");

/** Code points below this are C0 control characters. */
const FIRST_PRINTABLE_CODE = 0x20;

/**
 * Snippets per rule. Each `invalid` snippet must produce exactly one diagnostic from
 * that rule; each `valid` snippet must produce none. Every rule ends its `valid` list
 * with a suppressed hit, which pins the suppression name to the file name.
 *
 * @type {Record<string, { invalid: string[]; valid: string[] }>}
 */
const CASES = {
	"no-alias-imports": {
		invalid: [
			'import { foo as bar } from "./foo.js";\nexport { bar };',
			'import type { Foo as Bar } from "../types.js";\nexport type { Bar };',
			'import { type Foo as Bar, baz } from "./foo.js";\nexport type { Bar };\nexport { baz };',
			'import Def, { x as y } from "./def.js";\nexport { Def, y };',
			'import {\n\tfirst,\n\tsecond as other,\n} from "@resq-systems/helpers";\nexport { first, other };',
			'import { evaluate as run } from "@resq-systems/math/evaluate";\nexport { run };',
			'import { default as Def, x as y } from "./def.js";\nexport { Def, y };',
			'import { b as c } from "./x.js"; /* from "node:y" */\nexport { c };',
		],
		valid: [
			'import { foo } from "./foo.js";\nexport { foo };',
			'import { readFile as read } from "node:fs/promises";\nexport { read };',
			'import { z as zod } from "zod";\nexport { zod };',
			'import { a as b } from "lib-with-./dot";\nexport { b };',
			'export { foo as bar } from "./foo.js";',
			'import * as helpers from "./helpers.js";\nexport { helpers };',
			'import { foo as foo } from "./foo.js";\nexport { foo };',
			'import { default as Def } from "./def.js";\nexport { Def };',
			'import { c as d } from "node:fs"; /* from "./y.js" */\nexport { d };',
			'// biome-ignore lint/plugin/no-alias-imports: fixture pins the suppression name.\nimport { foo as bar } from "./foo.js";\nexport { bar };',
		],
	},
	"no-char-splits": {
		invalid: [
			'declare const name: string;\nexport const chars = name.split("");',
			"declare const name: string;\nexport const chars = name.split('');",
			"declare const name: string;\nexport const chars = name.split(``);",
			'export const chars = "abc".split("");',
			'declare const name: string | undefined;\nexport const chars = name?.split("");',
			'declare const name: string;\nexport const chars = name.split("", 3);',
		],
		valid: [
			'declare const name: string;\nexport const words = name.split(" ");',
			'declare const name: string;\nexport const parts = name.split(",");',
			'declare const name: string;\nexport const parts = name.split(",", 2);',
			"declare const name: string;\nexport const parts = name.split(/,/);",
			"declare const name: string;\nexport const chars = Array.from(name);",
			'declare const name: string;\n// biome-ignore lint/plugin/no-char-splits: fixture pins the suppression name.\nexport const chars = name.split("");',
		],
	},
	"no-json-clones": {
		invalid: [
			"declare const state: object;\nexport const copy = JSON.parse(JSON.stringify(state));",
			"interface State { a: number }\ndeclare const state: State;\nexport const copy = JSON.parse(JSON.stringify(state)) as State;",
			"declare const state: object;\nexport const copy = JSON.parse(JSON.stringify(state, null, 2));",
			'declare const state: object;\nexport const copy = JSON.parse(JSON.stringify(state, undefined, "\\t"));',
			"export const copy = JSON.parse(JSON.stringify({ a: 1, b: [2, 3] }));",
		],
		valid: [
			"declare const state: object;\nexport const copy = structuredClone(state);",
			"declare const text: string;\nexport const value = JSON.parse(text);",
			"declare const state: object;\nexport const text = JSON.stringify(state);",
			'declare const state: object;\nexport const copy = JSON.parse(JSON.stringify(state, ["id"]));',
			"declare const state: object;\nexport const copy = JSON.parse(JSON.stringify(state, (_key, value) => value));",
			"declare const state: object;\nexport const copy = JSON.parse(JSON.stringify(state), (_key, value) => value);",
			"declare const text: string;\nexport const normalized = JSON.stringify(JSON.parse(text));",
			"declare const state: object;\n// biome-ignore lint/plugin/no-json-clones: fixture pins the suppression name.\nexport const copy = JSON.parse(JSON.stringify(state));",
		],
	},
	"no-queue-shifts": {
		invalid: [
			"declare const queue: number[];\nexport const next = queue.shift();",
			"declare const waiters: { resolve(): void }[];\nwaiters.shift()?.resolve();",
			"export class Box {\n\t#queue: number[] = [];\n\ttake() {\n\t\treturn this.#queue.shift();\n\t}\n}",
			"export class Box {\n\tprivate queue: number[] = [];\n\ttake() {\n\t\treturn this.queue.shift();\n\t}\n}",
			"declare const queue: number[] | undefined;\nexport const next = queue?.shift();",
			"declare const queue: number[];\nexport const next = queue.shift?.();",
		],
		valid: [
			"declare const queue: number[];\nexport const last = queue.pop();",
			"declare const queue: number[];\nqueue.unshift(1);",
			"declare const queue: number[];\nlet head = 0;\nexport const next = queue[head++];",
			"declare const queue: number[];\nexport const first = queue[0];",
			"declare const queue: number[];\n// biome-ignore lint/plugin/no-queue-shifts: fixture pins the suppression name.\nexport const next = queue.shift();",
		],
	},
	"no-sort-for-extremes": {
		invalid: [
			"declare const list: number[];\nexport const min = list.sort((a, b) => a - b)[0];",
			"declare const list: number[];\nexport const min = list.toSorted()[0];",
			"declare const list: number[];\nexport const max = list.sort((a, b) => a - b).at(-1);",
			"declare const list: number[];\nexport const min = list.toSorted((a, b) => a - b).at(0);",
			"declare const list: number[];\nexport const max = list.sort((a, b) => a - b)[list.length - 1];",
			"declare const list: number[];\nexport const max = list.sort().pop();",
			"declare const list: number[];\nexport const min = [...list].sort((a, b) => a - b)[0];",
			"declare const list: number[] | undefined;\nexport const min = list?.sort()[0];",
			"declare const list: number[];\nexport const min = (list.sort())[0];",
			"export class Box {\n\titems: number[] = [];\n\tmax() {\n\t\treturn this.items.sort()[this.items.length - 1];\n\t}\n}",
		],
		valid: [
			"declare const list: number[];\nlist.sort((a, b) => a - b);",
			"declare const list: number[];\nexport const second = list.sort((a, b) => a - b)[1];",
			"declare const list: number[];\ndeclare const other: number[];\nexport const item = list.sort()[other.length - 1];",
			"declare const list: number[];\nexport const nextToLast = list.sort()[list.length - 2];",
			"declare const list: number[];\nexport const second = list.toSorted((a, b) => a - b).at(1);",
			"declare const list: number[];\nexport const top = list.toSorted((a, b) => b - a).slice(0, 3);",
			"declare const list: number[];\nexport const first = list[0];",
			"declare const list: number[];\nexport const min = Math.min(...list);",
			"declare const list: number[];\n// biome-ignore lint/plugin/no-sort-for-extremes: fixture pins the suppression name.\nexport const min = list.toSorted()[0];",
		],
	},
};

//#endregion

//#region Helpers

/**
 * Whether `text` holds a C0 control character. A plugin message containing one was
 * mis-escaped by the GritQL engine (a `\"` in the message string does that).
 *
 * @param {string} text - The diagnostic message.
 * @returns {boolean} `true` if any UTF-16 code unit is below U+0020.
 */
function hasControlCharacter(text) {
	for (let index = 0; index < text.length; index++) {
		if (text.charCodeAt(index) < FIRST_PRINTABLE_CODE) return true;
	}
	return false;
}

/**
 * Reads the file path out of a diagnostic location, whose shape varies across the
 * experimental JSON reporter's versions.
 *
 * @param {unknown} location - The diagnostic's `location` field.
 * @returns {string | undefined} The reported path, if any.
 */
function diagnosticPath(location) {
	if (location === null || typeof location !== "object") return undefined;
	const { path } = /** @type {{ path?: unknown }} */ (location);
	if (typeof path === "string") return path;
	if (path !== null && typeof path === "object" && "file" in path) {
		const { file } = /** @type {{ file?: unknown }} */ (path);
		return typeof file === "string" ? file : undefined;
	}
	return undefined;
}

/**
 * Lints every snippet in `dir` with only `pluginPath` enabled.
 *
 * @param {string} dir - Throwaway directory holding the snippets and the config.
 * @param {string} pluginPath - Absolute path of the `.grit` file under test.
 * @returns {{ diagnostics: Array<Record<string, unknown>>; failure?: string }}
 *   The parsed diagnostics, or a description of why Biome could not report them.
 */
function lintWithPlugin(dir, pluginPath) {
	const config = {
		root: true,
		vcs: { enabled: false },
		files: { ignoreUnknown: true },
		formatter: { enabled: false },
		assist: { enabled: false },
		linter: { enabled: true, rules: { recommended: false } },
		plugins: [pluginPath],
	};
	writeFileSync(join(dir, "biome.json"), `${JSON.stringify(config, null, "\t")}\n`);
	const result = spawnSync(
		BIOME_BIN,
		["lint", "--reporter=json", "--max-diagnostics=none", `--config-path=${dir}`, "."],
		{ cwd: dir, encoding: "utf8" },
	);
	if (result.error) return { diagnostics: [], failure: result.error.message };
	try {
		const report = JSON.parse(result.stdout);
		return { diagnostics: Array.isArray(report.diagnostics) ? report.diagnostics : [] };
	} catch {
		const detail = `${result.stdout}\n${result.stderr}`.trim().slice(0, 2000);
		return { diagnostics: [], failure: `Biome exited ${result.status}:\n${detail}` };
	}
}

/**
 * Runs one rule against its snippets and returns the expectations it broke.
 *
 * @param {string} rule - Rule name, which is also the `.grit` file's base name.
 * @param {{ invalid: string[]; valid: string[] }} cases - The rule's snippets.
 * @returns {string[]} One message per broken expectation; empty when the rule passes.
 */
function checkRule(rule, cases) {
	const dir = mkdtempSync(join(tmpdir(), `biome-plugin-${rule}-`));
	try {
		/** @type {Map<string, { code: string; expected: number }>} */
		const files = new Map();
		cases.invalid.forEach((code, index) => {
			files.set(`invalid-${index}.ts`, { code, expected: 1 });
		});
		cases.valid.forEach((code, index) => {
			files.set(`valid-${index}.ts`, { code, expected: 0 });
		});
		for (const [name, { code }] of files) writeFileSync(join(dir, name), `${code}\n`);

		const { diagnostics, failure } = lintWithPlugin(dir, join(PLUGIN_DIR, `${rule}.grit`));
		if (failure) return [`${rule}: ${failure}`];

		const problems = [];
		/** @type {Map<string, number>} */
		const counts = new Map();
		for (const diagnostic of diagnostics) {
			const file = basename(diagnosticPath(diagnostic.location) ?? "");
			const message = String(diagnostic.message ?? diagnostic.description ?? "");
			if (diagnostic.category !== "plugin") {
				if (diagnostic.severity === "error" || diagnostic.severity === "fatal") {
					problems.push(`${rule}: ${file || "(no file)"}: ${diagnostic.category}: ${message}`);
				}
				continue;
			}
			counts.set(file, (counts.get(file) ?? 0) + 1);
			if (diagnostic.severity !== "warning") {
				problems.push(`${rule}: ${file}: severity is ${diagnostic.severity}, expected warning`);
			}
			if (message.length === 0 || hasControlCharacter(message)) {
				problems.push(
					`${rule}: ${file}: message is empty or mis-escaped: ${JSON.stringify(message)}`,
				);
			}
		}
		for (const [name, { code, expected }] of files) {
			const actual = counts.get(name) ?? 0;
			if (actual !== expected) {
				problems.push(
					`${rule}: ${name}: expected ${expected} diagnostic(s), got ${actual}\n    ${code.replaceAll("\n", "\n    ")}`,
				);
			}
		}
		return problems;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

/**
 * Compares the rule files on disk with the root config's `plugins` list.
 *
 * @param {string[]} rules - Rule names found in `biome-plugins/`.
 * @returns {string[]} One message per missing or stray registration.
 */
function checkRegistration(rules) {
	/** @type {unknown} */
	let config;
	try {
		config = JSON.parse(readFileSync(join(REPO_ROOT, "biome.json"), "utf8"));
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		return [
			`biome.json: could not be read as plain JSON (${reason}). This check does not parse comments or trailing commas.`,
		];
	}
	const listed =
		config !== null &&
		typeof config === "object" &&
		"plugins" in config &&
		Array.isArray(config.plugins)
			? config.plugins
			: [];
	const problems = [];
	/** @type {Map<string, string>} Normalized path to the entry as written. */
	const registered = new Map();
	for (const entry of listed) {
		if (typeof entry === "string") registered.set(normalizePluginPath(entry), entry);
		else problems.push(`biome.json: "plugins" has a non-string entry this check cannot verify`);
	}
	for (const rule of rules) {
		const entry = `./biome-plugins/${rule}.grit`;
		if (!registered.has(normalizePluginPath(entry))) {
			problems.push(`biome.json: "plugins" is missing ${entry}`);
		}
	}
	const expected = new Set(
		rules.map((rule) => normalizePluginPath(`./biome-plugins/${rule}.grit`)),
	);
	for (const [normalized, entry] of registered) {
		if (!expected.has(normalized)) {
			problems.push(`biome.json: "plugins" lists ${entry}, which has no rule file`);
		}
	}
	return problems;
}

/**
 * Normalizes a plugin path from biome.json so `./a/b.grit`, `a/b.grit` and
 * `a//b.grit` compare equal.
 *
 * @param {string} entry - A path as written in biome.json.
 * @returns {string} The path relative to the repo root, without a leading `./`.
 */
function normalizePluginPath(entry) {
	return posix.normalize(entry.replaceAll("\\", "/")).replace(/^\.\//, "");
}

//#endregion

//#region Main

if (!existsSync(BIOME_BIN)) {
	console.error(`Biome not found at ${BIOME_BIN}; run \`bun install\` first.`);
	process.exit(1);
}

const rules = readdirSync(PLUGIN_DIR)
	.filter((name) => name.endsWith(".grit"))
	.map((name) => name.slice(0, -".grit".length))
	.sort();

const problems = [...checkRegistration(rules)];
for (const rule of rules) {
	if (!Object.hasOwn(CASES, rule))
		problems.push(`${rule}: no snippets in scripts/check-biome-plugins.mjs`);
}
for (const rule of Object.keys(CASES)) {
	if (!rules.includes(rule))
		problems.push(`${rule}: snippets exist but biome-plugins/${rule}.grit does not`);
}
for (const rule of rules) {
	if (!Object.hasOwn(CASES, rule)) continue;
	const ruleProblems = checkRule(rule, CASES[rule]);
	problems.push(...ruleProblems);
	if (ruleProblems.length === 0) {
		const { invalid, valid } = CASES[rule];
		console.log(`ok   ${rule} (${invalid.length} flagged, ${valid.length} clean)`);
	}
}

if (problems.length > 0) {
	console.error(`\n${problems.length} problem(s) with the Biome plugins:`);
	for (const problem of problems) console.error(`  - ${problem}`);
	process.exit(1);
}
console.log(`All ${rules.length} Biome plugins behave as expected.`);

//#endregion
