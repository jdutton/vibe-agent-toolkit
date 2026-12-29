// Test file — file ops happen in temp dirs; duplicated literals (plugin/branch
// names, paths) are expected and acceptable in fixture-driven tests.

/**
 * End-to-end sufficiency test for the multi-plugin marketplace versioning flow.
 *
 * Runs the actual VAT CLI (`vat claude plugin build` + `vat claude marketplace
 * publish`) against on-disk fixtures backed by a real local bare git remote.
 * Asserts on the published artifacts (marketplace.json, per-plugin
 * CHANGELOG.md, plugin.json:version).
 *
 * Three scenarios:
 *   1. Initial publish — distinct per-plugin versions and CHANGELOGs
 *   2. Republish after one plugin version bump — only that plugin advances, the other untouched. It
 *      republishes scenario 1's publish, which is made once for the two
 *   3. Backwards-compat fallback — no per-plugin versions, both inherit root package.json:version
 */
import { cpSync, readFileSync, writeFileSync } from 'node:fs';

import { safePath } from '@vibe-agent-toolkit/utils';
import { runGitOrThrow } from '@vibe-agent-toolkit/utils/git';
import { mkdirSyncReal } from '@vibe-agent-toolkit/utils/io';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import yaml from 'yaml';

import { MARKETPLACE_PUBLISH_REPORT_SCHEMA } from '../../src/commands/claude/marketplace/publish-schema.js';

import {
  commitAllAndPushMain,
  createTempDirTracker,
  executeCli,
  fs,
  getBinPath,
  getFixturePath,
  initGitRepoWithRemote,
} from './test-common.js';

const binPath = getBinPath(import.meta.url);
const { createTempDir, cleanupTempDirs } = createTempDirTracker(
  'vat-multi-plugin-mp-',
);

const PUBLISH_BRANCH = 'claude-marketplace';

interface FixtureRepos {
  /** Source repo where the fixture lives + vat is invoked. */
  sourceRepo: string;
  /** Bare git remote that the publish branch is pushed to. */
  bareRemote: string;
}

/**
 * Copy a fixture into a temp source repo, init it as a real git repo, and set
 * up a bare remote at `origin`. Copies the on-disk fixture tree into a temp
 * source repo backed by a real local bare git remote.
 */
function setupFixtureRepo(fixtureName: string): FixtureRepos {
  const root = createTempDir();
  const bareRemote = safePath.join(root, 'remote.git');
  const sourceRepo = safePath.join(root, 'src');

  mkdirSyncReal(bareRemote, { recursive: true });
  mkdirSyncReal(sourceRepo, { recursive: true });

  // Bare remote
  runGitOrThrow(['init', '--bare', '-q'], { cwd: bareRemote });

  // Copy fixture tree into source repo
  const fixturePath = getFixturePath(import.meta.url, fixtureName);
  cpSync(fixturePath, sourceRepo, { recursive: true });

  // Init source repo with remote, then initial commit so the branch exists before publish
  initGitRepoWithRemote(sourceRepo, bareRemote);
  commitAllAndPushMain(sourceRepo);

  return { sourceRepo, bareRemote };
}

/**
 * Spawn the VAT CLI against `cwd` and assert it exits 0. Returns combined
 * stdout+stderr for diagnostic logging if assertions later fail.
 */
async function runVatExpectSuccess(cwd: string, args: string[]): Promise<string> {
  const result = await executeCli(binPath, args, { cwd });
  if (result.status !== 0) {
    throw new Error(
      `vat ${args.join(' ')} failed (status=${String(result.status)}):\n` +
        `STDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
    );
  }
  return `${result.stdout}\n${result.stderr}`;
}

/**
 * Clone the publish branch out of the bare remote into a temp dir so we can
 * inspect the published files. Returns the working tree root.
 */
function cloneBranchToInspect(bareRemote: string, branch: string): string {
  const inspectDir = createTempDir();
  runGitOrThrow(['clone', '-q', '--branch', branch, '--single-branch', bareRemote, inspectDir],
    { cwd: bareRemote },
  );
  return inspectDir;
}

/** Read+parse the published `.claude-plugin/marketplace.json` from an inspect clone. */
function readPublishedMarketplaceJson(inspectDir: string): {
  plugins: Array<Record<string, unknown>>;
} {
  const path = safePath.join(inspectDir, '.claude-plugin', 'marketplace.json');
  const raw = readFileSync(path, 'utf-8');
  return JSON.parse(raw) as { plugins: Array<Record<string, unknown>> };
}

/** Read a published plugin's plugin.json from an inspect clone. */
function readPublishedPluginJson(
  inspectDir: string,
  pluginName: string,
): Record<string, unknown> {
  const path = safePath.join(
    inspectDir,
    'plugins',
    pluginName,
    '.claude-plugin',
    'plugin.json',
  );
  const raw = readFileSync(path, 'utf-8');
  return JSON.parse(raw) as Record<string, unknown>;
}

/** Find a plugin entry by name in the marketplace.json plugins array. */
function findPluginEntry(
  plugins: Array<Record<string, unknown>>,
  name: string,
): Record<string, unknown> {
  const entry = plugins.find((p) => p['name'] === name);
  if (!entry) {
    throw new Error(
      `Plugin "${name}" not found in marketplace.json plugins (got: ` +
        `${plugins.map((p) => JSON.stringify(p['name'])).join(', ')})`,
    );
  }
  return entry;
}

describe('multi-plugin marketplace — end-to-end build + publish (system)', () => {
  /** The fixture as first published: plugin-a@0.1.0, plugin-b@0.2.5. */
  let first: FixtureRepos;
  let publishResult: Awaited<ReturnType<typeof executeCli>>;
  /** A clone of what the first publish pushed, which no later publish touches. */
  let firstPublished: string;

  beforeAll(async () => {
    first = setupFixtureRepo('multi-plugin-marketplace');
    await runVatExpectSuccess(first.sourceRepo, ['claude', 'plugin', 'build']);
    // Run publish via executeCli (not runVatExpectSuccess) so we can inspect
    // stdout YAML separately from stderr log lines.
    publishResult = await executeCli(binPath, ['claude', 'marketplace', 'publish'], { cwd: first.sourceRepo });
    expect(
      publishResult.status,
      `publish failed:\nSTDOUT:\n${publishResult.stdout}\nSTDERR:\n${publishResult.stderr}`,
    ).toBe(0);
    firstPublished = cloneBranchToInspect(first.bareRemote, PUBLISH_BRANCH);
  });

  afterAll(() => cleanupTempDirs());

  it('scenario 1: initial publish — both plugins ship with their own version and CHANGELOG', () => {
    // Issue #110 regression guard: multi-plugin marketplaces have no aggregate
    // version, so published[*].version is null — never a borrowed or invented one.
    const report = MARKETPLACE_PUBLISH_REPORT_SCHEMA.parse(yaml.parse(publishResult.stdout));
    expect(report.status === 'error' ? undefined : report.data.published.map((row) => row.version)).toStrictEqual([null]);

    // Inspect published branch
    const inspectDir = firstPublished;
    const { plugins } = readPublishedMarketplaceJson(inspectDir);

    // Both plugins listed with their per-plugin versions
    expect(plugins).toHaveLength(2);
    expect(findPluginEntry(plugins, 'plugin-a')['version']).toBe('0.1.0');
    expect(findPluginEntry(plugins, 'plugin-b')['version']).toBe('0.2.5');

    // Per-plugin CHANGELOGs ship inside each plugin dir
    expect(
      fs.existsSync(safePath.join(inspectDir, 'plugins', 'plugin-a', 'CHANGELOG.md')),
    ).toBe(true);
    expect(
      fs.existsSync(safePath.join(inspectDir, 'plugins', 'plugin-b', 'CHANGELOG.md')),
    ).toBe(true);

    // Per-plugin plugin.json has correct version
    expect(readPublishedPluginJson(inspectDir, 'plugin-a')['version']).toBe('0.1.0');
    expect(readPublishedPluginJson(inspectDir, 'plugin-b')['version']).toBe('0.2.5');

    // Issue #110 regression guard: multi-plugin marketplaces have no aggregate
    // version, so the commit subject must NOT carry a misleading `v<X>` (which
    // historically came from the project root package.json).
    const commitSubject = String(
      runGitOrThrow(['log', '-1', '--pretty=%s', 'HEAD'], {
        cwd: inspectDir,
      }),
    ).trim();
    expect(commitSubject).toBe('publish multi-plugin');
  });

  it('scenario 2: republish after one plugin bump — only that plugin advances; the other is untouched', async () => {
    const { sourceRepo, bareRemote } = first;

    // Bump plugin-a to 0.2.0; update its CHANGELOG; commit.
    const pluginAJsonPath = safePath.join(
      sourceRepo,
      'plugins',
      'plugin-a',
      '.claude-plugin',
      'plugin.json',
    );
    const pluginAJson = JSON.parse(readFileSync(pluginAJsonPath, 'utf-8')) as Record<
      string,
      unknown
    >;
    pluginAJson['version'] = '0.2.0';
    writeFileSync(pluginAJsonPath, JSON.stringify(pluginAJson, null, 2));

    const pluginAChangelogPath = safePath.join(
      sourceRepo,
      'plugins',
      'plugin-a',
      'CHANGELOG.md',
    );
    writeFileSync(
      pluginAChangelogPath,
      '# Changelog\n\n' +
        'All notable changes to plugin-a will be documented in this file.\n\n' +
        '## [0.2.0] - 2026-05-09\n\n### Changed\n- Bumped plugin-a to 0.2.0 for republish test\n\n' +
        '## [0.1.0] - 2026-05-09\n\n### Added\n- Initial release of plugin-a\n',
    );

    runGitOrThrow(['add', '-A'], { cwd: sourceRepo });
    runGitOrThrow(['commit', '-q', '-m', 'bump plugin-a to 0.2.0'], {
      cwd: sourceRepo,
    });

    // Second publish (no --plugin flag — selective publish was dropped)
    await runVatExpectSuccess(sourceRepo, ['claude', 'plugin', 'build']);
    await runVatExpectSuccess(sourceRepo, ['claude', 'marketplace', 'publish']);

    // Inspect
    const inspectDir = cloneBranchToInspect(bareRemote, PUBLISH_BRANCH);
    const { plugins } = readPublishedMarketplaceJson(inspectDir);

    expect(findPluginEntry(plugins, 'plugin-a')['version']).toBe('0.2.0');
    expect(findPluginEntry(plugins, 'plugin-b')['version']).toBe('0.2.5');

    // plugin-a's published CHANGELOG includes the new entry
    const publishedAChangelog = readFileSync(
      safePath.join(inspectDir, 'plugins', 'plugin-a', 'CHANGELOG.md'),
      'utf-8',
    );
    expect(publishedAChangelog).toContain('## [0.2.0]');
    expect(publishedAChangelog).toContain('## [0.1.0]');
  });

  it('scenario 3: backwards-compat — no per-plugin versions, both plugins inherit root package.json:version', async () => {
    const { sourceRepo, bareRemote } = setupFixtureRepo('single-version-marketplace');

    await runVatExpectSuccess(sourceRepo, ['claude', 'plugin', 'build']);
    await runVatExpectSuccess(sourceRepo, ['claude', 'marketplace', 'publish']);

    const inspectDir = cloneBranchToInspect(bareRemote, PUBLISH_BRANCH);
    const { plugins } = readPublishedMarketplaceJson(inspectDir);

    // Both plugins inherit root package.json:version (1.0.0)
    expect(plugins).toHaveLength(2);
    expect(findPluginEntry(plugins, 'plugin-a')['version']).toBe('1.0.0');
    expect(findPluginEntry(plugins, 'plugin-b')['version']).toBe('1.0.0');

    // No per-plugin CHANGELOG.md ships (fixture has none)
    expect(
      fs.existsSync(safePath.join(inspectDir, 'plugins', 'plugin-a', 'CHANGELOG.md')),
    ).toBe(false);
    expect(
      fs.existsSync(safePath.join(inspectDir, 'plugins', 'plugin-b', 'CHANGELOG.md')),
    ).toBe(false);
  });
});
