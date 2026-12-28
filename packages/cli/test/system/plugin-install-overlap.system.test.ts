/**
 * Several packages' npm hooks at once, as `npm install -g a b` runs them: each registers its plugin in
 * the same three files of a made-up Claude folder, and one killed midway stands in no other's way.
 */

import { spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';

import { safePath } from '@vibe-agent-toolkit/utils';
import { mkdirSyncReal } from '@vibe-agent-toolkit/utils/io';
import { NODE_EXECUTABLE } from '@vibe-agent-toolkit/utils/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  createInstalledPackageContext,
  createTempDirTracker,
  executeCli,
  getBinPath,
  isolatedScratchEnv,
  mergeEnvWithOverrides,
  npmPostinstallEnv,
  writeTestFile,
} from './test-common.js';

const HOOK = ['claude', 'plugin', 'install', '--npm-postinstall'];
/** Enough files that a hook is still copying when the next one reads the registry. */
const SKILL_FILES = 150;

const binPath = getBinPath(import.meta.url);
const { createTempDir, cleanupTempDirs } = createTempDirTracker('vat-plugin-overlap-');

/** Install `name` as npm leaves a global package: a plugin of the same name in a marketplace of its own. */
function installedPackage(root: string, name: string): string {
  const { packageDir } = createInstalledPackageContext(root, name);
  writeTestFile(safePath.join(packageDir, 'package.json'), JSON.stringify({ name, version: '1.0.0' }));
  const plugin = safePath.join(packageDir, 'dist', '.claude', 'plugins', 'marketplaces', `${name}-market`, 'plugins', name);
  const skill = safePath.join(plugin, 'skills', 'hello');
  mkdirSyncReal(safePath.join(plugin, '.claude-plugin'), { recursive: true });
  mkdirSyncReal(skill, { recursive: true });
  writeTestFile(safePath.join(plugin, '.claude-plugin', 'plugin.json'), JSON.stringify({ name, description: 'Probe', author: { name: 'Probe' } }));
  writeTestFile(safePath.join(skill, 'SKILL.md'), '---\nname: hello\ndescription: A probe skill\n---\n\n# Hello\n');
  for (let index = 0; index < SKILL_FILES; index++) writeTestFile(safePath.join(skill, `part-${String(index)}.md`), `Part ${String(index)}\n`);
  return packageDir;
}

/** The plugins each registry file of `claudeDir` names, and the marketplaces, sorted. */
function registered(claudeDir: string): Record<'installed' | 'enabled' | 'marketplaces', string[]> {
  const keys = (file: string, field?: string): string[] => {
    const parsed = JSON.parse(readFileSync(safePath.join(claudeDir, file), 'utf-8')) as Record<string, object>;
    return Object.keys(field === undefined ? parsed : parsed[field] ?? {}).sort((a, b) => a.localeCompare(b));
  };
  return {
    installed: keys('plugins/installed_plugins.json', 'plugins'),
    enabled: keys('settings.json', 'enabledPlugins'),
    marketplaces: keys('plugins/known_marketplaces.json'),
  };
}

const allOf = (names: readonly string[]): ReturnType<typeof registered> => {
  const plugins = names.map((name) => `${name}@${name}-market`);
  return { installed: plugins, enabled: plugins, marketplaces: names.map((name) => `${name}-market`) };
};

/** A Claude folder and temp directory of the test's own, and what runs a package's hook on them. */
function world(names: readonly string[]): { claudeDir: string; hook: (name: string) => { cwd: string; env: Record<string, string> } } {
  const root = createTempDir();
  const scratch = safePath.join(root, 'scratch');
  for (const dir of ['home/.claude', 'tmp']) mkdirSyncReal(safePath.join(scratch, dir), { recursive: true });
  const dirs = new Map(names.map((name) => [name, installedPackage(root, name)]));
  return {
    claudeDir: safePath.join(scratch, 'home', '.claude'),
    hook: (name) => {
      const cwd = dirs.get(name) as string;
      return { cwd, env: { ...isolatedScratchEnv(scratch), ...npmPostinstallEnv(cwd, name) } };
    },
  };
}

describe('npm install hooks that overlap', () => {
  afterEach(cleanupTempDirs);

  it('each register their plugin, whatever the overlap', async () => {
    const names = ['anise', 'basil', 'cumin', 'dill'];
    const { claudeDir, hook } = world(names);

    const runs = await Promise.all(names.map((name) => executeCli(binPath, HOOK, hook(name))));

    expect(runs.map(({ status, stderr }) => (status === 0 ? 'installed' : stderr))).toEqual(names.map(() => 'installed'));
    expect(registered(claudeDir)).toEqual(allOf(names));
  });

  it('install after one that was killed midway, with every file still readable', async () => {
    const { claudeDir, hook } = world(['anise', 'basil', 'cumin']);
    expect((await executeCli(binPath, HOOK, hook('anise'))).status).toBe(0);

    const { cwd, env } = hook('basil');
    const interrupted = spawn(NODE_EXECUTABLE, [binPath, ...HOOK], { cwd, env: mergeEnvWithOverrides(env), stdio: 'ignore' });
    const ended = new Promise((resolve) => interrupted.once('close', resolve));
    const marketplaces = safePath.join(claudeDir, 'plugins', 'marketplaces');
    // It is copying: what it stages is beside what it will become.
    await vi.waitUntil(() => existsSync(marketplaces) && readdirSync(marketplaces).some((name) => name.includes('.vat-staged-')), { timeout: 20_000, interval: 1 });
    interrupted.kill('SIGKILL');
    await ended;
    expect(registered(claudeDir)).toEqual(allOf(['anise']));

    const next = await executeCli(binPath, HOOK, hook('cumin'));

    expect(next.status, next.stderr).toBe(0);
    expect(next.stderr).not.toContain('Waiting');
    expect(registered(claudeDir)).toEqual(allOf(['anise', 'cumin']));
  });
});
