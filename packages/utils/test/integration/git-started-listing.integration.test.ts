/** An untracked listing started ahead gives {@link gitLsOthers}'s answer, whatever became of the process it started. */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { gitLsOthers, startGitLsOthers } from '../../src/io/git/git-utils.js';
import * as gitPrimitives from '../../src/io/git/primitives.js';
import { collectAtGit } from '../../src/io/process/primitives.js';
import { createTempDir, plantFiles, removeTempDir } from '../../src/testing.js';

const UNREADABLE = { degrade: (): void => undefined };

let root: string;

beforeEach(() => {
  root = createTempDir('vat-started-listing-');
  gitPrimitives.executeGitCommand(['init', '-q'], { cwd: root });
  plantFiles(root, { '.gitignore': 'out/\n', 'out/a.txt': 'x', ' b.md': '# b\n' });
});

afterEach(() => {
  vi.restoreAllMocks();
  removeTempDir(root);
});

/** Run `source` in Node in place of the git the next listing starts. */
function insteadOfGit(source: string): void {
  vi.spyOn(gitPrimitives, 'startGitCommand').mockImplementation((_args, options, done) => collectAtGit(process.execPath, ['-e', source], options, done));
}

describe('startGitLsOthers', () => {
  it.each([{ ignored: true, directory: true }, { ignored: false, directory: true }, {}])('lists what the call that waits lists: %o', async (which) => {
    const listing = { cwd: root, ...which };

    const listed = await startGitLsOthers(listing).finish(UNREADABLE);

    expect(listed).toEqual(gitLsOthers({ ...listing, unreadable: UNREADABLE }));
    expect(listed).not.toEqual([]);
  });

  it('believes no output of a process that failed: the call that waits is made instead', async () => {
    insteadOfGit(String.raw`process.stdout.write('half\0'); process.exitCode = 1`);

    expect(await startGitLsOthers({ cwd: root, ignored: true, directory: true }).finish(UNREADABLE)).toEqual(['out/']);
  });

  it('believes nothing of a process that never started, and answers null where git does', async () => {
    const missing = `${root}/nowhere`;

    expect(await startGitLsOthers({ cwd: missing, ignored: true }).finish(UNREADABLE)).toBeNull();
  });

  it('signals nothing for one that never started, whose signal would reach this process and its group', async () => {
    const signal = vi.fn(() => false);
    vi.spyOn(gitPrimitives, 'startGitCommand').mockImplementation((_args, options, done) => {
      const child = collectAtGit('vat-no-such-command', [], options, done);
      child.kill = signal;
      return child;
    });

    await startGitLsOthers({ cwd: root }).stop();

    expect(signal).not.toHaveBeenCalled();
  });

  it('stops one that would not end by itself', async () => {
    insteadOfGit('setTimeout(() => {}, 60_000)');
    const start = vi.mocked(gitPrimitives.startGitCommand);
    await startGitLsOthers({ cwd: root }).stop();

    const child = start.mock.results[0]?.value as ReturnType<typeof gitPrimitives.startGitCommand>;
    expect(child.signalCode ?? child.exitCode).not.toBeNull();
  });
});
