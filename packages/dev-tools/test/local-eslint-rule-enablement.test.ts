/**
 * The rules this repo enables ONLY in its own `eslint.config.js` — and nothing
 * else was reading that file.
 *
 * ## The gap this closes
 *
 * `packages/utils/eslint` ships a rule pack, and `configs.recommended` is a
 * deliberately smaller set: eight rules are excluded from it because they depend
 * on a fact about the CONSUMER (their Node floor, their package layout, their
 * decoding seam) rather than a fact that holds everywhere. That exclusion is
 * itself pinned — `packages/utils/test/eslint/rule-manifest.test.ts` asserts that
 * `configs.recommended` equals the set each rule's `meta.docs.recommended`
 * declares — so those rules reach this repo's own source through exactly one
 * artifact: a severity line in the root `eslint.config.js`.
 *
 * Deleting such a line is invisible. Every unit test still passes (they exercise
 * the rule MODULE, through `RuleTester`, which never consults a project config),
 * `bun run lint` still exits 0 (a rule that is off reports nothing), and the diff
 * is one deleted line inside a 40-entry object literal.
 *
 * This repo has been here before. `no-fragile-entrypoint-guard` exists because
 * three prose `⛔ NOT import.meta.main` banners stood over three call sites and
 * reverting all three to the bug left the suite green — a banner addressed to a
 * human is not a mechanism. The rule replaced the banners; its own ENABLEMENT
 * then became the unread artifact, one level up. This file is the mechanism for
 * the mechanism.
 *
 * ## Why the RESOLVED config and not the file's text
 *
 * Grepping `eslint.config.js` for the rule name is the weakest available form
 * and would pass on every one of these:
 *
 * - the name appearing only in a prose comment (this file's own subject appears
 *   in three comments there),
 * - the severity downgraded from `'error'` to `'warn'` or `'off'`,
 * - the entry present but inside a `files:` block that matches nothing,
 * - a later config object turning the rule back off for the whole tree,
 * - the `local` namespace renamed, which silently unbinds every entry at once.
 *
 * `ESLint#calculateConfigForFile` asks the resolver the question that actually
 * matters — *for this real source file, on disk, what severity does ESLint apply
 * to this rule?* — and answers it after flat config's cascade has been applied.
 * It is the same code path `bun run lint` takes.
 *
 * ## Why the rule list is DERIVED
 *
 * Hardcoding `no-fragile-entrypoint-guard` would leave its seven siblings in the
 * same unpinned state and would rot the moment the pack grows. So the set under
 * test is computed: every rule the pack ships, minus every rule
 * `configs.recommended` already carries. A new rule added to the pack and left
 * out of `recommended` lands in that set automatically, and this test then fails
 * until someone states where in this repo it applies — which is the decision
 * that would otherwise be skipped.
 */

import { readdirSync, readFileSync } from 'node:fs';

import localRules from '@vibe-agent-toolkit/utils/eslint';
import { resolveFromImportMeta } from '@vibe-agent-toolkit/utils/io';
import { toForwardSlash } from '@vibe-agent-toolkit/utils/path';
import { atLeastTierTimeout } from '@vibe-agent-toolkit/utils/testing';
import { ESLint } from 'eslint';
import { beforeAll, describe, expect, inject, it } from 'vitest';
import yaml from 'yaml';


/** The repo root, where `eslint.config.js` lives. */
const REPO_ROOT = resolveFromImportMeta(import.meta.url, '..', '..', '..');

/**
 * Any compiled source answers for the five rules declared repo-wide, and this
 * one is also under `packages/utils/src/**`, which is where the two
 * package-scoped blocks apply. One file therefore covers seven of the eight.
 */
const REPO_WIDE_PROBE = 'packages/utils/src/entrypoint.ts';

/**
 * A real file each rule is meant to govern.
 *
 * Five of the eight are declared repo-wide, so any compiled source answers for
 * them; `no-unsafe-root-join` is deliberately scoped to the skill-test staging
 * code and needs a file from there. The map is keyed by rule name and its key
 * set is asserted against the derived exclusion set below, so a new excluded
 * rule cannot be answered by silence — someone has to name the surface it
 * guards, which is the only part of this a human should be doing.
 */
const PROBE_FILES: Readonly<Record<string, string>> = {
  'no-bare-symlink-in-tests': REPO_WIDE_PROBE,
  'no-fragile-entrypoint-guard': REPO_WIDE_PROBE,
  'no-process-exit-in-phase': REPO_WIDE_PROBE,
  'no-raw-text-decode': REPO_WIDE_PROBE,
  'no-test-scoped-functions': REPO_WIDE_PROBE,
  // Scoped to everything outside the store's one reader, so a module that is not it.
  'fact-store-access-boundary': 'packages/resources/src/projection/merge.ts',
  // Scoped to the subject modules; the first of the two it names (`tsconfig-subject.ts`) is the probe.
  'sole-recording-handle': 'packages/resources/src/projection/tsconfig-subject.ts',
  // Scoped to published `src/` outside utils' io modules; the scope is held both ways below.
  'io-shape': 'packages/resources/src/parser-loader.ts',
  // Deliberately scoped to the skill-test staging code, so it needs its own.
  'no-unsafe-root-join': 'packages/utils/src/io/process/skill-test/spawn-claude.ts',
  'require-justified-skip': REPO_WIDE_PROBE,
  // The two test-tier ratchets are declared in the repo-wide block too; a unit
  // spec file is the surface they govern.
  'no-io-in-unit-tier': 'packages/utils/test/barrel-exports.test.ts',
  'no-registry-count-pin': 'packages/utils/test/barrel-exports.test.ts',
  // Scoped by its own `commandGlobs` option to the CLI's command modules; the
  // probe is one that is NOT on the ratchet's allowlist.
  'commands-import-boundary': 'packages/cli/src/commands/audit/scan-population.ts',
  // Declared repo-wide; the rule itself scopes to non-test files under `src/`.
  'no-decaying-referent': REPO_WIDE_PROBE,
  // The containment trio, declared repo-wide with no ratchet: every site was
  // fixed when they were enabled.
  'no-dotdot-containment': REPO_WIDE_PROBE,
  'dirent-type-needs-symlink-check': REPO_WIDE_PROBE,
  'no-version-literal': REPO_WIDE_PROBE,
  // The two fault-protocol rules, declared repo-wide; each names only STRUCTURAL
  // exemptions (the classifier, the tree-change primitive, test support), never a ratchet.
  'no-adhoc-errno': REPO_WIDE_PROBE,
  'no-destructive-fs': REPO_WIDE_PROBE,
  // Scoped to `packages/*/src/**` with a shrink-only `allowFiles` ratchet; the probe
  // asks `pathPresent`, so it is NOT on the list.
  'no-existssync': 'packages/claude-marketplace/src/inventory/extract-plugin.ts',
  'no-link-following-fs': 'packages/agent-skills/src/walk-link-graph.ts',
  // The exit-code contract, declared repo-wide with no exemption list.
  'no-literal-process-exit': REPO_WIDE_PROBE,
  // Scoped to `packages/*/src/**`: tests build schemas as fixtures.
  'explicit-zod-strictness': REPO_WIDE_PROBE,
  // Scoped by its own `paths` option to the CLI's command modules; the probe
  // publishes through the document writer.
  'no-stdout-outside-writer': 'packages/cli/src/commands/okf/validate.ts',
  // Scoped to product `src/`; the probe installs its handler through the helper, so
  // it is NOT the rule's one `allow` entry.
  'no-raw-signal-listener': 'packages/cli/src/commands/audit/git-url-clone.ts',
  // Scoped to the integration and system tiers, whose timeouts the platform scales.
  'no-literal-test-timeout': 'packages/cli/test/system/test-common.ts',
  // Scoped to product `src/`; the probe reads the object store through `runGitBytes`.
  'no-text-git-object-read': 'packages/agent-skills/src/skill-source/git-clone.ts',
  // Scoped to product `src/`; the probe appends a walk through `appendAll`.
  'no-spread-push': 'packages/agent-skills/src/post-build-checks.ts',
  // Scoped to the skill-text directory by glob, the declaration aside; the core is the probe,
  // and the scope itself is held both ways below.
  'skill-text-core-purity': 'packages/resources/src/skill-text/core.ts',
  // Type-aware and enabled on every package file but its parser; the probe reads stored keys
  // through that parser, so it is not on the rule's `allowFiles`.
  'content-key-opaque': 'packages/resources/src/projection/stored-reads.ts',
  // Declared repo-wide, src and tests alike; the probe is a test helper (the surface a src-only
  // block would miss) that reads the registries through their accessors.
  'registry-iteration': 'packages/cli/test/helpers/cache-differential.ts',
};

/**
 * Excluded rules whose usage in this repo a `resources.checks` entry of
 * `vibe-agent-toolkit.config.yaml` replaced, each with its check: the rule still ships,
 * but here `vat resources check` holds the line, proved exactly as strong by a dev-tools
 * integration test. Pinned both ways below: the check is declared, and the rule is not on
 * for the file it used to govern, so the two never both enforce and neither is lost.
 */
const PORTED_TO_CHECKS: Readonly<Record<string, { readonly check: string; readonly probe: string }>> = {
  'no-self-package-import': { check: 'no-self-package-import', probe: REPO_WIDE_PROBE },
  // The port's own package is the file it most governs.
  'projection-sqlite-import-boundary': { check: 'projection-sqlite-import-boundary', probe: 'packages/resources/src/projection/merge.ts' },
};

/** `error` as ESLint normalizes it out of `calculateConfigForFile`. */
const ERROR = 2;

/**
 * One resolver for the whole file. Its first question imports `eslint.config.js` and every plugin
 * it names, about 1-2 s and the whole cost of this file (each later question is ~15 ms); that import is
 * paid once, in the hook below, rather than by whichever case happens to ask first, where on a
 * loaded runner it spent a single case's 15 s. A loaded Node-floor runner spends more than that on the import
 * alone, so the hook has the allowance `eslint-allowlist-ratchets.test.ts` has for the same slowness.
 */
const eslint = new ESLint({ cwd: REPO_ROOT });

beforeAll(async () => {
  await eslint.calculateConfigForFile(`${REPO_ROOT}/${REPO_WIDE_PROBE}`);
}, atLeastTierTimeout(inject('tierTestTimeout'), 60_000));

/** Rule ids are `<namespace>/<name>`; the namespace is not a path. */
function bareName(ruleId: string): string {
  return ruleId.slice(ruleId.lastIndexOf('/') + 1);
}

/**
 * Every rule the pack ships that `configs.recommended` does NOT carry — i.e.
 * every rule whose only route into this repo's source is the root config.
 */
function locallyEnabledOnlyRules(): string[] {
  const recommended = new Set(
    Object.keys(localRules.configs.recommended.rules).map((id) => bareName(id)),
  );
  return Object.keys(localRules.rules)
    .filter((name) => !recommended.has(name))
    .sort((a, b) => a.localeCompare(b));
}

describe('local ESLint rules excluded from `recommended` are enabled in this repo', () => {
  const derived = locallyEnabledOnlyRules();

  it('names a probe file for every rule `recommended` excludes, and no others', () => {
    // Fails on ADDING a rule to the pack, which is the point: a new excluded
    // rule is exactly when someone has to decide which surface it governs here.
    expect([...Object.keys(PROBE_FILES), ...Object.keys(PORTED_TO_CHECKS)].sort((a, b) => a.localeCompare(b))).toEqual(derived);
  });

  it.each(Object.entries(PORTED_TO_CHECKS))('`local/%s` is replaced by its check, and off', async (name, { check, probe }) => {
    const declared = yaml.parse(readFileSync(`${REPO_ROOT}/vibe-agent-toolkit.config.yaml`, 'utf-8')) as { resources?: { checks?: Record<string, unknown> } };
    expect(declared.resources?.checks?.[check], `vibe-agent-toolkit.config.yaml declares no resources.checks.${check}`).toBeDefined();
    const config = await eslint.calculateConfigForFile(`${REPO_ROOT}/${probe}`);
    expect(config.rules?.[`local/${name}`]?.[0] ?? 0).toBe(0);
  });

  it.each(derived.filter((name) => !Object.hasOwn(PORTED_TO_CHECKS, name)))('`local/%s` resolves to error for the file it governs', async (name) => {
    const probe = PROBE_FILES[name];
    // The case above already pins the key set; this is the narrowing that lets
    // the path be used, and a louder failure than `undefined` in a path string.
    if (probe === undefined) throw new Error(`no probe file declared for ${name}`);

    const config = await eslint.calculateConfigForFile(`${REPO_ROOT}/${probe}`);
    const severity = config.rules?.[`local/${name}`]?.[0];

    expect(
      severity,
      `local/${name} is not enabled at error for ${probe}. Only this repo's own `
        + 'eslint.config.js turns it on — `configs.recommended` excludes it — so if '
        + 'that line is gone, the rule is dead everywhere and nothing else notices.',
    ).toBe(ERROR);
  });
});

/** One local rule's severity for one repository path, or `undefined` when it is not configured there. */
async function severityAt(name: string, relative: string): Promise<unknown> {
  const config = await eslint.calculateConfigForFile(`${REPO_ROOT}/${relative}`);
  return config.rules?.[`local/${name}`]?.[0];
}

const puritySeverityAt = (relative: string): Promise<unknown> => severityAt('skill-text-core-purity', relative);

describe('`local/io-shape` governs published source outside the io modules', () => {
  it.each([
    'packages/utils/src/io.ts',
    'packages/utils/src/testing.ts',
    'packages/cli/src/a-module-not-yet-written.ts',
    'packages/a-package-not-yet-added/src/index.ts',
  ])('holds %s', async (path) => {
    expect(await severityAt('io-shape', path)).toBe(ERROR);
  });

  it.each([
    'packages/utils/src/io/fs/tree-change/host-chain.ts',
    'packages/dev-tools/src/run-vat.ts',
    'packages/lab/src/store.ts',
    'packages/utils/test/barrel-exports.test.ts',
  ])('does not hold %s', async (path) => {
    expect(await severityAt('io-shape', path)).toBeUndefined();
  });
});

describe('`local/skill-text-core-purity` governs the skill-text directory by glob, the declaration aside', () => {
  const directory = 'packages/resources/src/skill-text';
  const declaration = `${directory}/declaration.ts`;

  it('holds every module there but the declaration, and a module not yet written', async () => {
    const modules = readdirSync(`${REPO_ROOT}/${directory}`, { recursive: true, encoding: 'utf-8' })
      .filter((name) => name.endsWith('.ts'))
      .map((name) => `${directory}/${toForwardSlash(name)}`)
      .filter((path) => path !== declaration);
    expect(modules.length, 'the directory must hold modules other than the declaration').toBeGreaterThan(1);
    for (const path of [...modules, `${directory}/a-helper-not-yet-written.ts`, `${directory}/nested/helper.ts`]) {
      expect(await puritySeverityAt(path), path).toBe(ERROR);
    }
  });

  it('does not hold the declaration, which is where every pattern and constant lives', async () => {
    expect(await puritySeverityAt(declaration)).toBeUndefined();
  });
});

describe('sonarjs `aws-*` rules stay off', () => {
  // eslint.config.js turns them off: they inspect AWS CDK constructs, which this repo has none
  // of, and one of them was 9% of lint time. A later block that re-applies sonarjs's
  // `recommended` would turn all of them back on with lint still green.
  it('resolves every one to off for a product source file', async () => {
    const config = await eslint.calculateConfigForFile(
      `${REPO_ROOT}/packages/cli/src/bin.ts`,
    );
    const aws = Object.entries(config.rules ?? {}).filter(([rule]) => rule.startsWith('sonarjs/aws-'));

    expect(aws.length).toBeGreaterThan(0);
    expect(aws.filter(([, value]) => (Array.isArray(value) ? value[0] : value) !== 0)).toEqual([]);
  });
});
