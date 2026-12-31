/** What a module may be read from, in a real repository: git content, through no link, and no credential file. */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';

import { safePath } from '@vibe-agent-toolkit/utils';
import { gitLinksCheckedOutAsFiles, gitLsFiles } from '@vibe-agent-toolkit/utils/git';
import { createSymlink, mkdirSyncReal, normalizedTmpdir, symlinkCapability } from '@vibe-agent-toolkit/utils/io';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { type ModuleFiles, repositoryFiles } from '../../src/modules/files.js';
import { loadMap } from '../../src/modules/load-map.js';
import { git } from '../helpers/git-fixture.js';
import { ENTRY, filesOf, jobsHere } from '../helpers/map-modules.js';

const LINKS = symlinkCapability();
const SECRET = 'export default "PLANTED";';
const LINK = 'It is reached through a symbolic link';
const NOT_GIT = 'There is no such file, or git ignores it';
let root: string;
let files: ModuleFiles;

beforeAll(() => {
  const outer = mkdtempSync(safePath.join(normalizedTmpdir(), 'vat-module-files-'));
  root = safePath.join(outer, 'repo');
  for (const folder of ['tools', 'real', 'ignored']) mkdirSyncReal(safePath.join(root, folder), { recursive: true });
  const write = (path: string, text = SECRET): void => { writeFileSync(safePath.join(root, path), text); };
  write('../outside.json');
  write('.gitignore', 'ignored/\n');
  for (const path of ['tools/tracked.ts', 'tools/secret.json', 'real/inner.json', 'ignored/rule.ts']) write(path);
  write('tools/gone.ts');
  write('tools/became.ts');
  if (LINKS !== null) {
    createSymlink(LINKS, 'tracked.ts', safePath.join(root, 'tools/link.ts'), 'file');
    createSymlink(LINKS, '../../outside.json', safePath.join(root, 'tools/link.json'), 'file');
    createSymlink(LINKS, '../real', safePath.join(root, 'tools/folder'), 'dir');
  }
  git(root, 'init', '-q');
  git(root, 'add', '-A');
  write('tools/untracked.ts');
  write('tools/module.mts');
  write('tools/bom.json', '\u{FEFF}{}');
  for (const path of ['tools/gone.ts', 'tools/became.ts']) rmSync(safePath.join(root, path));
  mkdirSyncReal(safePath.join(root, 'tools/became.ts'));
  const listed = new Set([...gitLsFiles({ cwd: root, includeUntracked: true, unreadable: { degrade: () => undefined } }) ?? [], 'tools/folder/inner.json']);
  files = repositoryFiles({
    root, isListed: (path) => listed.has(path), linksAsFiles: new Set([...gitLinksCheckedOutAsFiles(root) ?? [], safePath.join(root, 'real/inner.json')]), isCredentialFile: (path) => path.endsWith('secret.json'),
  });
});
afterAll(() => { rmSync(safePath.join(root, '..'), { recursive: true, force: true }); });

describe('a file of the repository', () => {
  it.each(['tools/tracked.ts', 'tools/untracked.ts'])('is read when git has it or would add it: %s', (path) => {
    expect(files.read(path)).toStrictEqual({ ok: true, text: SECRET, byteLength: SECRET.length });
  });

  it('is measured in the bytes read, and loses its byte-order mark', () => {
    expect(files.read('tools/bom.json')).toStrictEqual({ ok: true, text: '{}', byteLength: 5 });
  });

  it.each([
    ['ignored', 'ignored/rule.ts', NOT_GIT], ['absent', 'tools/none.ts', NOT_GIT], ['a folder', 'tools', NOT_GIT],
    ['outside the repository', '../outside.json', 'It is outside the repository'],
    ['a link checked out as a file', 'real/inner.json', LINK],
    ['a credential file', 'tools/secret.json', 'It is a credential file'],
    ['tracked and deleted', 'tools/gone.ts', NOT_GIT], ['tracked, and a folder has its name', 'tools/became.ts', NOT_GIT],
  ])('is refused when it is %s', (_what, path, problem) => {
    expect(files.read(path)).toStrictEqual({ ok: false, problem });
  });
});

it('is never refused because git gave no answer about it: that is thrown', () => {
  const unanswered = repositoryFiles({ root, isListed: () => { throw Object.assign(new Error('git is not there'), { code: 'ENOENT', syscall: 'spawn git' }); }, linksAsFiles: new Set(), isCredentialFile: () => false });
  expect(() => unanswered.read('tools/tracked.ts')).toThrow('git is not there');
});

describe.skipIf(LINKS === null)('a symbolic link', () => {
  it.each(['tools/link.ts', 'tools/link.json'])('is not followed: %s', (path) => {
    expect(files.read(path)).toStrictEqual({ ok: false, problem: LINK });
  });

  it('that is a folder holds no file of git\'s, though git listed one there before', () => {
    expect(files.read('tools/folder/inner.json')).toStrictEqual({ ok: false, problem: NOT_GIT });
  });
});

describe('a refused file', () => {
  const load = async (module: string, from: ModuleFiles): Promise<string> => JSON.stringify(await loadMap({ files: from, runJob: jobsHere() }, { module, parameters: {} }));

  it.each([...LINKS === null ? [] : [['tools/link.ts', 'It is', ['tracked.ts']] as const], ['ignored/rule.ts', 'There is no such file', []], ['../outside.json', 'It is', []]] as const)('named by config, is named by its own path alone: %s', async (module, problem, others) => {
    const refusal = await load(module, files);
    expect(refusal).toContain(`${module}: ${problem}`);
    for (const absent of [root, 'PLANTED', ...others]) expect(refusal).not.toContain(absent);
  });

  it.each<readonly [specifier: string, path: string, told: string]>([
    ['./tracked.js', 'tools/tracked.js', '. Write `./tracked.ts`: that file is there'],
    ['../tools/untracked.js', 'tools/untracked.js', '. Write `../tools/untracked.ts`: that file is there'],
    ['./module.mjs', 'tools/module.mjs', '. Write `./module.mts`: that file is there'],
    ['./none.js', 'tools/none.js', ''], ['./tracked.mjs', 'tools/tracked.mjs', ''], ['../ignored/rule.js', 'ignored/rule.js', ''], ['./gone.js', 'tools/gone.js', ''],
    ...LINKS === null ? [] : [['./link.js', 'tools/link.js', ''] as const],
  ])('imported as %s, is told the TypeScript file that is there, and of no other', async (specifier, path, told) => {
    const importing: ModuleFiles = { read: (asked) => (asked === ENTRY ? filesOf({ [ENTRY]: `import x from '${specifier}'; void x;` }) : files).read(asked) };
    expect(await loadMap({ files: importing, runJob: jobsHere() }, { module: ENTRY, parameters: {} })).toMatchObject({ refusal: { message: `${path}: There is no such file, or git ignores it. tools/rule.ts:1 imports it${told}` } });
  });

  it.skipIf(LINKS === null)('imported, JSON included, is named by its own path and its importer', async () => {
    const importing: ModuleFiles = { read: (path) => (path === ENTRY ? filesOf({ [ENTRY]: "import x from './link.json'; void x;" }) : files).read(path) };
    const refusal = await load(ENTRY, importing);
    expect(refusal).toContain('tools/link.json: It is reached through a symbolic link. tools/rule.ts:1 imports it');
    for (const absent of [root, 'PLANTED', 'outside.json']) expect(refusal).not.toContain(absent);
  });
});
