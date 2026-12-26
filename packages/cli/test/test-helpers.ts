import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { ValidationResult } from '@vibe-agent-toolkit/agent-skills';
import { safePath } from '@vibe-agent-toolkit/utils';
import { mkdirSyncReal } from '@vibe-agent-toolkit/utils/io';
import { gitExecutable } from '@vibe-agent-toolkit/utils/testing';

import { type AuditCommandOptions, buildAuditReport, resetAuditCaches } from '../src/commands/audit.js';

import { type CliResult, executeCli } from './system/test-helpers/cli-runner.js';
import { silentLogger } from './test-doubles.js';

// Re-exported so the many suites that reach for a silent logger keep ONE import
// site, while the definition itself lives in the dependency-light module.
export { silentLogger } from './test-doubles.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const binPath = safePath.resolve(__dirname, '../dist/bin.js');

/** Write `rel` under `root`, creating parents, and return its absolute path. */
export function writerUnder(root: string): (rel: string, body: string) => string {
  return (rel, body) => {
    const abs = safePath.join(root, rel);
    mkdirSyncReal(dirname(abs), { recursive: true });
    writeFileSync(abs, body);
    return abs;
  };
}

/**
 * What `vat audit <targetPath>` finds, per file, from its own pipeline (no CLI subprocess).
 * options.recursive defaults to true (recursive by default); set to false to disable.
 */
export async function runAudit(
  targetPath: string,
  options: AuditCommandOptions = {}
): Promise<ValidationResult[]> {
  // Mirror auditCommand's cache reset so sibling tests sharing a vitest
  // worker (e.g. Windows fork pool with maxForks: 2) don't observe stale
  // GitTrackers / governing-config / skill-discovery caches.
  resetAuditCaches();
  const { results } = await buildAuditReport(targetPath, { ...options, validation: undefined }, Date.now(), silentLogger);
  return results;
}

/**
 * Run `vat audit <target>` via the CLI subprocess and return exit code +
 * stdout + stderr. Use this for integration tests that assert on CLI
 * output (provenance headers, formatted YAML, process exit behavior).
 * For tests that only need validation results, use {@link runAudit}
 * (direct in-process call).
 */
export function runAuditCli(
  target: string,
  extraArgs: string[] = [],
  options?: { cwd?: string; env?: NodeJS.ProcessEnv }
): CliResult {
  return executeCli(binPath, ['audit', target, ...extraArgs], options);
}

/**
 * Initialize a throwaway git repo (main branch, quiet) with a committable
 * identity, so integration fixtures that rely on a real git root / `git
 * ls-files` behave deterministically. Shared to keep this boilerplate in one
 * place across fixture-based integration tests.
 */
export function initTestGitRepo(dir: string): void {
  spawnSync(gitExecutable(), ['init', '-b', 'main', '--quiet', dir], { stdio: 'ignore' });
  spawnSync(gitExecutable(), ['-C', dir, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore' });
  spawnSync(gitExecutable(), ['-C', dir, 'config', 'user.name', 'Test'], { stdio: 'ignore' });
}

/** Stage every file under a fixture git repo (so `git ls-files` walkers see them). */
export function gitAddAll(dir: string): void {
  spawnSync(gitExecutable(), ['-C', dir, 'add', '.'], { stdio: 'ignore' });
}

/**
 * Init + stage + commit a fixture repo in one call.
 *
 * Discovery and the plugin tree-copy are both tracked-files-only, so a fixture
 * whose files are merely on disk tests invisibility by accident — an assertion
 * that "X did not ship" passes because nothing shipped at all. Commit first.
 */
export function commitTestFixture(dir: string, message = 'fixture'): void {
  initTestGitRepo(dir);
  gitAddAll(dir);
  spawnSync(gitExecutable(), ['-C', dir, 'commit', '-q', '-m', message], { stdio: 'ignore' });
}

/**
 * Write `files` (root-relative path → content) under `root`, outside any git
 * repository — the corpus a filesystem crawl enumerates.
 *
 * @param root - The corpus root, created as needed
 * @param files - What to write
 * @returns `root`
 */
export function writeCorpus(root: string, files: Readonly<Record<string, string | Uint8Array>>): string {
  for (const [relative, content] of Object.entries(files)) {
    const absolute = safePath.join(root, relative);
    mkdirSyncReal(dirname(absolute), { recursive: true });
    writeFileSync(absolute, content);
  }
  return root;
}

/**
 * Write `files` (root-relative path → content) under `root`, then commit them
 * as a git fixture.
 *
 * @param root - The corpus root, created as needed
 * @param files - What to write
 * @returns `root`
 */
export function writeCommittedCorpus(root: string, files: Readonly<Record<string, string | Buffer>>): string {
  writeCorpus(root, files);
  commitTestFixture(root);
  return root;
}

/**
 * Where `vat claude plugin build` writes one plugin's bundle, given the project
 * root a fixture was built in.
 */
export function marketplacePluginOutDir(
  projectRoot: string,
  marketplace: string,
  plugin: string,
): string {
  return safePath.join(
    projectRoot, 'dist', '.claude', 'plugins', 'marketplaces', marketplace, 'plugins', plugin,
  );
}
