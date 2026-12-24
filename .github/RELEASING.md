<!--
  Copyright 2026 ResQ Systems, Inc.

  Licensed under the Apache License, Version 2.0 (the "License");
  you may not use this file except in compliance with the License.
  You may obtain a copy of the License at

      http://www.apache.org/licenses/LICENSE-2.0

  Unless required by applicable law or agreed to in writing, software
  distributed under the License is distributed on an "AS IS" BASIS,
  WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
  See the License for the specific language governing permissions and
  limitations under the License.
-->

# Releasing

## How a release happens

1. Pull requests that change a package add a changeset (see [AGENTS.md](../AGENTS.md)).
2. Every push to `master` runs [`release.yml`](workflows/release.yml). While changesets are pending, it opens or updates the **[Release] Version Packages** pull request.
3. Merging that pull request runs `release.yml` again. This time `bun run release` builds every package and `changeset publish` runs `npm publish` for each package whose version is not on npm yet.
4. The same run mirrors the published packages to GitHub Packages, and the `attest` job records an SBOM and signed build provenance for each tarball.

## How publishing authenticates

Publishing uses **npm trusted publishing** (OIDC). The release job has `id-token: write`, so GitHub gives it a short-lived identity token. For each package, `npm publish` exchanges that token for a publish token valid for that one package. No long-lived npm token is involved, and npm adds provenance on its own.

The exchange works only for a package whose settings on npmjs.com name this repository and `release.yml` as its **trusted publisher**, with **npm publish** among its allowed actions. It also needs npm 11.5.1 or later, so the workflow installs Node 24 first. The runner's default Node ships npm 10.

The `NPM_TOKEN` repository secret is optional. When it is set, [`npm-publish-auth`](actions/npm-publish-auth/action.yml) writes it to `~/.npmrc` as a fallback. npm still tries trusted publishing first for every package, and uses the token only where that fails. The job summary's **npm auth** line says which mode the run used.

## Setting up trusted publishing

You need write access to the packages on npm, with 2FA on your account, and npm 11.15.0 or later locally (`npm install --global npm@latest`). `npm access list collaborators @resq-systems/<name>` shows who has write access, and `npm profile get` shows whether 2FA is on. Without either, npm answers `403 Forbidden` to every trust command; the script checks both first and says what to do. Then, from the repository root:

```sh
npm login --registry https://registry.npmjs.org/
node scripts/release/configure-trusted-publishers.mjs --dry-run   # look first
node scripts/release/configure-trusted-publishers.mjs
```

The [script](../scripts/release/configure-trusted-publishers.mjs) runs `npm trust github` for each package and skips packages that already trust `release.yml`. npm asks for 2FA on the first call. On the npm website you can choose to skip 2FA for the next 5 minutes, which lets the rest go through without more prompts. Run it from a terminal: npm can ask for 2FA only there. Through a pipe or another program's shell, npm fails with `EOTP`, and the script stops after the first package and says so, rather than spending the registry's rate limit on calls that would fail the same way.

**Do this right before the publish.** npm requires a new trusted publisher to complete its first publish within 2 days of being created. That is why, by default, the script only configures packages whose `package.json` version is not on npm yet: the ones the next release run will publish.

- Before merging a release pull request, check out its branch (`changeset-release/master`) and run the script there. It then picks exactly the packages that release will publish.
- `--package @resq-systems/<name>` limits it to one package (repeatable). `--all` includes packages with nothing new to publish.

Once a package has published through its trusted publisher, it needs nothing further.

To do the same by hand, open the package's **Settings** on npmjs.com and add a **Trusted Publisher** for GitHub Actions:

| Field | Value |
| --- | --- |
| Organization or user | `resq-software` |
| Repository | `npm` |
| Workflow filename | `release.yml` |
| Environment | leave empty |
| Allowed actions | include **npm publish** |

### New packages

Trusted publishing cannot create a package. Its first version has to be published with a token: keep `NPM_TOKEN` set while a new package is waiting for its first release, or have a maintainer publish it. Configure its trusted publisher right before its second release.

## Hardening

Once every package has published through its trusted publisher:

1. Delete the `NPM_TOKEN` repository secret, and revoke the token on npmjs.com. New packages and [`release-package.yml`](#publishing-one-package-by-hand) need a token again when they come up.
2. For each package, set **Settings → Publishing access** on npmjs.com to **Require two-factor authentication and disallow tokens**. Trusted publishing keeps working, but no token can publish that package any more, including a restored `NPM_TOKEN`. See [Publishing one package by hand](#publishing-one-package-by-hand) for what that means for `release-package.yml`.
3. Optionally, limit publishing to `master`. A trusted publisher checks the workflow's filename, not the branch it ran from. Anyone who can push a branch can edit `release.yml` on it to run on that branch, and that run could publish. To prevent that:
   - create a GitHub environment restricted to `master`;
   - add `environment: <name>` to the release job;
   - move each package to a publisher that requires that environment, right before its next release, because a re-created publisher is new and the 2-day rule applies again. On the release pull request's branch, run the script with `--environment <name>`. For each pending package whose publisher lacks the environment, it prints the `npm trust revoke` command to run; run those, then run the script again.

   A publisher without an environment keeps working for the job in its environment until then, but it does not enforce the restriction.

## Publishing one package by hand

[`release-package.yml`](workflows/release-package.yml) publishes a single package. Run it from the Actions tab with the package's directory name, such as `dsa`. It uses the same authentication step. However, npm's `npm trust` documentation says a package can have only one trusted publisher, and that is `release.yml`. So this workflow normally publishes with `NPM_TOKEN`, and fails without one; its log says so.

npm's trusted-publishing page says a package can have up to 10. If the registry accepts a second publisher, `--workflow release-package.yml` adds one, subject to the same 2-day rule.

A package whose publishing access disallows tokens (step 2 of [Hardening](#hardening)) accepts only its trusted publishers, so `NPM_TOKEN` cannot publish it from here. To publish it with this workflow, either add `release-package.yml` as a second trusted publisher as above, or switch its publishing access to a setting that allows tokens for that one publish and switch it back afterwards.

The workflow skips a version that is already on npm, so re-running it after a later step failed finishes the GitHub Packages copy and the attestation without publishing again.

To retry a failed release, prefer re-running the failed `release.yml` run. `changeset publish` skips versions that are already on npm, so a re-run publishes only what is missing.

## When a publish fails

npm reports a publish it could not authenticate as `404 Not Found - PUT`, `E401` or `ENEEDAUTH`. For each package that failed, check:

- **Its trusted publisher:** `npm trust list @resq-systems/<name> --registry https://registry.npmjs.org/` should show `resq-software/npm`, `release.yml` and `permissions: publish` (`createPackage` with `--json`). `stage publish` alone cannot publish. If the publisher is wrong, or was created more than 2 days before the publish, revoke it with `npm trust revoke @resq-systems/<name> --id <id> --registry https://registry.npmjs.org/`, then run the script again.
- **The npm version:** the **Check npm supports trusted publishing** step logs it, and it must be 11.5.1 or later.
- **The package's `repository.url`:** it must point at `https://github.com/resq-software/npm`.
- **The fallback token:** if one is expected, check the job summary's **npm auth** line.

Then re-run the failed run: `gh run rerun <run-id> --failed`. A re-run uses the workflow file from the commit that run started on.
