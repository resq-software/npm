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
 * Registers this repo's release workflow as each package's npm trusted publisher.
 *
 * The release workflow publishes with npm trusted publishing (OIDC). npm swaps
 * the job's GitHub-issued identity token for a short-lived publish token, so no
 * long-lived npm token has to sit in the repo's secrets. That works only for a
 * package whose npm settings name this repository and workflow file as a trusted
 * publisher. This script creates those settings with `npm trust github`. It must
 * be run by a package maintainer, from a terminal, after `npm login`: npm asks
 * for 2FA on the first call. It is not meant for CI.
 *
 * By default it configures only the packages whose manifest version is not on
 * the registry yet, i.e. the ones the next release run will publish. npm
 * requires a new trusted publisher to complete its first publish within 2 days
 * of being created, so configuring a package long before its next release does
 * not help. See .github/RELEASING.md for the whole procedure.
 */

import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

//#region Constants

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const PACKAGES_DIR = join(REPO_ROOT, "packages");

/**
 * The registry trusted publishing applies to. Passed on every npm call, scoped
 * too, so a registry override in the maintainer's own .npmrc cannot redirect it.
 */
export const REGISTRY = "https://registry.npmjs.org/";

/**
 * `npm trust` arrived in npm 11.10.0 and `--allow-publish` in 11.15.0. Without
 * that flag a trusted publisher created today may only stage publishes, which
 * `changeset publish` cannot use, so 11.15.0 is the floor.
 */
export const MIN_NPM_VERSION = "11.15.0";

/** The workflow file that publishes releases. */
export const DEFAULT_WORKFLOW = "release.yml";

/** The trusted-publisher permission `npm publish` needs; npm labels it "publish". */
export const PUBLISH_PERMISSION = "createPackage";

/** npm's docs recommend pausing 2 seconds between trust calls to avoid rate limits. */
const CALL_SPACING_MS = 2000;

/**
 * Characters that cmd.exe and POSIX shells both pass through untouched, so an
 * argument made only of them needs no quotes.
 */
const PLAIN_ARG = /^[A-Za-z0-9@/:._-]+$/;

const USAGE = `Usage: node scripts/release/configure-trusted-publishers.mjs [options]

Registers this repository's release workflow as the npm trusted publisher of
each package, with \`npm trust github\`. Run it from a terminal after
\`npm login --registry ${REGISTRY}\`; npm asks for 2FA on the first call.

Options:
  --dry-run          Show what would change and create nothing.
  --all              Also configure packages whose current version is already
                     published. npm requires a new trusted publisher to publish
                     within 2 days, so use this only right before a release.
  --package <name>   Only this package, e.g. @resq-systems/dsa. Repeatable.
  --workflow <file>  Workflow file to trust (default: ${DEFAULT_WORKFLOW}).
  --environment <name>
                     Also require this GitHub environment. Only for a release
                     job that runs in one (see .github/RELEASING.md).
  --skip-access-check
                     Try every package even when npm does not list your
                     account with write access to it, e.g. for access that
                     comes through an npm org team.
  --yes, -y          Do not ask for confirmation.
  --help, -h         Show this help.`;

//#endregion

//#region Public API

/**
 * Parses the command line.
 *
 * @param {readonly string[]} argv - Arguments after the script path.
 * @returns {{ all: boolean, dryRun: boolean, environment: string, help: boolean, packages: string[], skipAccessCheck: boolean, workflow: string, yes: boolean }}
 *   The parsed options. `environment` is empty when none is required.
 * @throws {Error} On an unknown flag, a flag missing its value, a workflow
 *   that is not a bare `.yml`/`.yaml` filename, or an empty environment name.
 */
export function parseArgs(argv) {
	let all = false;
	let dryRun = false;
	let help = false;
	let skipAccessCheck = false;
	let yes = false;
	let workflow = DEFAULT_WORKFLOW;
	let environment = "";
	const packages = [];

	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index];
		const equals = arg.startsWith("--") ? arg.indexOf("=") : -1;
		const flag = equals === -1 ? arg : arg.slice(0, equals);
		const inlineValue = equals === -1 ? undefined : arg.slice(equals + 1);
		const takeValue = () => {
			if (inlineValue !== undefined) return inlineValue;
			const next = argv[index + 1];
			if (next === undefined || next.startsWith("-")) {
				throw new Error(`${flag} needs a value`);
			}
			index++;
			return next;
		};

		switch (flag) {
			case "--all":
				all = true;
				break;
			case "--dry-run":
				dryRun = true;
				break;
			case "--help":
			case "-h":
				help = true;
				break;
			case "--skip-access-check":
				skipAccessCheck = true;
				break;
			case "--yes":
			case "-y":
				yes = true;
				break;
			case "--package":
				packages.push(takeValue());
				break;
			case "--workflow":
				workflow = takeValue();
				break;
			case "--environment":
				environment = takeValue().trim();
				if (environment === "") throw new Error("--environment needs a non-empty name");
				break;
			default:
				throw new Error(`Unknown option: ${arg}\n\n${USAGE}`);
		}
	}

	// npm matches the workflow by its bare filename inside .github/workflows/.
	if (!/^[A-Za-z0-9][A-Za-z0-9._-]*\.ya?ml$/.test(workflow)) {
		throw new Error(
			`--workflow must be a bare workflow filename such as ${DEFAULT_WORKFLOW}, not "${workflow}"`,
		);
	}

	return { all, dryRun, environment, help, packages, skipAccessCheck, workflow, yes };
}

/**
 * Compares two `major.minor.patch` versions. A pre-release sorts before the
 * release it precedes, as in semver.
 *
 * @param {string} left - First version, with or without a leading `v`.
 * @param {string} right - Second version, with or without a leading `v`.
 * @returns {number} `-1`, `0` or `1` as `left` is lower than, equal to or higher than `right`.
 */
export function compareVersions(left, right) {
	const split = (version) => {
		const [core, ...preRelease] = String(version).trim().replace(/^v/, "").split("-");
		const parts = core.split(".").map((part) => Number.parseInt(part, 10) || 0);
		return { parts, isPreRelease: preRelease.length > 0 };
	};
	const a = split(left);
	const b = split(right);
	for (let index = 0; index < 3; index++) {
		const difference = (a.parts[index] ?? 0) - (b.parts[index] ?? 0);
		if (difference !== 0) return Math.sign(difference);
	}
	if (a.isPreRelease !== b.isPreRelease) return a.isPreRelease ? -1 : 1;
	return 0;
}

/**
 * Extracts `owner/repo` from a package.json `repository` field that points at GitHub.
 *
 * @param {unknown} repository - The field: a string or a `{ type, url }` object.
 * @returns {string | null} The `owner/repo` slug, or `null` if it is not a GitHub repository.
 */
export function repositorySlug(repository) {
	const raw =
		typeof repository === "string"
			? repository
			: typeof repository === "object" && repository !== null
				? repository.url
				: undefined;
	if (typeof raw !== "string") return null;

	const value = raw.trim();
	const patterns = [
		/^(?:git\+)?(?:https?|ssh|git):\/\/(?:[^@/]+@)?github\.com[/:]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i,
		/^git@github\.com:([\w.-]+)\/([\w.-]+?)(?:\.git)?$/i,
		/^(?:github:)?([\w-][\w.-]*)\/([\w.-]+?)(?:\.git)?$/i,
	];
	for (const pattern of patterns) {
		const match = pattern.exec(value);
		if (match) return `${match[1]}/${match[2]}`;
	}
	return null;
}

/**
 * Parses npm's `--json` output when it may hold several JSON documents in a row.
 * `npm trust list --json` prints one object per trusted publisher, back to back,
 * and nothing at all when there is none. A top-level array is flattened, in case
 * a later npm prints a single array instead.
 *
 * @param {string} text - The command's standard output.
 * @returns {unknown[]} Every value, in order.
 * @throws {SyntaxError} If the output is not a sequence of JSON objects or arrays.
 */
export function parseJsonStream(text) {
	const values = [];
	let depth = 0;
	let start = 0;
	let inString = false;
	let escaped = false;

	for (let index = 0; index < text.length; index++) {
		const char = text[index];
		if (depth === 0) {
			if (char === "{" || char === "[") {
				start = index;
				depth = 1;
			} else if (!/\s/.test(char)) {
				throw new SyntaxError(
					`Unexpected ${JSON.stringify(char)} at offset ${index} in npm output`,
				);
			}
			continue;
		}
		if (inString) {
			if (escaped) escaped = false;
			else if (char === "\\") escaped = true;
			else if (char === '"') inString = false;
			continue;
		}
		if (char === '"') {
			inString = true;
		} else if (char === "{" || char === "[") {
			depth++;
		} else if (char === "}" || char === "]") {
			depth--;
			if (depth === 0) values.push(JSON.parse(text.slice(start, index + 1)));
		}
	}

	if (depth !== 0) throw new SyntaxError("npm output ends in the middle of a JSON document");
	return values.flatMap((value) => (Array.isArray(value) ? value : [value]));
}

/**
 * @typedef {object} TrustConfig
 * @property {string} [id] - The registry's ID for the trusted publisher.
 * @property {string} [type] - The provider: `github`, `gitlab` or `circleci`.
 * @property {string} [file] - The workflow filename a GitHub publisher trusts.
 * @property {string} [repository] - The `owner/repo` a GitHub publisher trusts.
 * @property {string} [environment] - The GitHub environment it requires, if any.
 * @property {string[]} [permissions] - What it may do: `createPackage` and/or `createStagedPackage`.
 */

/**
 * Decides whether a package's existing trusted publishers already let the given
 * workflow publish it.
 *
 * - `trusted`: a publisher for this repository and workflow allows `npm publish`.
 * - `trusted-unverified`: one matches but npm did not report what it allows.
 * - `misconfigured`: one matches but is not what was asked for: it only allows
 *   staging, or its GitHub environment differs from `environment`. A publisher
 *   that requires an environment the job lacks never matches its OIDC token; one
 *   that requires none does not enforce the environment that was asked for.
 * - `other`: there are publishers, none for this repository and workflow.
 * - `none`: there are no publishers.
 *
 * @param {readonly TrustConfig[]} configs - The package's trusted publishers.
 * @param {{ repository: string, workflow: string, environment?: string }} target - The repository and
 *   workflow that should publish, and the GitHub environment to require (empty or absent for none).
 * @returns {{ status: "trusted" | "trusted-unverified" | "misconfigured" | "other" | "none", problems: string[], matches: TrustConfig[], others: TrustConfig[] }}
 *   The verdict. `problems` explains a `misconfigured` verdict.
 */
export function classifyTrust(configs, { repository, workflow, environment = "" }) {
	const isTarget = (config) =>
		config?.type === "github" &&
		typeof config.repository === "string" &&
		config.repository.toLowerCase() === repository.toLowerCase() &&
		config.file === workflow;
	const matches = configs.filter(isTarget);
	const others = configs.filter((config) => !isTarget(config));

	if (matches.length === 0) {
		return { status: others.length > 0 ? "other" : "none", problems: [], matches, others };
	}

	const problemsOf = (config) => [
		...(Array.isArray(config.permissions) && !config.permissions.includes(PUBLISH_PERMISSION)
			? ['it does not allow "npm publish" (only staging)']
			: []),
		...environmentProblems(config.environment ?? "", environment, workflow),
	];
	const usable = matches.find((config) => problemsOf(config).length === 0);
	if (usable === undefined) {
		return { status: "misconfigured", problems: matches.flatMap(problemsOf), matches, others };
	}
	const status = Array.isArray(usable.permissions) ? "trusted" : "trusted-unverified";
	return { status, problems: [], matches, others };
}

/**
 * Reads the registry's answer to `npm view <name> versions --json`.
 *
 * @param {{ status: number, stdout: string, stderr: string }} result - The finished npm command.
 * @returns {string[] | null} The published versions, or `null` if the package has never been published.
 * @throws {Error} If npm failed for any reason other than "not found", or answered in an unexpected shape.
 */
export function parseRegistryVersions({ status, stdout, stderr }) {
	if (status !== 0) {
		if (/\bE404\b/.test(`${stdout}\n${stderr}`)) return null;
		throw new Error(`npm view failed: ${npmErrorSummary(stderr || stdout)}`);
	}
	const parsed = JSON.parse(stdout.trim() === "" ? "[]" : stdout);
	// npm prints a bare string when there is exactly one version.
	if (typeof parsed === "string") return [parsed];
	if (Array.isArray(parsed) && parsed.every((version) => typeof version === "string"))
		return parsed;
	throw new Error("npm view returned versions in an unexpected shape");
}

/**
 * Reads the answer to `npm access list collaborators <name> --json`.
 *
 * @param {{ status: number, stdout: string }} result - The finished npm command.
 * @returns {Record<string, string> | null} Each account npm lists, with its
 *   access (`read-write` or `read-only`), or `null` if npm gave no usable answer.
 */
export function parseCollaborators({ status, stdout }) {
	if (status !== 0) return null;
	try {
		const parsed = JSON.parse(stdout);
		if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
		return Object.fromEntries(
			Object.entries(parsed).filter(([, access]) => typeof access === "string"),
		);
	} catch {
		return null;
	}
}

/**
 * Says whether npm lists `user` with write access to a package. Creating, and
 * even listing, a package's trusted publishers needs write access; without it
 * the registry answers 403 Forbidden.
 *
 * @param {Record<string, string> | null} collaborators - From {@link parseCollaborators}.
 * @param {string} user - The logged-in npm user.
 * @returns {boolean | null} `null` when npm's answer is unknown.
 */
export function hasWriteAccess(collaborators, user) {
	if (collaborators === null) return null;
	return Object.entries(collaborators).some(
		([name, access]) => name.toLowerCase() === user.toLowerCase() && access === "read-write",
	);
}

/**
 * Reads whether the logged-in account has two-factor authentication on, from
 * `npm profile get --json`. npm refuses to manage trusted publishers for an
 * account without it: every request answers 403 Forbidden, with no prompt.
 *
 * @param {{ status: number, stdout: string }} result - The finished npm command.
 * @returns {"on" | "off" | "unknown"} `off` when npm reports 2FA as disabled or
 *   still being set up; `unknown` when npm gave no usable answer.
 */
export function twoFactorState({ status, stdout }) {
	if (status !== 0) return "unknown";
	let profile;
	try {
		profile = JSON.parse(stdout);
	} catch {
		return "unknown";
	}
	if (profile === null || typeof profile !== "object" || !("tfa" in profile)) return "unknown";
	const { tfa } = profile;
	if (tfa === false || tfa === null) return "off";
	if (typeof tfa === "object" && typeof tfa.mode === "string" && tfa.mode !== "") {
		return tfa.pending === true ? "off" : "on";
	}
	return "unknown";
}

/**
 * Lists the accounts npm shows with write access to a package.
 *
 * @param {Record<string, string> | null} collaborators - From {@link parseCollaborators}.
 * @returns {string[]} The account names, sorted.
 */
export function writersOf(collaborators) {
	return Object.entries(collaborators ?? {})
		.filter(([, access]) => access === "read-write")
		.map(([name]) => name)
		.sort();
}

/**
 * Picks npm's own error out of its output: the code and the message after it,
 * rather than the "A complete log of this run" line npm prints last.
 *
 * @param {string} text - npm's output.
 * @returns {string} For example `E403: 403 Forbidden - GET https://…`, or the
 *   last line when the output holds no npm error.
 */
export function npmErrorSummary(text) {
	const prefix = /^npm (?:error|ERR!) /;
	const lines = String(text)
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => prefix.test(line));
	const codeLine = lines.find((line) => /^npm (?:error|ERR!) code /.test(line));
	if (codeLine === undefined) return lastLine(text);
	const code = codeLine.replace(/^npm (?:error|ERR!) code /, "");
	const detail = lines.find(
		(line) => !/^npm (?:error|ERR!) (?:code |A complete log|Log files)/.test(line),
	);
	// npm repeats the HTTP status: "403 403 Forbidden - GET …".
	const message = detail?.replace(prefix, "").replace(/^(\d{3}) \1 /, "$1 ");
	return message ? `${code}: ${message}` : code;
}

/**
 * Configures each package in turn, pausing between npm calls. After a package
 * fails because npm had no terminal to ask for two-factor authentication, the
 * rest are not tried: each would fail the same way and count toward the
 * registry's rate limit.
 *
 * @template {{ name: string }} P
 * @param {readonly P[]} packages - The packages, in order.
 * @param {(pkg: P) => Promise<string>} configure - Configures one; resolves to its outcome.
 * @param {() => Promise<void>} pause - Waits between two packages.
 * @returns {Promise<Array<{ name: string, outcome: string }>>} One outcome per
 *   package, `not-tried` for those skipped.
 */
export async function configureEach(packages, configure, pause) {
	const outcomes = [];
	for (const [index, pkg] of packages.entries()) {
		if (outcomes.some(({ outcome }) => outcome === "needs-terminal")) {
			outcomes.push({ name: pkg.name, outcome: "not-tried" });
			continue;
		}
		if (index > 0) await pause();
		outcomes.push({ name: pkg.name, outcome: await configure(pkg) });
	}
	return outcomes;
}

/**
 * Says whether an outcome of {@link configureEach} leaves work to do.
 *
 * @param {string} outcome
 * @returns {boolean} False only for a created, already trusted or (in a dry
 *   run) would-create publisher.
 */
export function isProblem(outcome) {
	return !["created", "trusted", "would-create"].includes(outcome);
}

/**
 * Says whether npm's output reports that it wanted two-factor authentication
 * it could not get: `EOTP`, or a one-time password it had no terminal to ask
 * for.
 *
 * @param {string} text - npm's output.
 * @returns {boolean}
 */
export function wantsOneTimePassword(text) {
	return /\bEOTP\b|one-time pass|\botp\b/i.test(String(text));
}

/**
 * Reads why an `npm trust` call failed, from npm's output.
 *
 * @param {string} text - npm's output.
 * @returns {"2fa" | "forbidden" | "unknown"} `2fa` when npm wanted two-factor
 *   authentication it could not get, `forbidden` for a 403, `unknown` otherwise.
 */
export function trustFailureKind(text) {
	if (wantsOneTimePassword(text)) return "2fa";
	if (/\bE403\b|\b403 Forbidden\b/.test(String(text))) return "forbidden";
	return "unknown";
}

/**
 * @typedef {object} PackageInfo
 * @property {string} dir - The directory under packages/.
 * @property {string} name - The package name.
 * @property {string} version - The manifest version.
 * @property {string | null} repository - The `owner/repo` its package.json names, if on GitHub.
 */

/**
 * Decides whether a package should get a trusted publisher now.
 *
 * @param {PackageInfo} pkg - The package.
 * @param {readonly string[] | null} versions - Its published versions, or `null` if never published.
 * @param {{ all: boolean }} options - `all` also includes packages with nothing new to publish.
 * @returns {{ action: "configure" | "skip", reason: string }} The decision and why.
 */
export function planPackage(pkg, versions, { all }) {
	if (versions === null) {
		return {
			action: "skip",
			reason:
				"never published. Trusted publishing needs the package to exist, so publish its first version with a token (see .github/RELEASING.md)",
		};
	}
	if (!versions.includes(pkg.version)) {
		return { action: "configure", reason: `${pkg.version} is not published yet` };
	}
	return all
		? { action: "configure", reason: `${pkg.version} is already published (--all)` }
		: {
				action: "skip",
				reason: `${pkg.version} is already published. Configure it right before its next release, or pass --all`,
			};
}

/**
 * Reads every public package under a packages directory.
 *
 * @param {string} packagesDir - The directory holding one folder per package.
 * @returns {PackageInfo[]} The public packages, sorted by name.
 * @throws {Error} If a package.json lacks a string `name` or `version`.
 */
export function readPublicPackages(packagesDir) {
	return readdirSync(packagesDir, { withFileTypes: true })
		.filter(
			(entry) => entry.isDirectory() && existsSync(join(packagesDir, entry.name, "package.json")),
		)
		.map((entry) => {
			const manifestPath = join(packagesDir, entry.name, "package.json");
			const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
			if (typeof manifest.name !== "string" || typeof manifest.version !== "string") {
				throw new Error(`${manifestPath} needs a string "name" and "version"`);
			}
			return {
				dir: entry.name,
				name: manifest.name,
				version: manifest.version,
				private: manifest.private === true,
				repository: repositorySlug(manifest.repository),
			};
		})
		.filter((pkg) => !pkg.private)
		.map(({ private: _private, ...pkg }) => pkg)
		.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Narrows the package list to the names given with `--package`.
 *
 * @param {readonly PackageInfo[]} packages - Every public package.
 * @param {readonly string[]} names - The requested names; empty means all.
 * @returns {PackageInfo[]} The selected packages.
 * @throws {Error} If a requested name is not a public package in this repo.
 */
export function selectPackages(packages, names) {
	if (names.length === 0) return [...packages];
	const unknown = names.filter((name) => !packages.some((pkg) => pkg.name === name));
	if (unknown.length > 0) {
		throw new Error(
			`Not a public package in this repo: ${unknown.join(", ")}\nKnown: ${packages.map((pkg) => pkg.name).join(", ")}`,
		);
	}
	return packages.filter((pkg) => names.includes(pkg.name));
}

/**
 * Finds the one GitHub repository every package names. Trusted publishing
 * requires each package's `repository.url` to match the repository that
 * publishes it, so a package that names another, or none, cannot use it.
 *
 * @param {readonly PackageInfo[]} packages - The packages to configure.
 * @returns {string} The shared `owner/repo`.
 * @throws {Error} If a package names no GitHub repository, or they disagree.
 */
export function sharedRepository(packages) {
	const missing = packages.filter((pkg) => pkg.repository === null);
	if (missing.length > 0) {
		throw new Error(
			`No GitHub repository in package.json for ${missing.map((pkg) => pkg.name).join(", ")}. Trusted publishing needs repository.url to name the repository that publishes the package.`,
		);
	}
	const slugs = [...new Set(packages.map((pkg) => pkg.repository.toLowerCase()))];
	if (slugs.length > 1) {
		throw new Error(
			`Packages name different repositories (${slugs.join(", ")}). Trusted publishing needs each package's repository.url to match the repository that publishes it.`,
		);
	}
	return packages[0].repository;
}

/**
 * Builds the npm arguments that point a package lookup at the public registry.
 * npm resolves a scoped package through its scope's registry setting before the
 * plain one, so a scoped name also gets a scoped override.
 *
 * Only for commands that accept any config, such as `npm view`. `npm trust`
 * accepts only its own flags, rejects a scoped override with EUSAGE, and sends
 * its requests to the plain `--registry`, so trust commands use
 * {@link TRUST_REGISTRY_ARGS}.
 *
 * @param {string} [name] - The package name; a scoped name adds a scoped registry override.
 * @returns {string[]} The arguments.
 */
export function registryArgs(name) {
	const scope = name?.startsWith("@") ? name.split("/")[0] : undefined;
	return ["--registry", REGISTRY, ...(scope ? [`--${scope}:registry=${REGISTRY}`] : [])];
}

/** The registry arguments `npm trust` accepts. See {@link registryArgs}. */
export const TRUST_REGISTRY_ARGS = Object.freeze(["--registry", REGISTRY]);

/**
 * Builds the cmd.exe command line that runs npm on Windows.
 *
 * npm is a batch file there (`npm.cmd`), so it has to run through cmd.exe, and
 * Node does not quote the arguments it hands to a shell: `--environment "npm
 * release"` would reach npm as two words. Each argument that is not plain gets
 * double quotes. Inside quotes cmd.exe still expands `%VAR%`, and a `"`, a line
 * break or a trailing backslash would end the quoting early, so those are
 * refused rather than passed on altered.
 *
 * @param {readonly string[]} args - npm's arguments, without the leading `npm`.
 * @returns {string} The whole command line.
 * @throws {Error} When an argument cannot pass through cmd.exe unchanged.
 */
export function windowsCommandLine(args) {
	const quoted = args.map((arg) => {
		if (/["%\r\n]/.test(arg) || arg.endsWith("\\")) {
			throw new Error(`cannot pass ${JSON.stringify(arg)} to npm through cmd.exe unchanged`);
		}
		return PLAIN_ARG.test(arg) ? arg : `"${arg}"`;
	});
	return ["npm.cmd", ...quoted].join(" ");
}

/**
 * Formats an npm command for a maintainer to read or paste into their shell,
 * quoted so an argument with a space stays one argument.
 *
 * @param {readonly string[]} args - npm's arguments, without the leading `npm`.
 * @param {string} [platform] - The platform to quote for; defaults to this one.
 * @returns {string} The command, starting with `npm` (`npm.cmd` on Windows).
 */
export function printableCommand(args, platform = process.platform) {
	if (platform === "win32") return windowsCommandLine(args);
	const quoted = args.map((arg) =>
		PLAIN_ARG.test(arg) ? arg : `'${arg.replaceAll("'", `'\\''`)}'`,
	);
	return ["npm", ...quoted].join(" ");
}

/**
 * Builds the `npm trust github` arguments that make `workflow` in `repository`
 * a trusted publisher of `name`, allowed to run `npm publish`.
 *
 * @param {string} name - The package name.
 * @param {string} repository - The `owner/repo` to trust.
 * @param {string} workflow - The workflow filename to trust.
 * @param {string} [environment] - A GitHub environment to require; empty or absent for none.
 * @returns {string[]} The arguments, without the leading `npm`.
 */
export function trustCommandArgs(name, repository, workflow, environment = "") {
	return [
		"trust",
		"github",
		name,
		"--file",
		workflow,
		"--repository",
		repository,
		...(environment ? ["--environment", environment] : []),
		"--allow-publish",
		// This script asks once for the whole batch; skip npm's per-package prompt.
		"--yes",
		...TRUST_REGISTRY_ARGS,
	];
}

//#endregion

//#region Internal

/** Explains how a matching publisher's environment differs from the one asked for. */
function environmentProblems(actual, wanted, workflow) {
	if (actual === wanted) return [];
	if (wanted === "") {
		return [`it requires the GitHub environment "${actual}", which ${workflow} does not run in`];
	}
	if (actual === "") return [`it does not require the GitHub environment "${wanted}"`];
	return [`it requires the GitHub environment "${actual}", not "${wanted}"`];
}

function lastLine(text) {
	return (
		String(text)
			.trim()
			.split("\n")
			.map((line) => line.trim())
			.filter(Boolean)
			.at(-1) ?? "no output"
	);
}

/**
 * Runs npm from the repo root. Captured runs get no stdin, so npm cannot stop
 * to prompt for a one-time password; interactive runs share this terminal, so
 * it can.
 */
/**
 * Whether npm can prompt here. It asks for two-factor authentication (a login
 * URL to open, or a one-time password) only on a terminal.
 */
function hasTerminal() {
	return Boolean(process.stdin.isTTY && process.stdout.isTTY);
}

/**
 * Runs npm. An `interactive` call on a terminal shares it, so npm can prompt;
 * without one, npm cannot prompt anyway, so its output is captured, to explain
 * a failure, and then printed as it would have been.
 *
 * @returns {{ status: number, stdout: string, stderr: string, captured: boolean }}
 *   `captured` is false when npm wrote straight to the terminal.
 */
function runNpm(args, { interactive = false } = {}) {
	const shared = interactive && hasTerminal();
	const options = {
		cwd: REPO_ROOT,
		encoding: "utf8",
		stdio: shared ? "inherit" : [interactive ? "inherit" : "ignore", "pipe", "pipe"],
	};
	const result =
		process.platform === "win32"
			? spawnSync(windowsCommandLine(args), { ...options, shell: true })
			: spawnSync("npm", args, options);
	if (result.error) throw result.error;
	const run = {
		status: result.status ?? 1,
		stdout: result.stdout ?? "",
		stderr: result.stderr ?? "",
		captured: !shared,
	};
	if (interactive && !shared) {
		process.stdout.write(run.stdout);
		process.stderr.write(run.stderr);
	}
	return run;
}

function listTrust(name) {
	const result = runNpm(["trust", "list", name, "--json", ...TRUST_REGISTRY_ARGS]);
	if (result.status !== 0) {
		const output = `${result.stdout}\n${result.stderr}`;
		return {
			ok: false,
			reason: wantsOneTimePassword(output)
				? "npm wants 2FA before it lists publishers; it will ask while creating instead"
				: npmErrorSummary(output),
		};
	}
	try {
		return { ok: true, configs: parseJsonStream(result.stdout) };
	} catch (error) {
		return { ok: false, reason: `could not read npm's answer: ${error.message}` };
	}
}

function describeConfig(config) {
	const parts = [
		config.type ?? "unknown provider",
		config.repository,
		config.file,
		config.environment ? `environment ${config.environment}` : undefined,
		Array.isArray(config.permissions) ? `allows ${config.permissions.join(", ")}` : undefined,
		config.id ? `id ${config.id}` : undefined,
	];
	return parts.filter(Boolean).join(", ");
}

async function configurePackage(pkg, { repository, workflow, environment, dryRun, loggedIn }) {
	console.log(`\n${pkg.name}`);
	const listing = loggedIn ? listTrust(pkg.name) : { ok: false, reason: "not logged in" };
	const trust = listing.ok
		? classifyTrust(listing.configs, { repository, workflow, environment })
		: undefined;

	if (trust === undefined) {
		console.log(`  existing publishers: unknown (${listing.reason})`);
	} else {
		for (const config of [...trust.matches, ...trust.others]) {
			console.log(`  existing publisher: ${describeConfig(config)}`);
		}
	}

	if (trust?.status === "trusted") {
		console.log(`  ✓ already trusts ${workflow}`);
		return "trusted";
	}
	if (trust?.status === "trusted-unverified") {
		console.log(`  ✓ already trusts ${workflow}`);
		console.log(
			'  ! npm did not say what it allows. On npmjs.com, check that "npm publish" is an allowed action.',
		);
		return "trusted";
	}
	if (trust?.status === "misconfigured") {
		console.log(`  ✖ trusts ${workflow}, but ${trust.problems.join("; and ")}.`);
		console.log("    Replace it: revoke it, then run this script again.");
		for (const config of trust.matches) {
			if (config.id) {
				const revoke = ["trust", "revoke", pkg.name, "--id", config.id, ...TRUST_REGISTRY_ARGS];
				console.log(`      ${printableCommand(revoke)}`);
			}
		}
		return "attention";
	}

	const args = trustCommandArgs(pkg.name, repository, workflow, environment);
	if (dryRun) {
		console.log(`  would run: ${printableCommand(args)}`);
		return "would-create";
	}

	// The `npm trust list` call above counts toward the registry's rate limit.
	await sleep(CALL_SPACING_MS);
	const result = runNpm(args, { interactive: true });
	if (result.status === 0) {
		console.log(`  ✓ now trusts ${workflow}`);
		return "created";
	}
	console.log(`  ✖ npm trust exited with status ${result.status}; npm's error is above.`);
	// Output npm wrote straight to the terminal cannot be read: give every hint.
	const kind = result.captured ? trustFailureKind(`${result.stdout}\n${result.stderr}`) : "unknown";
	if (kind === "2fa") {
		console.log("    npm wanted two-factor authentication it had no terminal to ask for (EOTP).");
		return "needs-terminal";
	}
	if (kind === "unknown") {
		console.log(
			"    EOTP means npm wanted two-factor authentication it could not ask for: run this from a terminal.",
		);
	}
	console.log(
		`    403 Forbidden means npm will not let this account manage ${pkg.name}: it needs write access (see \`${printableCommand(["access", "list", "collaborators", pkg.name, ...registryArgs(pkg.name)])}\`) and two-factor authentication turned on.`,
	);
	if (trust?.status === "other" || trust === undefined) {
		console.log(
			"    If npm says a trusted publisher already exists, the registry allows only one per package.\n" +
				`    Look at it with \`${printableCommand(["trust", "list", pkg.name, ...TRUST_REGISTRY_ARGS])}\`; to replace it, revoke it by id and run this script again.`,
		);
	}
	return "failed";
}

async function confirm(question) {
	const prompt = createInterface({ input: process.stdin, output: process.stdout });
	try {
		const answer = await prompt.question(question);
		return /^y(es)?$/i.test(answer.trim());
	} finally {
		prompt.close();
	}
}

async function main(argv) {
	const options = parseArgs(argv);
	if (options.help) {
		console.log(USAGE);
		return 0;
	}

	const npmVersion = runNpm(["--version"]).stdout.trim();
	if (compareVersions(npmVersion, MIN_NPM_VERSION) < 0) {
		throw new Error(
			`npm ${npmVersion} cannot create trusted publishers that may publish; npm ${MIN_NPM_VERSION} or later is required.\nUpgrade with: npm install --global npm@latest`,
		);
	}

	const packages = selectPackages(readPublicPackages(PACKAGES_DIR), options.packages);
	const repository = sharedRepository(packages);
	if (process.platform === "win32" && packages.length > 0) {
		// Fail here, before the plan and the prompt, rather than at the first package.
		windowsCommandLine(
			trustCommandArgs(packages[0].name, repository, options.workflow, options.environment),
		);
	}

	const whoami = runNpm(["whoami", ...registryArgs()]);
	const loggedIn = whoami.status === 0;
	if (!loggedIn && !options.dryRun) {
		throw new Error(
			`Not logged in to registry.npmjs.org. Run \`npm login --registry ${REGISTRY}\` first: trust commands need a maintainer session with 2FA, not an automation token.`,
		);
	}

	const user = loggedIn ? whoami.stdout.trim() : "";
	const twoFactor = loggedIn
		? twoFactorState(runNpm(["profile", "get", "--json", ...registryArgs()]))
		: "unknown";
	if (twoFactor === "off" && !options.dryRun) throw new Error(twoFactorHelp(user));

	console.log(`Repository: ${repository}`);
	console.log(
		`Workflow:   ${options.workflow}${options.environment ? `, environment ${options.environment}` : ""}`,
	);
	console.log(
		`npm:        ${npmVersion}${loggedIn ? `, logged in as ${user}` : ", not logged in (dry run without registry lookups)"}`,
	);
	if (twoFactor === "off") console.log(`\n${twoFactorHelp(user)}`);
	console.log("\nPlan:");

	const plans = packages.map((pkg) => {
		const versions = parseRegistryVersionsFor(pkg.name);
		return { pkg, ...planPackage(pkg, versions, options) };
	});
	const nameWidth = Math.max(...plans.map(({ pkg }) => pkg.name.length));
	for (const { pkg, action, reason } of plans) {
		console.log(`  ${action === "configure" ? "+" : "-"} ${pkg.name.padEnd(nameWidth)}  ${reason}`);
	}

	const planned = plans.filter(({ action }) => action === "configure");
	if (planned.length === 0) {
		console.log("\nNothing to configure.");
		return 0;
	}

	const denied = user && !options.skipAccessCheck ? packagesWithoutWriteAccess(planned, user) : [];
	if (denied.length > 0) printAccessHelp(denied, user, planned.length);
	const targets = planned.filter(({ pkg }) => !denied.some((entry) => entry.pkg === pkg));
	if (targets.length === 0) return 1;
	if (denied.length > 0) {
		console.log(
			`\nContinuing with the ${targets.length} package(s) npm lists you as able to write.`,
		);
	}

	if (!options.dryRun && !options.yes) {
		if (!process.stdin.isTTY) {
			throw new Error(
				"Not continuing without confirmation. Run this from a terminal: npm needs one to ask for two-factor authentication while it creates the publishers (--yes skips this question, not npm's).",
			);
		}
		const proceed = await confirm(
			`\nMake ${options.workflow} the trusted publisher of ${targets.length} package(s)? [y/N] `,
		);
		if (!proceed) {
			console.log("Cancelled.");
			return 1;
		}
	}

	if (!options.dryRun && !hasTerminal()) {
		console.log(
			"\nNo terminal: npm cannot ask for two-factor authentication here, so creating a publisher will likely fail with EOTP. If it does, this stops after that package.",
		);
	}

	const outcomes = await configureEach(
		targets.map(({ pkg }) => pkg),
		(pkg) =>
			configurePackage(pkg, {
				repository,
				workflow: options.workflow,
				environment: options.environment,
				dryRun: options.dryRun,
				loggedIn,
			}),
		() => (options.dryRun ? Promise.resolve() : sleep(CALL_SPACING_MS)),
	);

	const namesWith = (outcome) =>
		outcomes.filter((entry) => entry.outcome === outcome).map((entry) => entry.name);
	const rows = [
		["created", namesWith("created")],
		["already trusted", namesWith("trusted")],
		["would create", namesWith("would-create")],
		["needs attention", namesWith("attention")],
		["failed", namesWith("failed")],
		["needs a terminal", namesWith("needs-terminal")],
		["not tried", namesWith("not-tried")],
	].filter(([, names]) => names.length > 0);
	console.log("\nSummary:");
	for (const [label, names] of rows) {
		console.log(`  ${label.padEnd(16)} ${names.length}  ${names.join(", ")}`);
	}
	if (namesWith("created").length > 0) {
		console.log(
			"\nNext: publish within 2 days. Merge the release PR, or re-run the failed Release workflow run.",
		);
	}
	if (namesWith("needs-terminal").length > 0) {
		console.log(`\n${TERMINAL_HELP}`);
	}
	const problems = outcomes.filter(({ outcome }) => isProblem(outcome)).length + denied.length;
	return problems > 0 ? 1 : 0;
}

/**
 * Finds the planned packages npm does not list `user` as able to write. A
 * package whose collaborators npm will not show is left in, not guessed at.
 */
function packagesWithoutWriteAccess(planned, user) {
	return planned.flatMap(({ pkg }) => {
		const collaborators = parseCollaborators(
			runNpm(["access", "list", "collaborators", pkg.name, "--json", ...registryArgs(pkg.name)]),
		);
		return hasWriteAccess(collaborators, user) === false
			? [{ pkg, writers: writersOf(collaborators) }]
			: [];
	});
}

const TERMINAL_HELP =
	"npm wanted two-factor authentication (EOTP) and had no terminal to ask on. Run this script from a terminal, not through a pipe or another program's shell: npm then shows a login link to open, or asks for a one-time password.";

function twoFactorHelp(user) {
	return [
		`${user} does not have two-factor authentication turned on. npm refuses to manage trusted publishers`,
		"for an account without it, and answers 403 Forbidden to every request.",
		"Turn it on at https://www.npmjs.com/ (your avatar, Account, Two-Factor Authentication), then run this again.",
	].join("\n");
}

function printAccessHelp(denied, user, plannedCount) {
	console.log(
		`\nAccess: npm lists no write access for ${user} on ${denied.length} of the ${plannedCount} package(s) above.`,
	);
	// Not Map.groupBy: npm 11 still runs on Node 20, which lacks it.
	const byWriters = new Map();
	for (const entry of denied) {
		const key = entry.writers.join(", ") || "nobody it shows";
		byWriters.set(key, [...(byWriters.get(key) ?? []), entry]);
	}
	for (const [writers, entries] of byWriters) {
		console.log(`  write access: ${writers}`);
		console.log(`    ${entries.map(({ pkg }) => pkg.name).join(", ")}`);
	}
	const registry = ["--registry", REGISTRY];
	console.log(
		[
			"Creating a trusted publisher needs write access to the package; without it npm answers 403 Forbidden.",
			"Either:",
			"  - log in as an account with write access, then run this again:",
			`      ${printableCommand(["logout", ...registry])}`,
			`      ${printableCommand(["login", ...registry])}`,
			`  - or have one of those accounts give ${user} access to each package, then run this again:`,
			`      ${printableCommand(["owner", "add", user, "<package>", ...registry])}`,
			"If your access comes through an npm org team that npm does not list here, run this again with --skip-access-check.",
		].join("\n"),
	);
}

function parseRegistryVersionsFor(name) {
	try {
		return parseRegistryVersions(
			runNpm(["view", name, "versions", "--json", ...registryArgs(name)]),
		);
	} catch (error) {
		throw new Error(`${name}: ${error.message}`);
	}
}

function isCliEntryPoint() {
	return process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
}

//#endregion

if (isCliEntryPoint()) {
	main(process.argv.slice(2)).then(
		(code) => {
			process.exitCode = code;
		},
		(error) => {
			console.error(error instanceof Error ? error.message : String(error));
			process.exitCode = 1;
		},
	);
}
