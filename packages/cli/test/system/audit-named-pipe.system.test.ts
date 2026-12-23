/**
 * `vat audit` over a tree where a file it reads is a named pipe. Opening a pipe for reading blocks until a writer
 * appears, so a plain read of one never ends: the run is killed after a while, and the test fails on it.
 * The pipe is made by spawning `mkfifo`. POSIX only: Windows has no such file.
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process';

import { safePath } from '@vibe-agent-toolkit/utils';
import { mkdirSyncReal } from '@vibe-agent-toolkit/utils/io';
import { NODE_EXECUTABLE, resolveExecutable } from '@vibe-agent-toolkit/utils/testing';
import { afterEach, describe, expect, it } from 'vitest';

import { createTempDirTracker, getBinPath, writeFileTree } from './test-common.js';

/** How long an audit of one small plugin may take before it is held to wait on the pipe. */
const HANG_MS = 15_000;

const PLUGIN = '.claude-plugin/plugin.json';
const SKILL = 'skills/run/SKILL.md';
const MARKETPLACE = '.claude-plugin/marketplace.json';
const manifest = JSON.stringify({ name: 'one', version: '1.0.0', description: 'One.' });

const { createTempDir, cleanupTempDirs } = createTempDirTracker('vat-audit-pipe-');

/** The one pipe something writes, once, when it is opened: as a shell's `<(...)` does. */
const WRITTEN_PIPE = 'given';
const WRITTEN = '{"permissions":{"deny":["Bash"]}}';

/** What `vat audit` with `args` ends on and prints, `pipe` being a named pipe beside `files`. */
function auditWithPipe(files: Record<string, string>, pipe: string, ...args: string[]): { ended: string; stdout: string; stderr: string } {
  const root = createTempDir();
  writeFileTree(root, files);
  mkdirSyncReal(safePath.join(root, pipe, '..'), { recursive: true });
  execFileSync(resolveExecutable('mkfifo'), [safePath.join(root, pipe)]);
  const writer = pipe === WRITTEN_PIPE
    ? spawn(NODE_EXECUTABLE, ['-e', 'require("node:fs").writeFileSync(process.argv[1], process.argv[2])', safePath.join(root, pipe), WRITTEN], { stdio: 'ignore' })
    : undefined;
  const { signal, status, stdout, stderr } = spawnSync(NODE_EXECUTABLE, [getBinPath(import.meta.url), 'audit', ...args], {
    cwd: root,
    encoding: 'utf-8',
    env: { ...process.env, CLAUDE_CONFIG_DIR: safePath.join(root, 'claude') },
    killSignal: 'SIGKILL',
    timeout: HANG_MS,
  });
  writer?.kill('SIGKILL');
  return { ended: signal === null ? `exit ${String(status)}` : 'waited on the pipe', stdout, stderr };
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

  it.each<[string, string[], string]>([
    ['--compat --settings', ['.', '--compat', '--settings'], 'Tool "Bash"'],
    ['settings --file', ['settings', '--file'], 'permissions.deny'],
  ])('reads the file named by %s once, to its end', (_flag, args, expected) => {
    const files = { [PLUGIN]: manifest, [SKILL]: '---\nname: run\ndescription: Runs a build when asked for one\nallowed-tools: Bash\n---\n\n# Run\n' };
    const { ended, stdout } = auditWithPipe(files, WRITTEN_PIPE, ...args, WRITTEN_PIPE);
    expect(ended).not.toBe('waited on the pipe');
    expect(stdout).toContain(expected);
  });

  const SETTINGS = ['.claude/settings.json', '.claude/settings.local.json', 'claude/settings.json'];

  it.each(SETTINGS)('ends when %s is a pipe, comparing a plugin with the settings and showing them', (pipe) => {
    const files = { [PLUGIN]: manifest, 'given.json': '{}' };
    for (const args of [['.', '--compat', '--settings', 'given.json'], ['settings']] as const) {
      const { ended, stdout, stderr } = auditWithPipe(files, pipe, ...args);
      expect(ended).not.toBe('waited on the pipe');
      expect(stdout + stderr).toContain('EFTYPE');
    }
  });
});
