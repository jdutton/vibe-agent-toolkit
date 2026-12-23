import { existsSync, readFileSync } from 'node:fs';

import eslint from '@eslint/js';
import eslintComments from '@eslint-community/eslint-plugin-eslint-comments';
import tseslint from '@typescript-eslint/eslint-plugin';
import tsparser from '@typescript-eslint/parser';
import importPlugin from 'eslint-plugin-import';
import pluginNode from 'eslint-plugin-n';
import security from 'eslint-plugin-security';
import sonarjs from 'eslint-plugin-sonarjs';
import unicorn from 'eslint-plugin-unicorn';

import { gitignorePatterns, IGNORE_FILES, missingDeclaredTypes, programTaskRefusal, workspacePackages } from './eslint-config-support.js';
import { NETWORK } from './packages/dev-tools/src/io-boundary/network-set.cjs';
import { REDUCE_SUBJECTS } from './packages/dev-tools/src/io-boundary/reduce-subjects.cjs';
import localRules from './packages/utils/eslint/index.cjs';

/**
 * Simple, strict ESLint configuration
 *
 * Same rules for all code: src, tests, and tools
 * No special cases - consistent standards everywhere
 *
 * Includes the agentic code safety rules VAT publishes on the
 * `@vibe-agent-toolkit/utils/eslint` subpath (source: packages/utils/eslint/).
 *
 * The plugin is registered under the `local` NAMESPACE rather than its
 * conventional `@vibe-agent-toolkit` one. Flat config lets the namespace be any
 * key, and every `eslint-disable-next-line local/…` directive in the tree is
 * keyed on it — renaming would silently turn each one into a no-op suppression
 * while the tree still lints clean at first glance. The namespace is a local
 * alias, not part of the published contract; adopters starting fresh get
 * `@vibe-agent-toolkit/…` from `configs.recommended`.
 */

/**
 * Files allowed to call the raw primitive each rule bans — the ones that
 * IMPLEMENT (or assert the native behavior of) the safe wrapper.
 *
 * These are passed as rule OPTIONS, not inherited from a default: the plugin
 * ships no built-in exemptions, because "packages/utils/src/io/fs/path-io.ts" is a
 * claim about THIS repo's layout and would be a silent hole in anyone else's.
 */
const PATH_IMPL_EXEMPT = { exemptFiles: [
  // Pure `safePath` definitions, the fs-touching ones, and the test that
  // asserts the platform-native behavior those wrap.
  'packages/utils/src/path-core.ts',
  'packages/utils/src/io/fs/path-io.ts',
  'packages/utils/src/io/resolve/module-path.ts',
  'packages/utils/test/path-utils.test.ts',
] };
/** Named once: the fs primitives, where every node fs call is made and counted, sit in five lists. */
const FS_PRIMITIVES_FILE = 'packages/utils/src/io/fs/primitives.ts';
// `link-following.ts` is the one module that asks the kernel to follow a link (`realpathSync`
// among it), each call only once the chain is read: it is the safe replacement, as path-io is.
// The fs primitives are where every fs call is made and counted; the rules see an import of them
// as the node module they wrap (`fs-binding-scan.cjs`), so a caller of one is judged as before.
const PATH_UTILS_EXEMPT = { exemptFiles: [
  'packages/utils/src/io/fs/path-io.ts',
  'packages/utils/src/io/resolve/module-path.ts',
  'packages/utils/src/io/fs/link-following.ts',
  FS_PRIMITIVES_FILE,
  'packages/utils/src/io/place/primitives.ts',
] };
// The process primitives are where every child process is spawned and counted.
const SAFE_EXEC_EXEMPT = { exemptFiles: ['packages/utils/src/io/process/primitives.ts'] };

/**
 * Ratchet for `local/no-io-in-unit-tier`: the unit-tier test FILES that today
 * spawn a process or mint a temp directory (185 sites when seeded). The list
 * may only SHRINK — an entry leaves when its file moves to the tier it belongs
 * to (`test/integration/*.integration.test.ts` / `test/system/*.system.test.ts`)
 * or stops CALLING the I/O directly; a new offender is a lint error, not a new
 * line here. Both directions are asserted: `dev-tools/test/eslint-allowlist-ratchets.test.ts`
 * lints every listed file with the exemption lifted and fails on one the rule
 * no longer fires on.
 *
 * ⚠️ The rule measures SYNTAX. I/O routed through a helper (`setupTempDirTestSuite`,
 * `createTempDirTracker`) is invisible to it, so a file can leave this list
 * with its temp tree intact — two files did exactly that. The per-file
 * duration reporter is the backstop for the cost the helper hides.
 *
 * ⚠️ Deliberately NOT unified with the per-file DURATION allowlist in
 * `packages/dev-tools/src/test-tier-budget-allowlist.ts`, although both ratchet
 * the same tier: measured when seeded, only 37 of the 118 files then listed were on the duration list
 * (81 do I/O and are still fast; 70 duration entries are slow for reasons this
 * rule cannot see, e.g. real timers, parse pools). Two questions, two lists —
 * and `eslint.config.js` cannot import a `.ts` module under Node 22 anyway.
 * A file that leaves one list usually leaves the other; check both.
 */
const UNIT_TIER_IO_RATCHET = { allowFiles: [
  'packages/agent-skills/test/files-config.test.ts',
  'packages/agent-skills/test/skill-identity.test.ts',
  'packages/agent-skills/test/skill-source/content-hash.test.ts',
  'packages/agent-skills/test/skill-source/git-clone-env.test.ts',
  'packages/agent-skills/test/skill-source/stage.test.ts',
  'packages/agent-skills/test/skill-source/url-source.test.ts',
  'packages/agent-skills/test/skill-source/vendored-source.test.ts',
  'packages/agent-skills/test/skill-test/eval-grader.test.ts',
  'packages/agent-skills/test/skill-test/eval-inputs.test.ts',
  'packages/agent-skills/test/skill-test/harness-location.test.ts',
  'packages/agent-skills/test/skill-test/harness-root-prepare.test.ts',
  'packages/agent-skills/test/skill-test/lock.test.ts',
  'packages/agent-skills/test/skill-test/vendor-manifest.test.ts',
  'packages/agent-skills/test/validators/packaged-size-limit.test.ts',
  'packages/agent-skills/test/validators/plugin-hosted-shape.test.ts',
  'packages/agent-skills/test/validators/referenced-path-missing.test.ts',
  'packages/agent-skills/test/zip-size-validation.test.ts',
  'packages/claude-marketplace/test/compatibility-analyzer.test.ts',
  'packages/claude-marketplace/test/inventory/extract-install.test.ts',
  'packages/claude-marketplace/test/inventory/extract-marketplace.test.ts',
  'packages/claude-marketplace/test/inventory/extract-plugin.test.ts',
  'packages/claude-marketplace/test/marketplace-defaults.test.ts',
  'packages/claude-marketplace/test/plugin-registry.test.ts',
  'packages/claude-marketplace/test/settings-auditor.test.ts',
  'packages/claude-marketplace/test/settings-compat-checker.test.ts',
  'packages/claude-marketplace/test/walk-following-links.test.ts',
  'packages/cli/test/ard-emit.test.ts',
  'packages/cli/test/commands/audit/nothing-audited.test.ts',
  'packages/cli/test/commands/audit/resources-severity.test.ts',
  'packages/cli/test/commands/claude/marketplace/publish-tree.test.ts',
  'packages/cli/test/commands/claude/marketplace/validate-declared-sources.test.ts',
  'packages/cli/test/commands/consistency-check.test.ts',
  'packages/cli/test/commands/corpus/report.test.ts',
  'packages/cli/test/commands/corpus/runner.test.ts',
  'packages/cli/test/commands/corpus/seed.test.ts',
  'packages/cli/test/commands/inventory-shared-registry.test.ts',
  'packages/cli/test/commands/payload-path-coordinates.test.ts',
  'packages/cli/test/commands/phase-selection.test.ts',
  'packages/cli/test/commands/resources/validate-refusal-stderr.test.ts',
  'packages/cli/test/commands/run-scoped-suite-probe.test.ts',
  'packages/cli/test/commands/skills/validate-non-skill-discovered.test.ts',
  'packages/cli/test/commands/skills/validate-nothing-checked.test.ts',
  'packages/cli/test/org-skill-upload-payload.test.ts',
  'packages/cli/test/utils/resource-population-source.test.ts',
  'packages/cli/test/utils/user-context-scanner.test.ts',
  'packages/cli/test/verify-vendor-licensing.test.ts',
  'packages/dev-tools/test/common.test.ts',
  'packages/dev-tools/test/compat-empirical/judge-replay.test.ts',
  'packages/dev-tools/test/compat-empirical/load-manifest.test.ts',
  'packages/dev-tools/test/compat-empirical/manual-driver.test.ts',
  'packages/dev-tools/test/compat-empirical/run-loop.test.ts',
  'packages/dev-tools/test/contraband-scan.test.ts',
  'packages/discovery/test/local-scanner.test.ts',
  'packages/lab/test/ab.test.ts',
  'packages/lab/test/crawl-dump.test.ts',
  'packages/lab/test/instrument.test.ts',
  'packages/lab/test/io-capture.test.ts',
  'packages/lab/test/io-dump.test.ts',
  'packages/lab/test/parse-capture.test.ts',
  'packages/lab/test/parse-dump.test.ts',
  'packages/lab/test/store.test.ts',
  'packages/lab/test/vat-lab-cli.test.ts',
  'packages/projection-sqlite/test/derived-tables.test.ts',
  'packages/projection-sqlite/test/query.test.ts',
  'packages/projection-sqlite/test/store-reduce-tier.test.ts',
  'packages/projection-sqlite/test/store.test.ts',
  'packages/rag/test/embedding-providers/onnx-model-download.test.ts',
  'packages/resource-compiler/test/cli/stdio-blocking.test.ts',
  'packages/resources/test/ard/ard-manifest.test.ts',
  'packages/resources/test/content-key.test.ts',
  'packages/resources/test/external-link-validator-auth.test.ts',
  'packages/resources/test/external-link-validator-os-user.test.ts',
  'packages/resources/test/frontmatter-link-validator.test.ts',
  'packages/resources/test/link-parser.test.ts',
  'packages/resources/test/parse-cache.test.ts',
  'packages/resources/test/parse-pool.test.ts',
  'packages/resources/test/parse-timing.test.ts',
  'packages/resources/test/parse-tokenize-probe.test.ts',
  'packages/resources/test/projection-content-cache.test.ts',
  'packages/resources/test/projection-context-id.test.ts',
  'packages/resources/test/projection-crawl-source-refused-listing.test.ts',
  'packages/resources/test/projection-extent-selection.test.ts',
  'packages/resources/test/projection-filesystem-extent.test.ts',
  'packages/resources/test/projection-git-extent.test.ts',
  'packages/resources/test/projection-identity.test.ts',
  'packages/resources/test/projection-realizations.test.ts',
  'packages/resources/test/resolve-local-href.test.ts',
  'packages/utils/test/asset-reference.test.ts',
  'packages/utils/test/crawl-timing-shared.test.ts',
  'packages/utils/test/entrypoint.test.ts',
  'packages/utils/test/git-tracker-snapshot-priming.test.ts',
  'packages/utils/test/git-tracker.test.ts',
  'packages/utils/test/git-utils.test.ts',
  'packages/utils/test/gitignore-checker.test.ts',
  'packages/utils/test/remove-scratch-dir.test.ts',
  'packages/utils/test/text-content.test.ts',
  'packages/utils/test/timing-dump.test.ts',
] };

/**
 * Ratchet for `local/commands-import-boundary`: the command modules under
 * `packages/cli/src/commands/` that still import `node:fs` (59 sites in 45
 * files when seeded). A command's job is to parse arguments, call
 * a seam and render a report; one that opens the tree itself is an
 * enumeration lane nobody documented — `vat audit` carried a ~700-line walker
 * beside the four declared lanes until it was moved onto `crawlDirectory`.
 * Every other command file is held to the rule at `error` today, so a NEW
 * `node:fs` import in a command is a desk-time failure. The list may only
 * SHRINK: an entry leaves when its file routes the I/O through a seam in
 * `@vibe-agent-toolkit/utils` / `@vibe-agent-toolkit/resources` (or the I/O
 * moves to the library package it belongs to); never add one.
 *
 * Each entry names WHAT the file still does with `fs`, so the next reader can
 * tell an enumeration (`ENUM` — a `readdir`, the shape the rule exists for)
 * from a probe or a copy, and retire the enumerations first.
 */
/** Named once: two ratchets list this file. */
const DOCTOR_COMMAND_FILE = 'packages/cli/src/commands/doctor.ts';
/** Named once: the bootstrap that builds utils, so it can import none of the primitives three rules point at. */
const CLEAN_BUILD_FILE = 'packages/dev-tools/src/clean-build.ts';
/** Named once: three lists (existsSync, link-following, unsafe-member) name each of these maintainer tools. */
const BUMP_VERSION_FILE = 'packages/dev-tools/src/bump-version.ts';
const PRE_PUBLISH_CHECK_FILE = 'packages/dev-tools/src/pre-publish-check.ts';
/** Every package's TypeScript product source — the scope of the `src`-only blocks below. */
const PRODUCT_SOURCE_TS = 'packages/*/src/**/*.ts';

/** `local/no-raw-signal-listener` over product source; `allow` names the one helper that listens. */
const NO_RAW_SIGNAL_LISTENER = ['error', { allow: ['packages/utils/src/terminating-signals.ts'] }];

const COMMANDS_IMPORT_BOUNDARY_RATCHET = { allowFiles: [
  'packages/cli/src/commands/audit.ts',                               // existsSync/stat probes only — the walker is gone (audit/scan-population.ts)
  'packages/cli/src/commands/build.ts',                               // ENUM: readdir for phase output; existsSync probes
  'packages/cli/src/commands/cache/cache-measure.ts',                 // ENUM: readdir/lstat measuring a cache tree before its remove plan (clear, prune)
  'packages/cli/src/commands/claude/marketplace/git-publish.ts',      // ENUM: readdirSync of the publish tree
  'packages/cli/src/commands/claude/marketplace/validate.ts',         // ENUM: readdirSync over plugins/ and skills/ (lane table: raw-readdir)
  'packages/cli/src/commands/claude/org/skills.ts',                   // ENUM: readdirSync collectFiles + node_modules listing (lane table: raw-readdir)
  'packages/cli/src/commands/claude/plugin/build.ts',                 // ENUM: readdir; mkdir/cp/writeFile — marketplace build
  'packages/cli/src/commands/claude/plugin/helpers.ts',               // existsSync/stat probes, readFile
  'packages/cli/src/commands/claude/plugin/install.ts',               // ENUM: readdirSync ×1 (package listing); statSync; mkdir — the zip lane's staging dir
  'packages/cli/src/commands/claude/plugin/plugin-validators.ts',     // ENUM: readdir; readFile
  'packages/cli/src/commands/claude/plugin/tree-copy.ts',             // ENUM: readdir; realpath/lstat/copyFile — tree copy
  'packages/cli/src/commands/corpus/report.ts',                       // mkdirSync — the run directory
  'packages/cli/src/commands/corpus/scan.ts',                         // mkdirSync/readFileSync
  DOCTOR_COMMAND_FILE,                                                // readFileSync/existsSync probes
  'packages/cli/src/commands/resources/check-progress.ts',            // appendFileSync — cost log
  'packages/cli/src/commands/skills/source-resolvers.ts',             // ENUM: readdirSync of an install/list source dir; existsSync — source staging
] };

/**
 * Ratchet for `local/no-existssync`: the product-source FILES that still ask
 * `existsSync`, which answers `false` for a path it could not look at (`EACCES`,
 * `ELOOP`) exactly as for one that is not there — the one reason for every entry. The
 * list may only SHRINK — an entry leaves when its file asks `pathPresent(path, mode, side,
 * absence)` from `@vibe-agent-toolkit/utils` instead; a new call is a lint error, not a
 * new line here. Both directions are asserted: `dev-tools/test/eslint-allowlist-ratchets.test.ts`
 * lints every listed file with the exemption lifted and fails on one the rule no
 * longer fires on. `packages/dev-tools/src/clean-build.ts` builds utils, so it can
 * only leave by not asking.
 */
const NO_EXISTSSYNC_RATCHET = { allowFiles: [
  BUMP_VERSION_FILE,
  CLEAN_BUILD_FILE,
  'packages/dev-tools/src/common.ts',
  'packages/dev-tools/src/compat-empirical/index.ts',
  'packages/dev-tools/src/compat-empirical/runtimes/shared/manual-driver.ts',
  'packages/dev-tools/src/derived-artifact-rules.ts',
  'packages/dev-tools/src/extract-changelog.ts',
  'packages/dev-tools/src/import-marketplace.ts',
  'packages/dev-tools/src/jscpd-check-new.ts',
  'packages/dev-tools/src/link-workspace-packages.ts',
  PRE_PUBLISH_CHECK_FILE,
  'packages/dev-tools/src/prepare-bin.ts',
  'packages/dev-tools/src/publish-with-rollback.ts',
  'packages/dev-tools/src/test-tier-budget-seed.ts',
  'packages/dev-tools/src/validate-repo-structure.ts',
  'packages/dev-tools/src/validate-version.ts',
  'packages/dev-tools/src/workspace-graph.ts',
  'packages/lab/src/facets/io/counter.cts',
  'packages/lab/src/facets/verdict/capture.ts',
  'packages/lab/src/harness/preload.ts',
  FS_PRIMITIVES_FILE,
  'packages/utils/src/io/resolve/asset-reference.ts',
  'packages/utils/src/testing/platform-gates.ts',
] };

/**
 * The files that may reach the `FactStore` port's stored-fact members (`readBlobFacts`,
 * `readExtent`, `writeBlobFacts`, `writeExtent`) or import the resources testing helpers: the run's
 * one stored reader, the shipped writer contract suite and the barrel that exports it, and test
 * suites, which drive a store directly. Everything else reads and writes stored facts through
 * `run.stored.of(store)`, so `local/fact-store-access-boundary` is enabled everywhere these do not
 * match; an exact forwarding wrapper of the same name is allowed by the rule itself. Asserted both
 * ways against the tree by
 * `dev-tools/test/integration/fact-store-access-boundary.integration.test.ts`.
 */
export const FACT_STORE_ACCESSORS = [
  'packages/resources/src/projection/stored-reads.ts',
  'packages/resources/src/testing/**',
  'packages/resources/src/testing.ts',
  'packages/*/test/**',
];

/**
 * The allowlist of `local/no-link-following-fs`: the files of product source that may ask the
 * kernel to FOLLOW a link (`stat`, `existsSync`, `realpath`, an untyped `symlink`) with no walk of
 * the chain first, and HOW MANY such calls each holds. NOT a ratchet of offenders — every crawled
 * or untrusted path asks `link-following.ts`. Each entry says why every such call in it acts on the
 * operator's own path. Asserted both ways, per call, by
 * `dev-tools/test/eslint-allowlist-ratchets.test.ts`: a listed file whose count of flagged calls is
 * not exactly the one pinned here — one more, or one fewer — is red, so a new call in a listed file
 * is reviewed like a call anywhere else.
 */
export const LINK_FOLLOWING_FS_CALLS = {
  // Private, unshipped maintainer tooling, run by the operator on this repository's own checkout:
  // every probed path is the repo's own (its packages, `dist`, changelog, version files, VAT's own
  // cache) — never an adopter's tree and never fetched content (`fetch-sources.ts`, which stages
  // cloned repositories, asks `link-following.ts` and is not listed).
  [BUMP_VERSION_FILE]: 1,
  [CLEAN_BUILD_FILE]: 5,
  'packages/dev-tools/src/common.ts': 3,
  'packages/dev-tools/src/compat-empirical/index.ts': 5,
  'packages/dev-tools/src/compat-empirical/runtimes/shared/manual-driver.ts': 1,
  'packages/dev-tools/src/copy-yaml-assets.ts': 1,
  'packages/dev-tools/src/derived-artifact-rules.ts': 3,
  'packages/dev-tools/src/extract-changelog.ts': 1,
  'packages/dev-tools/src/import-marketplace.ts': 1,
  'packages/dev-tools/src/jscpd-check-new.ts': 1,
  'packages/dev-tools/src/link-workspace-packages.ts': 5,
  [PRE_PUBLISH_CHECK_FILE]: 6,
  'packages/dev-tools/src/prepare-bin.ts': 2,
  'packages/dev-tools/src/publish-with-rollback.ts': 2,
  'packages/dev-tools/src/resolve-workspace-deps.ts': 1,
  'packages/dev-tools/src/test-tier-budget-seed.ts': 2,
  'packages/dev-tools/src/validate-repo-structure.ts': 2,
  'packages/dev-tools/src/validate-version.ts': 2,
  'packages/dev-tools/src/workspace-graph.ts': 1,
  // The quality lab (private): its instrument, harness and captures act on the operator's own
  // checkouts and installs and on the lab's own capture directories, never on a crawled entry.
  'packages/lab/src/facets/io/counter.cts': 1,
  'packages/lab/src/facets/verdict/capture.ts': 1,
  'packages/lab/src/harness/closure.ts': 1,
  'packages/lab/src/harness/instrument.ts': 2,
  // The preload a facet injects: a lab-built file at the lab's own dist path, or a caller's override.
  'packages/lab/src/harness/preload.ts': 1,
  'packages/lab/src/harness/subject.ts': 1,
  // The guarded module: every call here runs only after the chain is read, or on the operator's own root.
  'packages/utils/src/io/fs/link-following.ts': 12,
  // The fs primitives: every node fs call is made and counted here; whether a caller may follow a link is
  // judged at the caller, which the alias table reads as node:fs.
  [FS_PRIMITIVES_FILE]: 7,
  // The root and VAT state roots' own spellings: a realpath of a root the run names, the native-then-JS
  // pair repeated here so the place module imports no fs module.
  'packages/utils/src/io/place/primitives.ts': 2,
  // Names the file Node's resolver computed inside an installed package, for an error message only.
  'packages/utils/src/io/resolve/asset-reference.ts': 1,
  // Test-support fixtures: each probes a path the test itself built or the test host's own tools.
  'packages/utils/src/testing/archive-fixtures.ts': 1,
  'packages/utils/src/testing/executables.ts': 1,
  'packages/utils/src/testing/platform-gates.ts': 1,
};

const LINK_FOLLOWING_FS_ALLOW = { allowFiles: Object.keys(LINK_FOLLOWING_FS_CALLS) };

/**
 * The files that may read, mint, order or compare a `ContentKey` by its text
 * (`local/content-key-opaque`), each with its reason. Asserted both ways:
 * `dev-tools/test/integration/content-key-opaque-ratchet.integration.test.ts` lints each with the
 * exemption lifted and fails on one the rule no longer reports; an unlisted file that offends is
 * the gate itself.
 */
export const CONTENT_KEY_OPAQUE_ALLOW = [
  'packages/resources/src/content-key.ts', // the parser and formatter: the format's one owner
  'packages/resources/test/content-key.test.ts', // the format's own suite: it pins the key's spelling
];

/**
 * The files that may enumerate a relation registry (`local/registry-iteration`): the registry
 * modules that implement the accessors every other reader iterates. Asserted both ways:
 * `dev-tools/test/eslint-allowlist-ratchets.test.ts` lints each with the exemption lifted and fails
 * on one the rule no longer reports; an unlisted file that enumerates a registry is the gate itself.
 */
const REGISTRY_ITERATION_ALLOW = { allowFiles: [
  'packages/resources/src/projection/derived-table-registry.ts', // storedRelationSpecs(), allDerivedSpecs()
] };

/**
 * Files still carrying `@typescript-eslint/no-unsafe-member-access` /
 * `no-unsafe-assignment` findings, with the count measured when the ratchet was seeded. A
 * ratchet: the block that consumes this list applies both rules at `error` to
 * every OTHER `src` file, so an entry here is the only way a finding survives.
 * Remove the entry when the file is clean; never add one without the count.
 */
export const NO_UNSAFE_BACKLOG = [
  'packages/agent-skills/src/skill-test/pipeline.ts', // 1
  'packages/cli/src/bin.ts', // 1
  DOCTOR_COMMAND_FILE, // 9
  'packages/cli/src/utils/config-loader.ts', // 1
  'packages/cli/src/version.ts', // 3
  BUMP_VERSION_FILE, // 15
  'packages/dev-tools/src/determine-publish-tags.ts', // 3
  PRE_PUBLISH_CHECK_FILE, // 3
  'packages/resource-compiler/src/language-service/completions.ts', // 20
  'packages/resource-compiler/src/language-service/definitions.ts', // 15
  'packages/resource-compiler/src/language-service/diagnostics.ts', // 38
  'packages/resource-compiler/src/language-service/hover.ts', // 18
  'packages/resource-compiler/src/language-service/plugin.ts', // 11
  'packages/resource-compiler/src/language-service/utils.ts', // 65
  'packages/resources/src/link-auth/expand-macro.ts', // 1
  'packages/utils/src/yaml/surgical-yaml.ts', // 2
  'packages/utils/src/zod-introspection.ts', // 9
];

/**
 * The libraries a plugin rule can be aimed at, each with how the plugin's own metadata names it:
 * the rule's name, or its `meta.docs.description`. A rule matching a marker whose `packages` no
 * manifest here depends on inspects calls into code this repo never runs — it can never fire, and
 * it still costs time on every file (sonarjs's `aws-*` were 9% of lint time; `dompurify-unsafe-config`
 * is type-aware). Adopting one of these libraries turns its rules back on with no edit here.
 */
const LIBRARY_RULE_MARKERS = [
  { packages: ['aws-cdk-lib'], name: /^aws-/ },
  { packages: ['dompurify', 'isomorphic-dompurify'], name: /dompurify/i, description: /\bDOMPurify\b/ },
  { packages: ['react'], name: /^(?:jsx-|.*react)/i, description: /\b(?:React|JSX)\b/ },
  { packages: ['@angular/core'], name: /angular/i, description: /\bAngular\b/ },
  { packages: ['mocha'], description: /\bMocha\b/ },
  { packages: ['express'], description: /\bExpress\b/ },
];

/** Every package named in any dependency field of the root or a workspace manifest. */
function declaredDependencies() {
  const manifests = [new URL('package.json', import.meta.url), ...workspacePackages().map(({ dir }) => new URL(`packages/${dir}/package.json`, import.meta.url))];
  return new Set(manifests.flatMap((manifest) => {
    const json = JSON.parse(readFileSync(manifest, 'utf8'));
    return ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'].flatMap((field) => Object.keys(json[field] ?? {}));
  }));
}

/** The `src/` of every workspace package that is not published. */
function privatePackageSources() {
  return workspacePackages()
    .filter(({ dir }) => JSON.parse(readFileSync(new URL(`packages/${dir}/package.json`, import.meta.url), 'utf8')).private === true)
    .map(({ dir }) => `packages/${dir}/src/**`);
}

/** `off` for every sonarjs and security rule a {@link LIBRARY_RULE_MARKERS} entry claims for an absent library. */
function unusedLibraryRulesOff() {
  const declared = declaredDependencies();
  const absent = LIBRARY_RULE_MARKERS.filter((marker) => !marker.packages.some((pkg) => declared.has(pkg)));
  const aimedAtAbsent = (name, rule) => absent.some((marker) =>
    marker.name?.test(name) || marker.description?.test(rule.meta?.docs?.description ?? ''));
  return Object.fromEntries(
    [['sonarjs', sonarjs], ['security', security]].flatMap(([prefix, plugin]) =>
      Object.entries(plugin.rules).filter(([name, rule]) => aimedAtAbsent(name, rule)).map(([name]) => [`${prefix}/${name}`, 'off'])),
  );
}

/**
 * A package's `lint` script (`VAT_LINT_TASK=1 eslint .`) refuses to run unless the root `lint`
 * script built first and every workspace package's declared types exist (`programTaskRefusal()` in
 * `eslint-config-support.js` holds the contract, shared with every typecheck task). Turbo keys a
 * lint on the emitted declarations and has no `dependsOn`, so nothing inside turbo orders it after
 * a build.
 */
function assertBuiltBeforeLintTask() {
  const refusal = programTaskRefusal('lint', process.env, missingDeclaredTypes);
  if (refusal !== undefined) throw new Error(refusal);
}

/**
 * One block per workspace package giving its TypeScript files their own type-checked program,
 * from the package's generated `tsconfig.eslint.json`. A package's `lint` runs in its own process
 * and builds only its own program: one program of the whole monorepo peaked at about 3 GB.
 */
function typedProgramConfigs() {
  assertBuiltBeforeLintTask();
  return workspacePackages().map(({ dir }) => ({
    files: [`packages/${dir}/**/*.ts`, `packages/${dir}/**/*.cts`],
    languageOptions: {
      parserOptions: {
        project: `./packages/${dir}/tsconfig.eslint.json`,
        tsconfigRootDir: import.meta.dirname,
      },
    },
  }));
}

/**
 * Every ignore file's patterns as flat-config ignores (`gitignorePatterns()` in
 * `eslint-config-support.js`), so ESLint never lints a file turbo does not hash.
 */
function gitignoredPatterns() {
  return IGNORE_FILES.flatMap((file) => gitignorePatterns(readFileSync(new URL(file, import.meta.url), 'utf8'), file));
}

// Local rules — agentic code safety. Apply to both TS and JS source.
const localRulesConfig = {
  'local/no-child-process-execSync': ['error', SAFE_EXEC_EXEMPT],
  // Repo-wide, tests included, no allowlist: 84 sites spawned 'git' or 'node' by
  // bare name (PATH searched at spawn time — SonarCloud S4036 named 13 of them,
  // new code only); all were migrated to process.execPath / NODE_EXECUTABLE /
  // gitExecutable() in one pass, so the next one is an error at the desk.
  'local/no-bare-executable-spawn': 'error',
  'local/no-hardcoded-path-split': 'error',
  'local/no-path-startswith': 'error',
  'local/no-unix-shell-commands': 'error',
  'local/no-os-tmpdir': ['error', PATH_UTILS_EXEMPT],
  'local/no-fs-mkdirSync': ['error', PATH_UTILS_EXEMPT],
  'local/no-fs-realpathSync': ['error', PATH_UTILS_EXEMPT],
  'local/no-manual-path-normalize': 'error',
  'local/no-path-sep-in-strings': 'error',
  'local/no-path-operations-in-comparisons': 'error',
  // One rule over `join`/`resolve`/`relative` (its `functions` option; the
  // default table is all three). `error` here, `warn` in the pack's own
  // `recommended`: this tree has no backlog left to burn down.
  'local/no-raw-node-path': ['error', PATH_IMPL_EXEMPT],
  'local/no-test-scoped-functions': 'error',
  'local/no-url-pathname-for-fs': 'error',
  'local/no-bare-dynamic-import-path': 'error',
  'local/no-file-url-string-concat': 'error',
  'local/prefer-startswith-over-regex': 'error',
  'local/require-justified-skip': 'error',
  // Repo-wide, not scoped to the CLI: the hazard is that a phase entry point
  // grows a `process.exit()` and silently truncates an orchestrated run, and the
  // whole point of keying on the `…Phase` name is that a NEW phase — wherever
  // someone puts it — is covered the moment it is named like one. Scoping this
  // to the directory today's phases happen to live in would reintroduce the
  // stale list the naming convention exists to replace.
  'local/no-process-exit-in-phase': 'error',
  // `exemptFiles` is load-bearing: the rule covers shipped code as well as tests (adopters get it
  // from `@vibe-agent-toolkit/utils/eslint`, and their production symlinks face the same Windows
  // privilege hazard with none of the test lane's ability to skip). `packages/utils/src/io/fs/symlink.ts`
  // holds the one sanctioned `symlinkSync`/`fs.symlink` pair, so it needs a real exemption or the rule
  // fires on the very helper it points everyone at.
  'local/no-bare-symlink-in-tests': ['error', {
    exemptFiles: [
      'packages/utils/src/io/fs/symlink.ts',
      // The fs primitives' symlinkSync/symlink are the raw calls; a host that cannot make a link raises the raw
      // errno to the caller, as copy-tree and apply below do.
      FS_PRIMITIVES_FILE,
      // The tree-change primitive: `copyTree` under `links: 'preserve'` recreates the source's own links. A host
      // that cannot make one raises the raw errno, classified at the caller's boundary like every other write.
      'packages/utils/src/io/fs/tree-change/copy-tree.ts',
      // The tree-change applier: a `link` fill stages the link a `--dev` lane installs. A host that cannot make
      // one raises the raw errno, classified `destination` with every other staging write.
      'packages/utils/src/io/fs/tree-change/apply.ts',
      // `linkDevSkills`, the one link `vat claude plugin install --dev` makes (each built skill, into the plugin tree it
      // stages). `--dev` is refused on win32 before anything is planned, so the privilege hazard is unreachable; a
      // refused link is a raw errno the applier classifies `destination` with every other staging write.
      'packages/claude-marketplace/src/install/dev-skill-links.ts',
      // The fs primitives' own counting test: it calls symlinkSync/symlink to pin what each counts, every case
      // under a probed capability (`it.skipIf(LINKS === null)`).
      'packages/utils/test/io-fs-primitives.test.ts',
    ],
  }],
  // One classifier decides what an errno means (`fsFaultOf` / `classifyFsFault` and the
  // single-errno predicates). Every entry below is STRUCTURAL — a file that must spell
  // errnos to do its job — never an allowlist of offenders: there is no ratchet to grow.
  'local/no-adhoc-errno': ['error', {
    exemptFiles: [
      // The errno -> class table and the single-errno predicates: the one place an errno gets a meaning.
      'packages/utils/src/errors/errno-table.ts',
      // The classifier itself, built on the table.
      'packages/utils/src/errors/fs-fault.ts',
      // Parses git's stderr TEXT into errnos, so the classifier can read them.
      'packages/utils/src/errors/git-errno.ts',
      // The fault harness's vocabulary: the errnos it raises, which it does not classify.
      'packages/utils/src/testing/fault-spec.ts',
      // The rule's own errno vocabulary.
      'packages/utils/eslint/rules/no-adhoc-errno.cjs',
      // Bootstrap: it builds utils, so it cannot import the classifier it would ask.
      CLEAN_BUILD_FILE,
    ],
  }],
  // One protocol owns every recursive remove, rename and copy: the tree-change primitive.
  // No allowlist of offenders: each entry below is STRUCTURAL, a place that must touch the
  // raw functions to do its job, and every other site migrated.
  'local/no-destructive-fs': ['error', {
    exemptFiles: [
      // The tree-change primitive itself: the plan/apply, the copy, the file helpers.
      'packages/utils/src/io/fs/tree-change/',
      // The fs primitives, which make and count the one remove, rename and copy each of those asks.
      FS_PRIMITIVES_FILE,
      // Test infrastructure that ships in `src` (scratch trees, hostile trees) and its barrel.
      'packages/utils/src/testing/',
      'packages/utils/src/testing.ts',
      // Test-support files beside the specs (fixtures, helpers): test code that is not a
      // `*.test.ts`, so the rule's own test-file category does not reach it. Every package's.
      ...workspacePackages().map(({ dir }) => `packages/${dir}/test/`).filter((dir) => existsSync(new URL(dir, import.meta.url))),
      // Bootstrap: it builds utils, so it cannot import the primitive it would ask. It keeps
      // per-FILE promotion (its documented invariant), never a tree swap.
      CLEAN_BUILD_FILE,
    ],
  }],
  // ⛔ The mechanism behind `isEntrypoint()`. Enabled here rather than inherited
  // from `configs.recommended` because it is excluded there: `import.meta.main`
  // is only wrong below Node 24.2 / 22.18, which is a fact about the CONSUMER's
  // floor. It is a fact about OURS — this repo declares `>=22.16.0`, where the
  // property is `undefined` — so every such guard here is dead code that exits 0.
  //
  // This is the half of the fix that is not a comment. Three prose
  // `⛔ NOT import.meta.main` banners stood over the three call sites and
  // reverting all three to the bug left the whole suite green; a banner
  // addressed to a human is not a mechanism, and this repo has watched one
  // survive 24 days and a green CI before.
  'local/no-fragile-entrypoint-guard': 'error',
  // A `catch` that neither reads its error nor throws answers every failure
  // the same way, so a permission refusal or a bug reads as "nothing here" at
  // exit 0. This is the one seam `tsc` cannot enumerate: when a callee learns
  // to refuse, every blind catch above it compiles unchanged and absorbs the
  // refusal — which is how a refuse-by-default crawler shipped under a
  // caller that swallowed it. Repo-wide, tests included: a test that swallows
  // is a test that cannot see the failure it is there to catch.
  'local/no-blind-catch': 'error',
  // The two test-tier ratchets. `no-io-in-unit-tier` reads the FILE list above;
  // `no-registry-count-pin` has no backlog — its eleven sites were fixed by
  // pinning the SET a count stood for, or, for the two MEASURED literals (a
  // Node abort code, a calibrated token default), by a disable that names the
  // measurement. The next constant-equals-itself assertion is an error at the desk.
  'local/no-io-in-unit-tier': ['error', UNIT_TIER_IO_RATCHET],
  'local/no-registry-count-pin': ['error', { minLiteral: 5 }],
  // The relation registries are enumerated only through their accessors, src and tests alike, so a
  // relation a registry adds reaches every reader (see REGISTRY_ITERATION_ALLOW).
  'local/registry-iteration': ['error', REGISTRY_ITERATION_ALLOW],
  // ONE exit-code contract. Every `process.exit(…)` names a member of
  // `ExitCode` (`@vibe-agent-toolkit/schema`): 0 ok, 1 findings, 2 error.
  // Five vocabularies used to coexist (skill test read 1 as "the harness
  // broke", audit exited 0 over `status: error`, the lab had a 3) and the
  // orchestrator read all of them as one. No backlog: 176 sites were migrated
  // the day this was enabled. No file is exempt.
  //
  // `derived` is the second floor, for the `vat` verbs: an exit code is DERIVED
  // from the document the verb published (`exitCodeForReport`), never decided
  // beside it — one outcome shipped with different codes in different verbs
  // because each call site mapped it by hand. `ExitCode.FINDINGS` may not be
  // named under `packages/cli/src/`, and an exit takes OK, ERROR or a
  // derivation. No file is exempt, and the rule takes no exemption list.
  'local/no-literal-process-exit': ['error', {
    derived: {
      paths: ['packages/cli/src/'],
      calls: ['exitCodeForReport', 'exitCodeOfChild', 'exitCodeForCommanderEnding', 'exitCodeForExternal', 'endWithReport', 'endWithRefusal', 'writeExternalDocument'],
    },
  }],
  // ONE stdout writer for the `vat` verbs: under `commands/` a document leaves
  // through `utils/document-writer.ts` (validated against its registered schema,
  // exit derived from what was written) and nowhere else — `process.stdout.write`,
  // the stdout `console` methods and the stdout helpers (called or handed
  // on) are errors. No file is exempt, and the rule takes no exemption list.
  'local/no-stdout-outside-writer': ['error', {
    paths: ['packages/cli/src/commands/'],
  }],
  // The containment trio, from the sweep that watched a delete, a copy and an
  // uninstall walk out of their root. No backlog and no ratchet: every site
  // was fixed the day these were enabled, so the next `startsWith('..')`, the
  // next `Dirent` walk that drops a symlink on the floor, and the next
  // `z.literal(<number>)` on a `version` field are errors at the desk. The two
  // lexical helpers the first rule points every caller at
  // (`hasParentTraversalSegment`, `relativeEscapesRoot`) carry the only
  // sanctioned disables, with the reason inline.
  'local/no-dotdot-containment': 'error',
  'local/dirent-type-needs-symlink-check': 'error',
  'local/no-version-literal': ['error', { allowNames: [] }],
  // The command/library boundary, as a ratchet (see the list's own comment).
  // `commandGlobs` is the rule's default (`packages/cli/src/commands/`);
  // `forbiddenModules` stays at its default too — no command imports a
  // `@vibe-agent-toolkit/resources/<subpath>` today and the local walker the
  // rule was written against no longer exists.
  'local/commands-import-boundary': ['error', COMMANDS_IMPORT_BOUNDARY_RATCHET],
  // Comments under `src/` may not cite an issue/PR number, an ISO date or a
  // named person: the rule stays in the comment, the history goes to the
  // commit, the CHANGELOG or docs/contributing/. No backlog and no ratchet —
  // 175 blocks were rewritten when this was enabled. The one date shape it
  // leaves alone is `@vendor-claim reviewed=…`, which a freshness gate reads.
  'local/no-decaying-referent': ['error', { names: ['Jeff'], allowDates: false }],
};

// Import organization. Apply to both TS and JS source.
const importRulesConfig = {
  'import/no-duplicates': 'error',
  'import/order': ['error', {
    groups: ['builtin', 'external', 'internal', 'parent', 'sibling', 'index'],
    'newlines-between': 'always',
    alphabetize: { order: 'asc', caseInsensitive: true },
  }],
  'import/first': 'error',
  'import/newline-after-import': 'error',
};

// Unicorn — modern JavaScript. Apply to both TS and JS source. Per-file
// overrides (e.g. CJS opting out of `prefer-module`) live on the file's
// config block.
//
// FUTURE ENHANCEMENT: flip this opt-IN allowlist (25 of the plugin's 144 rules) to
// `unicorn/recommended` + an explicit disable list, so a SonarWay smell fails locally
// instead of arriving from Sonar. Measured over `packages/*/src/**/*.ts` (726 files):
// 11 non-fits account for 2,848 of 3,524 findings (`prevent-abbreviations` 1,886,
// `no-null` 518, `no-process-exit` 152); the remaining 27 rules are 676 findings, 477
// of them `--fix`-able. Re-measure before acting, and give it its own branch.
const unicornRulesConfig = {
  'unicorn/prefer-node-protocol': 'error',
  'unicorn/prefer-module': 'error',
  'unicorn/throw-new-error': 'error',
  'unicorn/no-array-for-each': 'error',
  'unicorn/prefer-string-replace-all': 'error',
  'unicorn/prefer-string-starts-ends-with': 'error',
  'unicorn/prefer-array-find': 'error',
  'unicorn/prefer-array-some': 'error',
  'unicorn/prefer-at': 'error',
  'unicorn/prefer-includes': 'error',
  'unicorn/no-for-loop': 'error',
  'unicorn/prefer-spread': 'error',
  'unicorn/no-instanceof-array': 'error',
  'unicorn/prefer-date-now': 'error',
  'unicorn/prefer-ternary': 'off',
  'unicorn/prefer-string-raw': 'error',
  'unicorn/prefer-number-properties': 'error',
  'unicorn/no-negated-condition': 'error',
  'unicorn/prefer-export-from': 'error',
  'unicorn/prefer-structured-clone': 'error',
  'unicorn/no-zero-fractions': 'error',
  'unicorn/prefer-top-level-await': 'error',
  'unicorn/no-useless-spread': 'error',
  'unicorn/no-array-push-push': 'error',
  'unicorn/prefer-set-has': 'error',
  // Mirrors a SonarWay smell. Keep it here so it fails at the desk, not in Sonar.
  'unicorn/prefer-code-point': 'error',
};

// This block is the ONE owner of "which YAML / frontmatter library". `yaml`
// (eemeli) is the library: it round-trips comments and key order, which the
// frontmatter rewriter depends on, and it is the only YAML parser in the
// dependency graph. `js-yaml` and `gray-matter` are banned here — not by a
// CLAUDE.md rule (an earlier version of this comment cited one that never
// existed), and not by a table in `docs/best-practices.md` (which once
// approved `js-yaml`; the lint rule is the durable record, so the docs point
// here). Applied to both TS and JS blocks below.
const OPEN_FRONTMATTER_MESSAGE = 'Use openFrontmatter from @vibe-agent-toolkit/resources — preserves comments.';
const YAML_LIBRARY_BAN = [
  {
    name: 'js-yaml',
    message: 'Use `yaml` (eemeli) — the one YAML library in this repo; see noRestrictedImportsConfig in eslint.config.js. Frontmatter writes: openFrontmatter from @vibe-agent-toolkit/resources.',
  },
  { name: 'gray-matter', message: OPEN_FRONTMATTER_MESSAGE },
  { name: 'front-matter', message: OPEN_FRONTMATTER_MESSAGE },
];

// The ONE owner of "which code may open an archive". Every tarball and ZIP VAT
// reads, extracts or writes goes through `packages/utils/src/io/archive/`
// (`@vibe-agent-toolkit/utils/archive`): one entry policy, one set of limits,
// one writer that never creates a link. Five extract lanes each with their own
// rules is how a crafted tarball came to install a directory it did not hold,
// so `tar` and `adm-zip` are banned everywhere else — product source and tests
// alike. A test that needs an archive builds it with `tarFixture` / `zipFixture`
// from `@vibe-agent-toolkit/utils/testing`, which are written byte by byte so
// they can express the archives a library refuses to write.
// Inside the module, only its primitives file calls the two libraries; every other file of the
// module reaches them through it, so the exemption is that one file.
const ARCHIVE_PRIMITIVES_FILE = 'packages/utils/src/io/archive/primitives.ts';
const ARCHIVE_LIBRARY_MESSAGE = 'Open an archive only through @vibe-agent-toolkit/utils/archive (listArchive / extractArchive / zipOfDirectory): the one entry policy and the one set of limits live there. A test builds one with tarFixture / zipFixture from @vibe-agent-toolkit/utils/testing.';
const ARCHIVE_LIBRARY_BAN = [
  { name: 'adm-zip', message: ARCHIVE_LIBRARY_MESSAGE },
  { name: 'tar', message: ARCHIVE_LIBRARY_MESSAGE },
];
// A SUBPATH is the same library: `tar/extract` is the whole link-creating extractor, and adm-zip
// has no `exports` map, so every file of it is importable. A group with a slash is anchored, so
// `./tar/x.js` and `tarball` are not caught.
const ARCHIVE_LIBRARY_SUBPATH_BAN = [{ group: ['tar/**', 'adm-zip/**'], message: ARCHIVE_LIBRARY_MESSAGE }];
// `no-restricted-imports` reads static imports only; these are the same ban for the dynamic
// shapes code is written in: `await import('tar/x')`, `require('tar')`, a `createRequire` result
// under a `req…` name (`req`, `requireFn`), `createRequire(import.meta.url)('adm-zip')` under any
// spelling of `createRequire`, `module.require('tar')`, `require.call(null, 'tar')` — each with its
// specifier as a string or as a template literal that holds no expression. (TypeScript's
// `import tar = require('tar')` is an import declaration to `no-restricted-imports`, which fires on it.)
//
// The selectors ENUMERATE call shapes, so they stop a mistake, not an evasion. Not seen: a
// specifier computed at run time (`import(name)`, a template with an expression); a loader under a
// name not starting `req` (`load('tar')` reads as an ordinary call, as `list('tar', bytes)` in the
// archive tests is one); `require.apply(…)`, `(0, require)(…)`; a relative path into
// `node_modules`. Vitest's loaders are left to each ban: the archive tests mock `adm-zip` under the
// archive module (`vi.mock('adm-zip', importOriginal)`), which is how that module is tested.
const ARCHIVE_LIBRARY_SPECIFIER = String.raw`/^(adm-zip|tar)(\u002f|$)/`;
/** A call argument, or an import source, at `path` matching `pattern`: a string literal, or a template literal with no expression. */
const specifierAt = (path, pattern) => [
  `[${path}.value=${pattern}]`,
  `[${path}.type='TemplateLiteral'][${path}.expressions.length=0][${path}.quasis.0.value.cooked=${pattern}]`,
];
/** `import()` and every require-shaped call of a specifier matching `pattern`, each reported with `message`. */
const restrictedSpecifierSyntax = (pattern, message) => {
  const firstArgument = specifierAt('arguments.0', pattern);
  return [
    ...specifierAt('source', pattern).map((specifier) => `ImportExpression${specifier}`),
    // `require(x)`, `req(x)`, `requireFn(x)`.
    ...firstArgument.map((specifier) => `CallExpression[callee.name=/^req/i]${specifier}`),
    // `createRequire(import.meta.url)(x)`, under any spelling of `createRequire`.
    ...firstArgument.map((specifier) => `CallExpression[callee.type='CallExpression']${specifier}`),
    // `module.require(x)`.
    ...firstArgument.map((specifier) => `CallExpression[callee.property.name='require']${specifier}`),
    // `require.call(thisArg, x)`.
    ...specifierAt('arguments.1', pattern).map((specifier) => `CallExpression[callee.object.name=/^req/i][callee.property.name='call']${specifier}`),
  ].map((selector) => ({ selector, message }));
};
const ARCHIVE_LIBRARY_RESTRICTED_SYNTAX = restrictedSpecifierSyntax(ARCHIVE_LIBRARY_SPECIFIER, ARCHIVE_LIBRARY_MESSAGE);

// How long io took is for the exit dump, so that no answer VAT gives is built on an elapsed value. The
// timer module and the worker entry could hand one out, so an import of either is refused to every file
// but the ones named beside it. `specifier` is what an import writes, and both halves of a ban are made
// from it. The dynamic half has no exemption: the files a ban lets through import statically.
const WORKER_IO = {
  specifier: String.raw`^@vibe-agent-toolkit\u002futils\u002fworker-io$`,
  message: 'Only the parse pool and its worker hand io across threads, by a static import. Read counts with readWorkCounters; times go to the exit dump alone.',
};
const WORKER_IO_ENDS = ['packages/resources/src/parse-pool.ts', 'packages/resources/src/parse-worker.ts'];
const IO_TIMER = {
  specifier: String.raw`(^|\u002f)io-timing\.js$`,
  message: 'Only the io module, its exit dump and the worker reply use the io timer, by a static import. An elapsed value goes to the exit dump alone.',
};
const IO_TIMER_USERS = ['packages/utils/src/io/**/*.ts', 'packages/utils/src/exit-dumps.ts', 'packages/utils/src/worker-io.ts', 'packages/utils/test/**/*.ts'];
const ELAPSED_VALUE_BANS = [WORKER_IO, IO_TIMER];
const ELAPSED_VALUE_RESTRICTED_SYNTAX = ELAPSED_VALUE_BANS.flatMap(({ specifier, message }) => restrictedSpecifierSyntax(`/${specifier}/`, message));

// Every file carries the dynamic half; only the archive primitives file drops the archive ban's.
const RESTRICTED_SPECIFIER_SYNTAX = [...ARCHIVE_LIBRARY_RESTRICTED_SYNTAX, ...ELAPSED_VALUE_RESTRICTED_SYNTAX];

/** The static half of each elapsed-value ban but `lifted`. */
const elapsedValuePatterns = (lifted) => ELAPSED_VALUE_BANS.filter((ban) => ban !== lifted).map(({ specifier, message }) => ({ regex: specifier, message }));

/** What a file may not import statically, but for the elapsed-value ban `lifted` in it. */
const restrictedImports = (lifted) => ['error', {
  paths: [...YAML_LIBRARY_BAN, ...ARCHIVE_LIBRARY_BAN],
  patterns: [...ARCHIVE_LIBRARY_SUBPATH_BAN, ...elapsedValuePatterns(lifted)],
}];
const noRestrictedImportsConfig = restrictedImports(null);

// The network ban: in a published package's `src`, a request VAT makes in this process is made with
// `fetch` from `@vibe-agent-toolkit/utils/net`, and the names of `NETWORK` (`network-set.cjs`, which the
// boundary scan reads too) are refused everywhere but in the primitives file that wraps them. What a
// child process such as git or npm requests is not covered: it is counted as a process start. Types are
// let through, as the scan lets them.
//
// Only the scan catches: `process.getBuiltinModule('https')`; `globalThis` handed on, assigned, cast or
// read by a computed member (`Reflect.get(globalThis, 'fetch')`), or reached through itself; a loader
// under another name (`load('https')`) or called indirectly (`require.apply(null, ['https'])`); and
// anything in the extensionless bins, which ESLint does not lint.
const NETWORK_PRIMITIVES_FILE = 'packages/utils/src/io/net/primitives.ts';
const NETWORK_MESSAGE = 'Make a request with fetch from @vibe-agent-toolkit/utils/net: the one path that is counted and bounded, uses the proxy, and keeps URLs and credentials out of its errors.';
/** The source of a regex for every spelling of `names`: a built-in with or without `node:`, a package or a file of it. */
const networkSpecifier = (names) => {
  const spelled = (known) => known.filter((name) => names.includes(name)).join('|').replaceAll('/', String.raw`\u002f`);
  return String.raw`^(?:node:)?(?:${spelled(NETWORK.builtins)})$|^(?:${spelled(NETWORK.packages)})(?:\u002f|$)`;
};
const NETWORK_RESTRICTED_SYNTAX = restrictedSpecifierSyntax(`/${networkSpecifier([...NETWORK.builtins, ...NETWORK.packages])}/`, NETWORK_MESSAGE);
/**
 * The static half and the globals, but for the name `lifted`. The import rule is typescript-eslint's, a
 * rule of its own here, so no block that sets `no-restricted-imports` can drop the ban.
 */
const networkRules = (lifted) => {
  const names = Object.values(NETWORK).flat().filter((name) => name !== lifted);
  const globals = NETWORK.globals.filter((name) => names.includes(name));
  return {
    '@typescript-eslint/no-restricted-imports': ['error', { patterns: [{ regex: networkSpecifier(names), message: NETWORK_MESSAGE, allowTypeImports: true }] }],
    'no-restricted-globals': ['error', ...globals.map((name) => ({ name, message: NETWORK_MESSAGE }))],
    'no-restricted-properties': ['error', ...['globalThis', 'global'].flatMap((object) => globals.map((property) => ({ object, property, message: NETWORK_MESSAGE })))],
  };
};
/**
 * The files that still reach the network themselves, each by the one name its row lifts: a static import
 * or a global, never a dynamic load. `network-ban.integration.test.ts` holds the rows to the uses the
 * boundary scan finds, both ways; a row goes when its file moves onto `utils/net`.
 */
const NETWORK_EXEMPTIONS = [
  { file: 'packages/agent-skills/src/skill-source/sources/url-source.ts', name: 'fetch', reason: 'downloads a skill archive with its own time and size limits; not yet moved' },
  { file: 'packages/claude-marketplace/src/org/org-api-client.ts', name: 'https', reason: 'sends POST and DELETE, which `utils/net` does not, and its errors report how far the upload got' },
  { file: 'packages/rag/src/embedding-providers/onnx-utils.ts', name: 'fetch', reason: 'downloads the embedding model weights; not yet moved' },
];
/** What the network ban does not cover under a `src/`: the primitives, `utils`' test support and the private packages. */
const NETWORK_BAN_IGNORES = [
  NETWORK_PRIMITIVES_FILE,
  'packages/utils/src/testing/**', 'packages/utils/src/testing.ts', 'packages/utils/src/test-helpers.ts',
  ...privatePackageSources(),
];

// No dispatch on error PROSE, and no bare `Error` subclass: the `src`-only
// restrictions, named so the archive module's block below can keep them while
// dropping the archive-library ban that every other file carries.
const ERROR_CONTRACT_RESTRICTED_SYNTAX = [
  {
    selector: "CallExpression[callee.type='MemberExpression'][callee.object.type='MemberExpression'][callee.object.property.name='message'][callee.property.name=/^(includes|startsWith|endsWith|match|search)$/]",
    message: 'Do not dispatch on an error message. Dispatch on its code (`isVatError(err, code)`), its class (`instanceof`), or an errno predicate (`isPathAbsentError`) — prose is for humans and changes when it is improved.',
  },
  {
    selector: "CallExpression[callee.type='MemberExpression'][callee.property.name='test'][arguments.0.type='MemberExpression'][arguments.0.property.name='message']",
    message: 'Do not test a regex against an error message. Dispatch on its code (`isVatError(err, code)`), its class (`instanceof`), or an errno predicate (`isPathAbsentError`).',
  },
  // Every VAT error carries a `code`: a class that extends the bare
  // `Error` has none, and the contract above has nothing to dispatch on.
  // One such class survived the sweep by being added after it.
  {
    selector: "ClassDeclaration[superClass.name='Error']",
    message: 'Extend `VatError` from @vibe-agent-toolkit/utils (with a SCREAMING_SNAKE code), not the bare `Error` — every VAT error carries a code a catch block can dispatch on.',
  },
];

// git's silence about a root has ONE classifier (`gitNoAnswerFor` in packages/utils/src/git-no-answer.ts):
// a git missing from PATH is coded apart from "not a repository, or unreadable". A site that wrote its
// own sentence blamed the repository for a git that never ran (INTERNAL_ERROR instead of
// BACKEND_UNAVAILABLE). Banned as literals in product `src` everywhere but the classifier; no backlog.
const GIT_NO_ANSWER_PROSE = '/git (was not found on PATH|did not answer for)/';
const GIT_NO_ANSWER_MESSAGE = 'Classify git\'s silence with gitNoAnswerFor / gitNoAnswerError (or GIT_NOT_FOUND_REMEDY) from @vibe-agent-toolkit/utils/git — never write the sentence yourself: a missing binary must not be blamed on the repository.';
const GIT_NO_ANSWER_RESTRICTED_SYNTAX = [
  { selector: `Literal[value=${GIT_NO_ANSWER_PROSE}]`, message: GIT_NO_ANSWER_MESSAGE },
  { selector: `TemplateElement[value.raw=${GIT_NO_ANSWER_PROSE}]`, message: GIT_NO_ANSWER_MESSAGE },
];
const GIT_NO_ANSWER_CLASSIFIER_FILE = 'packages/utils/src/git-no-answer.ts';

// General rules that apply to both TS and JS — except `no-unused-vars`,
// which the TS block overrides with the @typescript-eslint variant.
const generalRulesConfig = {
  'no-console': 'off',
  'no-undef': 'off',
  'prefer-const': 'error',
  'no-var': 'error',
  'no-lonely-if': 'error',
  'max-depth': ['error', 4],
  'max-params': ['error', 7],
  'no-void': 'error',
  'no-unused-expressions': ['error', {
    allowShortCircuit: false,
    allowTernary: false,
    allowTaggedTemplates: false,
  }],
  'security/detect-object-injection': 'off',
  // VAT is a filesystem tool: nearly every fs call takes a computed path, so
  // this rule fired on all of them. It had accumulated 1,361 disable
  // directives (82% of every directive in the repo) and in 93 commits of
  // history not one removal was a code fix — every one was the call being
  // deleted or moved. Containment is enforced where it matters instead:
  // `local/no-unsafe-root-join` at the harness roots and the containment
  // helpers in `@vibe-agent-toolkit/utils`.
  'security/detect-non-literal-fs-filename': 'off',
  'sonarjs/cognitive-complexity': ['error', 15],
  'sonarjs/no-duplicate-string': 'warn',
  'n/no-path-concat': 'error',
  // Every `eslint-disable*` carries a `-- reason`. The `--` grammar was a
  // convention with no enforcement; 38 src and 127 test directives had none
  // when this landed, and a bare directive is a suppression nobody can review.
  // `eslint-enable` is exempt: the matching disable holds the reason.
  'eslint-comments/require-description': ['error', { ignore: ['eslint-enable'] }],

  // Mirror SonarCloud S9382 and S7503, which ARE these two core rules (their
  // messages are ESLint's byte for byte), so the class fails at the desk rather
  // than on a PR — in JS as in TS, since Sonar analyses both. Core
  // `require-await`, deliberately NOT `@typescript-eslint/require-await`: that
  // one exempts an `async` function returning a promise, and Sonar does not.
  //
  // Independent work: `Promise.all`, or `mapWithConcurrency` for a
  // population-sized list. Work whose ORDER is the contract: `forEachInOrder` /
  // `mapInOrder` / `everyInOrder` from `@vibe-agent-toolkit/utils` (or, in a JS
  // file that cannot import workspace TS, a sequential promise chain), with a
  // one-line reason at the call site — never a disable. `*.test.ts` files are
  // exempt below because Sonar does not analyse them; `test/` helpers are not.
  'no-await-in-loop': 'error',
  'require-await': 'error',
};

export default [
  // Global ignores
  {
    ignores: [
      // Everything git ignores, at the depth git ignores it — see `gitignoredPatterns()`.
      ...gitignoredPatterns(),
      'dist/',
      // Every package's build output too, wherever eslint is pointed: `eslint packages` must
      // judge sources, never their compiled copies (an exempt source's `dist` twin is not exempt).
      '**/dist/**',
      'build/',
      'coverage/',
      'node_modules/',
      // Emitted by tsc-clean-build, gitignored, and NOT source. An interrupted build leaves it
      // behind, and linting it fails the gate on generated code nobody wrote — a spurious red
      // that looks exactly like a real one.
      '**/.tsc-staging/',
      'generated/',
      '**/generated/',
      '**/*.d.ts',
      '**/*.d.cts',  // same intent as *.d.ts — a `.cts` declaration file is still a declaration file
      // Every `*.config.ts` (vitest's, knip's), wherever eslint is started — a package's
      // `lint` runs from that package, so a root-relative `vitest.config.ts` would miss its own.
      '**/*.config.ts',
      'vitest.shared.ts',
      'vitest.setup.js',
      '.claude/worktrees/',  // Claude Code worktrees
      '.superpowers/',  // Gitignored working material (specs, scratch reproductions): never committed, never product
      '**/test-fixtures/**',  // Test fixture data (third-party code)
      '**/test/fixtures/**',  // Test fixture data (emulates user/3p content)
      '**/transformer-fixtures/**',  // Transformer test fixtures (sample code)
      '**/resources/skills/evals/**',  // Skill-test eval suites + fixtures (test input, often intentionally broken). Mirrored in validate-repo-structure.ts + vibe-agent-toolkit.config.yaml — keep in sync.
    ],
  },

  // Base recommended configs
  eslint.configs.recommended,
  sonarjs.configs.recommended,
  security.configs.recommended,
  // Rules aimed at a library no package here depends on — see `unusedLibraryRulesOff()`.
  { rules: unusedLibraryRulesOff() },

  // Main configuration - applies to ALL TypeScript files
  {
    // `.cts` is included deliberately. It is TypeScript that Node keys as
    // CommonJS off the extension, which is the only way to author a
    // `--require` preload in an ESM package — and a glob of `**/*.ts` does NOT
    // match it, so a `.cts` file is silently unlinted. That is the same hole
    // the `.cjs` block below was added to close; the CommonJS-specific
    // overrides at the end of this file re-apply to `.cts` for the same reason.
    files: ['**/*.ts', '**/*.cts'],
    languageOptions: {
      parser: tsparser,
      parserOptions: {
        ecmaVersion: 2024,
        sourceType: 'module',
        // No `project` here: each package's files get their OWN program — see
        // `typedProgramConfigs()`.
      },
      globals: {
        NodeJS: 'readonly',
        process: 'readonly',
        console: 'readonly',
        Buffer: 'readonly',
      },
    },
    plugins: {
      '@typescript-eslint': tseslint,
      unicorn,
      security,
      n: pluginNode,
      import: importPlugin,
      'eslint-comments': eslintComments,
      local: localRules,
    },
    rules: {
      ...localRulesConfig,
      ...importRulesConfig,
      ...unicornRulesConfig,
      ...generalRulesConfig,

      'no-restricted-imports': noRestrictedImportsConfig,
      // The `import()` / `require` half of the archive-library ban, for every
      // TS file. The `src`-only block below restates it beside the error-contract selectors.
      'no-restricted-syntax': ['error', ...RESTRICTED_SPECIFIER_SYNTAX],

      // TypeScript-specific (use @typescript-eslint variant of no-unused-vars)
      'no-unused-vars': 'off',
      '@typescript-eslint/no-unused-vars': ['error', {
        argsIgnorePattern: '^_',
        varsIgnorePattern: '^_',
        caughtErrorsIgnorePattern: '^_',
      }],
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/explicit-module-boundary-types': 'error',
      '@typescript-eslint/no-non-null-assertion': 'error',
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/await-thenable': 'error',
      '@typescript-eslint/no-misused-promises': 'error',
      '@typescript-eslint/prefer-nullish-coalescing': 'error',
      '@typescript-eslint/prefer-optional-chain': 'error',
      '@typescript-eslint/consistent-type-imports': ['error', {
        prefer: 'type-imports',
        fixStyle: 'inline-type-imports',
      }],
      '@typescript-eslint/switch-exhaustiveness-check': 'error',
      '@typescript-eslint/prefer-readonly': 'error',
      '@typescript-eslint/no-redundant-type-constituents': 'error',
      '@typescript-eslint/prefer-function-type': 'error',
      '@typescript-eslint/no-require-imports': 'error', // Enforce ESM imports, ban require()

      // Stricter type safety — catches SonarQube-style issues early
      '@typescript-eslint/no-base-to-string': 'error',
      '@typescript-eslint/restrict-template-expressions': ['error', {
        allowNumber: true,
        allowBoolean: true,
        allowAny: false,
        allowNullish: false,
      }],
      // `no-unsafe-member-access` / `no-unsafe-assignment` are enabled as a
      // RATCHET in the `packages/*/src` block below, not here: see
      // `NO_UNSAFE_BACKLOG`.
    },
  },

  // `@typescript-eslint/no-unsafe-*` — a ratchet over `src/`.
  //
  // This pair sat in a "too noisy (260+ warnings) … right now" note from
  // 2026-02 for seven months with no expiry, which is a decision to never do it.
  // Re-measured when this ratchet was seeded over `packages/*/src/**/*.ts`: 222 findings in 23
  // files, 167 of them in `resource-compiler/src/language-service/` (the TS
  // Language Service plugin API is `any`-typed at its boundary). So: `error`
  // for every OTHER src file from today, and the 23 are listed here with their
  // counts. The list may only shrink — delete an entry when its file is clean.
  // Lint cannot tell you when that is (the rules apply only to files NOT
  // listed); `dev-tools/test/integration/no-unsafe-backlog-ratchet.integration.test.ts`
  // lints each listed file type-aware with the exemption lifted and fails on
  // one that is clean. Adding a file here is the thing this block exists to
  // make visible.
  {
    files: [PRODUCT_SOURCE_TS],
    ignores: NO_UNSAFE_BACKLOG,
    rules: {
      '@typescript-eslint/no-unsafe-member-access': 'error',
      '@typescript-eslint/no-unsafe-assignment': 'error',
    },
  },

  // Contracts, over `src/` only.
  //
  // `explicit-zod-strictness`: every `z.object(…)` says what it does with a key
  // it does not declare — `.strict()` (the default here; the reader's strict
  // schema is what CLAUDE.md retired every version integer in favour of) or
  // `.passthrough()` with a comment naming the external owner of the shape
  // (a Claude settings file, a plugin manifest, an npm `package.json`, an
  // adopter config sub-tree that once silently stripped keys and cannot be
  // made strict without bricking those adopters). Zod's silent-strip default
  // is the one answer this repo cannot afford. `src` only: tests build schemas
  // as fixtures, and 125 of them would be noise. No backlog — 74 sites were
  // annotated the day this was enabled.
  //
  // `no-restricted-syntax`: no dispatch on error PROSE. `err.message.includes(…)`
  // held exactly until someone reworded the sentence; three packages recognised
  // a root escape that way. Every VAT error extends `VatError` and carries a
  // `code` — dispatch on `isVatError(err, code)`, `instanceof`, or an errno
  // predicate (`isPathAbsentError`). No backlog of the SHAPE: all 21 direct
  // sites were rewritten. The selectors see only `x.message.<method>(` and
  // `re.test(x.message)`; a message copied into a local first
  // (`const message = err.message; pattern.test(message)`) is invisible to
  // them and is caught by review, not by lint — one such site exists
  // legitimately (vendor prose in `claude/org/skills.ts`).
  {
    files: [PRODUCT_SOURCE_TS],
    rules: {
      'local/explicit-zod-strictness': ['error', { allowDefaultStripIn: [] }],
      'no-restricted-syntax': ['error', ...ERROR_CONTRACT_RESTRICTED_SYNTAX, ...GIT_NO_ANSWER_RESTRICTED_SYNTAX, ...RESTRICTED_SPECIFIER_SYNTAX],
    },
  },
  // The network ban (see NETWORK_MESSAGE): its static half, then its dynamic half beside what the block
  // above restricts. The blocks below that restate `no-restricted-syntax` for one published file carry it too.
  {
    files: ['packages/*/src/**/*.{ts,cts,mts,js,cjs,mjs}'],
    ignores: NETWORK_BAN_IGNORES,
    plugins: { '@typescript-eslint': tseslint },
    rules: networkRules(null),
  },
  ...NETWORK_EXEMPTIONS.map(({ file, name }) => ({ files: [file], rules: networkRules(name) })),
  {
    files: [PRODUCT_SOURCE_TS],
    ignores: NETWORK_BAN_IGNORES,
    rules: { 'no-restricted-syntax': ['error', ...ERROR_CONTRACT_RESTRICTED_SYNTAX, ...GIT_NO_ANSWER_RESTRICTED_SYNTAX, ...RESTRICTED_SPECIFIER_SYNTAX, ...NETWORK_RESTRICTED_SYNTAX] },
  },
  // The git-silence classifier: the one file that may spell its two sentences (see GIT_NO_ANSWER_PROSE).
  {
    files: [GIT_NO_ANSWER_CLASSIFIER_FILE],
    rules: { 'no-restricted-syntax': ['error', ...ERROR_CONTRACT_RESTRICTED_SYNTAX, ...RESTRICTED_SPECIFIER_SYNTAX, ...NETWORK_RESTRICTED_SYNTAX] },
  },
  // The files each elapsed-value ban lets through (see ELAPSED_VALUE_BANS).
  { files: WORKER_IO_ENDS, rules: { 'no-restricted-imports': restrictedImports(WORKER_IO) } },
  { files: IO_TIMER_USERS, rules: { 'no-restricted-imports': restrictedImports(IO_TIMER) } },
  // The archive primitives: the one file `tar` and `adm-zip` may be imported in (see
  // ARCHIVE_LIBRARY_BAN). It keeps every other restriction its neighbours carry.
  {
    files: [ARCHIVE_PRIMITIVES_FILE],
    rules: {
      'no-restricted-imports': ['error', { paths: YAML_LIBRARY_BAN, patterns: elapsedValuePatterns(IO_TIMER) }],
      'no-restricted-syntax': ['error', ...ERROR_CONTRACT_RESTRICTED_SYNTAX, ...GIT_NO_ANSWER_RESTRICTED_SYNTAX, ...ELAPSED_VALUE_RESTRICTED_SYNTAX, ...NETWORK_RESTRICTED_SYNTAX],
    },
  },
  // `existsSync` folds "could not look" into "absent", over product `src/` (the rule
  // itself skips anything else, tests and test-support included). A ratchet: see the
  // list's own comment.
  {
    files: [PRODUCT_SOURCE_TS, 'packages/*/src/**/*.cts'],
    rules: {
      // ONE way to handle a terminating signal: `handleTerminatingSignals`. A hand-written
      // handler that removed itself on the first signal let the second (a terminal Ctrl-C under
      // the `vat` wrapper delivers two) kill the process mid-cleanup — a clone and a lock leaked.
      // No backlog: every site was migrated the day this was enabled. `allow` names the helper.
      'local/no-raw-signal-listener': NO_RAW_SIGNAL_LISTENER,
      'local/no-existssync': ['error', NO_EXISTSSYNC_RATCHET],
      'local/no-link-following-fs': ['error', LINK_FOLLOWING_FS_ALLOW],
      // Committed paths and blobs are bytes: an object-store read (`ls-tree`, `cat-file`,
      // `diff-tree`, `rev-list`, `show`) goes
      // through `runGitBytes`, never a runner that decodes stdout as UTF-8. No backlog, no allowlist.
      'local/no-text-git-object-read': 'error',
      // An array spread into `push` is an argument list, which overflows the call stack past
      // ~125,000 items; a 200,000-file `.venv` walk did. `appendAll` appends one at a time.
      // No backlog, no allowlist: every site was migrated the day this was enabled.
      'local/no-spread-push': 'error',
    },
  },
  // A purpose passed to `outside.*`, and the module a loader is given, are literals in every
  // published package, so a search of the source finds both, and the editor says so before the
  // repo-wide I/O checks do. utils' own io
  // modules are where a purpose is threaded and a computed path is loaded; the private packages
  // are not covered by those checks. No backlog, no allowlist.
  {
    files: ['packages/*/src/**/*.{ts,cts,mts,js,cjs,mjs}'],
    ignores: ['packages/utils/src/io/**', ...privatePackageSources()],
    plugins: { local: localRules },
    rules: { 'local/io-shape': 'error' },
  },
  // The base class itself is the one legitimate `extends Error` in `src`: the error-contract
  // selectors are lifted for it, and the specifier bans every other file carries are not.
  {
    files: ['packages/utils/src/errors/vat-error.ts'],
    rules: { 'no-restricted-syntax': ['error', ...RESTRICTED_SPECIFIER_SYNTAX, ...NETWORK_RESTRICTED_SYNTAX] },
  },

  // Plain JS / CJS / MJS files (eslint configs, dev-tools scripts, the rule
  // pack in `packages/utils/eslint/rules/*.cjs`). These
  // files were previously unlinted because the TS block above only globs
  // **/*.ts and **/*.cts — letting findings like SonarCloud's S6324
  // (`prefer-set-has`) and S7773 (`prefer-string-raw`) only surface
  // post-merge. Mirrors the TS block's rule set, dropping rules that
  // require @typescript-eslint type information.
  {
    files: ['**/*.{cjs,mjs,js}'],
    languageOptions: {
      ecmaVersion: 2024,
      sourceType: 'module',
      globals: {
        NodeJS: 'readonly',
        process: 'readonly',
        console: 'readonly',
        Buffer: 'readonly',
      },
    },
    plugins: {
      unicorn,
      security,
      n: pluginNode,
      import: importPlugin,
      'eslint-comments': eslintComments,
      local: localRules,
    },
    rules: {
      ...localRulesConfig,
      ...importRulesConfig,
      ...unicornRulesConfig,
      ...generalRulesConfig,

      'no-restricted-imports': noRestrictedImportsConfig,
      'no-restricted-syntax': ['error', ...RESTRICTED_SPECIFIER_SYNTAX],

      // JS-only: use the core no-unused-vars (the TS block uses the
      // @typescript-eslint variant instead).
      'no-unused-vars': ['error', {
        argsIgnorePattern: '^_',
        varsIgnorePattern: '^_',
        caughtErrorsIgnorePattern: '^_',
      }],
    },
  },

  // Every `.mts` — no TS block above matches one — is parsed as TypeScript (no type information:
  // nothing here needs it) and carries the import bans, `test/` included.
  {
    files: ['**/*.mts'],
    languageOptions: { parser: tsparser, parserOptions: { ecmaVersion: 2024, sourceType: 'module' } },
    rules: { 'no-restricted-imports': noRestrictedImportsConfig, 'no-restricted-syntax': ['error', ...RESTRICTED_SPECIFIER_SYNTAX] },
  },
  // The dynamic half of the network ban in the module flavours PRODUCT_SOURCE_TS does not match.
  {
    files: ['packages/*/src/**/*.{cts,mts,js,cjs,mjs}'],
    ignores: NETWORK_BAN_IGNORES,
    rules: { 'no-restricted-syntax': ['error', ...RESTRICTED_SPECIFIER_SYNTAX, ...NETWORK_RESTRICTED_SYNTAX] },
  },
  // Product source in the module flavours the TS blocks above do not match: a `.mts`, `.js` or
  // `.mjs` under `src/` handles a signal the same way, so the one-installation ban reaches it too.
  {
    files: ['packages/*/src/**/*.{mts,js,mjs}'],
    plugins: { local: localRules },
    rules: { 'local/no-raw-signal-listener': NO_RAW_SIGNAL_LISTENER },
  },

  // CommonJS-specific overrides — `.cjs` and `.cts` files are CJS by intent, so
  // module-syntax rules don't apply. `.cts` is here as well as in the TS block
  // above: it needs the type-aware TS rules AND this CommonJS treatment, or
  // `unicorn/prefer-module` fires on a file whose whole purpose is to be
  // `require`-able.
  {
    files: ['**/*.cjs', '**/*.cts'],
    languageOptions: {
      sourceType: 'commonjs',
      globals: {
        module: 'readonly',
        require: 'readonly',
        __dirname: 'readonly',
        __filename: 'readonly',
        exports: 'writable',
      },
    },
    rules: {
      'unicorn/prefer-module': 'off',
      'unicorn/prefer-export-from': 'off',
      'unicorn/prefer-top-level-await': 'off',
      // `require()` IS the module system in these files. In a `.cts` preload it
      // is also the only way to reach a module after deciding at runtime to
      // activate — a static ESM import would load it whether or not the counter
      // is switched on.
      '@typescript-eslint/no-require-imports': 'off',
    },
  },

  // Test tier. CLAUDE.md has promised "complexity 20 for tests" and "any
  // allowed in tests" since the repo began; until this ratchet landed no block
  // implemented either, and 929 test-file directives (94.5% of the test
  // tier's total) existed for the five rules relaxed here. Tests are held to
  // every other production rule.
  {
    files: ['packages/*/test/**/*.ts'],
    rules: {
      'sonarjs/cognitive-complexity': ['error', 20],
      '@typescript-eslint/no-explicit-any': 'off',
      // Test bodies spawn `git`/`node`/`bun` by bare name and build fixture
      // strings that repeat; those are the fixture, not a smell.
      'sonarjs/no-os-command-from-path': 'off',
      'sonarjs/no-duplicate-string': 'off',
      'sonarjs/publicly-writable-directories': 'off',
      'sonarjs/file-permissions': 'off',
    },
  },

  // ONE timeout contract for the integration and system tiers: a per-test or
  // per-hook timeout is omitted (the tier's platform-scaled default applies) or
  // is `atLeastTierTimeout(inject('tierTestTimeout' | 'tierHookTimeout'), budget)`
  // (vitest.shared.ts provides both): the default is the floor, the budget a
  // ceiling. A literal `60_000` was 1/15 of the Windows default and timed out
  // there on runner speed alone; a multiple scaled an hour by 15. No backlog:
  // every site was migrated the day this was enabled.
  {
    files: [
      'packages/*/test/integration/**/*.ts',
      'packages/*/test/system/**/*.ts',
      'packages/*/{src,test}/**/*.integration.test.ts',
      'packages/*/{src,test}/**/*.system.test.ts',
    ],
    rules: {
      'local/no-literal-test-timeout': 'error',
    },
  },

  // Test FILES only — Sonar's main scope is every file except `*.test.ts`, so a
  // test body may await in a loop (a scenario that must run step by step) and
  // `test/**` helpers stay held to both rules. See the main block.
  {
    files: ['**/*.test.ts'],
    rules: {
      'no-await-in-loop': 'off',
      'require-await': 'off',
    },
  },

  // Scoped: one content-decoding seam, and no second private decoder beside it.
  //
  // `local/no-raw-text-decode` bans `buf.toString('utf-8')`, `new TextDecoder()`
  // and `readFile(p, 'utf-8')` in favour of `decodeTextContent()` /
  // `readTextContent()`, which live in `packages/utils/src` — at the BOTTOM of
  // the dependency arrow, deliberately. `resources` depends on `utils` and
  // `utils` must never depend on `resources`, so a seam in `resources` would
  // leave `utils`' own reads (an adopter's `.gitignore`, an adopter's
  // `package.json`) with no legal way to comply, and the rule would be widened
  // with exemptions until it meant nothing.
  //
  // The defect it locks shut: the old unconditional UTF-8 decode turned a
  // `working-tree-encoding=UTF-16` markdown document into NUL-interleaved
  // mojibake, the blob stage's binary sniff believed it, and a document with one
  // heading and one link produced no blob row at all. PowerShell 5.1 writes
  // UTF-16LE by default, so that is a Windows-authored file.
  //
  // ## Why this is SCOPED and not repo-wide, stated rather than implied
  //
  // The rule cannot tell a corpus-document read from a read of an artifact we
  // wrote, or from a subprocess's stdout — the rule's own docstring draws that
  // line and requires each exemption to name the writer or the producer. Inside
  // `utils` and `resources` the population needing one is SIX call sites, each
  // carrying that name; `rag`'s one violation needed no exemption — it was a
  // genuine corpus read and got routed through the seam instead. Repo-wide it
  // would be ~350 `readFile(p, 'utf-8')` calls
  // (130 in `src/`, 220 in tests) plus a dozen `child_process` stdout decodes,
  // and settling those is migration work, not a config change. This repo has
  // already learned what an over-firing rule costs: see `no-unsafe-root-join`,
  // demoted out of `configs.recommended` for exactly that.
  //
  // `packages/utils/src`, `packages/resources/src` and (as of the third pass)
  // `packages/rag/src` are the honest scope: the first OWNS the seam, the second
  // owns every corpus-document read (`link-parser`, `html-link-parser`, the
  // projection's blob stage), the third owns exactly one — a HuggingFace
  // `vocab.txt` in `embedding-providers/onnx-utils.ts`, whose encoding is the
  // model publisher's choice, not this project's. **The rest of the repo is NOT
  // covered**, and the widening ledger, measured by running this rule over each
  // candidate package, is: `packages/resource-compiler/src` (5 — the cheapest
  // remaining candidate), `packages/agent-skills/src` (22 — reads `SKILL.md`),
  // `packages/claude-marketplace/src` (20), `packages/cli/src` (31).
  // `packages/projection-sqlite/src` and `packages/schema/src` measure zero — no
  // file reads of any kind, so scoping the rule there guards no real call site
  // and is not a widening pass worth spending. Test directories are deliberately
  // last: a fixture written and read as UTF-8 by the same test is a closed loop,
  // not a content read.
  {
    files: ['packages/utils/src/**/*.ts'],
    plugins: {
      local: localRules,
    },
    rules: {
      // In-package, so the advice names the relative module rather than the
      // package `utils` cannot import from itself.
      'local/no-raw-text-decode': ['error', {
        safeModule: './text-content.js',
        // The ONE file allowed to call the primitives it wraps.
        exemptFiles: ['packages/utils/src/text-content.ts'],
      }],
    },
  },
  {
    files: ['packages/resources/src/**/*.ts'],
    plugins: {
      local: localRules,
    },
    rules: {
      // No `exemptFiles` here: this package implements no decoder, and adding one
      // would be the first step of the widening the rule exists to prevent.
      'local/no-raw-text-decode': ['error', {
        safeModule: '@vibe-agent-toolkit/utils',
      }],
    },
  },
  {
    files: ['packages/rag/src/**/*.ts'],
    plugins: {
      local: localRules,
    },
    rules: {
      // Third pass of the staged widening (see the block comment above). Chosen
      // over `agent-skills`/`cli`/`claude-marketplace` because it measured the
      // fewest violations that were an actual widening: ONE, a HuggingFace
      // `vocab.txt` read in `embedding-providers/onnx-utils.ts`, now routed
      // through the seam. `projection-sqlite` and `schema` measured zero, but
      // zero there means no file reads at all, not a reviewed decision, so they
      // were passed over rather than claimed as "smallest". No `exemptFiles`
      // here for the same reason as `resources`.
      'local/no-raw-text-decode': ['error', {
        safeModule: '@vibe-agent-toolkit/utils',
      }],
    },
  },
  // A package's compiled sources must not import that package by its own name: the
  // `no-self-package-import` check in vibe-agent-toolkit.config.yaml (`vat resources check`)
  // holds this repository to it, in place of the rule's per-package blocks. The check runs in
  // the full validate tier and CI, not in the pre-commit tier or the editor.
  ...typedProgramConfigs(),

  // Scoped: enforce safePath.joinUnderRoot() for security-root path joins
  // in the skill-test staging code. This catches the Windows drive-letter
  // escape bug class where a caller-controlled segment can break containment
  // when joined raw under a harness root.
  {
    files: [
      'packages/agent-skills/src/skill-test/**/*.ts',
      'packages/utils/src/io/process/skill-test/**/*.ts',
    ],
    plugins: {
      local: localRules,
    },
    rules: {
      'local/no-unsafe-root-join': 'error',
    },
  },
  // The storage backend is chosen and injected at one edge: the `projection-sqlite-import-boundary`
  // check in vibe-agent-toolkit.config.yaml holds this repository to it, importer list included.
  // The check runs in the full validate tier and CI, not in the pre-commit tier or the editor.

  // A run reads and writes stored facts through its one reader (see FACT_STORE_ACCESSORS).
  {
    files: ['**/*.{ts,cts,mts,js,cjs,mjs}'],
    ignores: FACT_STORE_ACCESSORS,
    plugins: {
      local: localRules,
    },
    rules: {
      'local/fact-store-access-boundary': 'error',
    },
  },
  // A subject function's only input is its recording handle. Each module is held to its one
  // function by name (a configured name the file lacks is itself a report).
  ...REDUCE_SUBJECTS.map(({ subject, fn }) => ({
    files: [subject],
    plugins: { local: localRules },
    rules: {
      'local/sole-recording-handle': ['error', { functions: [fn] }],
    },
  })),
  // A ContentKey's text has one owner (see CONTENT_KEY_OPAQUE_ALLOW). Type-aware, so exactly the
  // files `typedProgramConfigs()` gives a program: every package's `.ts`/`.cts`, src and test alike.
  {
    files: ['packages/*/**/*.ts', 'packages/*/**/*.cts'],
    plugins: {
      local: localRules,
    },
    rules: {
      'local/content-key-opaque': ['error', { allowFiles: CONTENT_KEY_OPAQUE_ALLOW }],
    },
  },
  // The skill-text core computes from SKILL_TEXT_DECLARATION alone, so the declaration's digest
  // covers everything its output depends on but control flow: no regex or RegExp, no constant
  // beyond 0/1/-1/'', and no runtime import but SKILL_TEXT_DECLARATION itself and sibling modules.
  // Scoped to the whole directory by glob, the declaration aside, so every sibling a module may
  // import is held to the same terms.
  {
    files: ['packages/resources/src/skill-text/**/*.ts'],
    ignores: ['packages/resources/src/skill-text/declaration.ts'],
    plugins: {
      local: localRules,
    },
    rules: {
      'local/skill-text-core-purity': [
        'error',
        { declaration: './declaration.js', declarationExports: ['SKILL_TEXT_DECLARATION'] },
      ],
    },
  },
];
