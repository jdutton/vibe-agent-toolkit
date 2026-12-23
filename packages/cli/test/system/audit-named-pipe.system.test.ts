/**
 * `vat audit` over a tree where a file it reads is a named pipe. Opening a pipe for reading blocks until a writer
 * appears, so a plain read of one never ends: the run is killed after a while, and the test fails on it.
 * The pipe is made by spawning `mkfifo`. POSIX only: Windows has no such file.
 */
import { execFileSync, spawnSync } from 'node:child_process';

import { safePath } from '@vibe-agent-toolkit/utils';
import { mkdirSyncReal } from '@vibe-agent-toolkit/utils/io';
import { NODE_EXECUTABLE, resolveExecutable } from '@vibe-agent-toolkit/utils/testing';
import { afterEach, describe, expect, it } from 'vitest';

import { createTempDirTracker, getBinPath, writeFileTree } from './test-common.js';

/** How long an audit of one small plugin may take before it is held to wait on the pipe. */
const HANG_MS = 15_000;

const PLUGIN = '.claude-plugin/plugin.json';
const MARKETPLACE = '.claude-plugin/marketplace.json';
const manifest = JSON.stringify({ name: 'one', version: '1.0.0', description: 'One.' });

const { createTempDir, cleanupTempDirs } = createTempDirTracker('vat-audit-pipe-');

/** What an audit of `target` ends on and prints, `pipe` being a named pipe beside `files`. */
function auditWithPipe(files: Record<string, string>, pipe: string, target: string, ...args: string[]): { ended: string; stdout: string } {
  const root = createTempDir();
  writeFileTree(root, files);
  mkdirSyncReal(safePath.join(root, pipe, '..'), { recursive: true });
  execFileSync(resolveExecutable('mkfifo'), [safePath.join(root, pipe)]);
  const { signal, status, stdout } = spawnSync(NODE_EXECUTABLE, [getBinPath(import.meta.url), 'audit', target, ...args], {
    cwd: root,
    encoding: 'utf-8',
    env: { ...process.env, CLAUDE_CONFIG_DIR: safePath.join(root, 'claude') },
    killSignal: 'SIGKILL',
    timeout: HANG_MS,
  });
  return { ended: signal === null ? `exit ${String(status)}` : 'waited on the pipe', stdout };
}

describe.skipIf(process.platform === 'win32')('vat audit, a named pipe in place of a file it reads', () => {
  afterEach(cleanupTempDirs);

  it.each<[string, Record<string, string>, string]>([
    ['plugin.json', {}, PLUGIN],
    ['marketplace.json', {}, MARKETPLACE],
    ['hooks.json', { [`shop/${PLUGIN}`]: manifest }, 'hooks/hooks.json'],
    ['marketplace.json beside a plugin.json', { [`shop/${PLUGIN}`]: manifest }, MARKETPLACE],
  ])('reports a %s that cannot be read', (_what, files, pipe) => {
    const { ended, stdout } = auditWithPipe(files, `shop/${pipe}`, 'shop');
    expect(ended).not.toBe('waited on the pipe');
    expect(stdout).toContain('EFTYPE');
    expect(stdout).not.toContain('MISSING_MANIFEST');
  });

  it.each<[string, Record<string, string>, string]>([
    ['the plugin.json', {}, `shop/one/${PLUGIN}`],
    ['the .mcp.json', { [`shop/one/${PLUGIN}`]: manifest }, 'shop/one/.mcp.json'],
    ['a marketplace.json above the plugin', { [`shop/one/${PLUGIN}`]: manifest }, `shop/${MARKETPLACE}`],
  ])('says with --compat that %s cannot be read', (_what, files, pipe) => {
    const { ended, stdout } = auditWithPipe(files, pipe, 'shop/one', '--compat');
    expect(ended).not.toBe('waited on the pipe');
    expect(stdout).toContain('EFTYPE');
  });
});
