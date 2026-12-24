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

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
	classifyTrust,
	compareVersions,
	configureEach,
	DEFAULT_WORKFLOW,
	hasWriteAccess,
	isProblem,
	npmErrorSummary,
	parseCollaborators,
	parseArgs,
	parseJsonStream,
	parseRegistryVersions,
	planPackage,
	REGISTRY,
	readPublicPackages,
	registryArgs,
	repositorySlug,
	selectPackages,
	sharedRepository,
	printableCommand,
	trustCommandArgs,
	trustFailureKind,
	twoFactorState,
	wantsOneTimePassword,
	windowsCommandLine,
	writersOf,
} from "./configure-trusted-publishers.mjs";

const TARGET = { repository: "acme/widgets", workflow: "release.yml" };
const publisher = (overrides = {}) => ({
	id: "00000000-0000-0000-0000-000000000001",
	type: "github",
	repository: "acme/widgets",
	file: "release.yml",
	permissions: ["createPackage"],
	...overrides,
});
const pkg = (overrides = {}) => ({
	dir: "dsa",
	name: "@acme/dsa",
	version: "1.2.0",
	repository: "acme/widgets",
	...overrides,
});

describe("parseArgs", () => {
	it("defaults to the release workflow and configures nothing optional", () => {
		assert.deepEqual(parseArgs([]), {
			all: false,
			dryRun: false,
			environment: "",
			help: false,
			packages: [],
			skipAccessCheck: false,
			workflow: DEFAULT_WORKFLOW,
			yes: false,
		});
	});

	it("reads every flag, in both value spellings", () => {
		const options = parseArgs([
			"--all",
			"--dry-run",
			"-y",
			"--package",
			"@acme/dsa",
			"--package=@acme/ui",
			"--workflow=publish.yaml",
		]);
		assert.equal(options.all, true);
		assert.equal(options.dryRun, true);
		assert.equal(options.yes, true);
		assert.deepEqual(options.packages, ["@acme/dsa", "@acme/ui"]);
		assert.equal(options.workflow, "publish.yaml");
		assert.equal(parseArgs(["-h"]).help, true);
		assert.equal(parseArgs(["--environment", "npm"]).environment, "npm");
		assert.equal(parseArgs(["--skip-access-check"]).skipAccessCheck, true);
	});

	it("rejects a workflow given as a path, since npm matches the bare filename", () => {
		assert.throws(
			() => parseArgs(["--workflow", ".github/workflows/release.yml"]),
			/bare workflow filename/,
		);
		assert.throws(() => parseArgs(["--workflow=../release.yml"]), /bare workflow filename/);
		assert.throws(() => parseArgs(["--workflow", "release.json"]), /bare workflow filename/);
	});

	it("rejects unknown options and options missing their value", () => {
		assert.throws(() => parseArgs(["--force"]), /Unknown option: --force/);
		assert.throws(() => parseArgs(["--package"]), /--package needs a value/);
		assert.throws(() => parseArgs(["--package", "--all"]), /--package needs a value/);
		assert.throws(() => parseArgs(["--environment="]), /non-empty name/);
	});
});

describe("compareVersions", () => {
	it("orders by major, then minor, then patch", () => {
		assert.equal(compareVersions("11.15.0", "11.15.0"), 0);
		assert.equal(compareVersions("11.21.3", "11.15.0"), 1);
		assert.equal(compareVersions("11.9.9", "11.15.0"), -1);
		assert.equal(compareVersions("10.99.99", "11.0.0"), -1);
		assert.equal(compareVersions("v12.0.0", "11.15.0"), 1);
	});

	it("puts a pre-release before its release", () => {
		assert.equal(compareVersions("11.15.0-pre.1", "11.15.0"), -1);
		assert.equal(compareVersions("11.15.0", "11.15.0-pre.1"), 1);
		assert.equal(compareVersions("11.15.1-pre.1", "11.15.0"), 1);
	});
});

describe("repositorySlug", () => {
	it("reads the forms package.json allows for GitHub", () => {
		assert.equal(
			repositorySlug({ type: "git", url: "git+https://github.com/acme/widgets.git" }),
			"acme/widgets",
		);
		assert.equal(repositorySlug("https://github.com/acme/widgets"), "acme/widgets");
		assert.equal(repositorySlug("git+ssh://git@github.com/acme/widgets.git"), "acme/widgets");
		assert.equal(repositorySlug("git@github.com:acme/widgets.git"), "acme/widgets");
		assert.equal(repositorySlug("github:acme/widgets"), "acme/widgets");
		assert.equal(repositorySlug("acme/widgets"), "acme/widgets");
		assert.equal(repositorySlug("acme/widgets.js"), "acme/widgets.js");
	});

	it("returns null for anything that is not a GitHub repository", () => {
		assert.equal(repositorySlug("https://gitlab.com/acme/widgets.git"), null);
		assert.equal(repositorySlug({ type: "git" }), null);
		assert.equal(repositorySlug(undefined), null);
		assert.equal(repositorySlug(null), null);
	});
});

describe("parseJsonStream", () => {
	it("reads nothing as no publishers", () => {
		assert.deepEqual(parseJsonStream(""), []);
		assert.deepEqual(parseJsonStream("\n\n"), []);
	});

	it("reads back-to-back pretty-printed objects", () => {
		const first = publisher();
		const second = publisher({ id: "2", file: "other.yml" });
		const text = `\n${JSON.stringify(first, null, 2)}\n\n${JSON.stringify(second, null, 2)}\n\n`;
		assert.deepEqual(parseJsonStream(text), [first, second]);
	});

	it("is not fooled by brackets and escaped quotes inside strings", () => {
		const tricky = { file: 'a}b{"c"]', note: "\\" };
		assert.deepEqual(parseJsonStream(`${JSON.stringify(tricky)}${JSON.stringify({ n: 1 })}`), [
			tricky,
			{ n: 1 },
		]);
	});

	it("flattens a top-level array", () => {
		assert.deepEqual(
			parseJsonStream(JSON.stringify([publisher(), publisher({ id: "2" })])).length,
			2,
		);
	});

	it("throws on output that is not JSON documents", () => {
		assert.throws(() => parseJsonStream("npm warn something\n{}"), SyntaxError);
		assert.throws(() => parseJsonStream('{"id": "1"'), /middle of a JSON document/);
	});
});

describe("classifyTrust", () => {
	it("reports none when the package has no publishers", () => {
		assert.equal(classifyTrust([], TARGET).status, "none");
	});

	it("reports trusted when a publisher for this repo and workflow may publish", () => {
		assert.equal(classifyTrust([publisher()], TARGET).status, "trusted");
		assert.equal(
			classifyTrust([publisher({ repository: "Acme/Widgets" })], TARGET).status,
			"trusted",
		);
	});

	it("reports other when the publishers name another workflow or repo", () => {
		const result = classifyTrust(
			[publisher({ file: "release-package.yml" }), publisher({ repository: "acme/fork" })],
			TARGET,
		);
		assert.equal(result.status, "other");
		assert.equal(result.others.length, 2);
	});

	it("reports misconfigured when the matching publisher may only stage", () => {
		const result = classifyTrust([publisher({ permissions: ["createStagedPackage"] })], TARGET);
		assert.equal(result.status, "misconfigured");
		assert.match(result.problems.join(), /does not allow "npm publish"/);
	});

	it("reports misconfigured when the matching publisher requires an environment", () => {
		const result = classifyTrust([publisher({ environment: "npm" })], TARGET);
		assert.equal(result.status, "misconfigured");
		assert.match(result.problems.join(), /environment "npm"/);
	});

	it("compares environments when one is asked for", () => {
		const wanted = { ...TARGET, environment: "npm" };
		assert.equal(classifyTrust([publisher({ environment: "npm" })], wanted).status, "trusted");
		const unrestricted = classifyTrust([publisher()], wanted);
		assert.equal(unrestricted.status, "misconfigured");
		assert.match(unrestricted.problems.join(), /does not require the GitHub environment "npm"/);
		const other = classifyTrust([publisher({ environment: "staging" })], wanted);
		assert.match(other.problems.join(), /"staging", not "npm"/);
	});

	it("prefers a usable match over a broken one", () => {
		const result = classifyTrust(
			[publisher({ environment: "npm" }), publisher({ id: "2" })],
			TARGET,
		);
		assert.equal(result.status, "trusted");
	});

	it("reports trusted-unverified when npm does not say what the match allows", () => {
		const { permissions: _permissions, ...withoutPermissions } = publisher();
		assert.equal(classifyTrust([withoutPermissions], TARGET).status, "trusted-unverified");
	});
});

describe("parseRegistryVersions", () => {
	it("reads a never-published package as null", () => {
		assert.equal(
			parseRegistryVersions({ status: 1, stdout: '{"error":{"code":"E404"}}', stderr: "" }),
			null,
		);
		assert.equal(
			parseRegistryVersions({ status: 1, stdout: "", stderr: "npm error code E404" }),
			null,
		);
	});

	it("reads one version or many", () => {
		assert.deepEqual(parseRegistryVersions({ status: 0, stdout: '"1.0.0"\n', stderr: "" }), [
			"1.0.0",
		]);
		assert.deepEqual(
			parseRegistryVersions({ status: 0, stdout: '["1.0.0","1.1.0"]', stderr: "" }),
			["1.0.0", "1.1.0"],
		);
	});

	it("does not read other failures as never published", () => {
		assert.throws(
			() => parseRegistryVersions({ status: 1, stdout: "", stderr: "npm error code ETIMEDOUT\n" }),
			/ETIMEDOUT/,
		);
		assert.throws(
			() => parseRegistryVersions({ status: 0, stdout: '{"a":1}', stderr: "" }),
			/unexpected shape/,
		);
	});
});

describe("planPackage", () => {
	it("configures a package whose version is not published yet", () => {
		assert.equal(planPackage(pkg(), ["1.1.0"], { all: false }).action, "configure");
	});

	it("skips a package whose version is already published, unless --all", () => {
		assert.equal(planPackage(pkg(), ["1.2.0"], { all: false }).action, "skip");
		assert.equal(planPackage(pkg(), ["1.2.0"], { all: true }).action, "configure");
	});

	it("skips a never-published package, even with --all, since npm needs it to exist", () => {
		const plan = planPackage(pkg(), null, { all: true });
		assert.equal(plan.action, "skip");
		assert.match(plan.reason, /never published/);
	});
});

describe("readPublicPackages", () => {
	it("reads public packages sorted by name and leaves out private ones and loose folders", () => {
		const root = mkdtempSync(join(tmpdir(), "resq-trust-"));
		try {
			const write = (dir, manifest) => {
				mkdirSync(join(root, dir));
				writeFileSync(join(root, dir, "package.json"), JSON.stringify(manifest));
			};
			write("ui", { name: "@acme/ui", version: "2.0.0", repository: "github:acme/widgets" });
			write("dsa", {
				name: "@acme/dsa",
				version: "1.0.0",
				repository: { url: "git+https://github.com/acme/widgets.git" },
			});
			write("internal", { name: "@acme/internal", version: "0.0.0", private: true });
			mkdirSync(join(root, "not-a-package"));

			assert.deepEqual(readPublicPackages(root), [
				{ dir: "dsa", name: "@acme/dsa", version: "1.0.0", repository: "acme/widgets" },
				{ dir: "ui", name: "@acme/ui", version: "2.0.0", repository: "acme/widgets" },
			]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("throws on a manifest without a name or version", () => {
		const root = mkdtempSync(join(tmpdir(), "resq-trust-"));
		try {
			mkdirSync(join(root, "broken"));
			writeFileSync(join(root, "broken", "package.json"), JSON.stringify({ name: "@acme/broken" }));
			assert.throws(() => readPublicPackages(root), /needs a string "name" and "version"/);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("selectPackages and sharedRepository", () => {
	const packages = [pkg(), pkg({ dir: "ui", name: "@acme/ui" })];

	it("selects all packages, or only the named ones", () => {
		assert.equal(selectPackages(packages, []).length, 2);
		assert.deepEqual(
			selectPackages(packages, ["@acme/ui"]).map((entry) => entry.name),
			["@acme/ui"],
		);
		assert.throws(
			() => selectPackages(packages, ["@acme/nope"]),
			/Not a public package in this repo: @acme\/nope/,
		);
	});

	it("returns the one repository all packages name", () => {
		assert.equal(sharedRepository(packages), "acme/widgets");
	});

	it("refuses packages that name no repository or different ones", () => {
		assert.throws(() => sharedRepository([pkg({ repository: null })]), /No GitHub repository/);
		assert.throws(
			() => sharedRepository([pkg(), pkg({ repository: "acme/other" })]),
			/different repositories/,
		);
	});
});

describe("write access", () => {
	const answer = (stdout, status = 0) => ({ status, stdout, stderr: "" });

	it("reads npm's collaborator list", () => {
		assert.deepEqual(parseCollaborators(answer('{\n  "resq-eng": "read-write"\n}\n')), {
			"resq-eng": "read-write",
		});
		assert.deepEqual(parseCollaborators(answer('{"a":"read-write","b":"read-only","c":7}')), {
			a: "read-write",
			b: "read-only",
		});
	});

	it("gives no answer when npm failed or printed something else", () => {
		assert.equal(parseCollaborators(answer("", 1)), null);
		assert.equal(parseCollaborators(answer("not json")), null);
		assert.equal(parseCollaborators(answer('["resq-eng"]')), null);
		assert.equal(parseCollaborators(answer("null")), null);
	});

	it("needs read-write, matched case-insensitively", () => {
		const collaborators = { "resq-eng": "read-write", reader: "read-only" };
		assert.equal(hasWriteAccess(collaborators, "resq-eng"), true);
		assert.equal(hasWriteAccess(collaborators, "RESQ-ENG"), true);
		assert.equal(hasWriteAccess(collaborators, "reader"), false);
		assert.equal(hasWriteAccess(collaborators, "outsider"), false);
		assert.equal(hasWriteAccess(null, "resq-eng"), null);
	});

	it("lists who can write, sorted", () => {
		assert.deepEqual(writersOf({ zed: "read-write", amy: "read-write", bob: "read-only" }), [
			"amy",
			"zed",
		]);
		assert.deepEqual(writersOf(null), []);
	});
});

describe("twoFactorState", () => {
	const profile = (value, status = 0) => ({ status, stdout: JSON.stringify(value) });

	it("reads 2FA as off when npm reports it disabled or not finished", () => {
		assert.equal(twoFactorState(profile({ name: "eng", tfa: false })), "off");
		assert.equal(twoFactorState(profile({ name: "eng", tfa: null })), "off");
		assert.equal(
			twoFactorState(profile({ name: "eng", tfa: { pending: true, mode: "auth-and-writes" } })),
			"off",
		);
	});

	it("reads 2FA as on for either mode", () => {
		for (const mode of ["auth-and-writes", "auth-only"]) {
			assert.equal(twoFactorState(profile({ name: "eng", tfa: { pending: false, mode } })), "on");
		}
	});

	it("does not guess when npm failed or answered in another shape", () => {
		assert.equal(twoFactorState({ status: 1, stdout: "" }), "unknown");
		assert.equal(twoFactorState({ status: 0, stdout: "not json" }), "unknown");
		assert.equal(twoFactorState(profile({ name: "eng" })), "unknown");
		assert.equal(twoFactorState(profile({ name: "eng", tfa: { pending: false } })), "unknown");
		assert.equal(twoFactorState(profile(["eng"])), "unknown");
	});
});

describe("wantsOneTimePassword", () => {
	it("recognises npm's EOTP error and its one-time password prompt", () => {
		assert.equal(
			wantsOneTimePassword(
				"npm error code EOTP\nnpm error This operation requires a one-time password.",
			),
			true,
		);
		assert.equal(
			wantsOneTimePassword("This operation requires a one-time password from your authenticator."),
			true,
		);
		assert.equal(wantsOneTimePassword("npm ERR! Enter OTP:"), true);
	});

	it("does not read other failures as 2FA", () => {
		assert.equal(
			wantsOneTimePassword("npm error code E403\nnpm error 403 403 Forbidden - PUT …"),
			false,
		);
		assert.equal(wantsOneTimePassword("npm error code E404"), false);
		assert.equal(wantsOneTimePassword("a hotpot of output"), false);
	});
});

describe("trustFailureKind", () => {
	it("reads EOTP as 2fa, even beside a 403", () => {
		assert.equal(trustFailureKind("npm error code EOTP\nnpm error 403 Forbidden"), "2fa");
	});

	it("reads a 403 as forbidden", () => {
		assert.equal(
			trustFailureKind("npm error code E403\nnpm error 403 403 Forbidden - POST https://…"),
			"forbidden",
		);
		assert.equal(trustFailureKind("npm error 403 Forbidden - POST https://…"), "forbidden");
	});

	it("reads anything else as unknown", () => {
		assert.equal(trustFailureKind("npm error code E409\nnpm error 409 Conflict"), "unknown");
		assert.equal(trustFailureKind(""), "unknown");
	});
});

describe("configureEach", () => {
	const named = (...names) => names.map((name) => ({ name }));

	it("configures every package in order, pausing between them", async () => {
		const events = [];
		const outcomes = await configureEach(
			named("a", "b", "c"),
			async ({ name }) => {
				events.push(name);
				return "created";
			},
			async () => {
				events.push("pause");
			},
		);
		assert.deepEqual(events, ["a", "pause", "b", "pause", "c"]);
		assert.deepEqual(
			outcomes.map(({ outcome }) => outcome),
			["created", "created", "created"],
		);
	});

	it("keeps going after an ordinary failure", async () => {
		const outcomes = await configureEach(
			named("a", "b"),
			async ({ name }) => (name === "a" ? "failed" : "created"),
			async () => {},
		);
		assert.deepEqual(outcomes, [
			{ name: "a", outcome: "failed" },
			{ name: "b", outcome: "created" },
		]);
	});

	it("stops calling npm after a package needs a terminal for 2FA", async () => {
		const tried = [];
		let pauses = 0;
		const outcomes = await configureEach(
			named("a", "b", "c", "d"),
			async ({ name }) => {
				tried.push(name);
				return name === "b" ? "needs-terminal" : "created";
			},
			async () => {
				pauses += 1;
			},
		);
		assert.deepEqual(tried, ["a", "b"]);
		assert.equal(pauses, 1);
		assert.deepEqual(outcomes, [
			{ name: "a", outcome: "created" },
			{ name: "b", outcome: "needs-terminal" },
			{ name: "c", outcome: "not-tried" },
			{ name: "d", outcome: "not-tried" },
		]);
	});
});

describe("isProblem", () => {
	it("counts everything but a created, trusted or would-create publisher", () => {
		for (const outcome of ["created", "trusted", "would-create"])
			assert.equal(isProblem(outcome), false);
		for (const outcome of ["attention", "failed", "needs-terminal", "not-tried"]) {
			assert.equal(isProblem(outcome), true);
		}
	});
});

describe("npmErrorSummary", () => {
	it("picks npm's code and message instead of the log path", () => {
		const output = [
			"npm notice npm tokens that bypass 2FA are being restricted",
			"npm error code E403",
			"npm error 403 403 Forbidden - GET https://registry.npmjs.org/-/package/@acme%2fui/trust",
			"npm error 403 In most cases, you or one of your dependencies are requesting",
			"npm error A complete log of this run can be found in: /home/u/.npm/_logs/x-debug-0.log",
		].join("\n");
		assert.equal(
			npmErrorSummary(output),
			"E403: 403 Forbidden - GET https://registry.npmjs.org/-/package/@acme%2fui/trust",
		);
	});

	it("handles the older npm ERR! prefix, a bare code, and output without an npm error", () => {
		assert.equal(
			npmErrorSummary("npm ERR! code E404\nnpm ERR! 404 Not Found"),
			"E404: 404 Not Found",
		);
		assert.equal(npmErrorSummary("npm error code EOTP\n"), "EOTP");
		assert.equal(npmErrorSummary("something\nwent wrong\n"), "went wrong");
	});
});

describe("npm arguments", () => {
	it("pins the public registry, for the package's scope too", () => {
		assert.deepEqual(registryArgs(), ["--registry", REGISTRY]);
		assert.deepEqual(registryArgs("@acme/dsa"), [
			"--registry",
			REGISTRY,
			`--@acme:registry=${REGISTRY}`,
		]);
		assert.deepEqual(registryArgs("unscoped"), ["--registry", REGISTRY]);
	});

	it("creates a GitHub publisher that may run npm publish", () => {
		const args = trustCommandArgs("@acme/dsa", "acme/widgets", "release.yml");
		assert.deepEqual(args.slice(0, 3), ["trust", "github", "@acme/dsa"]);
		assert.equal(args[args.indexOf("--file") + 1], "release.yml");
		assert.equal(args[args.indexOf("--repository") + 1], "acme/widgets");
		assert.ok(args.includes("--allow-publish"));
		assert.ok(!args.includes("--allow-stage-publish"));
		assert.equal(args[args.indexOf("--registry") + 1], REGISTRY);
	});

	it("adds the environment only when one is asked for", () => {
		assert.ok(
			!trustCommandArgs("@acme/dsa", "acme/widgets", "release.yml").includes("--environment"),
		);
		const args = trustCommandArgs("@acme/dsa", "acme/widgets", "release.yml", "npm");
		assert.equal(args[args.indexOf("--environment") + 1], "npm");
	});

	it("quotes each argument that cmd.exe could split or interpret on Windows", () => {
		const line = windowsCommandLine(
			trustCommandArgs("@acme/dsa", "acme/widgets", "release.yml", "npm release"),
		);
		assert.ok(line.startsWith("npm.cmd trust github @acme/dsa --file release.yml "));
		assert.ok(line.includes('--environment "npm release"'));
		assert.ok(line.endsWith(`--registry ${REGISTRY}`));
		assert.equal(
			windowsCommandLine(["view", "a&b", "x|y", "(z)"]),
			'npm.cmd view "a&b" "x|y" "(z)"',
		);
		assert.equal(
			windowsCommandLine(registryArgs("@acme/dsa")),
			`npm.cmd --registry ${REGISTRY} "--@acme:registry=${REGISTRY}"`,
		);
	});

	it("refuses an argument cmd.exe would change even inside quotes", () => {
		for (const arg of ['say "hi"', "100%", "%PATH%", "line\nbreak", "ends\\"]) {
			assert.throws(() => windowsCommandLine(["trust", arg]), /through cmd\.exe unchanged/, arg);
		}
	});

	it("prints commands quoted for the maintainer's shell", () => {
		const args = trustCommandArgs("@acme/dsa", "acme/widgets", "release.yml", "npm release");
		const posix = printableCommand(args, "linux");
		assert.ok(posix.startsWith("npm trust github @acme/dsa --file release.yml "));
		assert.ok(posix.includes("--environment 'npm release'"));
		assert.equal(printableCommand(["trust", "it's"], "darwin"), `npm trust 'it'\\''s'`);
		assert.equal(printableCommand(args, "win32"), windowsCommandLine(args));
	});

	it("gives npm trust no scoped registry flag, which it rejects with EUSAGE", () => {
		const args = trustCommandArgs("@acme/dsa", "acme/widgets", "release.yml");
		assert.ok(!args.some((arg) => arg.startsWith("--@")));
	});
});
