/**
 * Whatever the project's repository ignores never ships through a link or a document: every form of pattern, by every kind
 * of folder that can hold the file, by every way in. What is ignored is asked of git here, about the project's repository.
 */

import { spawnSync } from 'node:child_process';
import { appendFileSync, cpSync, writeFileSync } from 'node:fs';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { mkdirSyncReal } from '../../src/io/fs/path-io.js';
import { resetProjectRootCaches } from '../../src/io/fs/project-utils.js';
import { createSymlink, symlinkCapability } from '../../src/io/fs/symlink.js';
import { GitTracker } from '../../src/io/git/git-tracker.js';
import { type ShippingQuestion, whetherEachShips } from '../../src/io/git/may-ship.js';
import { safePath, toForwardSlash } from '../../src/path-core.js';
import { gitExecutable } from '../../src/testing/executables.js';
import { setupSyncTempDirSuite } from '../../src/testing/temp-dir.js';
import { createGitRepo } from '../test-helpers.js';

const LINKS = symlinkCapability();

/** Run git, and give what it printed. Not by the io module: this is what its answers are held against. */
function git(cwd: string, args: readonly string[], { input = '', statuses = [0] }: { input?: string; statuses?: readonly number[] } = {}): string {
  const { status, stdout, stderr } = spawnSync(gitExecutable(), ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'core.symlinks=true', ...args], { cwd, input, encoding: 'utf8' });
  if (status === null || !statuses.includes(status)) throw new Error(`git ${args.join(' ')} in ${cwd}: ${stderr}`);
  return stdout;
}

/** Where a pattern can be written: the project's own ignore file, one it keeps to itself, the user's, one of a folder. */
type IgnoreFile = '.gitignore' | '.git/info/exclude' | '../user-ignore' | 'parent/.gitignore' | 'own';
/** Each form of pattern that ignores what the folder `at` holds, and where it is written. A file's name and an ending are in all. */
const FORMS: Readonly<Record<string, readonly [file: IgnoreFile, lines: (at: string) => string]>> = {
  folder: ['.gitignore', (at) => `${at}/`],
  star: ['.gitignore', (at) => `${at}/*`],
  stars: ['.gitignore', (at) => `${at}/**`],
  'but-gitkeep': ['.gitignore', (at) => `${at}/*\n!${at}/.gitkeep`],
  exclude: ['.git/info/exclude', (at) => `${at}/*`],
  user: ['../user-ignore', (at) => `${at}/*`],
  'per-folder': ['parent/.gitignore', (at) => `${at}/*`],
  // Written inside the folder itself, as a tool does of its own cache.
  own: ['own', () => '*'],
  none: ['.gitignore', () => ''],
};

/** What can hold the files, and where they are in it. */
const CONTAINERS = { plain: '', clone: '', worktree: '', submodule: '', 'clone-in-clone': 'in' } as const;
type Container = keyof typeof CONTAINERS;
/** In each container, and tracked there: `by-name.md` and `*.ending` are ignored by the project. */
const FILES = ['doc.md', 'by-name.md', 'by.ending', 'deep/d.md'];
const NAMED_BY = ['document', 'config', 'pattern', 'plugin'] as const;

/** A path that leads to a file of a container. */
interface Way {
  readonly path: string;
  readonly end: string;
  readonly container: Container;
  /** It leads from the project's repository into another by a link, which is refused whatever is ignored. */
  readonly crosses: boolean;
  readonly isLink: boolean;
}

describe.skipIf(LINKS === null)('what the project ignores', () => {
  const suite = setupSyncTempDirSuite('may-ship-ignored');
  let project = '';
  const ways: Way[] = [];
  /** Of the ends in {@link ways}, those git ignores in the project's repository. */
  let ignored = new Set<string>();

  beforeAll(() => {
    suite.beforeAll();
    suite.beforeEach();
    if (LINKS === null) return;
    const base = suite.getTempDir();
    project = safePath.join(base, 'project');
    const link = (at: string, target: string, type: 'file' | 'dir'): void => { createSymlink(LINKS, target, at, type); };
    const fill = (at: string): void => {
      mkdirSyncReal(safePath.join(at, 'deep'), { recursive: true });
      for (const file of FILES) writeFileSync(safePath.join(at, file), 'x\n');
      for (const [nth, file] of FILES.entries()) link(safePath.join(at, `l${String(nth)}`), file, 'file');
      link(safePath.join(at, 'current'), 'deep', 'dir');
    };
    // One repository, copied to be each of the others.
    const first = safePath.join(base, 'first');
    fill(first);
    createGitRepo(first);
    git(first, ['add', '.']);
    git(first, ['commit', '-q', '-m', 'x']);
    const head = git(first, ['rev-parse', 'HEAD']).trim();
    const copy = (at: string): void => { cpSync(first, at, { recursive: true, verbatimSymlinks: true }); };
    const make: Readonly<Record<Container, (at: string, path: string) => void>> = {
      plain: fill,
      clone: copy,
      worktree: (at) => { git(first, ['worktree', 'add', '-q', '--detach', at]); },
      submodule: (at, path) => {
        copy(at);
        git(project, ['update-index', '--add', '--cacheinfo', `160000,${head},${path}`]);
      },
      'clone-in-clone': (at) => {
        copy(at);
        copy(safePath.join(at, 'in'));
      },
    };

    mkdirSyncReal(safePath.join(project, 'parent'), { recursive: true });
    mkdirSyncReal(safePath.join(project, 'links'));
    createGitRepo(project);
    git(project, ['config', 'core.excludesFile', safePath.join(base, 'user-ignore')]);
    writeFileSync(safePath.join(project, '.gitignore'), 'by-name.md\n*.ending\n');
    for (const [form, [file, lines]] of Object.entries(FORMS)) {
      for (const [container, inner] of Object.entries(CONTAINERS) as [Container, string][]) {
        const name = `${form}-${container}`;
        const folder = file === 'parent/.gitignore' ? `parent/${name}` : name;
        make[container](safePath.join(project, folder), folder);
        appendFileSync(safePath.join(project, file === 'own' ? `${folder}/.gitignore` : file), `${lines(name)}\n`);
        const at = safePath.join(folder, inner);
        link(safePath.join(project, 'links', name), `../${at}`, 'dir');
        const isApart = container !== 'plain';
        for (const [nth, path] of FILES.entries()) {
          const end = safePath.join(at, path);
          link(safePath.join(project, 'links', `${name}-${String(nth)}`), `../${end}`, 'file');
          ways.push(
            { path: end, end, container, crosses: false, isLink: false },
            { path: `links/${name}-${String(nth)}`, end, container, crosses: isApart, isLink: true },
            { path: `links/${name}/${path}`, end, container, crosses: isApart, isLink: true },
            { path: `${at}/l${String(nth)}`, end, container, crosses: false, isLink: true },
          );
        }
        ways.push({ path: `${at}/current/d.md`, end: `${at}/deep/d.md`, container, crosses: false, isLink: true });
      }
    }
    git(project, ['add', '.gitignore', 'parent/.gitignore', 'links', 'none-plain']);
    git(project, ['commit', '-q', '-m', 'x']);
    // Git answers nothing of a submodule's file: it is not the project's to ignore.
    const asked = [...new Set(ways.filter(({ container }) => container !== 'submodule').map(({ end }) => end))];
    ignored = new Set(git(project, ['check-ignore', '-z', '--stdin'], { input: asked.join('\0'), statuses: [0, 1] }).split('\0').filter((path) => path !== ''));
    resetProjectRootCaches();
  });
  afterAll(async () => {
    suite.afterEach();
    await suite.afterAll();
  });

  /** Whether each of these ships, by its path. */
  const shipped = (asked: readonly Way[], question: Omit<ShippingQuestion, 'projectRoot'>): Record<string, string> => {
    const answers = whetherEachShips(asked.map(({ path }) => safePath.join(project, path)), { projectRoot: project, ...question });
    return Object.fromEntries(asked.map(({ path }, nth) => [path, 'from' in (answers[nth] ?? {}) ? 'ships' : 'refused']));
  };
  const expected = (asked: readonly Way[]): Record<string, string> =>
    Object.fromEntries(asked.map(({ path, end, crosses }) => [path, crosses || ignored.has(end) ? 'refused' : 'ships']));

  it.each(NAMED_BY)('never ships by a way in, and what it does not ignore does: named by a %s', async (namedBy) => {
    // By a path with no link on it the config and a plugin's folder say what ships.
    const asked = ways.filter(({ isLink }) => isLink || namedBy === 'document');
    expect(shipped(asked, { namedBy })).toEqual(expected(asked));
    const gitTracker = new GitTracker(project);
    await gitTracker.initialize();
    expect(shipped(asked, { namedBy, gitTracker })).toEqual(expected(asked));
  });

  it('is something in each kind of folder by each form, and each kind holds something else that ships', () => {
    const forms = Object.keys(FORMS).filter((form) => form !== 'none');
    const apart = Object.keys(CONTAINERS).filter((container) => container !== 'submodule');
    const folders = forms.flatMap((form) => apart.map((container) => `${form === 'per-folder' ? 'parent/' : ''}${form}-${container}/`));
    expect(folders.filter((folder) => ![...ignored].some((path) => toForwardSlash(path).startsWith(folder) && path.endsWith('doc.md')))).toEqual([]);
    const ships = ways.filter(({ end, crosses }) => !crosses && !ignored.has(end));
    expect(new Set(ships.map(({ container }) => container))).toEqual(new Set(Object.keys(CONTAINERS)));
  });
});
