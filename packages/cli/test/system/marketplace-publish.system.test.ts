import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';

import type { RefusalCode } from '@vibe-agent-toolkit/schema';
import { safePath } from '@vibe-agent-toolkit/utils';
import { mkdirSyncReal } from '@vibe-agent-toolkit/utils/io';
import { gitExecutable } from '@vibe-agent-toolkit/utils/testing';
import { afterEach, describe, expect, it } from 'vitest';
import yaml from 'yaml';
import type { z } from 'zod';

import { MARKETPLACE_PUBLISH_REPORT_SCHEMA } from '../../src/commands/claude/marketplace/publish-schema.js';
import { useScratchTmpdir } from '../helpers/scratch-tmpdir.js';

import {
  createTempDirTracker,
  executeCli,
  getBinPath,
  writeTestFile,
} from './test-common.js';

// ⛔ Disposal paths: TMPDIR / TEMP / TMP point at a scratch tree for every test, and every `vat`
// child it spawns inherits them, so neither the run nor a mutation of its cleanup can reach the real temp dir.
useScratchTmpdir('vat-scratch-cli-6-');

const binPath = getBinPath(import.meta.url);
const TEMP_DIR_PREFIX = 'vat-marketplace-publish-test-';
const PUBLISH_ARGS = ['claude', 'marketplace', 'publish'] as const;

/**
 * Write the standard config YAML used by most publish tests.
 */
function writePublishConfig(tempDir: string): void {
  writeTestFile(safePath.join(tempDir, 'vibe-agent-toolkit.config.yaml'), `skills:
  include:
    - "skills/**/SKILL.md"
claude:
  marketplaces:
    test-mp:
      owner:
        name: Test Org
      publish:
        branch: test-branch
        changelog: CHANGELOG.md
        readme: README.md
        license: mit
      plugins:
        - name: test-plugin
          skills: "*"
`);
}

/**
 * Write the common project files (config, package.json, changelog, readme)
 * used by most publish tests. Changelog content is configurable.
 */
function writeProjectFiles(tempDir: string, changelogContent: string): void {
  writePublishConfig(tempDir);
  writeTestFile(safePath.join(tempDir, 'package.json'), JSON.stringify({ name: 'test-project', version: '1.0.0' }));
  writeTestFile(safePath.join(tempDir, 'CHANGELOG.md'), changelogContent);
  writeTestFile(safePath.join(tempDir, 'README.md'), '# Test Marketplace\n');
}

/**
 * Create built marketplace artifacts that the publish command expects.
 * Includes a script file in a nested skills directory to catch cp() bugs
 * that drop non-markdown files (e.g., Node 22 async cp regression).
 */
function createBuildOutput(tempDir: string): void {
  const mpDir = safePath.join(tempDir, 'dist', '.claude', 'plugins', 'marketplaces', 'test-mp');
  mkdirSyncReal(safePath.join(mpDir, '.claude-plugin'), { recursive: true });
  // Plugin version (0.4.2) is intentionally distinct from package.json:version
  // (1.0.0) so issue #110 assertions can prove the label was derived from the
  // staged plugin, not the project root.
  writeTestFile(
    safePath.join(mpDir, '.claude-plugin', 'marketplace.json'),
    JSON.stringify({
      name: 'test-mp',
      description: 'Test marketplace',
      version: '1.0.0',
      owner: { name: 'Test Org' },
      plugins: [{ name: 'test-plugin', source: './plugins/test-plugin', version: '0.4.2' }],
    }),
  );

  const pluginDir = safePath.join(mpDir, 'plugins', 'test-plugin', '.claude-plugin');
  mkdirSyncReal(pluginDir, { recursive: true });
  writeTestFile(
    safePath.join(pluginDir, 'plugin.json'),
    JSON.stringify({ name: 'test-plugin', description: 'Test plugin', version: '0.4.2' }),
  );

  // Add a script in a nested skills directory — catches cp() bugs that drop non-markdown files
  const skillScriptsDir = safePath.join(mpDir, 'plugins', 'test-plugin', 'skills', 'my-skill', 'scripts');
  mkdirSyncReal(skillScriptsDir, { recursive: true });
  writeTestFile(safePath.join(skillScriptsDir, 'cli.mjs'), '#!/usr/bin/env node\nconsole.log("cli");');
}

/**
 * Initialize a git repo in the temp directory with a fake remote.
 */
/**
 * Create a bare git repo to serve as a fake remote.
 * Using a real bare repo avoids git fetch timeouts on CI (Ubuntu).
 */
function createBareRemote(tempDir: string): string {
  const bareDir = safePath.join(tempDir, '.bare-remote');
  spawnSync(gitExecutable(), ['init', '--bare', '-b', 'main', bareDir], { encoding: 'utf-8' });
  return bareDir;
}

function initGitRepo(tempDir: string): void {
  const bareRemote = createBareRemote(tempDir);
  spawnSync(gitExecutable(), ['init', '-b', 'main'], { cwd: tempDir, encoding: 'utf-8' });
  spawnSync(gitExecutable(), ['config', 'user.email', 'test@test.com'], { cwd: tempDir, encoding: 'utf-8' });
  spawnSync(gitExecutable(), ['config', 'user.name', 'Test'], { cwd: tempDir, encoding: 'utf-8' });
  spawnSync(gitExecutable(), ['add', '.'], { cwd: tempDir, encoding: 'utf-8' });
  spawnSync(gitExecutable(), ['commit', '-m', 'init'], { cwd: tempDir, encoding: 'utf-8' });
  spawnSync(gitExecutable(), ['remote', 'add', 'origin', bareRemote], { cwd: tempDir, encoding: 'utf-8' });
}

/** Set up a fully configured publish project and run dry-run publish */
async function setupAndDryRunPublish(
  createTempDir: () => string,
  changelog = '# Changelog\n\n## [Unreleased]\n\n- Changes\n',
): Promise<{ tempDir: string; result: Awaited<ReturnType<typeof executeCli>> }> {
  const tempDir = createTempDir();
  writeProjectFiles(tempDir, changelog);
  createBuildOutput(tempDir);
  initGitRepo(tempDir);
  const result = await executeCli(binPath, [...PUBLISH_ARGS, '--dry-run'], { cwd: tempDir });
  return { tempDir, result };
}

/** The publish document, read through the published schema. */
function reportOf(stdout: string): z.infer<typeof MARKETPLACE_PUBLISH_REPORT_SCHEMA> {
  return MARKETPLACE_PUBLISH_REPORT_SCHEMA.parse(yaml.parse(stdout));
}

/**
 * Run dry-run publish against a project configured to fail, and assert the
 * refusal: exit 2 and the refusal code, never INTERNAL_ERROR for the user's
 * mistake. Pass `withBuildOutput: true` for tests that need build artifacts to
 * exist but still expect a later-stage failure.
 */
async function expectDryRunPublishFailure(
  createTempDir: () => string,
  opts: { changelog: string; stderrContains: string; withBuildOutput?: boolean; code: RefusalCode },
): Promise<void> {
  const tempDir = createTempDir();
  writeProjectFiles(tempDir, opts.changelog);
  if (opts.withBuildOutput) {
    createBuildOutput(tempDir);
  }
  initGitRepo(tempDir);
  const result = await executeCli(binPath, [...PUBLISH_ARGS, '--dry-run'], { cwd: tempDir });
  expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(2);
  const report = reportOf(result.stdout);
  expect(report.status === 'error' ? report.error.code : report.status).toBe(opts.code);
  expect(result.stderr).toContain(opts.stderrContains);
}

describe('vat claude marketplace publish (system)', () => {
  const { createTempDir, cleanupTempDirs } = createTempDirTracker(TEMP_DIR_PREFIX);

  afterEach(() => {
    cleanupTempDirs();
  });

  it('should succeed with --dry-run when marketplace is fully configured', async () => {
    const { result } = await setupAndDryRunPublish(createTempDir, '# Changelog\n\n## [Unreleased]\n\n- Added marketplace publish\n');

    expect(result.status, `Expected exit 0 but got ${String(result.status)}. stderr: ${result.stderr}`).toBe(0);
    const report = reportOf(result.stdout);
    expect(report.status).toBe('ok');
    expect(report.examined).toBe(1);
    expect(report.status === 'error' ? undefined : report.data.published).toStrictEqual([{
      marketplace: 'test-mp',
      version: '0.4.2',
      branch: 'test-branch',
      files: ['.claude-plugin/marketplace.json', 'plugins/', 'CHANGELOG.md', 'README.md', 'LICENSE'],
      dryRun: true,
    }]);

    // Issue #110 regression guard: when the marketplace has exactly one plugin,
    // the label version is the plugin's version (0.4.2), NOT the project root
    // package.json:version (1.0.0). All four reporting sites must agree.
    expect(result.stderr).toContain('Publishing marketplace "test-mp" v0.4.2');
    expect(result.stderr).toContain('[dry-run] Version: 0.4.2');
    expect(result.stderr).not.toContain('v1.0.0');
    expect(result.stdout).toContain('version: 0.4.2');
    expect(result.stdout).not.toContain('version: 1.0.0');
  });

  it('should fail when no build output exists', async () => {
    await expectDryRunPublishFailure(createTempDir, {
      changelog: '# Changelog\n\n## [Unreleased]\n\n- Changes\n',
      stderrContains: 'build output not found',
      code: 'INPUT_UNREADABLE',
    });
  });

  // Nothing declares `publish:`, so nothing was examined: a finding, exit 1 — not a green run.
  it('should report RESOURCE_CHECK_BROKEN when no publish config exists', async () => {
    const tempDir = createTempDir();

    // Config without publish section
    writeTestFile(safePath.join(tempDir, 'vibe-agent-toolkit.config.yaml'), `skills:
  include:
    - "skills/**/SKILL.md"
claude:
  marketplaces:
    test-mp:
      owner:
        name: Test Org
      plugins:
        - name: test-plugin
          skills: "*"
`);
    writeTestFile(safePath.join(tempDir, 'package.json'), JSON.stringify({ name: 'test-project', version: '1.0.0' }));
    initGitRepo(tempDir);

    const result = await executeCli(binPath, [...PUBLISH_ARGS, '--dry-run'], { cwd: tempDir });

    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(1);
    const report = reportOf(result.stdout);
    expect(report.status).toBe('findings');
    expect(report.examined).toBe(0);
    expect(report.findings.map((finding) => finding.code)).toStrictEqual(['RESOURCE_CHECK_BROKEN']);
  });

  it('refuses a --marketplace the config does not declare as USAGE_INVALID', async () => {
    const tempDir = createTempDir();
    writeProjectFiles(tempDir, '# Changelog\n\n## [Unreleased]\n\n- Changes\n');
    initGitRepo(tempDir);

    const result = await executeCli(binPath, [...PUBLISH_ARGS, '--dry-run', '--marketplace', 'nope'], { cwd: tempDir });

    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(2);
    const report = reportOf(result.stdout);
    expect(report.status === 'error' ? report.error.code : report.status).toBe('USAGE_INVALID');
    expect(result.stderr).toContain('declared: test-mp');
  });

  it('should preserve non-markdown files (e.g., .mjs scripts) through publish pipeline', async () => {
    const { result } = await setupAndDryRunPublish(createTempDir, '# Changelog\n\n## [Unreleased]\n\n- Added scripts\n');

    expect(result.status, `Expected exit 0 but got ${String(result.status)}. stderr: ${result.stderr}`).toBe(0);

    // Extract the temp repo path from the dry-run output
    const tmpRepoMatch = /Commit staged at:\s*(\S+)/.exec(result.stderr);
    expect(tmpRepoMatch, 'Should print temp repo path in dry-run mode').not.toBeNull();
    const tmpRepoPath = tmpRepoMatch?.[1] ?? '';
    expect(tmpRepoPath).not.toBe('');

    // Verify the .mjs script file survived the compose→cpSync pipeline
    // A link is an entry the publish placed too; listed as one, not followed.
    const allFiles = readdirSync(tmpRepoPath, { recursive: true, withFileTypes: true })
      .filter(entry => (entry.isSymbolicLink() || entry.isFile()) && !entry.parentPath.includes('.git'))
      .map(entry => safePath.relative(tmpRepoPath, safePath.join(entry.parentPath, entry.name)));

    const mjsFiles = allFiles.filter(f => f.endsWith('.mjs'));
    expect(mjsFiles.length, `Expected .mjs files in publish output but found none. All files: ${allFiles.join(', ')}`).toBeGreaterThan(0);
    expect(allFiles.some(f => f.includes('cli.mjs'))).toBe(true);
  });

  it('should fail when changelog has empty [Unreleased] section', async () => {
    await expectDryRunPublishFailure(createTempDir, {
      changelog: '# Changelog\n\n## [Unreleased]\n\n## [0.1.0] - 2025-01-01\n\n- Old change\n',
      stderrContains: 'empty [Unreleased]',
      withBuildOutput: true,
      code: 'INPUT_UNREADABLE',
    });
  });
});
