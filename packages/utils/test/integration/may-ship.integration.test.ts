/** Whether a file's bytes may go into something shipped, in a real repository with a submodule and links. */

import { existsSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { mkdirSyncReal, normalizedTmpdir } from '../../src/io/fs/path-io.js';
import { resetProjectRootCaches } from '../../src/io/fs/project-utils.js';
import { createSymlink, symlinkCapability } from '../../src/io/fs/symlink.js';
import * as gitRun from '../../src/io/git/git-run.js';
import { GitTracker } from '../../src/io/git/git-tracker.js';
import { shippingFindings, shippingRefusalText, type ShippingQuestion, type ShippingRefusal, whetherEachShips, whetherShips } from '../../src/io/git/may-ship.js';
import { safePath, toForwardSlash } from '../../src/path-core.js';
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
  'to-loose': 'loose',
  'folder-ignored': 'hidden',
  'folder-outside': '../outside',
  // Itself ignored, and what it leads to is not.
  'hidden/back.txt': '../shared/s.txt',
  'hidden/away.txt': '../../outside/c.txt',
  'to-git.txt': '.git/config.txt',
  'to-outside-git.txt': '../outside/r/.git/config.txt',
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
  'node_modules/@acme/api': '../../packages/api',
  'packages/api/keys': '../../hidden',
  'node_modules/self': '..',
  'node_modules/z': '../hidden/node_modules/z.key',
  'node_modules/k': '../hidden/k',
  // What a build makes.
  local: 'hidden',
  'dist/config.txt': '../secrets/key.key',
  'dist/latest': 'v2',
};

const SHIPS = 'ships';
type Answer = ShippingRefusal['why'] | typeof SHIPS;

/** What each path answers named by a document, and by the config where that differs. */
const ANSWERS: Readonly<Record<string, readonly [Answer, Answer?]>> = {
  'shared/s.txt': [SHIPS],
  'untracked.txt': [SHIPS],
  'gone.txt': [SHIPS],
  'to-nothing.txt': [SHIPS],
  'to-tracked.txt': [SHIPS],
  'to-untracked.txt': [SHIPS],
  'folder/s.txt': [SHIPS],
  'to-ignored.txt': ['ignored'],
  'to-a-link.txt': ['ignored'],
  'folder-ignored/t.txt': ['ignored'],
  'to-outside.txt': ['outside'],
  'folder-outside/c.txt': ['outside'],
  // Read as the system reads it: past `inner`, `..` is the folder above `shared/in`. Windows drops both names first.
  'climbs.txt': [process.platform === 'win32' ? SHIPS : 'ignored'],
  // A path with no link ships when the config names it; one a document names is judged by the repository that holds it.
  'hidden/t.txt': ['ignored', SHIPS],
  'vend/pub.txt': [SHIPS],
  'vend/deep/d.txt': [SHIPS],
  'vend/private.txt': ['ignored', SHIPS],
  'vend/prod.key': ['untracked', SHIPS],
  // Its own repository says nothing of it, and the project ignores it.
  'nested/file.txt': ['ignored', SHIPS],
  // The clone does not ignore it, and the project does.
  'clone/prod.key': ['ignored', SHIPS],
  'clone/loose.txt': ['untracked', SHIPS],
  'clone/r.txt': [SHIPS],
  '../outside/c.txt': ['outside', SHIPS],
  // No link leads from one repository into another.
  'to-submodule-tracked.txt': ['repository'],
  'to-submodule-ignored.txt': ['repository'],
  'to-submodule-untracked.txt': ['repository'],
  'to-deep.txt': ['repository'],
  'to-clone.txt': ['repository'],
  'to-clone-tracked.txt': ['repository'],
  // An ignored link: a document names what others do not have, and what the config names through one is judged by its end.
  'hidden/back.txt': ['ignored-link', SHIPS],
  'hidden/away.txt': ['outside'],
  'hidden/again.txt': ['ignored'],
  'node_modules/lib/ok.txt': ['ignored-link', SHIPS],
  'node_modules/lib/dist/cli.txt': ['ignored'],
  'node_modules/lib/secret.txt': ['ignored'],
  'node_modules/lib/away.txt': ['outside'],
  'node_modules/foo/x.txt': ['ignored'],
  'node_modules/bar/t.txt': ['ignored'],
  // The only file of an ignored folder, through each kind of link.
  'node_modules/@acme/api/conf/c.txt': ['ignored'],
  'node_modules/@acme/api/keys/t.txt': ['ignored'],
  'node_modules/self/conf/c.txt': ['ignored'],
  'node_modules/z': ['ignored'],
  'node_modules/k/k.txt': ['ignored'],
  'local/t.txt': ['ignored'],
  'dist/config.txt': ['ignored'],
  'dist/latest/a.txt': ['ignored'],
  // Tracked before it was ignored: the project holds it.
  'forced.key': [SHIPS],
  'to-forced.txt': [SHIPS],
  // Nothing git keeps to itself is content, whoever names it, and git does not call it ignored.
  '.git/config.txt': ['git'],
  'to-git.txt': ['git'],
  'to-outside-git.txt': ['git'],
  'node_modules/self/.git/config.txt': ['git'],
};

type Namer = ShippingQuestion['namedBy'];

/** The one word for what `path` answers. */
function answerOf(path: string, projectRoot: string, namer: Namer = 'document', gitTracker?: GitTracker): Answer {
  const answer = whetherShips(path, { projectRoot, namedBy: namer, gitTracker });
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
    for (const path of ['shared/s.txt', 'hidden/t.txt', 'untracked.txt', 'vend/pub.txt', 'vend/private.txt', 'nested/file.txt', '../outside/c.txt', 'lib/ok.txt', 'lib/package.json', 'lib/dist/cli.txt', 'node_modules/.store/foo/x.txt', 'hidden/t2.txt', 'shared/in/i.txt', 'vend/deep/d.txt', 'forced.key', 'by-name.key', 'clone/r.txt', 'packages/api/ok.txt', 'packages/api/conf/c.txt', 'conf/c.txt', 'hidden/node_modules/z.key', 'hidden/k/k.txt', 'secrets/key.key', 'dist/v2/a.txt', 'loose/l.txt']) write(path);
    for (const [at, target] of Object.entries(LINKED)) {
      mkdirSyncReal(safePath.join(project, at, '..'), { recursive: true });
      createSymlink(LINKS, target, safePath.join(project, at), /\.(?:txt|key)$/.test(target) ? 'file' : 'dir');
    }
    repository('vend/deep', '', ['d.txt']);
    repository('vend', 'private.*\n', ['pub.txt', 'deep']);
    // A repository its own ignore rules say nothing of, in a folder the one around it ignores.
    repository('nested', '', []);
    repository('clone', '', ['r.txt']);
    repository('.', 'hidden/\nnested/\nnode_modules/\ndist/\nconf/\nlocal\n*.key\n', ['shared', 'packages/api/ok.txt', 'packages/api/keys', 'lib/ok.txt', 'lib/package.json', 'lib/secret.txt', 'lib/away.txt', 'forced.key', 'vend', ...Object.keys(LINKED).filter((path) => !/^(?:hidden|lib|node_modules|packages|dist)\/|^local$/.test(path))]);
    for (const path of ['.git/config.txt', '../outside/r/.git/config.txt', 'clone/prod.key', 'clone/loose.txt', 'vend/prod.key']) write(path);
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

  it('asks git for one listing of a repository, and once about every path that is in none', () => {
    const git = vi.spyOn(gitRun, 'runGit');
    const ends = Array.from({ length: 150 }, (_, nth) => `hidden/many/${String(nth)}.txt`);
    try {
      for (const path of ends) write(path);
      for (const path of ['to-tracked.txt', 'folder/s.txt', 'lib/ok.txt', 'untracked.txt', 'to-untracked.txt']) answerOf(safePath.join(project, path), project);
      expect(git.mock.calls).toHaveLength(1);
      const question: ShippingQuestion = { projectRoot: project, namedBy: 'pattern' };
      const each = (): unknown[] => whetherEachShips(ends.map((path) => safePath.join(project, path.replace('hidden', 'folder-ignored'))), question).map((answer) => ('why' in answer ? answer.why : SHIPS));
      expect(new Set(each())).toEqual(new Set(['ignored']));
      expect(each()).toHaveLength(150);
      expect(git.mock.calls.map(([args]) => args[0])).toEqual(['ls-files', 'check-ignore']);
    } finally {
      git.mockRestore();
      rmSync(safePath.join(project, 'hidden/many'), { recursive: true });
    }
  });

  it('asks git nothing of a file the listing it was given holds', async () => {
    const gitTracker = new GitTracker(project);
    await gitTracker.initialize();
    const git = vi.spyOn(gitRun, 'runGit');
    try {
      expect(['shared/s.txt', 'untracked.txt', 'forced.key'].map((path) => answerOf(safePath.join(project, path), project, 'document', gitTracker))).toEqual([SHIPS, SHIPS, SHIPS]);
      expect(git.mock.calls).toEqual([]);
    } finally {
      git.mockRestore();
    }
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

  it('calls an ignored file ignored where the index still holds a folder of its name', ({ skip }) => {
    const links = LINKS ?? skip();
    const root = safePath.join(suite.getTempDir(), 'replaced');
    mkdirSyncReal(safePath.join(root, 'swapped'), { recursive: true });
    writeFileSync(safePath.join(root, 'swapped/x.txt'), 'x\n');
    createSymlink(links, 'swapped', safePath.join(root, 'link.txt'), 'file');
    repository('replaced', '/swapped\n', ['swapped/x.txt', 'link.txt'], suite.getTempDir());
    rmSync(safePath.join(root, 'swapped'), { recursive: true });
    writeFileSync(safePath.join(root, 'swapped'), 'x\n');
    expect(['swapped', 'link.txt'].map((path) => answerOf(safePath.join(root, path), root))).toEqual(['ignored', 'ignored']);
  });

  /** What each refusal says after the path, by who named it. */
  const SAID: readonly (readonly [string, Namer, string])[] = [
    ['to-ignored.txt', 'config', 'is reached by a symbolic link that leads to hidden/t.txt, a file git ignores, so it does not ship. Name `hidden/t.txt` itself. If that path changes between installs or builds, have your build copy the file into the project and name the copy.'],
    ['to-clone.txt', 'config', 'is reached by a symbolic link that leads to clone/prod.key, in or through another repository, so it does not ship. Name `clone/prod.key` itself. If that path changes between installs or builds, have your build copy the file into the project and name the copy.'],
    ['to-ignored.txt', 'document', 'is reached by a symbolic link that leads to hidden/t.txt, a file git ignores, so it does not ship. Remove the link. If the file is meant to ship, add `hidden/t.txt` under `files:`; a document then links to its `dest:`.'],
    ['to-ignored.txt', 'plugin', 'is reached by a symbolic link that leads to hidden/t.txt, a file git ignores, so it does not ship. Remove the link. If the file is meant to ship, add `hidden/t.txt` under `files:`; a document then links to its `dest:`.'],
    ['to-ignored.txt', 'pattern', 'is reached by a symbolic link that leads to hidden/t.txt, a file git ignores, so it does not ship. Have your build put the file itself where the link is, or narrow the pattern so it does not match the link.'],
    ['to-outside.txt', 'pattern', 'is reached by a symbolic link that leads outside the project, so it does not ship. Have your build put the file itself where the link is, or narrow the pattern so it does not match the link.'],
    ['to-outside.txt', 'config', 'is reached by a symbolic link that leads outside the project, so it does not ship. Have your build copy the file into the project, and name the copy instead of the link.'],
    ['to-outside.txt', 'document', 'is reached by a symbolic link that leads outside the project, so it does not ship. Remove the link. If the file is meant to ship, have your build copy it into the project and add the copy under `files:`; a document then links to its `dest:`.'],
    ['to-outside.txt', 'fixed', 'is reached by a symbolic link that leads outside the project, so it does not ship. Put the file itself where the link is.'],
    ['to-ignored.txt', 'fixed', 'is reached by a symbolic link that leads to hidden/t.txt, a file git ignores, so it does not ship. Put the file itself where the link is.'],
    ['folder-ignored', 'source', 'is reached by a symbolic link that leads to hidden, a folder git tracks no file in, so it does not ship. Point `source:` at a folder whose files are committed.'],
    ['hidden/t.txt', 'document', 'is a file git ignores, so it does not ship. Add it under `files:` and link to its `dest:`, or remove the link.'],
    ['vend/prod.key', 'document', "is a file that is not in git, nor among this project's own, so it does not ship. Add it to git in `vend`."],
    ['hidden/back.txt', 'document', 'is reached by a symbolic link that git ignores, which nobody else has, so it does not ship. Link to `shared/s.txt` itself.'],
    ['to-git.txt', 'config', "is reached by a symbolic link that leads to .git/config.txt, one of git's own files, so it does not ship. Git's own files never ship. Remove the entry that names it."],
    ['to-outside-git.txt', 'config', "is reached by a symbolic link that leads outside the project, to one of git's own files, so it does not ship. Git's own files never ship. Remove the entry that names it."],
    ['.git/config.txt', 'document', "is one of git's own files, so it does not ship. Git's own files never ship. Remove the link to it."],
  ];
  it('says where a link leads in the project, not where one leads outside it, and what to do', () => {
    expect(SAID.map(([path, namedBy]) => {
      const answer = whetherShips(safePath.join(project, path), { projectRoot: project, namedBy });
      return [path, namedBy, 'why' in answer ? shippingRefusalText(answer, project) : SHIPS];
    })).toEqual(SAID);
  });

  it("says one thing of a folder of git's own, and one of many files through a link", () => {
    const folders = ['.git', 'clone/.git'];
    const many = Array.from({ length: 6 }, (_, nth) => `node_modules/bar/more/${String(nth)}.txt`);
    for (const path of many) write(path);
    const said = (paths: readonly string[], namedBy: Namer): unknown[] => {
      const files = paths.map((path) => safePath.join(project, path));
      const refused = whetherEachShips(files, { projectRoot: project, namedBy }).flatMap((answer, at) => ('why' in answer ? [{ path: files[at] ?? '', refusal: answer }] : []));
      return shippingFindings(refused, project).map(({ path, text }) => [safePath.relative(project, path), text]);
    };
    try {
      const gits = folders.flatMap((folder) => [`${folder}/HEAD`, `${folder}/config`, `${folder}/refs/heads/x`]);
      const own = (remedy: string): unknown => folders.map((folder) => [folder, `is git's own, so it does not ship. Git's own files never ship. ${remedy}`]);
      expect(said(gits, 'pattern')).toEqual(own('Narrow the pattern so it does not match it.'));
      expect(said(gits, 'plugin')).toEqual(own("Leave it out with the plugin's `exclude:`."));
      // A file named by itself is named.
      expect(said(['.git/config.txt'], 'config')).toEqual([['.git/config.txt', expect.stringContaining('Remove the entry that names it.')]]);
      expect(said([...many, 'to-ignored.txt'], 'pattern')).toEqual([
        [many[0], expect.stringMatching(/leads to hidden\/more\/0\.txt, .* The same goes for 5 more files through the link node_modules\/bar\.$/)],
        ['to-ignored.txt', expect.stringContaining('hidden/t.txt')],
      ]);
      expect(said(many.slice(1), 'pattern')).toHaveLength(5);
    } finally {
      rmSync(safePath.join(project, 'hidden/more'), { recursive: true });
    }
  });

  it("ships a plugin's linked folder when git tracks a file in it", () => {
    const ask = (path: string): Answer => answerOf(safePath.join(project, path), project, 'source');
    expect(['folder', 'folder-ignored', 'folder-outside', 'node_modules/lib', 'hidden', 'to-loose'].map(ask)).toEqual([SHIPS, 'ignored', 'outside', SHIPS, SHIPS, 'untracked']);
  });

  it('gives the file to read: where the links lead, or the path itself with none', () => {
    const from = (path: string): unknown => whetherShips(safePath.join(project, path), { projectRoot: project, namedBy: 'document' });
    expect([from('folder/s.txt'), from('shared/s.txt'), from('gone.txt')]).toEqual(['shared/s.txt', 'shared/s.txt', 'gone.txt'].map((path) => ({ from: safePath.join(project, path) })));
  });

  it('refuses what a submodule holds without its repository, and has an answer about every other path asked with it', () => {
    const kept = safePath.join(suite.getTempDir(), 'vend-git');
    renameSync(safePath.join(project, 'vend/.git'), kept);
    try {
      const answers = whetherEachShips(['to-ignored.txt', 'to-submodule-tracked.txt', 'vend/pub.txt', 'vend/deep/d.txt', 'hidden/t.txt'].map((path) => safePath.join(project, path)), { projectRoot: project, namedBy: 'document' });
      expect(answers.map((answer) => ('why' in answer ? answer.why : SHIPS))).toEqual(['ignored', 'submodule', 'submodule', 'submodule', 'ignored']);
    } finally {
      renameSync(kept, safePath.join(project, 'vend/.git'));
    }
  });

  it('shows no path outside the project of a file there that git gave no answer about', () => {
    const session = installFaultFs({ within: suite.getTempDir(), faults: Array.from({ length: 8 }, () => ({ op: 'lstat' as const, path: (at: string) => at.endsWith('/outside/.git'), errno: 'EACCES' as const })) });
    try {
      const answer = whetherShips(safePath.join(project, 'to-outside.txt'), { projectRoot: project, namedBy: 'config' });
      expect('why' in answer && shippingRefusalText(answer, project)).toBe('is reached by a symbolic link that leads outside the project, to a file git gave no answer about, so it does not ship. Have your build copy the file into the project, and name the copy instead of the link.');
      expect(session.fired).not.toHaveLength(0);
    } finally {
      session.restore();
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

function git(cwd: string, ...args: string[]): void {
  gitRun.runGitOrThrow(['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd });
}

/** How many entries of maps and sets are walked in `run`: work that grows with what is held, and not with what is looked up. */
function entriesRead(run: () => unknown): number {
  let read = 0;
  const restore = [new Map().entries(), new Set().values()].map((iterator) => {
    const prototype = Object.getPrototypeOf(iterator) as { next: () => unknown };
    const { next } = prototype;
    prototype.next = function counted(this: unknown) {
      read += 1;
      return next.call(this);
    };
    return () => { prototype.next = next; };
  });
  try {
    run();
  } finally {
    for (const each of restore) each();
  }
  return read;
}

/** A repository on a temp path with no link and no short name on it, with an ignored folder and a junction to that. */
function withJunction(judge: (root: string) => void): void {
  const base = mkdtempSync(safePath.join(normalizedTmpdir(), 'may-ship-'));
  try {
    const root = safePath.join(base, 'project');
    mkdirSyncReal(root);
    createGitRepo(root);
    writeFileSync(safePath.join(root, '.gitignore'), 'hidden/\nlinked\n');
    mkdirSyncReal(safePath.join(root, 'hidden'));
    for (const path of ['a.txt', 'hidden/t.txt']) writeFileSync(safePath.join(root, path), 'x\n');
    git(root, 'add', '.');
    // eslint-disable-next-line local/no-bare-symlink-in-tests -- a junction needs no privilege, so no Windows host is out of scope
    symlinkSync(safePath.join(root, 'hidden'), safePath.join(root, 'linked'), 'junction');
    judge(root);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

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

  const ask = (root: string, path: string, namer: Namer = 'document'): Answer => answerOf(safePath.join(root, path), root, namer);
  /** A committed repository of these files. */
  const committed = (name: string, files: readonly string[]): string => {
    const root = safePath.join(suite.getTempDir(), name);
    mkdirSyncReal(root, { recursive: true });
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

  /** What is asked by a name the disk takes for another, as [made, tracked, asked]. */
  const E_APART = `e${String.fromCodePoint(0x301)}`;
  const E_ONE = String.fromCodePoint(0xe9);
  it.each([['written apart', `${E_APART}.key`, `${E_ONE}.key`], ['in another case', 'Read.key', 'read.key']])('ships a tracked file by the name the disk takes for it: %s', (_, made, asked) => {
    const root = committed('names', ['first.txt']);
    writeFileSync(safePath.join(root, '.gitignore'), `*.key\nhidden/\n${E_ONE}/\n`);
    writeFileSync(safePath.join(root, made), 'x\n');
    git(root, 'add', '-f', made);
    git(root, 'commit', '-q', '-m', 'x');
    expect(ask(root, made)).toBe(SHIPS);
    // A disk that keeps the two names apart has no such file.
    if (!existsSync(safePath.join(root, asked))) return;
    expect(ask(root, asked)).toBe(SHIPS);
    // Renamed on disk alone, git still lists it by its first name.
    renameSync(safePath.join(root, made), safePath.join(root, asked));
    resetProjectRootCaches();
    expect([ask(root, asked), ask(root, made)]).toEqual([SHIPS, SHIPS]);
  });

  it("refuses an ignored file by another letter case where git's own setting keeps the two apart", ({ skip }) => {
    const root = committed('apart', ['first.txt']);
    git(root, 'config', 'core.ignorecase', 'false');
    for (const [name, text] of [['.gitignore', 'secret.txt\n'], ['secret.txt', 'x\n']] as const) writeFileSync(safePath.join(root, name), text);
    if (!existsSync(safePath.join(root, 'SECRET.txt'))) skip('this disk keeps the two names apart');
    expect([ask(root, 'secret.txt'), ask(root, 'SECRET.txt')]).toEqual(['ignored', 'ignored']);
  });

  it('refuses an ignored file beside a tracked one of its name in another case, where the disk keeps both', ({ skip }) => {
    const root = committed('both', ['Config.txt']);
    if (existsSync(safePath.join(root, 'config.txt'))) skip('this disk takes the two names for one file');
    for (const [name, text] of [['.gitignore', 'config.txt\n'], ['config.txt', 'x\n']] as const) writeFileSync(safePath.join(root, name), text);
    expect([ask(root, 'Config.txt'), ask(root, 'config.txt')]).toEqual([SHIPS, 'ignored']);
  });

  it('refuses a file beside the project that nobody committed, though a listing of the whole repository holds it', async () => {
    const top = committed('whole', ['packages/tool/a.txt', 'packages/lib/s.txt']);
    writeFileSync(safePath.join(top, 'loose.txt'), 'x\n');
    const gitTracker = new GitTracker(top);
    await gitTracker.initialize();
    const root = safePath.join(top, 'packages/tool');
    expect(['packages/tool/a.txt', 'packages/lib/s.txt', 'loose.txt'].map((path) => answerOf(safePath.join(top, path), root, 'document', gitTracker))).toEqual([SHIPS, SHIPS, 'untracked']);
  });

  it("ships the repository's file beside a project that was opened through a link", ({ skip }) => {
    const links = LINKS ?? skip();
    const top = committed('real', ['packages/tool/a.txt', 'packages/lib/s.txt']);
    const opened = safePath.join(suite.getTempDir(), 'opened');
    createSymlink(links, top, opened, 'dir');
    expect(answerOf(safePath.join(opened, 'packages/lib/s.txt'), safePath.join(opened, 'packages/tool'))).toBe(SHIPS);
  });

  it('judges no link the project was opened through, though it is an ignored one of its own repository', () => {
    const top = committed('through', ['packages/tool/a.txt', 'packages/lib/s.txt']);
    writeFileSync(safePath.join(top, '.gitignore'), 'current\n');
    // eslint-disable-next-line local/no-bare-symlink-in-tests -- a junction needs no privilege, so no Windows host is out of scope
    symlinkSync(safePath.join(top, 'packages'), safePath.join(top, 'current'), 'junction');
    const file = safePath.join(top, 'current/lib/s.txt');
    expect(answerOf(file, safePath.join(top, 'current/tool'))).toBe(SHIPS);
    // Not opened through it, nobody else has the link.
    expect(answerOf(file, safePath.join(top, 'packages/tool'))).toBe('ignored-link');
  });

  it('refuses an ignored file by any name the disk takes for it, the folders above the project included', () => {
    const root = committed('Names', ['first.txt']);
    writeFileSync(safePath.join(root, '.gitignore'), `hidden/\n${E_ONE}/\n`);
    for (const folder of ['hidden', E_APART]) {
      mkdirSyncReal(safePath.join(root, folder));
      writeFileSync(safePath.join(root, folder, 'T.txt'), 'x\n');
    }
    const above = safePath.join(suite.getTempDir(), 'nAMES');
    const spelled = [[root, 'hidden/T.txt'], [root, `${E_APART}/T.txt`], [root, 'HIDDEN/t.TXT'], [root, `${E_ONE}/t.txt`], [above, 'hidden/T.txt']] as const;
    const there = spelled.filter(([folder, path]) => existsSync(safePath.join(folder, path)));
    // A disk that keeps the two Unicode forms apart has two folders, and git ignores only the one its pattern is written in.
    const isOneFolder = existsSync(safePath.join(root, E_ONE));
    expect(there.map(([folder, path]) => answerOf(safePath.join(folder, path), root)))
      .toEqual(there.map(([, path]) => (path.includes(E_APART) && !isOneFolder ? SHIPS : 'ignored')));
  });

  it('judges a link between plain folders and repositories by where each end is', ({ skip }) => {
    const links = LINKS ?? skip();
    const base = suite.getTempDir();
    committed('plain/a', ['a.txt']);
    committed('plain/b', ['b.txt']);
    const plain = safePath.join(base, 'plain');
    writeFileSync(safePath.join(plain, 'a/.git/info/exclude'), 'secret.txt\n');
    for (const path of ['plain/a/secret.txt', 'plain/own.txt', 'plain/skills/s.txt', 'away.txt']) {
      mkdirSyncReal(safePath.join(base, path, '..'), { recursive: true });
      writeFileSync(safePath.join(base, path), 'x\n');
    }
    for (const [at, target, type] of [['b/l.txt', '../a/a.txt', 'file'], ['p.txt', 'a/secret.txt', 'file'], ['in.txt', 'own.txt', 'file'], ['out.txt', '../away.txt', 'file'], ['source', 'skills', 'dir'], ['beyond', '..', 'dir']] as const) {
      createSymlink(links, target, safePath.join(plain, at), type);
    }
    expect(['b/l.txt', 'p.txt', 'in.txt', 'out.txt'].map((path) => ask(plain, path, 'config'))).toEqual(['repository', 'repository', SHIPS, 'outside']);
    expect(['source', 'beyond'].map((path) => ask(plain, path, 'source'))).toEqual([SHIPS, 'outside']);
  });

  it("asks the project's repository first and none above it, then each on the way to the file", ({ skip }) => {
    const links = LINKS ?? skip();
    // The project itself sits in a folder the repository around it ignores, as a worktree often does.
    committed('top', ['t.txt']);
    writeFileSync(safePath.join(suite.getTempDir(), 'top/.gitignore'), 'work/\n');
    const other = committed('other', ['a.txt']);
    committed('top/work/beside', ['b.txt']);
    const root = committed('top/work/project', ['a.txt']);
    for (const [name, file] of [['private/c', 'n.txt'], ['private/c/deep', 'd.txt'], ['open/o', 'o.txt'], ['open/o/in/x', 'x.txt']] as const) committed(`top/work/project/${name}`, [file]);
    writeFileSync(safePath.join(root, 'open/o/.gitignore'), 'in/\n');
    writeFileSync(safePath.join(root, '.gitignore'), 'private/\n.wt/\nmods/\n');
    git(root, 'worktree', 'add', '-q', '.wt/w');
    git(root, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', '-f', pathToFileURL(other).href, 'mods/m');
    for (const [at, target] of [['private/c/l.txt', 'n.txt'], ['.wt/w/l.txt', 'a.txt'], ['mods/m/l.txt', 'a.txt'], ['l.txt', 'a.txt']] as const) createSymlink(links, target, safePath.join(root, at), 'file');
    resetProjectRootCaches();
    const expected: Readonly<Record<string, readonly [document: Answer, config: Answer]>> = {
      'a.txt': [SHIPS, SHIPS],
      'l.txt': [SHIPS, SHIPS],
      // What the config names by the file's own path ships, wherever it is.
      'private/c/n.txt': ['ignored', SHIPS],
      'private/c/l.txt': ['ignored', 'ignored'],
      'private/c/deep/d.txt': ['ignored', SHIPS],
      '.wt/w/a.txt': ['ignored', SHIPS],
      '.wt/w/l.txt': ['ignored', 'ignored'],
      'open/o/o.txt': [SHIPS, SHIPS],
      'open/o/in/x/x.txt': ['ignored', SHIPS],
      // A submodule is the project's own content, whatever pattern its folder matches.
      'mods/m/a.txt': [SHIPS, SHIPS],
      'mods/m/l.txt': [SHIPS, SHIPS],
      // Only a repository above the project's own ignores this one, and that is not asked.
      '../beside/b.txt': [SHIPS, SHIPS],
    };
    expect(Object.fromEntries(Object.keys(expected).map((path) => [path, [ask(root, path), ask(root, path, 'config')]]))).toEqual(expected);

    resetProjectRootCaches();
    const calls = vi.spyOn(gitRun, 'runGit');
    try {
      for (const path of ['private/c/n.txt', 'private/c/l.txt', 'private/c/n.txt']) ask(root, path);
      // The clone is never asked: the project's repository has answered.
      expect(calls.mock.calls.map(([args, options]) => [args[0], safePath.relative(root, options?.cwd ?? '')])).toEqual([['ls-files', ''], ['check-ignore', ''], ['check-ignore', '']]);
    } finally {
      calls.mockRestore();
    }
  });

  /** Each answer without a listing made before, and with one. */
  const bothWays = async (root: string, paths: readonly string[]): Promise<Answer[][]> => {
    const gitTracker = new GitTracker(root);
    await gitTracker.initialize();
    return [undefined, gitTracker].map((tracker) => paths.map((path) => answerOf(safePath.join(root, path), root, 'document', tracker)));
  };

  it('ships what the project tracks where a stray `.git` makes a repository of its folder', async () => {
    const root = committed('stray', ['lib/a.md', 'lib/in/b.md']);
    createGitRepo(safePath.join(root, 'lib'));
    writeFileSync(safePath.join(root, 'lib/.git/info/exclude'), 'secret.md\n');
    for (const path of ['lib/loose.md', 'lib/secret.md']) writeFileSync(safePath.join(root, path), 'x\n');
    const expected: readonly Answer[] = [SHIPS, SHIPS, 'untracked', 'ignored'];
    expect(await bothWays(root, ['lib/a.md', 'lib/in/b.md', 'lib/loose.md', 'lib/secret.md'])).toEqual([expected, expected]);
  });

  it('says of a submodule without its repository what to do, and either way then ships its file', async () => {
    const other = committed('other', ['pub.md']);
    const root = committed('holds', ['a.md']);
    git(root, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', pathToFileURL(other).href, 'vend');
    git(root, 'commit', '-q', '-m', 'x');
    const lose = (): void => {
      rmSync(safePath.join(root, 'vend/.git'));
      resetProjectRootCaches();
    };
    const answer = async (): Promise<Answer[][]> => {
      resetProjectRootCaches();
      return bothWays(root, ['vend/pub.md']);
    };
    lose();
    expect(await answer()).toEqual([['submodule'], ['submodule']]);
    const refusal = whetherShips(safePath.join(root, 'vend/pub.md'), { projectRoot: root, namedBy: 'document' });
    expect('why' in refusal && shippingRefusalText(refusal, root)).toBe('is a file of a submodule whose own repository is not there, so it does not ship. Run `git submodule update --init vend`. If its files are now this project\'s own, run `git rm --cached vend`, then `git add vend`.');
    git(root, 'submodule', '--quiet', 'update', '--init', 'vend');
    expect(await answer()).toEqual([[SHIPS], [SHIPS]]);
    lose();
    git(root, 'rm', '-q', '--cached', 'vend');
    git(root, 'add', 'vend');
    expect(await answer()).toEqual([[SHIPS], [SHIPS]]);
  });

  it('judges no link on the way to the project, whichever way a path or the text of a link goes there', () => {
    const root = committed('real/project', ['shared/s.txt', 'hidden/t.txt', '.gitignore']);
    writeFileSync(safePath.join(root, '.gitignore'), 'hidden/\n');
    git(root, 'rm', '-q', '--cached', 'hidden/t.txt');
    const alias = safePath.join(suite.getTempDir(), 'alias');
    // eslint-disable-next-line local/no-bare-symlink-in-tests -- a junction needs no privilege, so no Windows host is out of scope
    symlinkSync(safePath.join(suite.getTempDir(), 'real'), alias, 'junction');
    const spelled = [root, safePath.join(alias, 'project')];
    // A junction's text is absolute, whatever made it.
    for (const [nth, project] of spelled.entries()) {
      // eslint-disable-next-line local/no-bare-symlink-in-tests -- as above
      for (const folder of ['shared', 'hidden']) symlinkSync(safePath.join(project, folder), safePath.join(root, `${folder}-${String(nth)}`), 'junction');
    }
    resetProjectRootCaches();
    const paths: Readonly<Record<string, Answer>> = { 'shared/s.txt': SHIPS, 'shared-0/s.txt': SHIPS, 'shared-1/s.txt': SHIPS, 'hidden-0/t.txt': 'ignored', 'hidden-1/t.txt': 'ignored' };
    for (const project of spelled) {
      for (const from of spelled) expect(Object.fromEntries(Object.keys(paths).map((path) => [path, answerOf(safePath.join(from, path), project)]))).toEqual(paths);
    }
  });

  it('reads the listing of a repository once, however many files are asked about', () => {
    const root = committed('large', Array.from({ length: 400 }, (_, nth) => `docs/${String(nth % 20)}/${String(nth)}.md`));
    writeFileSync(safePath.join(root, '.gitignore'), 'hidden/\n');
    mkdirSyncReal(safePath.join(root, 'hidden'));
    const hidden = Array.from({ length: 210 }, (_, nth) => safePath.join(root, 'hidden', `${String(nth)}.txt`));
    for (const path of hidden) writeFileSync(path, 'x\n');
    resetProjectRootCaches();
    const question: ShippingQuestion = { projectRoot: root, namedBy: 'document' };
    const few = entriesRead(() => whetherEachShips(hidden.slice(0, 10), question));
    const many = entriesRead(() => whetherEachShips(hidden.slice(10), question));
    expect(few).toBeGreaterThan(400);
    // Asked of 200 more, not one more reading of the 400.
    expect(many / 200).toBeLessThan(20);
  });

  it('knows nothing of a file whose repository is in one git cannot read', () => {
    const root = committed('outer', ['a.txt']);
    committed('outer/mid', ['m.txt']);
    committed('outer/mid/in', ['i.txt']);
    writeFileSync(safePath.join(root, 'mid/.git/config'), '[broken\n');
    resetProjectRootCaches();
    expect([ask(root, 'mid/in/i.txt'), ask(root, 'a.txt')]).toEqual(['no-answer', SHIPS]);
  });

  /** Each file by each spelling of the project's folder, for a project named by each. */
  const bySpelling = (spelled: readonly string[]): Answer[][] => spelled.map((project) => spelled.flatMap((folder) => ['a.txt', 'hidden/t.txt', 'linked/t.txt'].map((path) => answerOf(safePath.join(folder, path), project))));
  const ALIKE: readonly Answer[] = [SHIPS, 'ignored', 'ignored'];

  it.runIf(process.platform === 'win32')('judges a junction as a link, and a file by either case of the drive', () => {
    withJunction((root) => {
      expect(['a.txt', 'hidden/t.txt', 'linked/t.txt'].map((path) => ask(root, path, 'config'))).toEqual([SHIPS, SHIPS, 'ignored']);
      const otherDrive = root.replace(/^[a-z]/i, (drive) => (drive === drive.toUpperCase() ? drive.toLowerCase() : drive.toUpperCase()));
      expect(otherDrive).not.toBe(root);
      expect(bySpelling([root, otherDrive])).toEqual([[...ALIKE, ...ALIKE], [...ALIKE, ...ALIKE]]);
    });
  });

  it.runIf(process.platform === 'win32')('judges a file by the short name of a folder above it', ({ skip }) => {
    // The temp folder as the system gives it: on a CI runner its user's folder is `RUNNER~1`.
    // eslint-disable-next-line local/no-os-tmpdir -- the short name is the case
    const given = toForwardSlash(tmpdir());
    if (!given.includes('~')) skip('the temp folder is given by no short name here');
    withJunction((root) => {
      const short = safePath.join(given, safePath.relative(normalizedTmpdir(), root));
      expect(short).not.toBe(root);
      expect(bySpelling([root, short])).toEqual([[...ALIKE, ...ALIKE], [...ALIKE, ...ALIKE]]);
    });
  });

  it('knows nothing of what a link leads to where git cannot be started', ({ skip }) => {
    const links = LINKS ?? skip();
    const root = committed('no-git-link', ['a.txt']);
    createSymlink(links, 'a.txt', safePath.join(root, 'l.txt'), 'file');
    vi.stubEnv('PATH', safePath.join(suite.getTempDir(), 'no-programs'));
    expect([ask(root, 'a.txt', 'config'), ask(root, 'l.txt', 'config')]).toEqual([SHIPS, 'no-answer']);
  });
});
