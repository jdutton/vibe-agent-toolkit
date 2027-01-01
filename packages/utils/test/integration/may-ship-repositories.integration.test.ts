/** Whether a file's bytes may go into something shipped, in the repository each case makes for itself. */

import { existsSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { mkdirSyncReal, normalizedTmpdir } from '../../src/io/fs/path-io.js';
import { resetProjectRootCaches } from '../../src/io/fs/project-utils.js';
import { createSymlink, symlinkCapability } from '../../src/io/fs/symlink.js';
import * as collision from '../../src/io/git/git-case-collision.js';
import * as gitRun from '../../src/io/git/git-run.js';
import { GitTracker } from '../../src/io/git/git-tracker.js';
import { shippingRefusalText, type ShippingQuestion, whetherEachShips, whetherShips } from '../../src/io/git/may-ship.js';
import { safePath, toForwardSlash } from '../../src/path-core.js';
import { installFaultFs } from '../../src/testing/fault-fs.js';
import { setupSyncTempDirSuite } from '../../src/testing/temp-dir.js';
import { type Answer, answerOf, type Namer, SHIPS } from '../helpers/shipping-answer.js';
import { createGitRepo } from '../test-helpers.js';

const LINKS = symlinkCapability();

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

describe('whetherShips, in a repository of its own', () => {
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
    const answer = whetherShips(safePath.join(broken, 'a.txt'), { projectRoot: broken, namedBy: 'document' });
    expect('why' in answer && shippingRefusalText(answer, broken)).toBe('is a file git gave no answer about, so it does not ship. Make `git status` work in `.`. If its `.git` is a file that leads nowhere, as in a copy of a worktree or a submodule, leave that file out of the copy.');
    rmSync(safePath.join(broken, '.git'));
    resetProjectRootCaches();
    expect(ask(broken, 'a.txt')).toBe(SHIPS);
  });

  it('knows nothing where git cannot be started', () => {
    const root = committed('no-git', ['a.txt']);
    vi.stubEnv('PATH', safePath.join(suite.getTempDir(), 'no-programs'));
    expect([ask(root, 'a.txt'), ask(root, 'a.txt', 'config')]).toEqual(['no-answer', SHIPS]);
  });

  /** Git fails to say whether it ignores a path of `failsFor`, and answers every other question. */
  const whileCheckIgnoreFails = <T>(failsFor: (path: string) => boolean, run: () => T): T => {
    const real = gitRun.runGit;
    const spy = vi.spyOn(gitRun, 'runGit').mockImplementation((args, options) => (args[0] === 'check-ignore' && String(options?.input).split('\0').some(failsFor)
      ? { ...real(['--version']), status: 128, stdout: '' }
      : real(args, options)));
    try {
      return run();
    } finally {
      spy.mockRestore();
    }
  };

  it('ships nothing git fails to say whether it ignores, and has its answer about every path asked with it', () => {
    const root = committed('fails', ['a.txt']);
    writeFileSync(safePath.join(root, '.gitignore'), '*.key\n');
    const keys = ['1.key', 'bad.key', '2.key', '3.key'];
    for (const path of keys) writeFileSync(safePath.join(root, path), 'x\n');
    const answers = (failsFor: (path: string) => boolean): Answer[] => {
      resetProjectRootCaches();
      return whileCheckIgnoreFails(failsFor, () => whetherEachShips(['a.txt', ...keys].map((path) => safePath.join(root, path)), { projectRoot: root, namedBy: 'document' }))
        .map((answer) => ('why' in answer ? answer.why : SHIPS));
    };
    expect(answers(() => true)).toEqual([SHIPS, 'no-answer', 'no-answer', 'no-answer', 'no-answer']);
    expect(answers((path) => path.endsWith('bad.key'))).toEqual([SHIPS, 'ignored', 'no-answer', 'ignored', 'ignored']);
  });

  it('knows nothing of a link git fails to say whether it ignores, or of one in a repository the system will not show', ({ skip }) => {
    const links = LINKS ?? skip();
    const root = committed('link-fails', ['a.txt', 'shut/s.txt']);
    writeFileSync(safePath.join(root, '.gitignore'), 'l.txt\n');
    for (const [at, target] of [['l.txt', 'a.txt'], ['shut/l.txt', '../a.txt']] as const) createSymlink(links, target, safePath.join(root, at), 'file');
    resetProjectRootCaches();
    expect(whileCheckIgnoreFails(() => true, () => ask(root, 'l.txt'))).toBe('no-answer');
    resetProjectRootCaches();
    const session = installFaultFs({ within: suite.getTempDir(), faults: Array.from({ length: 8 }, () => ({ op: 'lstat' as const, path: (at: string) => at.endsWith('/shut/.git'), errno: 'EACCES' as const })) });
    try {
      expect(ask(root, 'shut/l.txt', 'config')).toBe('no-answer');
      expect(session.fired).not.toHaveLength(0);
    } finally {
      session.restore();
    }
  });

  it('takes no file for a tracked one of a like name where the disk numbers no file', () => {
    const root = committed('unnumbered', ['first.txt']);
    git(root, 'config', 'core.ignorecase', 'false');
    writeFileSync(safePath.join(root, '.gitignore'), 'conf.txt\n');
    writeFileSync(safePath.join(root, 'conf.txt'), 'x\n');
    const blob = gitRun.runGitOrThrow(['rev-parse', ':first.txt'], { cwd: root }).trim();
    git(root, 'update-index', '--add', '--cacheinfo', `100644,${blob},Conf.txt`);
    const spy = vi.spyOn(collision, 'lstatIdentity').mockReturnValue({ dev: 1n, ino: 0n } as ReturnType<typeof collision.lstatIdentity>);
    try {
      expect(ask(root, 'conf.txt')).toBe('ignored');
      expect(spy).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it('judges a link in the project, though the project was opened through one like it', ({ skip }) => {
    const links = LINKS ?? skip();
    const root = committed('loops', ['a.txt']);
    writeFileSync(safePath.join(root, '.gitignore'), 'self\n');
    createSymlink(links, '.', safePath.join(root, 'self'), 'dir');
    const opened = safePath.join(root, 'self');
    expect(['a.txt', 'self/a.txt'].map((path) => ask(opened, path))).toEqual([SHIPS, 'ignored-link']);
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

  it('does not say to add to the project a file of another repository that nobody committed there', ({ skip }) => {
    const links = LINKS ?? skip();
    const root = committed('here', ['a.txt']);
    const beside = committed('beside', ['b.txt']);
    writeFileSync(safePath.join(beside, 'loose.txt'), 'x\n');
    createSymlink(links, 'loose.txt', safePath.join(beside, 'l.txt'), 'file');
    const answer = whetherShips(safePath.join(beside, 'l.txt'), { projectRoot: root, namedBy: 'config' });
    expect('why' in answer && shippingRefusalText(answer, root)).toMatch(/, so it does not ship\. Have your build copy the file into the project, and name the copy instead of the link\.$/);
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
    for (const [at, target, type] of [['../in-link.txt', 'plain/own.txt', 'file'], ['b/l.txt', '../a/a.txt', 'file'], ['p.txt', 'a/secret.txt', 'file'], ['in.txt', 'own.txt', 'file'], ['out.txt', '../away.txt', 'file'], ['source', 'skills', 'dir'], ['beyond', '..', 'dir']] as const) {
      createSymlink(links, target, safePath.join(plain, at), type);
    }
    // The last is a link beside the project that leads into it.
    expect(['b/l.txt', 'p.txt', 'in.txt', 'out.txt', '../in-link.txt'].map((path) => ask(plain, path, 'config'))).toEqual(['repository', 'repository', SHIPS, 'outside', 'outside']);
    // A repository in the project answers for its own files here too.
    writeFileSync(safePath.join(plain, 'b/loose.txt'), 'x\n');
    resetProjectRootCaches();
    expect(['b/b.txt', 'b/loose.txt', 'own.txt'].map((path) => ask(plain, path))).toEqual([SHIPS, 'untracked', SHIPS]);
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
