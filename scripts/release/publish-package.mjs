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
 * Publishes one workspace package to npm, for `release-package.yml`.
 *
 * Usage: node scripts/release/publish-package.mjs <package-dir>
 *
 * - A version that is already on npm is skipped, not re-published. npm refuses
 *   to publish over a version, so without the check a re-run of a job that
 *   published and then failed later could never reach the GitHub Packages and
 *   attestation steps after it. When the registry gives no clear answer, the
 *   script warns and publishes anyway: the check exists for re-runs, and must
 *   not become a new way for a first publish to fail.
 * - The dist-tag is explicit. npm refuses a pre-release without one, and a
 *   pre-release must never become `latest`: `1.0.0-rc.1` publishes under `rc`.
 *   A pre-release whose first identifier cannot be a tag publishes under `next`.
 *
 * Authentication is whatever the job set up before this runs (trusted
 * publishing, with an optional token fallback). Runs on the Linux release
 * runner, with the npm on PATH.
 */

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

//#region Constants

/** The registry the package is published to and checked against. */
export const REGISTRY = "https://registry.npmjs.org/";

/** The dist-tag for a pre-release whose first identifier cannot be a tag. */
export const FALLBACK_PRERELEASE_TAG = "next";

/** A dist-tag shape npm and humans both read as a name: `rc`, `beta`, `canary-2`. */
const TAG_NAME = /^[A-Za-z][A-Za-z0-9-]*$/;

//#endregion

//#region Public API

/**
 * Picks the dist-tag to publish `version` under.
 *
 * `semver` must be npm's own copy, so the range check below is the one
 * `npm publish` applies ("Tag name must not be a valid SemVer range"): it
 * rejects tags such as `x`, `X` and `v1`.
 *
 * @param {string} version a package.json version
 * @param {{ parse(v: string): { prerelease: ReadonlyArray<string | number> } | null, validRange(r: string): string | null }} semver
 * @returns {string} `latest` for a release, otherwise a tag that is never `latest`
 */
export function distTagFor(version, semver) {
	const parsed = semver.parse(version);
	if (!parsed) throw new Error(`Not a valid semver version: ${JSON.stringify(version)}`);
	// Build metadata (`+build-rc`) is not a pre-release; parse() already drops it.
	if (parsed.prerelease.length === 0) return "latest";

	const first = String(parsed.prerelease[0]);
	const usable =
		TAG_NAME.test(first) && first.toLowerCase() !== "latest" && semver.validRange(first) === null;
	return usable ? first : FALLBACK_PRERELEASE_TAG;
}

/**
 * Registry flags for `npm view`. The scoped form too, so a scope mapping in an
 * .npmrc cannot point the check at another registry than the one every
 * package's publishConfig publishes to.
 *
 * @param {string} name a package name
 * @returns {string[]}
 */
export function registryArgs(name) {
	const scope = name.startsWith("@") ? name.split("/")[0] : "";
	return ["--registry", REGISTRY, ...(scope ? [`--${scope}:registry=${REGISTRY}`] : [])];
}

/**
 * Reads the result of `npm view <name>@<version> version`.
 *
 * @param {{ status: number, stdout: string, stderr: string }} result
 * @param {string} version the version that was asked for
 * @returns {{ state: "published" | "missing" | "unknown", reason?: string }}
 *   `unknown`, with the reason, when the registry gave no clear answer
 */
export function publishedState({ status, stdout, stderr }, version) {
	const out = stdout.trim();
	if (status === 0) {
		// Older npm printed nothing, and exited 0, for a version that does not exist.
		if (out === "") return { state: "missing" };
		if (out === version || out === JSON.stringify(version)) return { state: "published" };
		return { state: "unknown", reason: `npm view returned an unexpected answer: ${lastLine(out)}` };
	}
	// E404 covers both a missing version ("No match found for version") and a
	// package that was never published ("Not Found - GET").
	if (/\bE404\b/.test(`${stdout}\n${stderr}`)) return { state: "missing" };
	return { state: "unknown", reason: `npm view failed: ${lastLine(stderr || stdout)}` };
}

//#endregion

//#region Internal

function lastLine(text) {
	return (
		text
			.split("\n")
			.map((line) => line.trim())
			.filter(Boolean)
			.at(-1) ?? "no output"
	);
}

function npm(args, options = {}) {
	const result = spawnSync("npm", args, { encoding: "utf8", ...options });
	if (result.error) throw result.error;
	return { status: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

/** Loads the semver copy bundled with the npm on PATH, the one `npm publish` uses. */
function loadNpmSemver() {
	const root = npm(["root", "-g"]);
	if (root.status !== 0) throw new Error(`npm root -g failed: ${lastLine(root.stderr)}`);
	const semverDir = join(root.stdout.trim(), "npm", "node_modules", "semver");
	try {
		return createRequire(import.meta.url)(semverDir);
	} catch (error) {
		throw new Error(`cannot load npm's bundled semver from ${semverDir}: ${error.message}`);
	}
}

function main(argv) {
	if (argv.length !== 1) {
		console.error("Usage: node scripts/release/publish-package.mjs <package-dir>");
		return 2;
	}
	const dir = resolve(argv[0]);
	const { name, version } = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
	if (typeof name !== "string" || typeof version !== "string") {
		throw new Error(`${dir}/package.json has no name or version`);
	}

	const { state, reason } = publishedState(
		npm(["view", `${name}@${version}`, "version", ...registryArgs(name)]),
		version,
	);
	if (state === "published") {
		console.log(`::notice::${name}@${version} is already on npm; skipping npm publish.`);
		return 0;
	}
	if (state === "unknown") {
		console.log(
			`::warning::Could not tell whether ${name}@${version} is already on npm (${reason}). Publishing anyway; npm refuses a version that already exists.`,
		);
	}

	const tag = distTagFor(version, loadNpmSemver());
	console.log(`Publishing ${name}@${version} under the dist-tag ${tag}`);
	return npm(["publish", "--access", "public", "--tag", tag], { cwd: dir, stdio: "inherit" })
		.status;
}

function isCliEntryPoint() {
	return process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
}

//#endregion

if (isCliEntryPoint()) {
	try {
		process.exitCode = main(process.argv.slice(2));
	} catch (error) {
		console.error(`::error::${error instanceof Error ? error.message : String(error)}`);
		process.exitCode = 1;
	}
}
