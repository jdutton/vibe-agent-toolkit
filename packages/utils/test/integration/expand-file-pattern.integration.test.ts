/**
 * `expandFilePattern` is the `glob` library over our counted functions. Three things are held here:
 * it matches exactly what the bare library matches, no file-system call goes around our functions,
 * and a directory the OS refuses is thrown where the library would drop its files in silence.
 *
 * On Windows: every test without a link runs, `a\b.md` is not one name there, and a refusal is
 * injected (its modes deny nothing). The tests over links skip, saying so, where the process may not
 * make one.
 */

import { chmodSync } from 'node:fs';

import { Glob, glob, type GlobOptions, type Path } from 'glob';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { compareCodeUnits } from '../../src/compare-code-units.js';
import { fsFaultOf } from '../../src/errors/errno-table.js';
import { expandFilePattern, filePatternReach } from '../../src/expand.js';
import { createSymlink, symlinkCapability } from '../../src/io/fs/symlink.js';
import { safePath, toForwardSlash } from '../../src/path-core.js';
import { type FaultFsSession, installFaultFs } from '../../src/testing/fault-fs.js';
import type { FaultRule } from '../../src/testing/fault-spec.js';
import { plantFiles } from '../../src/testing/plant-files.js';
import { CANNOT_DENY_READS } from '../../src/testing/platform-gates.js';
import { tempDirTracker } from '../../src/testing/temp-dir.js';
import { ioDeltaOf } from '../helpers/io-delta.js';

type RawFamily = 'lstat' | 'readdir' | 'readlink' | 'realpath';

/**
 * Every raw call of the four operations the library makes, counted on Node's own objects. Hoisted:
 * the library keeps the functions it finds when it loads, so they are replaced before it does.
 */
const raw = vi.hoisted(() => {
  type Callable = (...args: unknown[]) => unknown;
  const nodeFs = process.getBuiltinModule('node:fs');
  const { syncBuiltinESMExports } = process.getBuiltinModule('node:module');
  const calls = { lstat: 0, readdir: 0, readlink: 0, realpath: 0 };
  const undo: (() => void)[] = [];
  const counting = (family: keyof typeof calls, original: Callable): Callable =>
    function counted(this: unknown, ...args: unknown[]): unknown {
      calls[family] += 1;
      return original.apply(this, args);
    };
  const replace = (target: object, name: string, family: keyof typeof calls): void => {
    const members = target as Record<string, Callable & { native?: Callable }>;
    const original = members[name];
    if (original === undefined) throw new Error(`node:fs has no ${name}`);
    const wrapped = counting(family, original);
    members[name] = original.native === undefined ? wrapped : Object.assign(wrapped, { native: counting(family, original.native) });
    undo.push(() => {
      members[name] = original;
    });
  };
  for (const family of ['lstat', 'readdir', 'readlink', 'realpath'] as const) {
    replace(nodeFs, family, family);
    replace(nodeFs, `${family}Sync`, family);
    replace(nodeFs.promises, family, family);
  }
  syncBuiltinESMExports();
  return {
    read: () => ({ ...calls }),
    restore: () => {
      for (const each of undo) each();
      syncBuiltinESMExports();
    },
  };
});

/** The options each call handed the library, so the functions under test are the ones it was given. */
const handed = vi.hoisted((): unknown[] => []);
vi.mock('glob', async (importOriginal) => {
  const library = await importOriginal<{ glob: typeof glob }>();
  const recorded = async (pattern: string | string[], options: GlobOptions): Promise<unknown> => {
    handed.push(options);
    return await library.glob(pattern, options);
  };
  return { ...library, glob: recorded };
});

const NO_LINKS = 'this process may not make links (Windows without Developer Mode)';

/** The answer for a caller that cannot use a short one. */
const expandOrThrow = (pattern: string, where: { readonly directory: string; readonly dotFiles: boolean; readonly throughLink?: boolean }): Promise<string[]> =>
  expandFilePattern(pattern, { throughLink: false, ...where, unreadable: 'refuse' });

const scratch = tempDirTracker('expand-file-pattern-');
let session: FaultFsSession | undefined;
/** Files only: every host can build it. */
let plain: string;
/** The same files, and the links among them; `null` where the process may not make one. */
let linked: string | null = null;

const FILES = {
  'top.md': '',
  'UP.MD': '',
  '.hidden.md': '',
  '.dot/in.md': '',
  '[id].md': '',
  '(g).md': '',
  '(g)/page.md': '',
  '!n.md': '',
  'docs/a.md': '',
  'docs/B.md': '',
  'docs/deep/b.md': '',
  'docs/note.txt': '',
  'dir.md/inside.txt': '',
  'node_modules/dep/index.md': '',
  '.gitignore': 'dist/\n',
  'dist/out.md': '',
  'pk/one/dist/a.md': '',
  'pk/one/src/a.ts': '',
};

function plantTree(): string {
  const root = safePath.join(scratch.create(), 'root');
  // One name on POSIX; on Windows a backslash only separates.
  plantFiles(root, process.platform === 'win32' ? FILES : { ...FILES, [String.raw`a\b.md`]: '' });
  return root;
}

beforeAll(() => {
  plain = plantTree();
  const cap = symlinkCapability();
  if (cap === null) return;
  const root = plantTree();
  const outside = safePath.join(root, '..', 'elsewhere');
  plantFiles(outside, { 'dist/z.md': '', 'dist/deep/y.md': '' });
  createSymlink(cap, outside, safePath.join(root, 'pk', 'two'), 'dir');
  createSymlink(cap, root, safePath.join(root, 'loop'), 'dir');
  createSymlink(cap, safePath.join(root, 'self'), safePath.join(root, 'self'), 'dir');
  createSymlink(cap, safePath.join(root, 'nowhere.md'), safePath.join(root, 'dangling.md'), 'file');
  createSymlink(cap, safePath.join(root, 'top.md'), safePath.join(root, 'alias.md'), 'file');
  linked = root;
});
afterEach(() => {
  session?.restore();
  session = undefined;
});
afterAll(() => {
  raw.restore();
  scratch.cleanupAll();
});

/** What the library alone finds, spelled as `expandFilePattern` promises. */
async function bare(pattern: string, directory: string, dot: boolean): Promise<string[]> {
  const found = await glob(pattern, { cwd: directory, dot, nodir: true, absolute: false });
  return found.map((path) => toForwardSlash(path)).toSorted(compareCodeUnits);
}

/** What the library alone finds when asked for absolute paths, as the type generator asks. */
async function bareAbsolute(pattern: string, directory: string, dot: boolean): Promise<string[]> {
  const found = await glob(pattern, { cwd: directory, dot, nodir: true, absolute: true });
  return found.map((path) => toForwardSlash(path)).toSorted(compareCodeUnits);
}

/** What `run` rejected with, or `undefined` when it answered. */
async function rejection(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
    return undefined;
  } catch (error: unknown) {
    return error;
  }
}

/**
 * Every shape of pattern a caller can pass today. A `files:` pattern has had its static base and its
 * backslashes taken off; the compiler's `--pattern` arrives as typed, so it may be absolute, climb
 * out, or hold a backslash, which escapes the character after it on every system.
 */
const PATTERNS: readonly string[] = [
  '**/*', '**', '*', '**/*.md', '*.md', '**/*.MD', 'UP.MD', 'up.md', 'docs/**', 'docs/**/*.md', './docs/*.md', 'docs/', 'docs/a.md',
  'docs/{a,note}.*', '{docs,dist}/**', '!n.md', '!*.md', '[id].md', String.raw`\[id\].md`, '(g).md', '(g)/**', '@(top|UP).*',
  'pk/*/dist/**', 'pk/**', 'dist/**', 'node_modules/**/*.md', '.dot/*', '.*', '**/.*', 'missing/**', 'top.md/**', 'dir.md', 'dir.md/**',
  '../root/docs/*.md', String.raw`docs\*.md`, String.raw`docs\\*.md`, String.raw`a\\b.md`, '', '# top.md',
];
const LINK_PATTERNS: readonly string[] = ['pk/two/**', 'pk/two/dist/*.md', 'pk/*/**', 'pk/**/dist/*', '**/dist/*', '**/two/**', 'loop/*.md', 'loop/**/*.md', '*/*.md', '*/docs/*.md', 'self/**', 'self/*.md', 'dangling.md', 'dangling.md/**', 'alias.md'];
const DOT_FILES = [true, false] as const;

async function expectParity(directory: string, pattern: string, dotFiles: boolean): Promise<string[]> {
  const found = await expandOrThrow(pattern, { directory, dotFiles });
  expect(found, 'relative').toEqual(await bare(pattern, directory, dotFiles));
  expect(found.map((path) => safePath.resolve(directory, path)).toSorted(compareCodeUnits), 'absolute').toEqual(await bareAbsolute(pattern, directory, dotFiles));
  return found;
}

/** The tree that holds links, or a skip that says why there is none. */
function linkedTree(skip: (reason: string) => never): string {
  return linked ?? skip(NO_LINKS);
}

describe.each(DOT_FILES)('matches what the bare library matches (dotFiles: %s)', (dotFiles) => {
  it.each(PATTERNS)('%s', async (pattern) => {
    await expectParity(plain, pattern, dotFiles);
  });

  it.for([...PATTERNS, ...LINK_PATTERNS])('%s, in a tree with links', async (pattern, { skip }) => {
    await expectParity(linkedTree(skip), pattern, dotFiles);
  });

  it('an absolute pattern, answered relative to the directory', async () => {
    expect(await expectParity(plain, `${toForwardSlash(plain)}/docs/*.md`, dotFiles)).toEqual(['docs/B.md', 'docs/a.md']);
  });
});

describe('what it finds, stated', () => {
  it.each([
    ['dist/**', false, ['dist/out.md']],
    ['*.md', false, ['!n.md', '(g).md', '[id].md', 'top.md']],
    ['.*', true, ['.gitignore', '.hidden.md']],
    ['**/*.md', true, ['!n.md', '(g).md', '(g)/page.md', '.dot/in.md', '.hidden.md', '[id].md', 'dist/out.md', 'docs/B.md', 'docs/a.md', 'docs/deep/b.md', 'node_modules/dep/index.md', 'pk/one/dist/a.md', 'top.md']],
    [String.raw`\[id\].md`, false, ['[id].md']],
    // Read as a set of characters: the file of that name needs its brackets escaped.
    ['[id].md', false, []],
    ['!n.md', false, ['!n.md']],
    // An escaped star, on Windows too: never a separator.
    [String.raw`docs\*.md`, false, []],
    ['dir.md', false, []],
  ] as const)('%s (dotFiles: %s)', async (pattern, dotFiles, expected) => {
    // Where names fold case the library folds the pattern too, so UP.MD joins; it holds no other surprise.
    const found = (await expandOrThrow(pattern, { directory: plain, dotFiles })).filter((path) => path !== 'UP.MD' && !path.includes('\\'));
    expect(found).toEqual(expected);
  });

  it('a file whose name holds a backslash keeps it', async ({ skip }) => {
    if (process.platform === 'win32') skip('a backslash separates on Windows, so no file has that name');
    expect(await expandOrThrow('a*b.md', { directory: plain, dotFiles: false })).toEqual([String.raw`a\b.md`]);
  });

  it('the files of a linked package directory', async ({ skip }) => {
    expect(await expandOrThrow('pk/*/dist/**', { directory: linkedTree(skip), dotFiles: true })).toEqual(['pk/one/dist/a.md', 'pk/two/dist/deep/y.md', 'pk/two/dist/z.md']);
  });

  it('a link that leads nowhere, or to itself, is named and never entered', async ({ skip }) => {
    const directory = linkedTree(skip);
    expect(await expandOrThrow('{dangling.md,self}', { directory, dotFiles: true })).toEqual(['dangling.md', 'self']);
    expect(await expandOrThrow('{dangling.md,self}/*', { directory, dotFiles: true })).toEqual([]);
  });

  it.each([true, false])('nothing in a directory that is absent, or that is a file (throughLink: %s)', async (throughLink) => {
    expect(await expandOrThrow('**/*', { directory: safePath.join(plain, 'absent'), dotFiles: true, throughLink })).toEqual([]);
    expect(await expandOrThrow('**/*', { directory: safePath.join(plain, 'top.md'), dotFiles: true, throughLink })).toEqual([]);
  });

  it('a directory that is itself a link, entered by ** only when asked', async ({ skip }) => {
    const linkedDirectory = safePath.join(linkedTree(skip), 'pk', 'two');
    const found = (pattern: string, throughLink: boolean, directory = linkedDirectory): Promise<string[]> => expandOrThrow(pattern, { directory, dotFiles: true, throughLink });
    expect(await found('**/*.md', false)).toEqual([]);
    expect(await found('**/*.md', true)).toEqual(['dist/deep/y.md', 'dist/z.md']);
    expect(await found('**/*.md', true, safePath.join(linkedDirectory, '..', '..', 'self'))).toEqual([]);
    for (const pattern of ['*/*.md', '../one/**/*.md', '../**/*.md', '../two/**/*.md', `${linkedDirectory}/**/*.md`]) {
      expect(await found(pattern, true), pattern).toEqual(await found(pattern, false));
    }
  });
});

/** What `run` cost: Node's own calls, and the ones our counters saw. */
async function costOf(run: () => unknown): Promise<{ raw: Record<RawFamily, number>; counted: Record<RawFamily, number>; places: Record<string, number> }> {
  let before = raw.read();
  let after = before;
  const delta = await ioDeltaOf(async () => {
    before = raw.read();
    await run();
    after = raw.read();
  });
  return {
    raw: { lstat: after.lstat - before.lstat, readdir: after.readdir - before.readdir, readlink: after.readlink - before.readlink, realpath: after.realpath - before.realpath },
    counted: { lstat: delta['io.fs.lstat'] ?? 0, readdir: delta['io.fs.readdir'] ?? 0, readlink: delta['io.fs.readlink'] ?? 0, realpath: delta['io.fs.realpath'] ?? 0 },
    places: Object.fromEntries(Object.entries(delta).filter(([counter]) => counter.startsWith('io.place.'))),
  };
}

type LibraryFs = NonNullable<GlobOptions['fs']>;

/** The functions `expandFilePattern` gave the library. */
async function functionsHanded(): Promise<LibraryFs> {
  handed.length = 0;
  await expandOrThrow('top.md', { directory: plain, dotFiles: false });
  const [options] = handed as GlobOptions[];
  if (options?.fs === undefined) throw new Error('expandFilePattern gave the library no functions');
  return options.fs;
}

/** Each function the library may call, and the library's own call that reaches it. */
const REACHED_BY: Readonly<Record<string, (path: Path) => unknown>> = {
  lstatSync: (path) => path.lstatSync(),
  readdir: (path) => new Promise((resolve) => { path.readdirCB((_error, entries) => { resolve(entries); }); }),
  readdirSync: (path) => path.readdirSync(),
  readlinkSync: (path) => path.readlinkSync(),
  realpathSync: (path) => path.realpathSync(),
  'promises.lstat': (path) => path.lstat(),
  'promises.readdir': (path) => path.readdir(),
  'promises.readlink': (path) => path.readlink(),
  'promises.realpath': (path) => path.realpath(),
};

/** `functions` without the one named, as a slip in the source would leave it. */
function without(functions: LibraryFs, name: string): LibraryFs {
  const isKept = ([key]: [string, unknown]): boolean => key !== name.replace('promises.', '');
  if (!name.startsWith('promises.')) return Object.fromEntries(Object.entries(functions).filter(isKept));
  return { ...functions, promises: Object.fromEntries(Object.entries(functions.promises ?? {}).filter(isKept)) };
}

const total = (calls: Record<RawFamily, number>): number => calls.lstat + calls.readdir + calls.readlink + calls.realpath;

describe('no file-system call goes around our functions', () => {
  it.each(PATTERNS)('%s: as many raw calls as counted ones', async (pattern) => {
    const cost = await costOf(() => expandOrThrow(pattern, { directory: plain, dotFiles: true }));
    expect(cost.counted).toEqual(cost.raw);
  });

  it.for(LINK_PATTERNS)('%s: as many raw calls as counted ones', async (pattern, { skip }) => {
    const directory = linkedTree(skip);
    const cost = await costOf(() => expandOrThrow(pattern, { directory, dotFiles: true }));
    expect(cost.counted).toEqual(cost.raw);
  });

  it('one look at the directory and one listing of each directory in it, all inside it', async () => {
    const directory = safePath.join(plain, 'docs');
    const cost = await costOf(() => expandOrThrow('**/*', { directory, dotFiles: true }));
    expect(cost.raw).toEqual({ lstat: 1, readdir: 2, readlink: 0, realpath: 0 });
    expect(cost.places).toEqual({ 'io.place.root': 3 });
  });

  it('the library alone counts nothing, and is seen by the raw count', async () => {
    const cost = await costOf(() => bare('**/*', plain, true));
    expect(total(cost.counted)).toBe(0);
    expect(cost.raw.readdir).toBeGreaterThan(0);
  });

  it('gives the library every function it may call, and no other', async () => {
    const functions = await functionsHanded();
    const names = Object.keys(functions).flatMap((name) => (name === 'promises' ? Object.keys(functions.promises ?? {}).map((each) => `promises.${each}`) : [name]));
    expect(names.toSorted(compareCodeUnits)).toEqual(Object.keys(REACHED_BY).toSorted(compareCodeUnits));
  });

  it.each(Object.entries(REACHED_BY))('%s: never raw and uncounted when given, always when left out', async (name, call) => {
    const functions = await functionsHanded();
    const through = (fs: LibraryFs): ReturnType<typeof costOf> => {
      // A walk of its own: the library remembers what a path answered.
      const path = new Glob('*', { cwd: plain, fs }).scurry.cwd;
      return costOf(() => call(path));
    };
    const given = await through(functions);
    // A realpath would follow a link nothing has examined, so ours makes no call at all.
    expect(total(given.raw), 'calls made').toBe(name.includes('realpath') ? 0 : 1);
    expect(given.counted).toEqual(given.raw);
    const leftOut = await through(without(functions, name));
    expect(total(leftOut.raw) - total(leftOut.counted), 'the call went around us').toBeGreaterThan(0);
  });
});

/** Refuse every call `rule` matches, for the rest of the test. */
function refuse(...faults: FaultRule[]): void {
  session = installFaultFs({ within: plain, faults });
}

const at = (relative: string): ((path: string) => boolean) => (path) => path === toForwardSlash(safePath.join(plain, relative));

describe('a directory it must read but cannot is thrown', () => {
  it('where the library drops its files and says nothing', async ({ skip }) => {
    if (CANNOT_DENY_READS) skip('no mode denies a read on Windows or to root: the injected refusals below run there');
    const directory = scratch.create();
    plantFiles(directory, { 'kept.md': '', 'sub/lost.md': '' });
    const sub = safePath.join(directory, 'sub');
    chmodSync(sub, 0o000);
    try {
      expect(await bare('**/*.md', directory, true)).toEqual(['kept.md']);
      const error = await rejection(() => expandOrThrow('**/*.md', { directory, dotFiles: true }));
      expect(fsFaultOf(error)).toMatchObject({ faultClass: 'refused', errno: 'EACCES', syscall: 'scandir' });
      expect(toForwardSlash(fsFaultOf(error)?.path ?? '')).toBe(toForwardSlash(sub));
      expect(await expandOrThrow('*.md', { directory, dotFiles: true }), 'a pattern that does not need it').toEqual(['kept.md']);
    } finally {
      chmodSync(sub, 0o700);
    }
  });

  it.each([
    ['EACCES', 'refused'],
    // What Windows answers for a directory it refuses to list.
    ['EPERM', 'refused'],
    ['EMFILE', 'exhausted'],
    ['EIO', 'device'],
    ['UNKNOWN', 'device'],
  ] as const)('a listing refused with %s is a %s fault', async (errno, faultClass) => {
    refuse({ family: 'list', path: at('docs'), errno });
    expect(fsFaultOf(await rejection(() => expandOrThrow('**/*', { directory: plain, dotFiles: true })))).toMatchObject({ errno, faultClass });
  });

  it('a refused look at the directory, or at a file the pattern names, is one too', async () => {
    refuse({ op: 'lstat', path: at(''), errno: 'EACCES' });
    expect(fsFaultOf(await rejection(() => expandOrThrow('**/*', { directory: plain, dotFiles: true })))).toMatchObject({ faultClass: 'refused' });
    session?.restore();
    refuse({ op: 'lstat', path: at('docs/a.md'), errno: 'EACCES' });
    expect(fsFaultOf(await rejection(() => expandOrThrow('docs/a.md', { directory: plain, dotFiles: true })))).toMatchObject({ faultClass: 'refused' });
  });

  it('of several, the one whose path sorts first, whichever answered first', async () => {
    refuse({ family: 'list', path: at('pk'), errno: 'EACCES' }, { family: 'list', path: at('docs/deep'), errno: 'EIO' });
    expect(fsFaultOf(await rejection(() => expandOrThrow('**/*', { directory: plain, dotFiles: true })))).toMatchObject({ errno: 'EIO' });
  });

  // On Windows the library names paths with a backslash, which sorts after the letters.
  it('in path order whichever way the system separates a path', async () => {
    const directory = scratch.create();
    plantFiles(directory, { 'a/in/x.md': '', 'aB/x.md': '' });
    const refusedAt = (name: string): FaultRule => ({ family: 'list', path: (path) => path === toForwardSlash(safePath.join(directory, name)), errno: 'EACCES' });
    session = installFaultFs({ within: directory, faults: [refusedAt('aB'), refusedAt('a/in')] });
    const refused: string[] = [];
    await expandFilePattern('**/*', { directory, dotFiles: true, throughLink: false, unreadable: { degrade: (error) => refused.push(toForwardSlash(fsFaultOf(error)?.path ?? '')) } });
    expect(refused).toEqual(['a/in', 'aB'].map((name) => toForwardSlash(safePath.join(directory, name))));
  });

  it('a directory gone since its parent was listed is not', async () => {
    refuse({ family: 'list', path: at('docs/deep'), errno: 'ENOENT' });
    expect(await expandOrThrow('docs/**', { directory: plain, dotFiles: true })).toEqual(['docs/B.md', 'docs/a.md', 'docs/note.txt']);
  });

  it('a caller that reports gets every file it could reach, and each refusal once, in path order', async () => {
    refuse({ family: 'list', path: at('pk'), errno: 'EACCES' }, { family: 'list', path: at('docs/deep'), errno: 'EIO' });
    const refused: unknown[] = [];
    const found = await expandFilePattern('{docs,pk,dist}/**', { directory: plain, dotFiles: true, throughLink: false, unreadable: { degrade: (error) => refused.push(error) } });

    expect(found).toEqual(['dist/out.md', 'docs/B.md', 'docs/a.md', 'docs/note.txt']);
    expect(refused.map((error) => fsFaultOf(error)?.errno)).toEqual(['EIO', 'EACCES']);
    expect(refused.map((error) => toForwardSlash(fsFaultOf(error)?.path ?? ''))).toEqual(['docs/deep', 'pk'].map((name) => toForwardSlash(safePath.join(plain, name))));
  });
});

describe('filePatternReach', () => {
  const reach = (pattern: string, dotFiles = false): ((path: string) => boolean) => filePatternReach(pattern, { directory: '/in/tree', dotFiles });

  it.each<[pattern: string, reached: string[], not: string[]]>([
    ['docs/**/*.md', ['docs', 'docs/a', 'docs/a/b.md', 'docs/a.txt'], ['node_modules', 'node_modules/x/a.md', 'doc', 'docs/.git', 'docs/.git/a.md']],
    ['*.md', ['a.md'], ['a.txt', 'docs', 'docs/a.md', '.a.md']],
    ['docs/*/x.md', ['docs', 'docs/a', 'docs/a/x.md'], ['docs/a/y.md', 'docs/a/x.md/b', 'x.md']],
    ['{docs,src}/**/*.md', ['docs/a', 'src/a.md'], ['lib', 'lib/a.md']],
    ['./docs/a.md', ['docs', 'docs/a.md'], ['docs/b.md', 'a.md']],
    ['**/deep/*.md', ['a', 'a/b/c', 'a/deep/x.md'], ['.a/deep/x.md']],
    ['**', ['a', 'a/b.txt'], ['.a', 'a/.b']],
    ['.config/**/*.md', ['.config', '.config/a.md'], ['.other/a.md']],
    ['/in/tree/docs/*.md', ['docs', 'docs/a.md'], ['a.md', 'docs/a/b.md']],
    ['/elsewhere/*.md', [], ['a.md', 'elsewhere/a.md']],
    ['../tree2/*.md', [], ['a.md', 'tree2/a.md']],
  ])('%s', (pattern, reached, not) => {
    const paths = [...reached, ...not];
    expect(paths.filter(reach(pattern))).toEqual(reached);
  });

  it.each([
    'docs/caf\u00E9/*.md',
    'docs/cafe\u0301/*.md',
    'DOCS/*.MD',
    'docs/CAF\u00C9/a.md',
    '{docs,Lib}/A.md',
    'docs/\uFB01le/a.md',
    'docs/file/a.md',
  ])('admits exactly the files the pattern names, however this system spells them: %s', async (pattern) => {
    const directory = scratch.create();
    const files = ['docs/cafe\u0301/a.md', 'docs/b.md', 'docs/\uFB01le/a.md', 'lib/a.md', 'lib/b.txt'];
    plantFiles(directory, Object.fromEntries(files.map((file) => [file, ''])));
    // The pattern's own spelling comes back for a name it says in full.
    const spelled = (file: string): string => file.normalize('NFKD').toLowerCase();
    const named = new Set((await expandFilePattern(pattern, { directory, dotFiles: false, throughLink: false, unreadable: 'refuse' })).map(spelled));
    const admits = filePatternReach(pattern, { directory, dotFiles: false });
    expect(files.filter(admits)).toEqual(files.filter((file) => named.has(spelled(file))));
    // And every directory on the way to one.
    const above = [...named].flatMap((file) => [...file.matchAll(/\//g)].map(({ index }) => file.slice(0, index)));
    expect(above.filter((directoryName) => !admits(directoryName))).toEqual([]);
  });

  it('takes a name that starts with a dot when the files do', () => {
    expect(reach('**/*.md', true)('.a/.b.md')).toBe(true);
  });

  it('reads nothing', async () => {
    const delta = await ioDeltaOf(() => reach('docs/**/*.md')('docs/a.md'));
    expect(Object.keys(delta).filter((name) => name.startsWith('io.'))).toEqual([]);
  });
});
