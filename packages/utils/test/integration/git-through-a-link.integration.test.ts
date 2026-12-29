/**
 * What git is asked about a folder reached through a link. Git resolves the folder it runs in, and refuses an absolute
 * path spelled by the link as "outside repository" (exit 128), for an ignored file and an ordinary one alike: finding the
 * repository is not enough, the path asked must be the real one too. Every case holds both kinds of file.
 */
import { chmodSync, writeFileSync } from 'node:fs';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { DirectoryRefusal } from '../../src/io/fs/fs-utils.js';
import { mkdirSyncReal, normalizePath } from '../../src/io/fs/path-io.js';
import { findProjectRoot, resetProjectRootCaches } from '../../src/io/fs/project-utils.js';
import { createSymlink, symlinkCapability } from '../../src/io/fs/symlink.js';
import { gitFindRoot } from '../../src/io/git/git-root.js';
import { gitTreeSnapshot, withGitSnapshotCache } from '../../src/io/git/git-snapshot.js';
import { GitTracker } from '../../src/io/git/git-tracker.js';
import { gitLsFiles, isGitIgnored } from '../../src/io/git/git-utils.js';
import { safePath, toForwardSlash } from '../../src/path-core.js';
import { CANNOT_DENY_READS } from '../../src/testing/platform-gates.js';
import { setupSyncTempDirSuite } from '../../src/testing/temp-dir.js';

import { initRepository } from './git-test-kit.js';

const ORDINARY = 'docs/a.md';
const IGNORED = ['hidden/h.md', 'docs/a.local.md', 'hidden/not-there.md'];

/** Each way to the project `repo/app`: the link, and the path to the project through it. */
const WAYS = {
  'a link to the project, below the top of its repository': ['below', 'below'],
  'a link to the top of the repository': ['top', 'top/app'],
  'a link that lies in another repository': ['other/in', 'other/in'],
  'a link in its own repository': ['repo/again', 'repo/again'],
  'a link with the name of the project': ['far/app', 'far/app'],
} as const;

const cap = symlinkCapability();

describe.skipIf(cap === null)('git asked through a link', () => {
  const suite = setupSyncTempDirSuite('git-through-a-link');
  let root = '';
  const at = (...path: string[]): string => safePath.join(root, ...path);

  beforeAll(() => {
    suite.beforeAll();
    suite.beforeEach();
    const made = suite.getTempDir();
    root = toForwardSlash(normalizePath(made, { within: made }));
    for (const folder of ['repo/app/docs', 'repo/app/hidden', 'repo/app/locked', 'other', 'far']) mkdirSyncReal(at(folder), { recursive: true });
    initRepository(at('repo'));
    initRepository(at('other'));
    writeFileSync(at('repo/.gitignore'), 'app/hidden/\n*.local.md\n');
    for (const file of [ORDINARY, 'hidden/h.md', 'docs/a.local.md', 'locked/l.md']) writeFileSync(at('repo/app', file), 'text\n');
    if (cap === null) return;
    createSymlink(cap, at('repo/app'), at('below'), 'dir');
    createSymlink(cap, at('repo'), at('top'), 'dir');
    createSymlink(cap, at('repo/app'), at('other/in'), 'dir');
    createSymlink(cap, at('repo/app'), at('repo/again'), 'dir');
    createSymlink(cap, at('repo/app'), at('far/app'), 'dir');
    resetProjectRootCaches();
  });
  afterAll(async () => {
    chmodSync(at('repo/app/locked'), 0o755);
    resetProjectRootCaches();
    suite.afterEach();
    await suite.afterAll();
  });

  it.each(Object.entries(WAYS))('says which files are ignored through %s', async (_, [, project]) => {
    const tracker = new GitTracker(at(project));
    await tracker.initialize();
    const unlisted = new GitTracker(at(project));
    for (const path of [ORDINARY, ...IGNORED]) {
      const expected = path !== ORDINARY;
      expect(isGitIgnored(at(project, path), at(project)), `asked of git: ${path}`).toBe(expected);
      expect(isGitIgnored(path, at(project)), `asked as a relative path: ${path}`).toBe(expected);
      expect(tracker.isIgnoredByActiveSet(at(project, path)), `asked of the listing: ${path}`).toBe(expected);
      expect(unlisted.isIgnored(at(project, path)), `asked of a tracker with no listing: ${path}`).toBe(expected);
    }
    expect(tracker.hasActiveDescendant(at(project))).toBe(true);
    expect(tracker.hasActiveDescendant(at(project, 'docs'))).toBe(true);
    expect(tracker.hasActiveDescendant(at(project, 'hidden'))).toBe(false);
  });

  it('answers for the real folder about a path that goes by the link, and the other way round', async () => {
    for (const [asked, by] of [['repo/app', 'below'], ['below', 'repo/app']] as const) {
      const tracker = new GitTracker(at(asked));
      await tracker.initialize();
      expect(tracker.indexPathFor(at(by, ORDINARY))).toBe(ORDINARY);
      for (const [path, expected] of [[ORDINARY, false], ['hidden/h.md', true]] as const) {
        expect(tracker.isIgnoredByActiveSet(at(by, path))).toBe(expected);
        expect(isGitIgnored(at(by, path), at(asked)), `asked of git in ${asked}: ${by}/${path}`).toBe(expected);
      }
    }
  });

  it('finds the repository the folder is in, spelled as it was asked where that path passes its top', () => {
    expect(gitFindRoot(at('below/docs'))).toBe(at('repo'));
    expect(gitFindRoot(at('below/dist/not/made/yet'))).toBe(at('repo'));
    expect(gitFindRoot(at('other/in'))).toBe(at('repo'));
    expect(gitFindRoot(at('far/app'))).toBe(at('repo'));
    expect(gitFindRoot(at('top/app/docs'))).toBe(at('top'));
    expect(gitFindRoot(at('repo/app'))).toBe(at('repo'));
  });

  it('finds a project the path asked lies in as text', () => {
    expect(findProjectRoot(at('below/docs'))).toBe(at('below'));
    expect(findProjectRoot(at('top/app/docs'))).toBe(at('top'));
    // The nearest folder on the way that holds `.git`, though the link leads out of it.
    expect(findProjectRoot(at('other/in/docs'))).toBe(at('other'));
    expect(findProjectRoot(at('repo/app/docs'))).toBe(at('repo'));
  });

  it('takes one snapshot of a repository, by whichever path', () => {
    withGitSnapshotCache(() => {
      const snapshot = gitTreeSnapshot({ cwd: at('repo/app') });
      // The one path passes the repository's top by the link, the other does not pass it.
      for (const way of ['top/app', 'below']) expect(gitTreeSnapshot({ cwd: at(way) }), way).toBe(snapshot);
    });
  });

  it.skipIf(CANNOT_DENY_READS)('names a folder git may not list by the path it was asked by', () => {
    chmodSync(at('repo/app/locked'), 0o000);
    const refused: DirectoryRefusal[] = [];
    gitLsFiles({ cwd: at('below'), includeUntracked: true, unreadable: { degrade: (refusal) => refused.push(refusal) } });
    chmodSync(at('repo/app/locked'), 0o755);
    expect(refused.map(({ directory }) => directory)).toEqual([at('below/locked')]);
  });
});
