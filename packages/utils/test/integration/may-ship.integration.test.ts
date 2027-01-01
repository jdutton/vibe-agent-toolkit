/** Whether a file's bytes may go into something shipped, in a real repository with a submodule and links. */

import { renameSync, rmSync, writeFileSync } from 'node:fs';

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { mkdirSyncReal } from '../../src/io/fs/path-io.js';
import { resetProjectRootCaches } from '../../src/io/fs/project-utils.js';
import { createSymlink, symlinkCapability } from '../../src/io/fs/symlink.js';
import * as gitRun from '../../src/io/git/git-run.js';
import { GitTracker } from '../../src/io/git/git-tracker.js';
import { shippingFindings, shippingRefusalText, type ShippingQuestion, whetherEachShips, whetherShips } from '../../src/io/git/may-ship.js';
import { safePath } from '../../src/path-core.js';
import { installFaultFs } from '../../src/testing/fault-fs.js';
import { setupSyncTempDirSuite } from '../../src/testing/temp-dir.js';
import { type Answer, answerOf, type Namer, SHIPS } from '../helpers/shipping-answer.js';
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

  it('asks git once what its index holds, and nothing more, of files the listing it was given holds', async () => {
    const gitTracker = new GitTracker(project);
    await gitTracker.initialize();
    const git = vi.spyOn(gitRun, 'runGit');
    try {
      expect(['shared/s.txt', 'untracked.txt', 'forced.key'].map((path) => answerOf(safePath.join(project, path), project, 'document', gitTracker))).toEqual([SHIPS, SHIPS, SHIPS]);
      expect(git.mock.calls.map(([args]) => args)).toEqual([['ls-files', '-s', '-z']]);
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

  it('calls an ignored file ignored where the index still holds a link of its name, with a listing and without', async ({ skip }) => {
    const links = LINKS ?? skip();
    const root = safePath.join(suite.getTempDir(), 'was-link');
    mkdirSyncReal(root);
    writeFileSync(safePath.join(root, 'a.txt'), 'x\n');
    for (const path of ['conf.key', 'open.txt']) createSymlink(links, 'a.txt', safePath.join(root, path), 'file');
    repository('was-link', '*.key\n', ['a.txt', 'conf.key', 'open.txt'], suite.getTempDir());
    for (const path of ['conf.key', 'open.txt']) {
      rmSync(safePath.join(root, path));
      writeFileSync(safePath.join(root, path), 'x\n');
    }
    const gitTracker = new GitTracker(root);
    await gitTracker.initialize();
    const answers = [undefined, gitTracker].map((tracker) => ['conf.key', 'open.txt'].map((path) => answerOf(safePath.join(root, path), root, 'document', tracker)));
    expect(answers).toEqual([['ignored', SHIPS], ['ignored', SHIPS]]);
  });

  /** What each refusal says after the path, by who named it. */
  const SAID: readonly (readonly [string, Namer, string])[] = [
    ['to-ignored.txt', 'config', 'is reached by a symbolic link that leads to hidden/t.txt, a file git ignores, so it does not ship. Name `hidden/t.txt` itself. If that path changes between installs or builds, have your build copy the file into the project and name the copy.'],
    ['to-clone.txt', 'config', 'is reached by a symbolic link that leads to clone/prod.key, in or through another repository, so it does not ship. Name `clone/prod.key` itself. If that path changes between installs or builds, have your build copy the file into the project and name the copy.'],
    ['to-ignored.txt', 'package', 'is reached by a symbolic link that leads to hidden/t.txt, a file git ignores, so it does not ship. Have your build copy the file into the project, and name the copy instead of the link.'],
    ['to-ignored.txt', 'document', 'is reached by a symbolic link that leads to hidden/t.txt, a file git ignores, so it does not ship. Remove the link. If the file is meant to ship, add `hidden/t.txt` under `files:`; a document then links to its `dest:`.'],
    ['to-ignored.txt', 'plugin', 'is reached by a symbolic link that leads to hidden/t.txt, a file git ignores, so it does not ship. Remove the link. If the file is meant to ship, add `hidden/t.txt` under `files:`; a document then links to its `dest:`.'],
    ['to-ignored.txt', 'pattern', 'is reached by a symbolic link that leads to hidden/t.txt, a file git ignores, so it does not ship. Have your build put the file itself where the link is, or narrow the pattern so it does not match the link.'],
    ['to-outside.txt', 'pattern', 'is reached by a symbolic link that leads outside the project, so it does not ship. Have your build put the file itself where the link is, or narrow the pattern so it does not match the link.'],
    ['to-outside.txt', 'config', 'is reached by a symbolic link that leads outside the project, so it does not ship. Have your build copy the file into the project, and name the copy instead of the link.'],
    ['to-outside.txt', 'document', 'is reached by a symbolic link that leads outside the project, so it does not ship. Remove the link. If the file is meant to ship, have your build copy it into the project and add the copy under `files:`; a document then links to its `dest:`.'],
    ['to-outside.txt', 'fixed', 'is reached by a symbolic link that leads outside the project, so it does not ship. Put the file itself where the link is.'],
    ['to-ignored.txt', 'fixed', 'is reached by a symbolic link that leads to hidden/t.txt, a file git ignores, so it does not ship. Put the file itself where the link is.'],
    ['folder-outside/c.txt', 'fixed', 'is reached by a symbolic link that leads outside the project, so it does not ship. The link is the folder `folder-outside`. Use the real path, or put the whole folder where the link is.'],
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
