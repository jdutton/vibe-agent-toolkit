import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';

import { safePath } from '@vibe-agent-toolkit/utils';
import { normalizedTmpdir, mkdirSyncReal } from '@vibe-agent-toolkit/utils/io';
import { withSyncFsRefused } from '@vibe-agent-toolkit/utils/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { acquireHarnessLock, HarnessLockBusyError, installSignalCleanup } from '../../src/skill-test/lock.js';

/**
 * Make the lockfile unremovable, so `rmSync` inside `release()` is guaranteed to
 * throw. A NON-EMPTY DIRECTORY at the lock path does it on every platform: `rmSync`
 * without `recursive` throws `ERR_FS_EISDIR` from Node itself, so no `node:fs` mock
 * and no dependence on POSIX permission bits.
 */
function makeLockfileUnremovable(root: string): void {
  const lockPath = safePath.join(root, '.vat-skill-test.lock');
  rmSync(lockPath);
  mkdirSyncReal(safePath.join(lockPath, 'occupied'), { recursive: true });
}

describe('acquireHarnessLock', () => {
  let root: string;
  beforeEach(() => { root = mkdtempSync(safePath.join(normalizedTmpdir(), 'vat-lock-')); });
  afterEach(() => { rmSync(root, { recursive: true, force: true }); });

  it('acquires then releases', () => {
    const lock = acquireHarnessLock(root);
    expect(() => lock.release()).not.toThrow();
  });

  // A lockfile the OS will not let the run create (a full disk, a read-only root) is
  // the run not finishing — RUN_INCOMPLETE — never an uncoded errno (INTERNAL_ERROR).
  it('codes a lockfile the OS refuses to create as the run\'s output (a destination fault)', async () => {
    await withSyncFsRefused('writeFileSync', safePath.join(root, '.vat-skill-test.lock'), 'ENOSPC', () => {
      expect(() => acquireHarnessLock(root)).toThrow(expect.objectContaining({ code: 'FS_FAULT', side: 'destination', faultClass: 'exhausted' }));
    });
  });

  it('a second acquire fails fast while held', () => {
    const lock = acquireHarnessLock(root);
    expect(() => acquireHarnessLock(root, { wait: false })).toThrow(HarnessLockBusyError);
    lock.release();
  });

  it("refuses another run's lockfile and leaves it as it is", () => {
    const lockPath = safePath.join(root, '.vat-skill-test.lock');
    writeFileSync(lockPath, 'theirs');
    expect(() => acquireHarnessLock(root)).toThrow(HarnessLockBusyError);
    expect(readFileSync(lockPath, 'utf8')).toBe('theirs');
  });

  /**
   * `release()` runs from the harness `finally`, so a throw there REPLACES an
   * already-good result — verdict computed, artifacts written — with exit 1 and no
   * summary. `rmSync(..., {force: true})` swallows only ENOENT, so an
   * EPERM/EACCES/EROFS on the lockfile escaped.
   *
   * The unremovable lockfile is faked as a NON-EMPTY DIRECTORY at the lock path:
   * `rmSync` on a directory without `recursive` throws `ERR_FS_EISDIR` from Node
   * itself, so this reproduces "the unlink failed" on every platform without
   * mocking `node:fs` or depending on POSIX permission bits.
   */
  it('never throws out of release(), even when the lockfile cannot be removed', () => {
    const lock = acquireHarnessLock(root);
    makeLockfileUnremovable(root);

    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      expect(() => lock.release()).not.toThrow();
      // Swallowed, NOT silent: the next run of this skill will report the lock as
      // busy, and an operator who saw nothing here cannot connect the two.
      expect(stderr).toHaveBeenCalledWith(expect.stringContaining('.vat-skill-test.lock'));
    } finally {
      stderr.mockRestore();
    }
  });

  /**
   * The SECOND statement of that `catch` is the warning write, and it was unguarded.
   * A synchronous fd-level failure on stderr (EBADF on a file- or TTY-backed fd 2)
   * throws straight back out of `release()` — from the harness `finally`, replacing an
   * already-good result with exit 1 and no summary. The test above cannot observe
   * this by construction: its spy returns `true`.
   *
   * `release(): void` encodes nothing about throwing — TypeScript has no throws
   * clause — so this is the only thing holding the "NEVER THROWS" contract up.
   */
  it('never throws out of release() when the WARNING WRITE itself fails (EBADF on fd 2)', () => {
    const lock = acquireHarnessLock(root);
    makeLockfileUnremovable(root);

    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => {
      throw Object.assign(new Error('EBADF: bad file descriptor, write'), { code: 'EBADF' });
    });
    try {
      expect(() => lock.release()).not.toThrow();
      expect(stderr).toHaveBeenCalledTimes(1); // it DID try to warn — the throw is real, not skipped
    } finally {
      stderr.mockRestore();
    }
  });

  it('can re-acquire after release', () => {
    acquireHarnessLock(root).release();
    expect(() => {
      const lock2 = acquireHarnessLock(root, { wait: false });
      lock2.release();
    }).not.toThrow();
  });
});

/** The raise and the exit, stubbed: what dying of the signal would have done to this process. */
function stubEnding(): ReturnType<typeof vi.spyOn> {
  vi.spyOn(process, 'kill').mockImplementation(() => true);
  vi.spyOn(Atomics, 'wait').mockImplementation(() => 'timed-out');
  return vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
}

describe('installSignalCleanup', () => {
  const SIGNALS = ['SIGTERM', 'SIGHUP', 'SIGINT', 'SIGQUIT', 'SIGBREAK'] as const;
  const counts = (): number[] => SIGNALS.map((signal) => process.listenerCount(signal));

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('guards every terminating signal and removes the guard on dispose', () => {
    const before = counts();

    const guard = installSignalCleanup(() => Promise.resolve());
    expect(counts()).toStrictEqual(before.map((count) => count + 1));

    expect(guard.release()).toBe(true);
    expect(counts()).toStrictEqual(before);
  });

  // 🚨 A terminal Ctrl-C under the `vat` wrapper delivers SIGINT twice. The handler used to remove
  // itself on the first, so the second met the default disposition mid-cleanup and leaked the lock.
  it('runs onSignal ONCE, swallows a repeat while it runs, and ends only once it has settled', async () => {
    const exit = stubEnding();
    const before = counts();
    let finishCleanup: () => void = () => {};
    const onSignal = vi.fn(() => new Promise<void>((resolve) => { finishCleanup = resolve; }));
    installSignalCleanup(onSignal);

    process.emit('SIGINT', 'SIGINT');
    process.emit('SIGINT', 'SIGINT');
    await Promise.resolve();

    expect(onSignal).toHaveBeenCalledOnce();
    expect(counts()).toStrictEqual(before.map((count) => count + 1));
    expect(exit).not.toHaveBeenCalled();
    finishCleanup();
    await vi.waitFor(() => { expect(exit).toHaveBeenCalledWith(2); });
    expect(counts()).toStrictEqual(before);
  });

  it('ends even when cleanup rejects', async () => {
    const exit = stubEnding();
    installSignalCleanup(() => Promise.reject(new Error('cleanup failed')));

    process.emit('SIGTERM', 'SIGTERM');
    await vi.waitFor(() => { expect(exit).toHaveBeenCalledWith(2); });
  });
});
