/**
 * **Git content has one definition, and the git crawl is built on it.**
 *
 * `gitContentMembers` is the membership the git crawl derives from the run's
 * snapshot: entries under the root, admitted by `NEVER_CONTENT_GLOBS`, minus
 * skip-worktree entries absent from disk, with gitlinks set aside as
 * submodules. The crawl calls it and keeps its own extent rules on the result,
 * so the parity below holds by construction today; it is asserted so that a
 * second membership rule cannot creep into either consumer later. Each listed
 * file is also checked against the disk, because two consumers of one wrong
 * function would still agree with each other.
 *
 * The refusal side: one predicate (under the root, admitted by
 * `NEVER_CONTENT_GLOBS`) decides both membership and whether an unlistable
 * directory refuses the run, so a locked directory that can hold a member,
 * `coverage/` included, refuses instead of running short.
 * `GitCrawlSource.assertListable` runs the same ignored-side listing for its
 * stderr alone, for a warm run that never enumerates.
 *
 * Real repositories and, for the refusals, a real `chmod 000` (git's own walk
 * is the witness), so those suites are POSIX-only and not as root.
 */
import { chmodSync, existsSync, lstatSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';

import { FS_FAULT_CODE, readWorkCounters, safePath, toForwardSlash } from '@vibe-agent-toolkit/utils';
import { DirectoryListingRefusedError } from '@vibe-agent-toolkit/utils/crawl';
import {
  gitSnapshotAbsentEntries,
  gitTreeSnapshot,
  runGitOrThrow,
} from '@vibe-agent-toolkit/utils/git';
import { createSymlink, mkdirSyncReal, normalizedTmpdir, symlinkCapability } from '@vibe-agent-toolkit/utils/io';
import { CANNOT_DENY_READS } from '@vibe-agent-toolkit/utils/testing';
import { afterEach, describe, expect, it } from 'vitest';

import { type ModuleFileRead, repositoryFiles } from '../../src/modules/files.js';
import { GitCrawlSource, gitContentMembers, type GitContentMembers, listedGitContentHolds, snapshotGitContentHolds } from '../../src/projection/crawl-source.js';
import { createCommittedRepo, writeFileIn } from '../test-helpers.js';

const COMMIT = ['-c', 'user.name=VAT Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm'];

const roots: string[] = [];
const locked: string[] = [];

afterEach(() => {
  for (const dir of locked.splice(0)) chmodSync(dir, 0o755);
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A committed repository, removed after the test. */
function repo(prefix: string, files: Record<string, string>, gitignore: string): string {
  const root = createCommittedRepo(prefix, { files, gitignore });
  roots.push(root);
  return root;
}

/** `gitContentMembers` over the run's snapshot of `root`, as a consumer would call it. */
function membersOf(root: string): GitContentMembers {
  const snapshot = gitTreeSnapshot({ cwd: root });
  if (!snapshot.ok) throw new Error('no snapshot');
  const absent = gitSnapshotAbsentEntries({ cwd: root, snapshot });
  if ('ok' in absent) throw new Error('no absent-entry listing');
  return gitContentMembers(snapshot, absent, root);
}

function relativeSorted(base: string, paths: readonly string[]): string[] {
  return paths.map((absolutePath) => toForwardSlash(safePath.relative(base, absolutePath))).sort((a, b) => a.localeCompare(b));
}

function under(absolutePath: string, directories: readonly string[]): boolean {
  return directories.some((directory) => toForwardSlash(absolutePath).startsWith(`${toForwardSlash(directory)}/`));
}

/** What a module's reader, given `holds`, makes of each path: its text, or why it is refused. */
function readBy(holds: (absolutePath: string) => boolean, root: string, paths: readonly string[]): Record<string, ModuleFileRead> {
  const files = repositoryFiles({ root, isListed: (path) => holds(safePath.join(root, path)), linksAsFiles: new Set(), isCredentialFile: () => false });
  return Object.fromEntries(paths.map((path) => [path, files.read(path)]));
}

/**
 * The parity, both halves and the disk: the crawl's snapshot-derived file members (the
 * members carrying `shape: 'file'`, which only the snapshot supplies) plus its recorded
 * symlinks, outside submodules, equal `gitContentMembers`' files plus symlinks. Asked of one path at a time, a snapshot
 * says the same, and a module's reader is told the same by `listedGitContentHolds`, which takes none.
 *
 * @param others - Paths under `root` to ask of too, before any member: past the new files of four folders the listing is a snapshot
 */
async function expectParity(root: string, others: readonly string[], base: string = root): Promise<GitContentMembers> {
  const members = membersOf(root);
  const source = new GitCrawlSource(root, []);
  const enumerated = await source.enumerate();
  const crawlFiles = enumerated
    .filter((entry) => entry.shape === 'file' && !under(entry.absolutePath, members.submodules))
    .map((entry) => entry.absolutePath);
  const crawlLinks = source.symlinks.filter((link) => !under(link, members.submodules));

  expect(relativeSorted(base, members.files)).toEqual(relativeSorted(base, crawlFiles));
  expect(relativeSorted(base, members.symlinks)).toEqual(relativeSorted(base, crawlLinks));
  expect(relativeSorted(base, [...members.files, ...members.symlinks])).toEqual(relativeSorted(base, [...crawlFiles, ...crawlLinks]));
  const bySnapshot = snapshotGitContentHolds(root);
  const asked = [...new Set([...others.map((path) => safePath.join(root, path)), ...members.files, ...members.symlinks, ...members.submodules])];
  expect(relativeSorted(base, asked.filter(bySnapshot))).toEqual(relativeSorted(base, [...members.files, ...members.symlinks]));
  const paths = asked.map((path) => toForwardSlash(safePath.relative(root, path)));
  expect(readBy(listedGitContentHolds(root), root, paths)).toEqual(readBy(bySnapshot, root, paths));
  // Ground truth no shared function can fake: every member is on disk.
  for (const absolutePath of [...members.files, ...members.symlinks]) {
    expect(() => lstatSync(absolutePath), absolutePath).not.toThrow();
  }
  return members;
}

describe('gitContentMembers: one membership, the crawl built on it', () => {
  it('matches the crawl over tracked, untracked, ignored, never-content, coverage and submodule entries', async () => {
    const root = repo('vat-git-content-', {
      'src/a.ts': 'export const a = 1;\n',
      'packages/a/coverage/kept.test.ts': 'it("kept", () => {});\n',
      'deleted.ts': 'export {};\n',
      'became.ts': 'export {};\n',
      'odd [a] {b}/c.ts': 'export {};\n',
      'swapped/in.ts': 'export {};\n',
      'swapped/deep/in.ts': 'export {};\n',
    }, 'ignored/\n*.log\n');
    writeFileIn(root, 'untracked.ts', 'export {};\n');
    writeFileIn(root, 'fresh/new.ts', 'export {};\n');
    writeFileIn(root, 'ignored/x.ts', 'export {};\n');
    writeFileIn(root, 'debug.log', 'log\n');
    writeFileIn(root, 'node_modules/pkg/index.js', 'module.exports = 1;\n');
    for (const path of ['deleted.ts', 'became.ts']) rmSync(safePath.join(root, path));
    writeFileIn(root, 'became.ts/ignored/x.ts', 'export {};\n');

    // An embedded repository: `git add` records it as a gitlink, as a submodule would be.
    const embedded = safePath.join(root, 'embedded');
    mkdirSyncReal(embedded, { recursive: true });
    runGitOrThrow(['init', '-q', '-b', 'main'], { cwd: embedded });
    writeFileSync(safePath.join(embedded, 'inner.ts'), 'export {};\n', 'utf-8');
    runGitOrThrow(['add', '-A'], { cwd: embedded });
    runGitOrThrow([...COMMIT, 'inner'], { cwd: embedded });

    const cap = symlinkCapability();
    if (cap) createSymlink(cap, 'src/a.ts', safePath.join(root, 'link.ts'), 'file');
    runGitOrThrow(['add', '-A'], { cwd: root });
    runGitOrThrow([...COMMIT, 'more'], { cwd: root });
    writeFileIn(root, 'odd [a] {b}/new.ts', 'export {};\n');
    // A folder git has files in that is a link since.
    renameSync(safePath.join(root, 'swapped'), safePath.join(root, 'moved'));
    if (cap) createSymlink(cap, 'moved', safePath.join(root, 'swapped'), 'dir');

    const members = await expectParity(root, ['swapped/in.ts', 'swapped/deep/in.ts', 'odd [a] {b}/new.ts', 'odd [a] {b}/none.ts', 'none.ts', 'debug.log', 'deleted.ts', 'became.ts', 'ignored/x.ts', 'embedded/inner.ts', 'embedded', 'node_modules/pkg/index.js', 'src/A.ts']);
    const files = relativeSorted(root, members.files);
    expect(files).toEqual(['.gitignore', 'fresh/new.ts', 'moved/deep/in.ts', 'moved/in.ts', 'odd [a] {b}/c.ts', 'odd [a] {b}/new.ts', 'packages/a/coverage/kept.test.ts', 'src/a.ts', 'untracked.ts']);
    expect(relativeSorted(root, members.submodules)).toEqual(['embedded']);
    expect(relativeSorted(root, members.symlinks)).toEqual(cap ? ['link.ts', 'swapped'] : []);
  });

  it('takes a new file by the name the index has for its folder, where the disk has that in another case and tells none apart', async ({ skip }) => {
    const root = repo('vat-git-content-case-', { 'tools/a.ts': 'export {};\n', 'plain/a.ts': 'export {};\n' }, '');
    skip(!existsSync(safePath.join(root, 'TOOLS/a.ts')), 'this disk tells case apart');
    renameSync(safePath.join(root, 'tools'), safePath.join(root, 'moved'));
    renameSync(safePath.join(root, 'moved'), safePath.join(root, 'Tools'));
    for (const path of ['Tools/fresh.ts', 'Tools/new/u.ts', 'plain/new/u.ts']) writeFileIn(root, path, 'export {};\n');
    const members = await expectParity(root, ['tools/fresh.ts', 'Tools/fresh.ts', 'Tools/a.ts', 'tools/new/u.ts', 'Tools/new/u.ts', 'plain/New/u.ts']);
    expect(relativeSorted(root, members.files)).toEqual(['.gitignore', 'plain/a.ts', 'plain/new/u.ts', 'tools/a.ts', 'tools/fresh.ts', 'tools/new/u.ts']);
  });

  it('narrows a repository-wide snapshot to a subdirectory root', async () => {
    const top = repo('vat-git-content-sub-', { 'outside.ts': 'export {};\n', 'pkg/inside.ts': 'export {};\n' }, '');
    const root = safePath.join(top, 'pkg');
    const members = await expectParity(root, ['none.ts'], top);
    expect(relativeSorted(top, members.files)).toEqual(['pkg/inside.ts']);
  });

  it('drops a sparse checkout\'s skip-worktree file absent from disk', async () => {
    const root = repo('vat-git-content-sparse-', { 'kept.ts': 'export {};\n', 'out/left.ts': 'export {};\n' }, '');
    runGitOrThrow(['sparse-checkout', 'set', '--no-cone', '/*', '!/out/'], { cwd: root });
    expect(runGitOrThrow(['ls-files', '-v', '--', 'out/left.ts'], { cwd: root }), 'skip-worktree').toMatch(/^S /);

    const members = await expectParity(root, ['none.ts', 'out/left.ts']);
    const files = relativeSorted(root, members.files);
    expect(files).toContain('kept.ts');
    expect(files).not.toContain('out/left.ts');
  });
});

describe('listedGitContentHolds: what git lists', () => {
  /** What `holds` answers of each path, and what that asked of git. A snapshot is several calls, so with one they are not told. */
  const spent = (root: string, holds: (path: string) => boolean, paths: readonly string[]): unknown => {
    const before = readWorkCounters();
    const answers = paths.map((path) => holds(safePath.join(root, path)));
    const after = readWorkCounters();
    const snapshots = after['git.snapshots'] - before['git.snapshots'];
    return { answers, snapshots, ...snapshots === 0 && { calls: after['git.calls'] - before['git.calls'] } };
  };

  it('asks git once for all it tracks and once for each folder of another path, takes no snapshot, and asks again only for a new function', () => {
    const root = repo('vat-git-content-listed-', { 'src/a.ts': 'export {};\n', 'lib/deep/a.ts': 'export {};\n', 'top.ts': 'export {};\n' }, '');
    const first = listedGitContentHolds(root);
    expect(spent(root, first, ['src/a.ts', 'lib/deep/a.ts', 'top.ts'])).toEqual({ answers: [true, true, true], calls: 1, snapshots: 0 });
    expect(spent(root, first, ['src/b.ts', 'src/c.ts', 'none.ts'])).toEqual({ answers: [false, false, false], calls: 2, snapshots: 0 });
    writeFileIn(root, 'src/b.ts', 'export {};\n');
    writeFileIn(root, '.gitignore', 'fresh.ts\n');
    writeFileIn(root, 'src/fresh.ts', 'export {};\n');
    expect(spent(root, listedGitContentHolds(root), ['src/b.ts', 'src/fresh.ts'])).toEqual({ answers: [true, false], calls: 2, snapshots: 0 });
  });

  it('takes one snapshot for all the rest once the untracked files asked for are in more than four folders', () => {
    const root = repo('vat-git-content-spread-', { 'a.ts': 'export {};\n' }, '');
    const paths = Array.from({ length: 7 }, (_, at) => `f${String(at)}/new.ts`);
    for (const path of paths) writeFileIn(root, path, 'export {};\n');
    const holds = listedGitContentHolds(root);
    expect(spent(root, holds, paths.slice(0, 4))).toEqual({ answers: [true, true, true, true], calls: 5, snapshots: 0 });
    expect(spent(root, holds, [...paths, 'f0/none.ts', 'f6/none.ts'])).toEqual({ answers: [...paths.map(() => true), false, false], snapshots: 1 });
  });

  it.skipIf(process.platform === 'win32')('finds a new file in a folder whose name holds every character a pattern gives a meaning, and in no folder that name would match', () => {
    const odd = String.raw`o*d? [a-c] {b} \d !e`;
    const root = repo('vat-git-content-odd-', { 'a.ts': 'export {};\n' }, '');
    for (const folder of [odd, 'oxdx b {b} d !e']) writeFileIn(root, `${folder}/new.ts`, 'export {};\n');
    expect(spent(root, listedGitContentHolds(root), [`${odd}/new.ts`, `${odd}/none.ts`])).toEqual({ answers: [true, false], calls: 2, snapshots: 0 });
  });

  const thrownBy = (ask: () => unknown): unknown => { try { return ask(); } catch (error) { return { code: (error as { code?: unknown }).code, message: (error as Error).message }; } };

  it('gives the coded error a snapshot gives, where git gives no answer', () => {
    const root = mkdtempSync(safePath.join(normalizedTmpdir(), 'vat-git-content-none-'));
    roots.push(root);
    const expected = thrownBy(() => snapshotGitContentHolds(root));
    expect(expected).toMatchObject({ code: expect.any(String) as string });
    expect(thrownBy(() => listedGitContentHolds(root)(safePath.join(root, 'a.ts')))).toEqual(expected);
  });

  it('gives it too where git stops answering after it has said what it tracks, never that a new file is not there', () => {
    const root = repo('vat-git-content-stops-', { 'a.ts': 'export {};\n' }, '');
    writeFileIn(root, 'new.ts', 'export {};\n');
    const holds = listedGitContentHolds(root);
    expect(holds(safePath.join(root, 'a.ts'))).toBe(true);
    writeFileSync(safePath.join(root, '.git/config'), '[core\n bad');
    expect(thrownBy(() => holds(safePath.join(root, 'new.ts')))).toMatchObject({ code: 'GIT_SNAPSHOT_REFUSED', message: expect.stringContaining('bad config line 1') as string });
  });
});

describe.skipIf(CANNOT_DENY_READS)('listedGitContentHolds over a folder that git cannot list', () => {
  it('answers as a snapshot does, of the tracked and the new files in it and beside it', () => {
    const root = repo('vat-git-content-partial-', { 'pkg/tracked.ts': 'export {};\n', 'pkg/locked/tracked.ts': 'export {};\n' }, '');
    for (const path of ['pkg/new.ts', 'pkg/locked/new.ts']) writeFileIn(root, path, 'export {};\n');
    const directory = safePath.join(root, 'pkg/locked');
    // Its files can be opened by name, and it cannot be listed.
    chmodSync(directory, 0o111);
    locked.push(directory);
    const asked = ['pkg/tracked.ts', 'pkg/locked/tracked.ts', 'pkg/new.ts', 'pkg/locked/new.ts'].map((path) => safePath.join(root, path));
    const answers = asked.map(listedGitContentHolds(root));
    expect(answers).toEqual([true, true, true, false]);
    expect(answers).toEqual(asked.map(snapshotGitContentHolds(root)));
  });
});

describe.skipIf(CANNOT_DENY_READS)('one predicate decides membership and refusal', () => {
  /** A repository whose unignored `packages/a/coverage/` holds an untracked test, locked. */
  function lockedCoverage(): { root: string; directory: string } {
    const root = repo('vat-git-content-locked-', { 'packages/a/src/x.ts': 'export {};\n' }, 'dist/\n');
    writeFileIn(root, 'packages/a/coverage/x.test.ts', 'it("x", () => {});\n');
    const directory = safePath.join(root, 'packages/a/coverage');
    chmodSync(directory, 0o000);
    locked.push(directory);
    return { root, directory };
  }

  function expectCoverageRefusal(thrown: unknown, directory: string): void {
    expect(thrown).toBeInstanceOf(DirectoryListingRefusedError);
    expect(thrown).toMatchObject({ code: FS_FAULT_CODE });
    expect((thrown as DirectoryListingRefusedError).refusal.directory).toBe(directory);
    expect((thrown as Error).message).toContain("'packages/a/coverage'");
  }

  it('the cold crawl refuses an unreadable, unignored coverage/ directory by name', async () => {
    const { root, directory } = lockedCoverage();
    const thrown = await new GitCrawlSource(root, []).enumerate().then(() => undefined, (error: unknown) => error);
    expectCoverageRefusal(thrown, directory);
  });

  it('assertListable refuses the same directory with the cold crawl\'s code, and counts one listing', () => {
    const { root, directory } = lockedCoverage();
    const source = new GitCrawlSource(root, []);
    const before = readWorkCounters()['git.listings'];
    let thrown: unknown;
    try {
      source.assertListable();
    } catch (error) {
      thrown = error;
    }
    expectCoverageRefusal(thrown, directory);
    expect(readWorkCounters()['git.listings'] - before).toBe(1);
  });

  it('a wholly gitignored, locked coverage/ and .turbo/cache stay harmless: neither the crawl nor assertListable refuses', async () => {
    const root = repo('vat-git-content-ignored-locked-', { 'packages/a/src/x.ts': 'export {};\n' }, 'coverage/\n.turbo/*\n');
    for (const path of ['coverage/x.test.ts', '.turbo/cache/blob.bin']) writeFileIn(root, path, 'x\n');
    for (const name of ['coverage', '.turbo/cache']) {
      const directory = safePath.join(root, name);
      chmodSync(directory, 0o000);
      locked.push(directory);
    }
    expect(() => new GitCrawlSource(root, []).assertListable()).not.toThrow();
    await expect(new GitCrawlSource(root, []).enumerate()).resolves.toBeDefined();
  });

  it('assertListable passes on a clean tree, and counts one listing', () => {
    const root = repo('vat-git-content-clean-', { 'packages/a/src/x.ts': 'export {};\n' }, 'dist/\n');
    writeFileIn(root, 'packages/a/coverage/x.test.ts', 'it("x", () => {});\n');
    const source = new GitCrawlSource(root, []);
    const before = readWorkCounters()['git.listings'];
    expect(() => source.assertListable()).not.toThrow();
    expect(readWorkCounters()['git.listings'] - before).toBe(1);
  });
});
