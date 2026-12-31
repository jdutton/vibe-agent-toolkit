/** Whether a file's bytes may go into something shipped, in a real repository with a submodule and links. */

import { existsSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { mkdirSyncReal } from '../../src/io/fs/path-io.js';
import { resetProjectRootCaches } from '../../src/io/fs/project-utils.js';
import { createSymlink, symlinkCapability } from '../../src/io/fs/symlink.js';
import * as gitRun from '../../src/io/git/git-run.js';
import { GitTracker } from '../../src/io/git/git-tracker.js';
import { shippingRefusalText, type ShippingQuestion, type ShippingRefusal, whetherShips } from '../../src/io/git/may-ship.js';
import { safePath } from '../../src/path-core.js';
import { installFaultFs } from '../../src/testing/fault-fs.js';
import { setupSyncTempDirSuite } from '../../src/testing/temp-dir.js';
import { createGitRepo } from '../test-helpers.js';

const LINKS = symlinkCapability();

/** Links, by the project-relative path of each. */
const LINKED: Readonly<Record<string, string>> = {
  'to-ignored.txt': 'hidden/t.txt',
  'to-tracked.txt': 'shared/s.txt',
  'to-outside.txt': '../outside/c.txt',
  'to-a-link.txt': 'to-ignored.txt',
  'to-submodule-ignored.txt': 'vend/private.txt',
  'to-submodule-tracked.txt': 'vend/pub.txt',
  'to-nothing.txt': 'gone.txt',
  folder: 'shared',
  'folder-ignored': 'hidden',
  'folder-outside': '../outside',
  // Itself ignored, and what it leads to is not.
  'hidden/back.txt': '../shared/s.txt',
  'hidden/away.txt': '../../outside/c.txt',
  'to-git.txt': '.git/config.txt',
  'to-clone.txt': 'clone/prod.key',
  'to-clone-tracked.txt': 'clone/r.txt',
  'to-untracked.txt': 'untracked.txt',
  'to-forced.txt': 'forced.key',
  'to-submodule-untracked.txt': 'vend/prod.key',
  'to-deep.txt': 'vend/deep/d.txt',
  inner: 'shared/in',
  'climbs.txt': 'inner/../../hidden/t.txt',
  'hidden/again.txt': 't2.txt',
  // What a package manager makes: an ignored link to a workspace, whose own links lead on.
  'node_modules/lib': '../lib',
  'node_modules/foo': '.store/foo',
  'node_modules/bar': '../hidden',
  'lib/secret.txt': '../hidden/t.txt',
  'lib/away.txt': '../../outside/c.txt',
};

const SHIPS = 'ships';
type Answer = ShippingRefusal['why'] | typeof SHIPS;

/** What each path answers named by a document, and spelled by the config where that differs. */
const ANSWERS: Readonly<Record<string, readonly [Answer, Answer?]>> = {
  'shared/s.txt': [SHIPS],
  'untracked.txt': [SHIPS],
  'gone.txt': [SHIPS],
  'to-nothing.txt': [SHIPS],
  'to-tracked.txt': [SHIPS],
  'to-untracked.txt': [SHIPS],
  'folder/s.txt': [SHIPS],
  folder: [SHIPS],
  'to-ignored.txt': ['ignored'],
  'to-a-link.txt': ['ignored'],
  'folder-ignored/t.txt': ['ignored'],
  'folder-ignored': ['ignored'],
  'to-outside.txt': ['outside'],
  'folder-outside/c.txt': ['outside'],
  // Read as the system reads it: past `inner`, `..` is the folder above `shared/in`. Windows drops both names first.
  'climbs.txt': [process.platform === 'win32' ? SHIPS : 'ignored'],
  // A plain path the config spells ships as it is; one a document names is judged by the repository that holds it.
  'hidden/t.txt': ['ignored', SHIPS],
  'vend/pub.txt': [SHIPS],
  'vend/deep/d.txt': [SHIPS],
  'vend/private.txt': ['ignored', SHIPS],
  'vend/prod.key': ['untracked', SHIPS],
  'nested/file.txt': ['untracked', SHIPS],
  'clone/prod.key': ['untracked', SHIPS],
  'clone/r.txt': [SHIPS],
  '../outside/c.txt': ['outside', SHIPS],
  // No link leads from one repository into another.
  'to-submodule-tracked.txt': ['repository'],
  'to-submodule-ignored.txt': ['repository'],
  'to-submodule-untracked.txt': ['repository'],
  'to-deep.txt': ['repository'],
  'to-clone.txt': ['repository'],
  'to-clone-tracked.txt': ['repository'],
  // An ignored link: a document names what others do not have, and what one the config spells leads to is judged.
  'hidden/back.txt': ['ignored', SHIPS],
  'hidden/away.txt': ['outside'],
  // Both ends in the ignored folder that the config spells.
  'hidden/again.txt': ['ignored', SHIPS],
  // A workspace a package manager linked: its files ship, built ones too, and no link in it is followed to another.
  'node_modules/lib/ok.txt': ['ignored', SHIPS],
  'node_modules/lib/dist/cli.txt': ['ignored', SHIPS],
  'node_modules/lib/secret.txt': ['ignored'],
  'node_modules/lib/away.txt': ['outside'],
  // A package in a store.
  'node_modules/foo/x.txt': ['ignored', SHIPS],
  // Not a workspace: git tracks no manifest of it.
  'node_modules/bar/t.txt': ['ignored'],
  // Tracked before it was ignored: the project holds it.
  'forced.key': [SHIPS],
  'to-forced.txt': [SHIPS],
  // Nothing git keeps to itself is content, whoever names it, and git does not call it ignored.
  '.git/config.txt': ['git'],
  'to-git.txt': ['git'],
};

type Namer = 'document' | 'config';
const questionOf = (path: string, projectRoot: string, namer: Namer, gitTracker?: GitTracker): ShippingQuestion => ({ projectRoot, namedBy: namer === 'document' ? namer : { spelled: path }, gitTracker });

/** The one word for what `path` answers. */
function answerOf(path: string, projectRoot: string, namer: Namer = 'document', gitTracker?: GitTracker): Answer {
  const answer = whetherShips(path, questionOf(path, projectRoot, namer, gitTracker));
  return 'why' in answer ? answer.why : SHIPS;
}

describe.skipIf(LINKS === null)('whetherShips', () => {
  const suite = setupSyncTempDirSuite('may-ship');
  let project = '';
  const write = (path: string): void => {
    mkdirSyncReal(safePath.join(project, path, '..'), { recursive: true });
    writeFileSync(safePath.join(project, path), 'x\n');
  };
  const repository = (path: string, ignore: string, add: readonly string[], under = project): void => {
    const at = safePath.join(under, path);
    createGitRepo(at);
    writeFileSync(safePath.join(at, '.gitignore'), ignore);
    gitRun.runGitOrThrow(['add', '-f', '.gitignore', ...add], { cwd: at });
    gitRun.runGitOrThrow(['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'x'], { cwd: at });
  };

  beforeAll(() => {
    suite.beforeAll();
    suite.beforeEach();
    if (LINKS === null) return;
    project = safePath.join(suite.getTempDir(), 'project');
    for (const path of ['shared/s.txt', 'hidden/t.txt', 'untracked.txt', 'vend/pub.txt', 'vend/private.txt', 'nested/file.txt', '../outside/c.txt', 'lib/ok.txt', 'lib/package.json', 'lib/dist/cli.txt', 'node_modules/.store/foo/x.txt', 'hidden/t2.txt', 'shared/in/i.txt', 'vend/deep/d.txt', 'forced.key', 'by-name.key', 'clone/r.txt']) write(path);
    for (const [at, target] of Object.entries(LINKED)) createSymlink(LINKS, target, safePath.join(project, at), target.endsWith('.txt') ? 'file' : 'dir');
    repository('vend/deep', '', ['d.txt']);
    repository('vend', 'private.*\n', ['pub.txt', 'deep']);
    // A repository its own ignore rules say nothing of, in a folder the one around it ignores.
    repository('nested', '', []);
    repository('clone', '', ['r.txt']);
    repository('.', 'hidden/\nnested/\nnode_modules/\ndist/\n*.key\n', ['shared', 'lib/ok.txt', 'lib/package.json', 'lib/secret.txt', 'lib/away.txt', 'forced.key', 'vend', ...Object.keys(LINKED).filter((path) => !/^(?:hidden|lib|node_modules)\//.test(path))]);
    for (const path of ['.git/config.txt', 'clone/prod.key', 'vend/prod.key']) write(path);
  });
  beforeEach(() => { resetProjectRootCaches(); });
  afterAll(async () => {
    suite.afterEach();
    await suite.afterAll();
  });

  it.each([['with a listing', true], ['without one', false]])('judges the path as written and the file read, %s', async (_, listed) => {
    const gitTracker = listed ? new GitTracker(project) : undefined;
    await gitTracker?.initialize();
    const ask = (path: string, namer: Namer): Answer => answerOf(safePath.join(project, path), project, namer, gitTracker);
    expect(Object.keys(ANSWERS).map((path) => `${path}: ${ask(path, 'document')}, ${ask(path, 'config')}`))
      .toEqual(Object.entries(ANSWERS).map(([path, [document, config = document]]) => `${path}: ${document}, ${config}`));
  });

  it('asks git for its two listings of a repository, and nothing more about what they hold', () => {
    const git = vi.spyOn(gitRun, 'runGit');
    const ask = (paths: readonly string[]): number => {
      for (const path of paths) answerOf(safePath.join(project, path), project);
      return git.mock.calls.length;
    };
    expect([ask(['to-tracked.txt', 'folder/s.txt', 'lib/ok.txt']), ask(['untracked.txt', 'to-untracked.txt']), ask(['to-ignored.txt', 'hidden/t.txt', 'hidden/t2.txt', 'by-name.key'])]).toEqual([2, 2, 2]);
    git.mockRestore();
  });

  it('asks about a file made since the listing, and does not call it ignored', async () => {
    const gitTracker = new GitTracker(project);
    await gitTracker.initialize();
    const ask = (path: string): Answer => answerOf(safePath.join(project, path), project, 'document', gitTracker);
    ask('untracked.txt');
    write('made-since.txt');
    write('made-since.key');
    expect([ask('made-since.txt'), ask('made-since.key')]).toEqual([SHIPS, 'ignored']);
    for (const path of ['made-since.txt', 'made-since.key']) rmSync(safePath.join(project, path));
  });

  it('says where a link leads in the project, and not where one leads outside it', () => {
    const said = (path: string, namer: Namer): string => {
      const at = safePath.join(project, path);
      const answer = whetherShips(at, questionOf(at, project, namer));
      return 'why' in answer ? shippingRefusalText(answer, project) : SHIPS;
    };
    expect([said('to-ignored.txt', 'document'), said('folder-outside/c.txt', 'config'), said('to-git.txt', 'config'), said('hidden/t.txt', 'document')]).toEqual([
      'is reached by a symbolic link that leads to hidden/t.txt, which is a file git ignores, so it does not ship. If it is meant to ship, name the file itself under `files:`. Otherwise remove the link.',
      'is reached by a symbolic link that leads outside the project, so it does not ship. Copy the file into the project, or remove the link.',
      "is reached by a symbolic link that leads to .git/config.txt, which is one of git's own files, so it does not ship. Those never ship.",
      'is a file git ignores, so it does not ship. If it is meant to ship, name the file itself under `files:`. Otherwise remove the link.',
    ]);
  });

  it('says of an ignored link that it is what git ignores, not the tracked file it leads to', () => {
    const at = safePath.join(project, 'hidden/back.txt');
    expect(whetherShips(at, questionOf(at, project, 'document'))).toEqual({ why: 'ignored', byLink: false });
  });

  it('gives the file to read: where the links lead, or the path itself with none', () => {
    const from = (path: string): unknown => whetherShips(safePath.join(project, path), questionOf(path, project, 'document'));
    expect([from('folder/s.txt'), from('shared/s.txt'), from('gone.txt')]).toEqual(['shared/s.txt', 'shared/s.txt', 'gone.txt'].map((path) => ({ from: safePath.join(project, path) })));
  });

  it("has no answer from a submodule's folder without its repository", () => {
    const kept = safePath.join(suite.getTempDir(), 'vend-git');
    renameSync(safePath.join(project, 'vend/.git'), kept);
    try {
      expect(answerOf(safePath.join(project, 'to-submodule-tracked.txt'), project, 'config')).toBe('no-answer');
    } finally {
      renameSync(kept, safePath.join(project, 'vend/.git'));
    }
  });

  it('judges a project opened through a link by where the project is', ({ skip }) => {
    const links = LINKS ?? skip();
    const opened = safePath.join(suite.getTempDir(), 'opened');
    createSymlink(links, project, opened, 'dir');
    const ask = (path: string): Answer => answerOf(safePath.join(opened, path), opened);
    expect(['to-tracked.txt', 'to-ignored.txt', 'to-outside.txt'].map(ask)).toEqual([SHIPS, 'ignored', 'outside']);
  });

  it('judges by the project as given when the system will not resolve it, and ships nothing on that', ({ skip }) => {
    const links = LINKS ?? skip();
    const given = safePath.join(suite.getTempDir(), 'given');
    createSymlink(links, project, given, 'dir');
    const ask = (root: string, path: string): Answer => {
      resetProjectRootCaches();
      const session = installFaultFs({ within: suite.getTempDir(), faults: Array.from({ length: 8 }, (_, nth) => ({ op: 'realpath' as const, path: (at: string) => at === root, errno: 'EACCES' as const, nth: nth + 1 })) });
      try {
        return answerOf(safePath.join(root, path), root);
      } finally {
        expect(session.fired).not.toHaveLength(0);
        session.restore();
      }
    };
    expect([ask(project, 'to-tracked.txt'), ask(project, 'to-ignored.txt'), ask(given, 'to-ignored.txt')]).toEqual([SHIPS, 'ignored', 'unreadable']);
  });

  it('judges a project opened through a link when it is asked by the real path', ({ skip }) => {
    const links = LINKS ?? skip();
    const opened = safePath.join(suite.getTempDir(), 'opened-real');
    createSymlink(links, project, opened, 'dir');
    expect(['to-tracked.txt', 'to-ignored.txt', 'to-outside.txt'].map((path) => answerOf(safePath.join(project, path), opened))).toEqual([SHIPS, 'ignored', 'outside']);
  });

  /** A repository with the project in one of its folders: what a link there leads to elsewhere in it, and beyond. */
  const BELOW_TOP: Readonly<Record<string, readonly [target: string, link: Answer]>> = {
    LICENSE: ['../../LICENSE.txt', SHIPS],
    'shared.txt': ['../lib/s.txt', SHIPS],
    'folder/s.txt': ['../../lib/s.txt', SHIPS],
    'ignored.txt': ['../../hidden/t.txt', 'ignored'],
    // Nobody committed it, and the project's folder does not hold it.
    'salaries.txt': ['../../salaries.txt', 'untracked'],
    'neighbour-open.txt': ['../../../neighbour/open.txt', 'outside'],
    'neighbour-ignored.txt': ['../../../neighbour/hidden/t.txt', 'outside'],
    'neighbour-away.txt': ['../../../neighbour/away.txt', 'outside'],
  };
  /** A path the config spells out of the project's folder, and what lies on the way. */
  const BESIDE: Readonly<Record<string, Answer>> = {
    '../lib/s.txt': SHIPS,
    '../lib/l.txt': 'ignored',
    '../lib/d/t.txt': 'ignored',
    '../lib/o/c.txt': 'outside',
    '../lib/o.txt': 'outside',
  };
  it('judges a project below the top of its repository by all the repository holds', ({ skip }) => {
    const links = LINKS ?? skip();
    const base = suite.getTempDir();
    const root = safePath.join(base, 'top/packages/tool');
    const put = (path: string): void => {
      mkdirSyncReal(safePath.join(base, path, '..'), { recursive: true });
      writeFileSync(safePath.join(base, path), 'x\n');
    };
    for (const path of ['top/LICENSE.txt', 'top/hidden/t.txt', 'top/packages/lib/s.txt', 'top/packages/tool/folder/a.txt', 'neighbour/open.txt', 'neighbour/hidden/t.txt', 'away/c.txt']) put(path);
    for (const [at, [target]] of Object.entries(BELOW_TOP)) createSymlink(links, target, safePath.join(root, at), 'file');
    createSymlink(links, '../away/c.txt', safePath.join(base, 'neighbour/away.txt'), 'file');
    for (const [at, target, type] of [['l.txt', '../../hidden/t.txt', 'file'], ['d', '../../hidden', 'dir'], ['o', '../../../away', 'dir'], ['o.txt', '../../../away/c.txt', 'file']] as const) {
      createSymlink(links, target, safePath.join(base, 'top/packages/lib', at), type);
    }
    repository('neighbour', 'hidden/\n', ['open.txt', 'away.txt'], base);
    repository('top', 'hidden/\n', ['LICENSE.txt', 'packages'], base);
    put('top/salaries.txt');
    const ask = (path: string, namer: Namer): Answer => answerOf(safePath.join(root, path), root, namer);
    expect([...Object.keys(BELOW_TOP).map((path) => `${path}: ${ask(path, 'document')}`), ...Object.keys(BESIDE).map((path) => `${path}: ${ask(path, 'config')}`)])
      .toEqual([...Object.entries(BELOW_TOP).map(([path, [, answer]]) => `${path}: ${answer}`), ...Object.entries(BESIDE).map(([path, answer]) => `${path}: ${answer}`)]);
  });
});

describe('whetherShips, with no link', () => {
  const suite = setupSyncTempDirSuite('may-ship-plain');
  beforeAll(suite.beforeAll);
  beforeEach(() => {
    suite.beforeEach();
    resetProjectRootCaches();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    suite.afterEach();
  });
  afterAll(suite.afterAll);

  const git = (cwd: string, ...args: string[]): void => { gitRun.runGitOrThrow(['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd }); };
  const ask = (root: string, path: string, namer: Namer = 'document'): Answer => answerOf(safePath.join(root, path), root, namer);
  /** A committed repository of these files. */
  const committed = (name: string, files: readonly string[]): string => {
    const root = safePath.join(suite.getTempDir(), name);
    mkdirSyncReal(root);
    createGitRepo(root);
    for (const path of files) {
      mkdirSyncReal(safePath.join(root, path, '..'), { recursive: true });
      writeFileSync(safePath.join(root, path), 'x\n');
    }
    git(root, 'add', '.');
    git(root, 'commit', '-q', '-m', 'x');
    return root;
  };

  it('takes no answer from git for "not known", never for "not ignored"', () => {
    const broken = safePath.join(suite.getTempDir(), 'broken');
    mkdirSyncReal(broken);
    writeFileSync(safePath.join(broken, 'a.txt'), 'x\n');
    writeFileSync(safePath.join(broken, '.git'), 'gitdir: ../nowhere\n');
    expect(ask(broken, 'a.txt')).toBe('no-answer');
    rmSync(safePath.join(broken, '.git'));
    resetProjectRootCaches();
    expect(ask(broken, 'a.txt')).toBe(SHIPS);
  });

  it('knows nothing where git cannot be started', () => {
    const root = committed('no-git', ['a.txt']);
    vi.stubEnv('PATH', safePath.join(suite.getTempDir(), 'no-programs'));
    expect([ask(root, 'a.txt'), ask(root, 'a.txt', 'config')]).toEqual(['no-answer', SHIPS]);
  });

  it('ships what a shallow and a sparse checkout hold', () => {
    const origin = committed('origin', ['in/a.txt', 'out/b.txt']);
    git(suite.getTempDir(), 'clone', '-q', '--depth', '1', pathToFileURL(origin).href, 'shallow');
    git(origin, 'sparse-checkout', 'set', 'in');
    expect([ask(safePath.join(suite.getTempDir(), 'shallow'), 'in/a.txt'), ask(origin, 'in/a.txt')]).toEqual([SHIPS, SHIPS]);
  });

  it.each([['written apart', 'e\u0301.txt', '\u00e9.txt'], ['in another case', 'Read.txt', 'read.txt']])('ships a tracked file by the name the disk takes for it: %s', (_, made, asked) => {
    const root = committed('names', [made]);
    // A disk that keeps the two names apart has no such file.
    if (existsSync(safePath.join(root, asked))) expect(ask(root, asked)).toBe(SHIPS);
    expect(ask(root, made)).toBe(SHIPS);
  });
});
