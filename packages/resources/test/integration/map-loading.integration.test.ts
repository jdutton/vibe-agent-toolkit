/** Which files a map's module may be, and may import, in a real repository. Integration tier: it asks git. */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';

import { readWorkCounters, safePath } from '@vibe-agent-toolkit/utils';
import { createSymlink, mkdirSyncReal, normalizedTmpdir, symlinkCapability } from '@vibe-agent-toolkit/utils/io';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { ModuleJob } from '../../src/modules/jobs.js';
import { runRootOf } from '../../src/projection/identity.js';
import { absentMapModule, loadMaps } from '../../src/projection/map-loading.js';
import type { RowSetDigests } from '../../src/projection/row-set-id.js';
import { runStoredReads } from '../../src/projection/stored-reads.js';
import type { MapConfig } from '../../src/schemas/project-config.js';
import { FakeFactStore, WIDE_STORE_BUDGETS } from '../fake-fact-store.js';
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

const searchOf = (match: string): MapConfig => ({ module: 'vat:text-search', include: ['**'], parameters: { patterns: { any_word: { match } } } });

/** What came of a map whose config, in `project/`, names this module: loaded, or why not. */
async function loading(module: string, root = repo, configDir = safePath.join(root, 'project')): Promise<string> {
  const maps = { raw_sizes: { module, include: ['**'] } };
  const { loaded, refused } = await loadMaps({ names: ['raw_sizes'], maps, configDir, root: runRootOf(root), runJob: jobsHere(), store: undefined });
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

  it('is not looked for when it is the search VAT ships, so no file of the project is listed', async () => {
    const snapshots = (): number | undefined => readWorkCounters()['git.snapshots'];
    const before = snapshots();
    const { loaded } = await loadMaps({ names: ['repo_text'], maps: { repo_text: searchOf('a') }, configDir: repo, root: runRootOf(repo), runJob: jobsHere(), store: undefined });
    expect([loaded.map(({ name }) => name), snapshots()]).toEqual([['repo_text'], before]);
  });

  it('that is no file is known from config', () => {
    const maps = { raw_here: { module: '../tools/plain.ts', include: ['**'] }, raw_gone: { module: './gone.ts', include: ['**'] } };
    expect(absentMapModule(maps, safePath.join(repo, 'project'))).toBe('resources.maps.raw_gone.module names no file: ./gone.ts');
    expect(absentMapModule({ repo_text: searchOf('a') }, repo)).toBeUndefined();
  });
});

const RULE = 'tools/rule.ts';
const WORDS = 'tools/words.ts';
const ruleOf = (max: number): string => `import { word } from './words.ts';
import { defineMap } from 'vibe-agent-toolkit/authoring';
export default defineMap({ input: { kinds: ['raw'] }, parameters: { limit: { type: 'integer' } }, tables: { words: { word: { type: 'text', max: ${String(max)} } } }, map: () => ({ words: [{ word }] }) });`;
const TEXTS = { [RULE]: ruleOf(9), [WORDS]: 'export const word = "one";', 'tools/other.ts': answering('return text.length;') };
let edited = '';
let store: FakeFactStore;

/** Loads both maps as a run does. */
function loadBoth(seen: (job: ModuleJob) => void, parameters: Record<string, number> = { limit: 1 }, runtimeDigest = 'one'): ReturnType<typeof loadMaps> {
  const maps = { raw_rule: { module: `./${RULE}`, include: ['**'], parameters }, raw_other: { module: './tools/other.ts', include: ['**'] } };
  return loadMaps({ names: Object.keys(maps), maps, configDir: edited, root: runRootOf(edited), runJob: jobsHere(seen), store: { reads: runStoredReads().of(store), runtimeDigest } });
}
/** A run of both maps: what identifies the rows of each, why one is refused, and how many modules it ran. */
async function reached({ parameters = { limit: 1 }, runtimeDigest = 'one' }: { parameters?: Record<string, number>; runtimeDigest?: string } = {}): Promise<{ rule: RowSetDigests | undefined; other: RowSetDigests | undefined; refusal: string | undefined; ran: number }> {
  let ran = 0;
  const { loaded, refused } = await loadBoth(({ task }) => { if (task === 'describe') ran += 1; }, parameters, runtimeDigest);
  const digestsOf = (name: string): RowSetDigests | undefined => loaded.find((each) => each.name === name)?.digests;
  return { rule: digestsOf('raw_rule'), other: digestsOf('raw_other'), refusal: refused.get('raw_rule')?.message, ran };
}
/** The digests of a map that are others than they were. */
const moved = (before: RowSetDigests | undefined, after: RowSetDigests | undefined): string[] => Object.entries(after ?? {}).filter(([name, digest]) => digest !== before?.[name as keyof RowSetDigests]).map(([name]) => name).toSorted((a, b) => a.localeCompare(b));

describe('what identifies a map\'s rows, over a store that holds what its module declares', () => {
  beforeAll(() => {
    edited = mkdtempSync(safePath.join(normalizedTmpdir(), 'vat-map-loading-'));
    mkdirSyncReal(safePath.join(edited, 'tools'));
    for (const [path, text] of Object.entries(TEXTS)) writeFileSync(safePath.join(edited, path), text);
    createGitRepo(edited);
  });
  afterAll(() => { rmSync(edited, { recursive: true, force: true }); });
  beforeEach(() => { store = new FakeFactStore(WIDE_STORE_BUDGETS); });

  it('is the same on the next run, which runs no module', async () => {
    const first = await reached();
    expect(first.ran).toBe(2);
    expect(await reached()).toEqual({ ...first, ran: 0 });
  });

  it('changes with a parameter, which runs no module', async () => {
    const first = await reached();
    const second = await reached({ parameters: { limit: 2 } });
    expect([moved(first.rule, second.rule), moved(first.other, second.other), second.ran]).toEqual([['parametersDigest'], [], 0]);
  });

  it.each([
    ['a table', RULE, ruleOf(10), ['codeDigest', 'tablesDigest']],
    ['a file the module imports', WORDS, 'export const word = "two";', ['codeDigest']],
  ])('changes with %s, for that map alone, and is what it was once that is taken back', async (_name, path, text, digests) => {
    const first = await reached();
    writeFileSync(safePath.join(edited, path), text);
    try {
      const second = await reached();
      expect([moved(first.rule, second.rule), moved(first.other, second.other), second.ran]).toEqual([digests, [], 1]);
    } finally {
      writeFileSync(safePath.join(edited, path), TEXTS[path as keyof typeof TEXTS]);
    }
    expect(await reached()).toEqual({ ...first, ran: 0 });
  });

  it('is of the code that is compiled later in the run, though a file of it has changed since', async () => {
    await reached();
    const compiled: string[] = [];
    const { loaded } = await loadBoth((job) => { if (job.task === 'compile' && job.path === WORDS) compiled.push(job.content); });
    writeFileSync(safePath.join(edited, WORDS), 'export const word = "two";');
    try {
      expect((await loaded[0]?.load())?.ok).toBe(true);
    } finally {
      writeFileSync(safePath.join(edited, WORDS), TEXTS[WORDS]);
    }
    expect(compiled).toEqual([TEXTS[WORDS]]);
  });

  it('runs one module at a time', async () => {
    const tasks: string[] = [];
    await loadBoth(({ task }) => { tasks.push(task); });
    expect(tasks).toEqual(['compile', 'compile', 'describe', 'compile', 'describe']);
  });

  it('changes with the runtime, for every map', async () => {
    const first = await reached();
    const second = await reached({ runtimeDigest: 'two' });
    expect([moved(first.rule, second.rule), moved(first.other, second.other), second.ran]).toEqual([['runtimeDigest'], ['runtimeDigest'], 2]);
  });

  it('is none for parameters the module does not take: that map is refused by name, as with no store', async () => {
    await reached();
    const { rule, other, refusal } = await reached({ parameters: { limit: 1, limmit: 2 } });
    expect([rule, other === undefined]).toEqual([undefined, false]);
    expect(refusal).toMatch(/The map `raw_rule` cannot be used\. .*limmit/su);
  });

  it('is, for a search, what its patterns make it, and one of the same patterns shares them', async () => {
    let ran = 0;
    const search = async (maps: Record<string, MapConfig>): Promise<(RowSetDigests | undefined)[]> => {
      const { loaded } = await loadMaps({ names: Object.keys(maps), maps, configDir: edited, root: runRootOf(edited), runJob: jobsHere(({ task }) => { if (task === 'describe') ran += 1; }), store: { reads: runStoredReads().of(store), runtimeDigest: 'one' } });
      return loaded.map(({ digests }) => digests);
    };
    const [first, same, other] = await search({ text_one: searchOf('a'), text_same: searchOf('a'), text_other: searchOf('b') });
    expect([moved(first, same), moved(first, other)]).toEqual([[], ['codeDigest']]);
    const before = ran;
    expect([await search({ text_one: searchOf('a') }), ran]).toEqual([[first], before]);
  });
});
