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
 * Model check every Quint model in the repo and compare each result with what the
 * check expects.
 *
 * Models live next to the package they describe (`packages/<pkg>/quint/*.qnt`), with
 * the plain-text model they were generated from beside them. Each entry in CHECKS
 * names a model, the instance to check (`--main`), an invariant, and whether it must
 * hold or must be violated. A model keeps the code's pre-fix behaviour as further
 * instances whose checks are expected to FAIL, one per fix where a model has several
 * (each instance turns that one fix off and must break the rule the fix is for): if
 * such a check ever passes, the model has lost the ability to see the bug it was
 * written for, which a passing `fixed` check alone would never reveal.
 *
 * `quint verify --backend tlc` explores every reachable state of these (finite)
 * models, unlike `quint run`, which samples. It needs Java 17+.
 *
 * Why this script installs Apalache itself: both verify backends need the Apalache
 * distribution, and Quint downloads it with `tar.extract()` from tar 7. The root
 * `overrides` pin tar to ^8 (every 7.x release carries open high advisories), and
 * tar 8's `extract()` no longer returns a stream when given no file, so Quint's own
 * install leaves an empty directory and `verify` fails with a bare `error: error`.
 * This script installs the pinned release where Quint looks for it
 * (`$QUINT_HOME/apalache-dist-<version>/apalache`), so Quint uses it and never
 * downloads:
 *
 * - The release archive is kept at `$QUINT_HOME/apalache-<version>.tgz` and its
 *   SHA-256 is checked against APALACHE_SHA256 on every run, not only after a
 *   download — CI restores that archive from a cache, and a restored file is checked
 *   like a downloaded one. Quint's own downloader checks nothing.
 * - An install counts as current only when it carries a marker naming that digest,
 *   written last. A partial install, Quint's own empty one, or one left by another
 *   version is replaced, never merged into; the replacement is unpacked into a
 *   staging directory and renamed into place.
 * - The download, the unpacking and every Quint run have a timeout, so a stalled
 *   network or a wedged model checker fails the check instead of hanging the job.
 * - Quint runs from a temporary directory, so Apalache's `_apalache-out/` never
 *   lands in the repo.
 *
 * Bump APALACHE_VERSION and APALACHE_SHA256 together when Quint moves to a newer
 * Apalache (the digest is on the release page, next to the asset).
 *
 * Usage: `bun run quint:verify` (exit code 1 when any check disagrees).
 */

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	createReadStream,
	createWriteStream,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const QUINT_BIN = join(
	REPO_ROOT,
	"node_modules",
	".bin",
	process.platform === "win32" ? "quint.cmd" : "quint",
);

const APALACHE_VERSION = "0.62.4";
// SHA-256 of apalache.tgz in the v0.62.4 release, as GitHub reports it for the asset.
const APALACHE_SHA256 = "8ac8488422c30d552735bae11b92a2d014d8e02e8608702acc08f9a2d8a9abb2";
const APALACHE_URL = `https://github.com/apalache-mc/apalache/releases/download/v${APALACHE_VERSION}/apalache.tgz`;
/** Written into the install last; its content must equal APALACHE_SHA256. */
const INSTALL_MARKER = ".installed-from-sha256";

const MINUTE_MS = 60_000;
const DOWNLOAD_TIMEOUT_MS = 10 * MINUTE_MS;
const UNPACK_TIMEOUT_MS = 5 * MINUTE_MS;
const TYPECHECK_TIMEOUT_MS = 2 * MINUTE_MS;
const VERIFY_TIMEOUT_MS = 15 * MINUTE_MS;

/**
 * @typedef {object} Check
 * @property {string} model - Path of the `.qnt` file, relative to the repo root.
 * @property {string} main - The module (instance) to check.
 * @property {string} invariant - The invariant to check.
 * @property {"holds" | "violated"} expect - The result the check must produce.
 */

const MEMOIZE_ASYNC = "packages/decorators/quint/memoize-async.qnt";

/** @type {readonly Check[]} */
const CHECKS = [
	{ model: MEMOIZE_ASYNC, main: "fixed", invariant: "safety", expect: "holds" },
	// The code before any fix breaks all four rules...
	{ model: MEMOIZE_ASYNC, main: "original", invariant: "neverServeExpired", expect: "violated" },
	{ model: MEMOIZE_ASYNC, main: "original", invariant: "noEarlyEviction", expect: "violated" },
	{ model: MEMOIZE_ASYNC, main: "original", invariant: "noImmortalEntry", expect: "violated" },
	{ model: MEMOIZE_ASYNC, main: "original", invariant: "noStrandedRecord", expect: "violated" },
	// ...and each fix, turned off alone, breaks the rule it is for.
	{ model: MEMOIZE_ASYNC, main: "claimLate", invariant: "noEarlyEviction", expect: "violated" },
	{
		model: MEMOIZE_ASYNC,
		main: "noArmOnFailure",
		invariant: "noImmortalEntry",
		expect: "violated",
	},
	{
		model: MEMOIZE_ASYNC,
		main: "noArmOnFailure",
		invariant: "noStrandedRecord",
		expect: "violated",
	},
	{ model: MEMOIZE_ASYNC, main: "noGate", invariant: "neverServeExpired", expect: "violated" },
	{ model: MEMOIZE_ASYNC, main: "noRetry", invariant: "noImmortalEntry", expect: "violated" },
	{ model: MEMOIZE_ASYNC, main: "noSweep", invariant: "noImmortalEntry", expect: "violated" },
	{ model: MEMOIZE_ASYNC, main: "noInherit", invariant: "noImmortalEntry", expect: "violated" },
	{ model: MEMOIZE_ASYNC, main: "noOrdering", invariant: "noEarlyEviction", expect: "violated" },
	{ model: MEMOIZE_ASYNC, main: "noHold", invariant: "neverServeExpired", expect: "violated" },
	{ model: MEMOIZE_ASYNC, main: "noSnapshot", invariant: "neverServeExpired", expect: "violated" },
];

/**
 * Quint's home directory (mirrors Quint's own config), always absolute. Quint uses
 * `QUINT_HOME` as given, and it runs from a temporary directory here, so a relative
 * value would point it somewhere other than where Apalache was installed; the
 * resolved path is passed to it explicitly (see {@link quint}).
 */
function quintHome() {
	return resolve(process.env.QUINT_HOME ?? join(homedir(), ".quint"));
}

/**
 * SHA-256 of a file, streamed.
 *
 * @param {string} path
 * @returns {Promise<string>}
 */
async function sha256File(path) {
	const hash = createHash("sha256");
	for await (const chunk of createReadStream(path)) hash.update(chunk);
	return hash.digest("hex");
}

/**
 * The verified release archive: the cached copy when its digest matches, otherwise a
 * fresh download, checked before it replaces the cached copy.
 *
 * @returns {Promise<string>} Path of an archive whose SHA-256 is APALACHE_SHA256.
 */
async function verifiedArchive() {
	const home = quintHome();
	const archive = join(home, `apalache-${APALACHE_VERSION}.tgz`);
	if (existsSync(archive)) {
		if ((await sha256File(archive)) === APALACHE_SHA256) return archive;
		console.warn(`Cached ${archive} does not match the pinned digest; downloading again.`);
		rmSync(archive, { force: true });
	}

	mkdirSync(home, { recursive: true });
	const partial = `${archive}.partial-${process.pid}`;
	try {
		process.stdout.write(`Downloading Apalache ${APALACHE_VERSION}... `);
		const signal = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS);
		const response = await fetch(APALACHE_URL, { signal });
		if (!response.ok || response.body === null) {
			throw new Error(`fetching ${APALACHE_URL} failed: HTTP ${response.status}`);
		}
		const hash = createHash("sha256");
		const hashing = new Transform({
			transform(chunk, _encoding, callback) {
				hash.update(chunk);
				callback(null, chunk);
			},
		});
		await pipeline(Readable.fromWeb(response.body), hashing, createWriteStream(partial), {
			signal,
		});
		const actual = hash.digest("hex");
		if (actual !== APALACHE_SHA256) {
			throw new Error(
				`checksum mismatch for ${APALACHE_URL}: expected ${APALACHE_SHA256}, got ${actual}`,
			);
		}
		renameSync(partial, archive);
		process.stdout.write("verified.\n");
		return archive;
	} finally {
		rmSync(partial, { force: true });
	}
}

/**
 * Make sure the pinned Apalache is installed where Quint looks for it, unpacked from
 * the verified archive. A no-op when the install's marker already names the digest.
 *
 * @returns {Promise<void>}
 */
async function ensureApalache() {
	const distDir = join(quintHome(), `apalache-dist-${APALACHE_VERSION}`);
	const target = join(distDir, "apalache");
	const archive = await verifiedArchive();

	const marker = join(target, INSTALL_MARKER);
	const current =
		existsSync(marker) &&
		readFileSync(marker, "utf8").trim() === APALACHE_SHA256 &&
		existsSync(join(target, "lib", "apalache.jar")) &&
		existsSync(join(target, "bin", "apalache-mc"));
	if (current) return;

	mkdirSync(distDir, { recursive: true });
	const staging = mkdtempSync(join(distDir, "installing-"));
	try {
		const untar = spawnSync("tar", ["-xzf", archive, "-C", staging], {
			encoding: "utf8",
			timeout: UNPACK_TIMEOUT_MS,
		});
		if (untar.error || untar.status !== 0) {
			throw new Error(
				`unpacking ${archive} failed: ${untar.stderr || untar.error || untar.signal}`,
			);
		}
		const unpacked = join(staging, "apalache");
		if (!existsSync(join(unpacked, "lib", "apalache.jar"))) {
			throw new Error(`${archive} did not contain apalache/lib/apalache.jar`);
		}
		writeFileSync(join(unpacked, INSTALL_MARKER), `${APALACHE_SHA256}\n`);
		rmSync(target, { recursive: true, force: true });
		renameSync(unpacked, target);
	} finally {
		rmSync(staging, { recursive: true, force: true });
	}
}

/**
 * The Quint processes currently running. A detached child is outside the terminal's
 * process group, so Ctrl-C (or CI cancelling the job) would no longer reach it or its
 * TLC; the handlers below pass the signal on to each running tree before exiting.
 *
 * @type {Set<import("node:child_process").ChildProcess>}
 */
const running = new Set();
for (const signal of /** @type {const} */ (["SIGINT", "SIGTERM"])) {
	process.on(signal, () => {
		for (const child of running) {
			if (child.pid !== undefined) killTree(child.pid);
		}
		process.exit(signal === "SIGINT" ? 130 : 143);
	});
}

/**
 * Kill a child started with `detached: true` together with everything it started.
 * `quint verify` runs TLC as a Java child of its own, which killing Quint alone leaves
 * running. A detached child leads a new process group, so signalling the group's id
 * reaches the whole tree on POSIX; Windows has no process groups, so `taskkill /T`
 * walks the tree instead.
 *
 * @param {number} pid - The detached child's pid (its process group id on POSIX).
 * @returns {void}
 */
function killTree(pid) {
	if (process.platform === "win32") {
		spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore" });
		return;
	}
	try {
		process.kill(-pid, "SIGKILL");
	} catch {
		// ESRCH: the group is already gone.
	}
}

/**
 * Run `quint` with the given arguments. It runs from `cwd` (a temporary directory, so
 * Apalache's output stays out of the repo); model paths must be absolute. On timeout
 * the whole process tree is killed, and the promise settles only once Quint has
 * exited, so a timed-out TLC never keeps running into the next check.
 *
 * @param {readonly string[]} args
 * @param {{ cwd: string, timeoutMs: number }} options
 * @returns {Promise<{ status: number | null, output: string }>}
 */
function quint(args, { cwd, timeoutMs }) {
	return new Promise((resolveRun) => {
		const child = spawn(QUINT_BIN, [...args], {
			cwd,
			env: { ...process.env, QUINT_HOME: quintHome() },
			detached: process.platform !== "win32",
			stdio: ["ignore", "pipe", "pipe"],
		});
		/** @type {string[]} */
		const chunks = [];
		child.stdout.setEncoding("utf8").on("data", (chunk) => chunks.push(chunk));
		child.stderr.setEncoding("utf8").on("data", (chunk) => chunks.push(chunk));

		let failure = "";
		const timer = setTimeout(() => {
			failure = `quint ${args[0]} timed out after ${timeoutMs / MINUTE_MS} min`;
			if (child.pid !== undefined) killTree(child.pid);
		}, timeoutMs);

		running.add(child);
		child.on("error", (error) => {
			failure ||= `quint ${args[0]} failed to start: ${error.message}`;
			if (child.pid === undefined) {
				// Never started, so no "close" is guaranteed to follow.
				clearTimeout(timer);
				running.delete(child);
				resolveRun({ status: null, output: failure });
			}
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			running.delete(child);
			// After a timeout, signal the group once more now that Quint has exited, in case
			// a process in it outlived the first signal.
			if (failure !== "" && child.pid !== undefined) killTree(child.pid);
			const output = chunks.join("");
			// A timeout or a failure to start is a failed run (status null), so the check
			// fails with the output so far instead of crashing the script.
			resolveRun(
				failure === ""
					? { status: code, output }
					: { status: null, output: `${output}\n${failure}` },
			);
		});
	});
}

/**
 * Classify a `quint verify` run. A violation is reported on a non-zero exit together
 * with Quint's violation marker; any other non-zero exit, a timeout or a signal is a
 * tool failure, never mistaken for the violation an `expect: "violated"` check is
 * waiting for.
 *
 * @param {{ status: number | null, output: string }} run
 * @returns {"holds" | "violated" | "error"}
 */
function classify(run) {
	if (run.status === 0) return "holds";
	if (run.status !== null && /\[violation\]|invariant violated/i.test(run.output)) {
		return "violated";
	}
	return "error";
}

async function main() {
	if (!existsSync(QUINT_BIN)) {
		console.error(`quint not found at ${QUINT_BIN}; run \`bun install\` first.`);
		process.exit(1);
	}
	await ensureApalache();

	const workDir = mkdtempSync(join(tmpdir(), "quint-verify-"));
	let failures = 0;
	try {
		for (const model of new Set(CHECKS.map((check) => check.model))) {
			const run = await quint(["typecheck", join(REPO_ROOT, model)], {
				cwd: workDir,
				timeoutMs: TYPECHECK_TIMEOUT_MS,
			});
			if (run.status !== 0) {
				failures += 1;
				console.error(`✗ typecheck ${model}\n${run.output}`);
			}
		}

		for (const check of CHECKS) {
			const label = `${check.model} --main ${check.main} --invariant ${check.invariant}`;
			const run = await quint(
				[
					"verify",
					join(REPO_ROOT, check.model),
					"--main",
					check.main,
					"--invariant",
					check.invariant,
					"--backend",
					"tlc",
					"--apalache-version",
					APALACHE_VERSION,
				],
				{ cwd: workDir, timeoutMs: VERIFY_TIMEOUT_MS },
			);
			const outcome = classify(run);
			if (outcome === check.expect) {
				console.log(`✓ ${label}: ${outcome} (expected)`);
			} else {
				failures += 1;
				console.error(`✗ ${label}: ${outcome}, expected ${check.expect}\n${run.output}`);
			}
		}
	} finally {
		rmSync(workDir, { recursive: true, force: true });
	}

	if (failures > 0) {
		console.error(`\n${failures} model check(s) disagreed with their expectation.`);
		process.exit(1);
	}
	console.log(`\nAll ${CHECKS.length} model checks matched their expectation.`);
}

await main();
