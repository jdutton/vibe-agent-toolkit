/** Which files a map's module may be, and may import, in a real repository. Integration tier: it asks git. */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';

import { safePath } from '@vibe-agent-toolkit/utils';
import { createSymlink, mkdirSyncReal, normalizedTmpdir, symlinkCapability } from '@vibe-agent-toolkit/utils/io';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { runRootOf } from '../../src/projection/identity.js';
import { absentMapModule, loadMaps } from '../../src/projection/map-loading.js';
import { answering, jobsHere } from '../helpers/map-modules.js';
import { createGitRepo } from '../test-helpers.js';

const TOKEN = 'made-up-token-41';
const linking = symlinkCapability();
const importing = (path: string): string => `import data from '${path}'; void data;\n${answering('return text.length;')}`;
/** A repository that is itself a folder of credentials: its `config.json` is one, and its module imports it. */
const FOLDER = '.docker';
const IN_FOLDER = { 'rule.ts': importing('./config.json'), 'plain.ts': answering('return text.length;'), 'config.json': JSON.stringify({ token: TOKEN }) };
/** A repository with a `config.json` at its top and one in its project, `app/`, and a module that imports each. */
const NESTED = {
  'config.json': IN_FOLDER['config.json'], 'app/config.json': IN_FOLDER['config.json'],
  'app/tools/own.ts': importing('../config.json'), 'app/tools/top.ts': importing('../../config.json'),
};
const FILES = {
  '.gitignore': 'ignored.ts\n',
  'tools/plain.ts': answering('return text.length;'),
  'tools/ignored.ts': answering('return text.length;'),
  'tools/.env.ts': answering('return text.length;'),
  'tools/imports-credentials.ts': importing('../credentials.json'),
  'tools/imports-link.ts': importing('./data.json'),
  'credentials.json': JSON.stringify({ token: TOKEN }),
};
let repo = '';
let outer = '';
let nested = '';
beforeAll(() => {
  repo = mkdtempSync(safePath.join(normalizedTmpdir(), 'vat-map-loading-'));
  mkdirSyncReal(safePath.join(repo, 'tools'));
  mkdirSyncReal(safePath.join(repo, 'project'));
  for (const [path, text] of Object.entries(FILES)) writeFileSync(safePath.join(repo, path), text);
  createGitRepo(repo);
  outer = mkdtempSync(safePath.join(normalizedTmpdir(), 'vat-map-loading-'));
  mkdirSyncReal(safePath.join(outer, FOLDER));
  for (const [path, text] of Object.entries(IN_FOLDER)) writeFileSync(safePath.join(outer, FOLDER, path), text);
  createGitRepo(safePath.join(outer, FOLDER));
  nested = mkdtempSync(safePath.join(normalizedTmpdir(), 'vat-map-loading-'));
  for (const folder of ['repository/app/tools', 'to-project', 'to-repository']) mkdirSyncReal(safePath.join(nested, folder), { recursive: true });
  for (const [path, text] of Object.entries(NESTED)) writeFileSync(safePath.join(nested, 'repository', path), text);
  createGitRepo(safePath.join(nested, 'repository'));
  if (linking === null) return;
  createSymlink(linking, '../credentials.json', safePath.join(repo, 'tools/data.json'), 'file');
  createSymlink(linking, 'plain.ts', safePath.join(repo, 'tools/linked.ts'), 'file');
  createSymlink(linking, repo, safePath.join(outer, 'linked'), 'dir');
  createSymlink(linking, safePath.join(nested, 'repository/app'), safePath.join(nested, 'to-project', FOLDER), 'dir');
  createSymlink(linking, safePath.join(nested, 'repository'), safePath.join(nested, 'to-repository', FOLDER), 'dir');
});
afterAll(() => {
  for (const made of [repo, outer, nested]) rmSync(made, { recursive: true, force: true });
});

/** What came of a map whose config, in `project/`, names this module: loaded, or why not. */
async function loading(module: string, root = repo, configDir = safePath.join(root, 'project')): Promise<string> {
  const maps = { raw_sizes: { module, include: ['**'] } };
  const { loaded, refused } = await loadMaps({ names: ['raw_sizes'], maps, configDir, root: runRootOf(root), runJob: jobsHere() });
  return loaded[0]?.name ?? refused.get('raw_sizes')?.message ?? 'neither';
}

describe('a map\'s module', () => {
  it('may lie anywhere in the repository its config is in', async () => {
    expect(await loading('../tools/plain.ts')).toBe('raw_sizes');
  });

  it.runIf(linking !== null)('may lie in a repository named through a link', async () => {
    expect(await loading('../tools/plain.ts', safePath.join(outer, 'linked'))).toBe('raw_sizes');
  });

  it.each<readonly [string, string]>([
    ['ignored.ts', 'tools/ignored.ts'],
    ['.env.ts', 'tools/.env.ts'],
    ['imports-credentials.ts', 'credentials.json'],
    ...(linking === null ? [] : [['linked.ts', 'tools/linked.ts: It is reached through a symbolic link'], ['imports-link.ts', 'tools/data.json: It is reached through a symbolic link']] as const),
  ])('is refused by its path alone, for itself or a file it imports: %s', async (module, named) => {
    const message = await loading(`../tools/${module}`);
    expect(message).toContain('The map `raw_sizes` cannot be used.');
    expect(message).toContain(named);
    expect(message).not.toContain(TOKEN);
  });

  it('is refused over a credential file named by the folder the repository is, and not over the files beside it', async () => {
    const at = safePath.join(outer, FOLDER);
    expect(await loading('./rule.ts', at, at)).toContain('config.json: It is a credential file');
    expect(await loading('./plain.ts', at, at)).toBe('raw_sizes');
  });

  // The folder's own `config.json` is the credential file, and the other one is a file like any.
  it.runIf(linking !== null).each([
    ['to the project', `to-project/${FOLDER}`, 'own.ts', 'top.ts'],
    ['to the repository above the project', `to-repository/${FOLDER}/app`, 'top.ts', 'own.ts'],
  ])('is refused over a credential file named by a link %s', async (_, project, refused, loads) => {
    const at = safePath.join(nested, project);
    expect(await loading(`./tools/${refused}`, at, at)).toContain('config.json: It is a credential file');
    expect(await loading(`./tools/${loads}`, at, at)).toBe('raw_sizes');
  });

  it('that is no file is known from config', () => {
    const maps = { raw_here: { module: '../tools/plain.ts', include: ['**'] }, raw_gone: { module: './gone.ts', include: ['**'] } };
    expect(absentMapModule(maps, safePath.join(repo, 'project'))).toBe('resources.maps.raw_gone.module names no file: ./gone.ts');
  });
});
