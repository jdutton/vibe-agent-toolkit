# Project Development Guidelines

Rules for anyone (human or agent) working on vibe-agent-toolkit — a TypeScript monorepo of tooling
for skills, plugins, marketplaces and knowledge resources (audit, build and distribution, RAG, the
resource projection); it is not an agent runtime. Architecture and every how-to
live in [`docs/`](docs/README.md); this file carries only rules that prevent a specific mistake.
**Convention: every rule here ends with `(enforced by: <check>)` or `(not enforced)`** — if you add
a rule, tag it; if you add an enforcer, retag the rule.

## Pre-1.0 policy — backward compatibility is a bug

While the version is 0.x: no compatibility layers, no deprecation shims, no re-exports "for
convenience", no old API kept beside a new one. Make the breaking change, delete the old code, force
consumers to update, and record it under `Breaking` in the changelog. Semantic versioning with
deprecation cycles starts at 1.0. (not enforced)

## No version constants — the npm package version is the only version

No hand-maintained integer decides whether stored data is still valid: no `CACHE_VERSION`,
`SCHEMA_VERSION`, `*_REVISION`, no `z.literal(<n>)` on a `version` field, no `schema:`/`v1alpha`
label in VAT's own output. Derive the fact from the shape itself (a digest of the schema's
declaration, as `projectionShapeDigest()` does), validate with a `.strict()` schema, or invalidate
explicitly by deleting the stored artifact. Any PR that introduces one must say so under its own
heading so it is removed before merge. Not offenders: an external API header value, a real list of
supported versions, a regex that parses versions, a `VERSION` string in a test fixture. Rationale:
[`docs/contributing/no-version-constants.md`](docs/contributing/no-version-constants.md).
(enforced by: `local/no-version-literal` for the integer shapes; labels and the PR heading are not)

## Drift classes — fix the class, never the instance

Each of these grew for months under a green gate and was found only by adversarial review. When one
surfaces, fix it the right way in the same change — one contract, every caller migrated, the
enforcer added — never quiet it with a compat shim, an allowlist entry, a directive, a widened
factor or a TODO. Tells and fixes: [`docs/contributing/drift-classes.md`](docs/contributing/drift-classes.md).
(not enforced)

- **Two contracts for one thing** — a second exit-code table, severity vocabulary, envelope, error
  base, containment predicate or enumeration lane. Keep one.
- **An optional seam whose omission is the failure** — `field?:`, a defaulted parameter,
  `.passthrough()`, an opt-in check; every caller that ignores it compiles. Make it required.
- **A rule nothing enforces** — prose or a tag the code does not implement, a hand-kept list. Add
  the enforcer or `--check`, or delete the claim.
- **A one-way ratchet** — an allowlist asserted only against growth. Assert both ways.
- **A check that cannot fail** — an indistinguishable fixture, a suite no tier runs, a guard that
  returns the reassuring value (refused → absent, crash → 1). Prove it red first.
- **A contract carried in text** — dispatch on `error.message`. Use a `code`.

## Paths, imports, asset references

- Use `safePath.join/resolve/relative` from `@vibe-agent-toolkit/utils` — never raw `node:path`
  `join/resolve/relative`; they always return forward slashes. Separator conventions:
  [`packages/utils/CLAUDE.md`](packages/utils/CLAUDE.md). (enforced by: `local/no-raw-node-path`)
- `yaml` is the one YAML library; `js-yaml`, `gray-matter` and `front-matter` are banned. Frontmatter
  writes go through `openFrontmatter` from `@vibe-agent-toolkit/resources`. The approved-library
  list is owned by `noRestrictedImportsConfig` in `eslint.config.js`, not by any doc.
  (enforced by: `no-restricted-imports`)
- Shipping code does I/O (files, processes, network, environment) only through the `utils` io module
  (`packages/utils/src/io/`); a network request goes through `fetch` from
  `@vibe-agent-toolkit/utils/net`. The only files that may do it directly are the rows of `IO_FILES` in
  `packages/dev-tools/src/io-boundary/io-set.cjs`, each with its uses and its reason: code that defines
  the I/O, or runs where the io module cannot load. Move the code; never add a row, or a name to one,
  to admit it. (enforced by: `io/only-in-io-files` in `eslint.config.js`;
  `io-boundary.integration.test.ts` for the bins, a dependency nobody has classified and a comment that
  turns the rule off; literal purposes by `local/io-shape`; that nobody adds a row is not)
- Every config-supplied "where is this file?" value resolves through `resolveAssetReference` from
  `@vibe-agent-toolkit/utils/io` — never a parallel path-only resolver. Scope, exclusions and the
  call-site templates: [`.claude/rules/asset-references.md`](.claude/rules/asset-references.md).
  (not enforced)

## Monorepo layout and build

Bun workspaces, `tsc --build` (every package `composite: true`, internal deps `workspace:*`), Vitest,
ESLint, vibe-validate, GitHub Actions (Node 24 × Ubuntu/Windows) — [`docs/build-system.md`](docs/build-system.md).
`utils` depends on no internal package; the direction is utils → resources → rag/agent-skills → cli,
and the `allowed` list of the `package-import-direction` check in `vibe-agent-toolkit.config.yaml` holds
every edge but those of two launchers it cannot see, having no file extension (`vibe-agent-toolkit/bin/vat`
imports cli and schema, `resource-compiler/bin/vat-compile-resources` imports schema): a new package or a new
edge is an entry there. It governs shipping code, type-only imports included; tests, `scripts/` and a
package's top-level `*.config.ts` may import upward, and `dev-tools` and `lab` have entries like any package.
`cli` orchestrates, never owns domain logic ([`packages/cli/CLAUDE.md`](packages/cli/CLAUDE.md)).
(enforced by: `bun run typecheck` for the build wiring; `package-import-direction` for the direction, both
ways, and `projection-sqlite-import-boundary` for which files may import `projection-sqlite`, tests included.
Both checks read the specifier and the target TypeScript resolves a reference to, so a `paths` alias is
caught, and run in the full validate tier and CI, not in the pre-commit tier or the editor; the resolved
half makes every run parse the script-compiled tsconfigs and resolve their imports. That `cli` owns no
domain logic is not enforced)

<!-- gen:packages-tree -->
| Package | Ships | Purpose |
|---|---|---|
| `agent-skills` | yes | Build, validate, and package agent skills in the Agent Skills format |
| `claude-marketplace` | yes | Claude plugin marketplace tools: compatibility analysis, provenance tracking, enterprise config |
| `cli` | yes | Command-line interface for vibe-agent-toolkit |
| `dev-tools` | private | Development tools for the monorepo |
| `discovery` | yes | File discovery for Agent Skills and markdown resources |
| `lab` | private | Quality lab: generate and compare analyzable reports across projects, project versions, and vat versions |
| `projection-sqlite` | yes | SQLite-backed projection store for VAT, on Node's built-in node:sqlite |
| `rag` | yes | Abstract RAG (Retrieval-Augmented Generation) interfaces and shared implementations |
| `rag-lancedb` | yes | LanceDB implementation of RAG interfaces for vibe-agent-toolkit |
| `resource-compiler` | yes | Compile markdown resources to TypeScript with full IDE support |
| `resources` | yes | Markdown resource parsing, validation, and link integrity checking |
| `schema` | yes | Shared VAT contracts: validation codes, issues, reports, exit codes, project config and package.json vat metadata as Zod schemas, types and JSON Schema |
| `utils` | yes | Core utility functions shared across the vibe-agent-toolkit packages |
| `vat-development-agents` | yes | VAT's own Claude Code plugin: skills for building with vibe-agent-toolkit |
| `vibe-agent-toolkit` | yes | Toolkit for skills, plugins, marketplaces and knowledge resources: audit, build, distribute, RAG and projection |
<!-- /gen:packages-tree -->

**Adding a package, utility, schema, CLI command or dev tool**:
[`docs/contributing/extending-the-monorepo.md`](docs/contributing/extending-the-monorepo.md) —
a package registers only its `allowed` entry (above); `tsconfig.json` `references` are generated, never hand-edited.
(enforced by: `package-import-direction` for the entry; `validate-structure` for the scripts and the generated `references`; the rest is not)

## Code standards

- TypeScript ES2024 / NodeNext / strict with `noUncheckedIndexedAccess`, `noImplicitOverride`,
  `exactOptionalPropertyTypes` (`tsconfig.base.json`), test files included. (enforced by:
  `bun run typecheck`, one `tsconfig.eslint.json` program per package plus `tsconfig.root.json` for
  the root's own TypeScript)
- ESLint zero warnings; cognitive complexity ≤ 15 in `src`, ≤ 20 in `test`; `no-explicit-any` is an
  error in `src` and off in `test`; every `eslint-disable` directive carries a description.
  Custom rules live in `packages/utils/eslint/` — see
  [`docs/custom-eslint-rules.md`](docs/custom-eslint-rules.md). (enforced by: `bun run lint`)
- **Zero code duplication.** When `duplication-check` fails, refactor — extract to a shared helper;
  the baseline is never updated to accept a clone. (enforced by: `bun run duplication-check`, full
  tier only)
- SonarCloud runs automatic analysis: fix every smell it reports at its cause; **never `NOSONAR`**
  ([why](docs/contributing/traps.md#nosonar-does-nothing-under-sonarcloud-automatic-analysis)), never
  argue one away. In its PR comment, New, Accepted and Security Hotspots must all be zero — "Quality
  Gate passed" is not zero. Codecov is the coverage authority
  ([why](docs/contributing/traps.md#sonarcloud-coverage-on-new-code-is-always-zero)). (not enforced)
- Coverage thresholds ratchet from the CI coverage job's numbers only — a local run never writes
  them; never lower one by hand. (enforced by: `coverage.yml`, both directions; the "never lower"
  half is not)

## Testing

Read [`docs/writing-tests.md`](docs/writing-tests.md) before writing any test — it owns the test
pyramid, the helper-extraction rule, fixture storage, and the per-FILE duration budget
(`test-tier-budget-reporter`, shrink-only allowlist; judged only by the serial root configs —
the coverage job in CI — never in a turbo lane; not on Windows).

- **Never `bun test`** — it ignores `vitest.config.ts` and runs every tier in one process. Use
  `bun run validate` or `bun run test:<tier>`. Only unit tests are coverage-instrumented.
  (not enforced)
- Extract pure logic so it can be unit-tested; keep I/O thin and cover it with integration tests.
  (not enforced)

## Workflow — the gate

1. Work on a feature branch, never on `main`. (not enforced)
2. Batch related changes; then loop `bun run validate` until it passes with zero errors. It is the
   FULL tier and always executes (it carries `--force`); turbo's per-package cache makes an
   unchanged tree cheap (~40 s warm), not instant.
   (enforced by: `vibe-validate.config.yaml` + `package.json` `scripts.validate`)
3. **Trust the exit code, not the summary.** `bun run validate` never replays vibe-validate's cache.
   The pre-commit HOOK does: it replays whatever verdict is cached for the tree (a full-tier red or
   green, or its own smaller tier's pass), so a hook pass is never evidence of a full pass. A real
   full run is minutes; a sub-second "pass" means nothing ran. Never read a verdict
   through a pipe (`validate | tail` reports `tail`'s status): redirect to a file and capture `$?`.
   (not enforced)
4. Ask before committing: present what changed and that validation passed. Conventional-commit
   messages. (not enforced)

**The gate has two tiers** (enforced by: `runScope: ci` in `vibe-validate.config.yaml`):
- **pre-commit tier** — `git commit` (Husky → `vibe-validate pre-commit`) runs build, typecheck
  and lint only (seconds with warm caches); every other step is `runScope: ci`. Run
  `bun run test:unit` yourself when the change calls for it. The hook replays a cached verdict
  for the tree, a red full-tier run included: `VV_FORCE_EXECUTION=1 git commit` runs the commit
  tier afresh. (not enforced)
- **full tier** — `bun run validate` and CI run every step: the above plus duplication, knip,
  repo structure, publish readiness, link validation, the `vat` dogfood steps, unit, integration
  and system tests. It sets
  `CI=1` (vibe-validate's only `runScope` switch) and `--force` (the tree-hash cache records a
  skipped step as passed, so it cannot tell the tiers apart).
- **Lint is one ESLint per package, cached by turbo, never by ESLint.** Run it only as
  `bun run lint`/`lint:fix`: they build first, and a package `lint` without that build is refused.
  Each package lints on its own program (`tsconfig.eslint.json`); never add `--cache` (an unchanged
  caller replays clean after an `async` change elsewhere). Lint wiring is generated by
  `bun run generate:lint-config`. The root never depends on a workspace package: that puts the
  package in every task's hash. How it is keyed: [`docs/build-system.md`](docs/build-system.md#lint).
  (enforced by: `validate-structure` (every `lint` script exactly, generated `tsconfig.eslint.json`
  and `packages/*/turbo.json` lint inputs from each TypeScript program, ESLint ignoring what the
  tracked ignore files ignore, the ignore-file list, the config's fixed reads and what it
  loads by a relative path, directly or through another file, the linter-manifest inputs and the `lint:root` places, each both ways) and `eslint.config.js` (refuses
  an unbuilt package lint); the root dependency is not enforced)
- **A green commit is NOT a green PR.** Run `bun run validate` before pushing; CI runs the full
  tier on ubuntu and Windows, split into parts that run side by side (`bun run validate:part <part>`,
  never a substitute for the gate). (not enforced)
- **A new gate phase needs a part** in `packages/dev-tools/src/gate-parts.ts`. (enforced by:
  `validate-structure`, `checkGateParts`)

**Subagent-driven execution — batch, validate once.** Do not commit per task and do not run
`bun run validate` mid-flight: every task lands in one uncommitted tree, the gate runs once when
it is stable, and one commit closes it. The contract to give every implementer, and the wave and
reconciliation pattern: [`docs/contributing/subagent-execution.md`](docs/contributing/subagent-execution.md).
(not enforced)

**Before a pull request and before a release tag:** the changelog fragment, the version question,
the final gate, `bun run pre-release`, the tag — in order at
[`docs/contributing/pull-request-checklist.md`](docs/contributing/pull-request-checklist.md).
(enforced by: `bun run pre-release`, `publish.yml`; the rest is not)

**Three "validate" commands — do not conflate them:** `bun run validate` is this repo's gate (full
tier, `CI=1 --force`; the hook runs the smaller tier); `vat validate` runs source-level validators
on an adopting project; `vat verify` validates built `dist/` artifacts. During development run
`bun run vat <command>` from the repo root (workspace bin linking is unreliable). (not enforced)

## Measuring anything — the lab is the instrument

"Why is this slow", "how many files does it touch", "did this regress" all route to `packages/lab`
first (`vat-lab <facet> run|compare`; `DEFAULT_MEASURED_COMMANDS` is open — pass your own specs).
Never hand-roll a probe: it measures once and is never reviewed. If the lab cannot see the code,
that is the finding — extend it or say so.
[`packages/lab/README.md`](packages/lab/README.md), [scope](packages/lab/docs/scope.md). (not enforced)

## Agent-facing skills for VAT work

`packages/vat-development-agents/resources/skills/` ships the `vibe-agent-toolkit` plugin. **When a
task matches a row, load the skill before acting** — `docs/` is reference; these are the runbooks.
Editing one reds the golden drift test; regenerate the golden in the same edit (steps in that
directory's `CLAUDE.md`) and read the diff — it must be exactly your edit.
(enforced by: `packaged-output-drift.system.test.ts`)

<!-- gen:skills-table -->
| Skill | Use when |
|---|---|
| `vibe-agent-toolkit` (`SKILL.md`) | Starting VAT work or deciding which sub-skill applies — the router; load it first |
| `coherence-audit` | Auditing a codebase for COHERENCE rather than bugs — does every lane implement one contract, does a status tell the truth, is a passing test suite blind |
| `markdown-rewriting` | Programmatic markdown/frontmatter edits — moving files, updating references, schema-evolution migrations; comment-preserving FrontmatterEditor + rewriteBodyLinks |
| `vat-adoption-and-configuration` | New project setup, `vibe-agent-toolkit.config.yaml` orientation, repo structure, vibe-validate integration, npm postinstall |
| `vat-audit` | `vat audit` on plugins, marketplaces, skills, or settings — including `--compat`, `--exclude`, `--user`, CI use |
| `vat-enterprise-org` | Anthropic Admin API: org users, cost/usage, workspace skills, `ANTHROPIC_ADMIN_API_KEY` |
| `vat-knowledge-resources` | Markdown collections, `resources:` config, frontmatter schema validation, `vat resources validate` · Asking the resource projection SQL questions (`vat resources query`), and the tables, config keys and error codes of `vat resources check`, its maps and its reduces |
| `vat-rag` | `vat rag index` / `vat rag query`, **installing the opt-in RAG backends**, embedding providers, vector stores, chunking |
| `vat-repo-checks` | Writing or porting a lint, guard script or CI check over many files: whether it is SQL, a map, a reduce or a script, and the traps |
| `vat-skill-authoring` | Writing or revising a SKILL.md — frontmatter, body, references, packagingOptions, validation overrides |
| `vat-skill-distribution` | `vat build`, `vat verify`, plugin/marketplace layout, npm publishing, postinstall |
| `vat-skill-review` | Pre-publication quality review, `vat skill review`, validation-code triage |
| `vat-skill-testing` | Behaviorally testing a packaged skill in isolation — `vat skill test run`/`configure`, friction triage, auth modes, security caveats |
<!-- /gen:skills-table -->

## Where the rest lives

- [`docs/README.md`](docs/README.md) indexes every doc. Working on VAT itself:
  [`docs/contributing/`](docs/contributing/) — route new prose per `content-routing.md`; a
  failure that looks like something else goes in `traps.md`.
  <!-- gen:contributing-docs -->
  `baseline-control-adopter-response.md`, `command-lane-table.md`, `content-routing.md`,
  `cowork-driver-spike.md`, `debt.md`, `drift-classes.md`, `extending-the-monorepo.md`,
  `known-defects.md`, `no-version-constants.md`, `plugin-distribution-findings.md`,
  `pull-request-checklist.md`, `subagent-execution.md`, `traps.md`, `vat-debugging.md`,
  `vat-install-architecture.md`, `vat-linkauth-contributing.md`
  <!-- /gen:contributing-docs -->
- Subtree-scoped rules fire from `.claude/rules/*.md` (`paths:` globs).
- External vendor guidance is cached under [`docs/external/`](docs/external/) with source URL and
  fetch date; `@vendor-claim reviewed=<date>` stamps in code are re-verified within 90 days.
  (enforced by: `validate-structure` Rule 11, at `warning`)
- Dev tooling is TypeScript under `packages/dev-tools/src/` (never shell scripts), same quality bar;
  every script is indexed in [`packages/dev-tools/README.md`](packages/dev-tools/README.md).
- [Architecture](docs/architecture/README.md) · [Best practices](docs/best-practices.md) ·
  CI: `.github/workflows/validate.yml`.
