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
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
	distTagFor,
	FALLBACK_PRERELEASE_TAG,
	publishedState,
	REGISTRY,
	registryArgs,
} from "./publish-package.mjs";

// The semver copy bundled with npm: the same validator `npm publish` applies to tags.
const npmRoot = execFileSync("npm", ["root", "-g"], {
	encoding: "utf8",
	shell: process.platform === "win32",
}).trim();
const semver = createRequire(import.meta.url)(join(npmRoot, "npm", "node_modules", "semver"));

describe("distTagFor", () => {
	it("publishes a release under latest", () => {
		assert.equal(distTagFor("1.2.3", semver), "latest");
		assert.equal(distTagFor("0.0.1", semver), "latest");
	});

	it("ignores build metadata, which is not a pre-release", () => {
		assert.equal(distTagFor("1.0.0+build-rc", semver), "latest");
		assert.equal(distTagFor("1.0.0+20261221.sha-abc", semver), "latest");
	});

	it("publishes a pre-release under its first identifier", () => {
		assert.equal(distTagFor("1.0.0-rc.1", semver), "rc");
		assert.equal(distTagFor("2.0.0-beta", semver), "beta");
		assert.equal(distTagFor("1.0.0-rc.1+build.5", semver), "rc");
		assert.equal(distTagFor("1.0.0-canary-2.3", semver), "canary-2");
	});

	it("never publishes a pre-release under latest", () => {
		assert.equal(distTagFor("1.0.0-latest.1", semver), FALLBACK_PRERELEASE_TAG);
		assert.equal(distTagFor("1.0.0-LATEST", semver), FALLBACK_PRERELEASE_TAG);
	});

	it("falls back when npm would read the identifier as a version range", () => {
		assert.equal(distTagFor("1.0.0-x.1", semver), FALLBACK_PRERELEASE_TAG);
		assert.equal(distTagFor("1.0.0-X", semver), FALLBACK_PRERELEASE_TAG);
		assert.equal(distTagFor("1.0.0-v1", semver), FALLBACK_PRERELEASE_TAG);
	});

	it("falls back for a numeric or non-name identifier", () => {
		assert.equal(distTagFor("1.0.0-0", semver), FALLBACK_PRERELEASE_TAG);
		assert.equal(distTagFor("1.0.0-1.alpha", semver), FALLBACK_PRERELEASE_TAG);
		assert.equal(distTagFor("1.0.0--dash", semver), FALLBACK_PRERELEASE_TAG);
	});

	it("never returns a tag npm would refuse", () => {
		for (const version of ["1.0.0-x.1", "1.0.0-X", "1.0.0-v1", "1.0.0-rc.1", "1.0.0-0"]) {
			assert.equal(semver.validRange(distTagFor(version, semver)), null, version);
		}
	});

	it("rejects an invalid version", () => {
		assert.throws(() => distTagFor("not-a-version", semver), /Not a valid semver version/);
		assert.throws(() => distTagFor("", semver), /Not a valid semver version/);
	});
});

describe("publishedState", () => {
	const PUBLISHED = { state: "published" };
	const MISSING = { state: "missing" };

	it("reports a version npm returns as published", () => {
		assert.deepEqual(
			publishedState({ status: 0, stdout: "1.2.3\n", stderr: "" }, "1.2.3"),
			PUBLISHED,
		);
		assert.deepEqual(
			publishedState({ status: 0, stdout: '"1.2.3"', stderr: "" }, "1.2.3"),
			PUBLISHED,
		);
	});

	it("reports a missing version or package (E404) as missing", () => {
		const noVersion = "npm error code E404\nnpm error 404 No match found for version 9.9.9\n";
		assert.deepEqual(
			publishedState({ status: 1, stdout: "", stderr: noVersion }, "9.9.9"),
			MISSING,
		);
		const noPackage =
			"npm error code E404\nnpm error 404 Not Found - GET https://registry.npmjs.org/@x%2fy\n";
		assert.deepEqual(
			publishedState({ status: 1, stdout: "", stderr: noPackage }, "1.0.0"),
			MISSING,
		);
	});

	it("treats the empty answer older npm gave for a missing version as missing", () => {
		assert.deepEqual(publishedState({ status: 0, stdout: "", stderr: "" }, "1.0.0"), MISSING);
	});

	it("reports an unclear answer as unknown, with the reason, so the publish still runs", () => {
		const timeout = {
			status: 1,
			stdout: "",
			stderr: "npm error code ETIMEDOUT\nnpm error network timeout\n",
		};
		assert.deepEqual(publishedState(timeout, "1.0.0"), {
			state: "unknown",
			reason: "npm view failed: npm error network timeout",
		});
		const denied = publishedState(
			{ status: 1, stdout: "", stderr: "npm error code E401\n" },
			"1.0.0",
		);
		assert.equal(denied.state, "unknown");
		assert.match(denied.reason, /E401/);
	});

	it("reports an answer naming another version as unknown, not as published", () => {
		assert.deepEqual(publishedState({ status: 0, stdout: "1.2.4\n", stderr: "" }, "1.2.3"), {
			state: "unknown",
			reason: "npm view returned an unexpected answer: 1.2.4",
		});
	});
});

describe("registryArgs", () => {
	it("pins the plain and the scoped registry for a scoped package", () => {
		assert.deepEqual(registryArgs("@resq-systems/dsa"), [
			"--registry",
			REGISTRY,
			`--@resq-systems:registry=${REGISTRY}`,
		]);
	});

	it("pins only the plain registry for an unscoped package", () => {
		assert.deepEqual(registryArgs("left-pad"), ["--registry", REGISTRY]);
	});
});
