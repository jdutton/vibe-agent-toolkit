# Publishing & Version Management

## Unified Versioning

**CRITICAL**: All packages in this monorepo share the same version. When any package changes, all packages are bumped together. This ensures compatibility and simplifies dependency management.

Every package under `packages/` without `"private": true` in its `package.json` is published,
`vibe-agent-toolkit` (the umbrella that provides the `vat` command) among them; the package table in
the root [`CLAUDE.md`](../CLAUDE.md) shows which ship. The publish order is derived from the
workspace dependency graph, not kept by hand.

## Version Bump Workflow

**Always use the `bump-version` script:**

```bash
# Explicit version
bun run bump-version 0.2.0-rc.1

# Semantic increment
bun run bump-version patch    # 0.1.0 → 0.1.1
bun run bump-version minor    # 0.1.0 → 0.2.0
bun run bump-version major    # 0.1.0 → 1.0.0
```

The script updates every publishable package together.

## CHANGELOG.md Format

**CRITICAL - Read This Carefully:**

CHANGELOG.md uses a strict format. **RC/prerelease versions NEVER get their own section.**

```markdown
## [Unreleased]

### Added
- New feature descriptions here

### Changed
- Change descriptions here

### Fixed
- Bug fix descriptions here

## [0.1.0] - 2026-01-15

### Added
- Previous release features...
```

**Rules:**
- **RC versions (0.1.0-rc.1, 0.1.0-rc.2, etc.)**: Changes stay in `[Unreleased]` section
- **Stable versions (0.1.0, 0.2.0, etc.)**: Move `[Unreleased]` content to new `## [X.Y.Z] - YYYY-MM-DD` section
- **NEVER create sections like `## [0.1.0-rc.1]`** - these will break the release process

**For AI assistants:** Never ask about creating CHANGELOG sections for RC versions. They don't exist.

## Publishing Process (Automated)

**CRITICAL**: Publishing is automated via GitHub Actions. **DO NOT manually publish** unless automation fails.

**Normal Release Workflow:**

1. **Update CHANGELOG.md**
   - **RC releases**: Ensure changes are documented in `[Unreleased]` section
   - **Stable releases**: Move `[Unreleased]` content → `## [X.Y.Z] - YYYY-MM-DD`

2. **Bump version**:
   ```bash
   bun run bump-version 0.1.0-rc.1  # For RC
   bun run bump-version 0.1.0       # For stable
   ```

3. **Build and run the release-readiness check** (catches CHANGELOG, version, metadata and tag issues):
   ```bash
   bun run build
   bun run pre-release
   ```
   `pre-release` is `pre-publish` (full validation, CHANGELOG entry for the current version on a
   stable release, all packages built and version-synchronized, package metadata complete, no
   uncommitted or untracked files) plus the release-readiness checks: a marketplace publish
   dry-run, no tag of this version already on the remote, the npm registry guard (every package
   to publish is on npm already, see [A new package](#a-new-package), and every package removed
   from the repo is deprecated there; on an RC, a prerelease `latest` is a warning), and on a
   stable release a non-empty stamped CHANGELOG section with nothing left under
   `[Unreleased]` and release notes within GitHub's size limit (on an RC, over it is a warning). It needs network access to npmjs.org.

   **Do NOT skip this step** - the CI publish workflow runs the same check against the pushed tag and will fail if it finds issues.

4. **Commit and tag**:
   ```bash
   git add -A && git commit -m "chore: Release vX.Y.Z"
   git tag vX.Y.Z
   git push origin main vX.Y.Z
   ```

5. **Monitor GitHub Actions**:
   - Visit: https://github.com/jdutton/vibe-agent-toolkit/actions
   - Workflow automatically publishes to npm
   - If it fails partway, see [When a publish fails](#when-a-publish-fails)

6. **Stable only: move `next`.** The publish moves `latest` and nothing else, so the
   `verify-dist-tags` job fails and prints one `npm dist-tag add <package>@<version> next` command
   for each package whose `next` is older than the release. Run them from a maintainer's machine
   (each needs a one-time password), then re-run that job alone; it passes once `next` is right.

## How CI signs in to npm

There is no npm token. `publish.yml` uses npm's
[trusted publishing](https://docs.npmjs.com/trusted-publishers/): npm trades the job's GitHub OIDC
identity for a short-lived credential, one package at a time, and attaches provenance. It needs:

- **On npmjs.com, for every published package:** a trusted publisher for GitHub Actions, repository
  `jdutton/vibe-agent-toolkit`, workflow file `publish.yml`, allowed to publish. Every field must
  match exactly; npm does not check them when you save. Renaming the workflow file breaks it.
- **A first publish within 2 days.** A new trusted publisher that has not published by then expires:
  delete it and add it again, then publish.
- **In the workflow:** `id-token: write`, a GitHub-hosted runner, and the npm version npm's page
  asks for. The job runs the CI matrix's Node, because the npm that ships with the declared Node
  floor is too old. The workflow checks the npm version and the OIDC identity before it builds.
- **In each `package.json`:** `repository.url` naming this repository.

A maintainer can set up and read back the npm side from a terminal, with npm 11.15.0 or later,
`npm login` and a second factor:

```bash
# Once per published package
npm trust github <package> --file publish.yml --repo jdutton/vibe-agent-toolkit --allow-publish --yes

# Show what npm has for a package
npm trust list <package>
```

The first command opens npm's second-factor page; tick "skip for 5 minutes" there and the rest go
through without asking again.

CI has neither the login nor the second factor, so the workflow cannot make this check, and
`npm whoami` does not test it. `npm trust list` shows the setting; it does not prove that a publish
works. A missing, expired or mismatched trusted publisher shows up as `ENEEDAUTH` from
`npm publish`; the reason npm gave is on the `oidc` lines of that step's log.

Trusted publishing covers `npm publish`. It does not cover `npm unpublish` or `npm deprecate`, and
covers `npm dist-tag` only through a separate per-package permission this repository does not use,
so those are run by hand from a maintainer's machine.

### A new package

npm accepts a trusted publisher only on a package that already exists, so the maintainer publishes a
new package once by hand. Do it at the version already released, before the bump, so that the next
release is the trusted publisher's first publish:

1. With the package merged and the tree clean, still at the last released version:
   ```bash
   bun run build
   bun run resolve-workspace-deps <current version>
   (cd packages/<name> && npm publish --access public --tag next)
   git checkout -- packages   # undo what resolve-workspace-deps wrote
   ```
   npm gives a first publish `latest` as well
   ([why](contributing/traps.md#a-package-first-published-as-an-rc-keeps-latest-on-that-rc-and-latest-cannot-be-removed)).
2. Add its trusted publisher with `npm trust github`, as above.
3. Release the next version within 2 days, or the trusted publisher expires.

`bun run pre-release` fails while a package to publish is not on npm, so this cannot be forgotten
until after the tag.

## Publishing Behavior

**RC versions** (e.g., `v0.1.0-rc.1`):
- Publish to `@next` tag
- NO GitHub release
- CHANGELOG stays in `[Unreleased]`
- Use for: risky changes, pre-release testing

**Stable versions** (e.g., `v0.1.0`):
- Publish to `@latest` tag
- `@next` is moved by hand afterwards, if older (step 6 above)
- Create GitHub release with changelog
- Move CHANGELOG `[Unreleased]` → `[Version]`

## Manual Publishing (Fallback Only)

**Use only if automated publishing fails and re-running the job cannot fix it.** From a clean checkout
of the release tag, signed in with `npm login`:

```bash
bun install

# Build all packages
bun run build

# Run pre-publish checks (a tag checkout is on no branch, which git reports as HEAD).
# Before the next step: it refuses uncommitted changes, and resolve-workspace-deps makes some.
bun run pre-publish --allow-branch HEAD

# Write exact versions over the workspace:* dependencies, which npm cannot install
bun run resolve-workspace-deps <version>

# Publish whatever is not on npm yet (--dry-run lists it)
bun run publish-packages <version>

# Undo what resolve-workspace-deps wrote
git checkout -- packages
```

Packages published this way carry no provenance.

## CLI Wrapper Behavior

The `vat` command uses smart wrapper with context detection:

**Dev Mode** (in this repo — `bun run vat` runs `packages/cli/dist/bin/vat.js`):
- Dispatches to: `packages/cli/dist/bin.js` (the unpackaged dev build; `VAT_ROOT_DIR` points it at another checkout)
- Shows version: the package version with a `-dev` suffix and the repo path, e.g. `0.2.0-rc.7-dev (/path/to/repo)`

**Local Install** (project has @vibe-agent-toolkit/cli):
- Uses: `node_modules/@vibe-agent-toolkit/cli/dist/bin.js`
- Shows version: project's version

**Global Install** (fallback):
- Uses: globally installed version
- Shows version: global version

**Installation:**
```bash
npm install -g @vibe-agent-toolkit/cli    # Just CLI
npm install -g vibe-agent-toolkit          # Everything
```

## Package Publishing Order

Publish order is `publishedPackagesInDependencyOrder()` in
`packages/dev-tools/src/workspace-graph.ts`: every `private: false` package, ordered by its runtime
dependencies on other workspace packages - dependencies first, the umbrella `vibe-agent-toolkit`
package last. The order is the same before and after `resolve-workspace-deps`. There is no hand
list; make a package `private: true` to hold it back from publishing.

The publish workflow asserts that the pushed tag equals the root `package.json` version before it
builds anything, then runs `bun run pre-publish -- --release-readiness --tag <version>` (in CI the
remote tag must exist and name the manifest version; locally, without `--tag`, it must be absent).

The same release-readiness run reads the npm registry (`npm-registry-guard.ts`): a package in the
`@vibe-agent-toolkit` scope, or `vibe-agent-toolkit`, that is no longer a workspace package fails
until it is deprecated; a package to publish that is not on npm fails until it has been published
[once by hand](#a-new-package); on an RC, a package whose `latest` is a prerelease is a warning. After a stable publish, the workflow's `verify-dist-tags` job (it runs whenever the
npm publish step succeeded, and can be re-run alone) polls the registry, cache-busted, for up to
15 minutes and fails if any published package's `latest` is not the release or its `next` is older. The guard never
writes to npm (an owner ruling): it prints the `npm deprecate` / `npm dist-tag` commands, which
need a one-time password when run from a maintainer's machine. Why `latest` can sit on an RC: [traps](contributing/traps.md#a-package-first-published-as-an-rc-keeps-latest-on-that-rc-and-latest-cannot-be-removed).

### Changelog fragments

Changes may land as fragments under `.changes/` instead of editing `CHANGELOG.md` directly — see
[`.changes/README.md`](../.changes/README.md) for the shape. A **stable** `bun run bump-version` folds
every fragment into the new version heading and deletes it; RC bumps leave fragments in place.

## When a publish fails

There is no rollback: CI cannot unpublish or deprecate. `publish-packages` stops at the first failure,
exits non-zero, and lists what is on npm and what is not. Because dependencies go first, what is out
never depends on what is missing.

- **Fix the cause and re-run the failed job.** It asks npm about each package, skips the ones already
  there at this version, and publishes the rest. Do not delete or move the tag.
- **Never re-run a superseded release.** Once a newer one is out, finish that one instead. If any
  package's dist-tag (`latest` for a stable release, `next` for an RC) is already past this version,
  `publish-packages` publishes nothing and fails, because it would move the tag back.
  One case is not refused: a stable re-run after a newer RC, which would put the older tree back on
  `claude-marketplace-next`.
- **If the fix needs a commit,** that is a new version: bump, tag and release again. A version already on
  npm can never be reused.
- **A registry read that fails stops the publish** before anything goes out (after 3 tries); it is never taken for "not published".
- npm can take minutes to show a publish
  ([why](contributing/traps.md#a-registry-read-right-after-a-publish-reports-packages-missing-that-are-there)),
  so a quick re-run may be told that a version already exists. Wait, then re-run.

## Building

```bash
# Build all packages
bun run build

# Clean build
bun run build:clean
```

## Licensing Conventions

Use the license field that matches the package's intended distribution:

| Package type | `"license"` value | Also set | Files to add |
|---|---|---|---|
| Open source (MIT, Apache, etc.) | `"MIT"` | — | `LICENSE` |
| Proprietary / enterprise internal | `"SEE LICENSE IN LICENSE"` | `"private": true` | `LICENSE` |
| Not yet licensed | `"UNLICENSED"` | `"private": true` | — |

`"UNLICENSED"` signals "the author forgot to add a license" to npm tooling — do not use it for an
intentionally proprietary package.

Standard enterprise proprietary `LICENSE` template (for `private: true` packages owned by an
organization):

```
Copyright (c) [YEAR] [Organization Name]. All rights reserved.

This software is proprietary to [Organization Name] and is made available
solely for use by authorized personnel and contractors under applicable
confidentiality obligations. Redistribution, modification, or use outside
this scope requires written consent from [Organization Name].
```
