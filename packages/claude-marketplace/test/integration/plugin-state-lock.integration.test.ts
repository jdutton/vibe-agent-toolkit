/**
 * The lock an install or uninstall of plugins holds: one at a time over one Claude folder, a holder that
 * stays reported instead of waited for without end, and a lock file that cannot be used said as what it
 * is. That a killed holder lets go is the SQLite lock's own test (`sqlite-lock.integration.test.ts`).
 */

import { chmodSync, writeFileSync } from 'node:fs';

import { isFsFaultError, safePath } from '@vibe-agent-toolkit/utils';
import { createSymlink, mkdirSyncReal, symlinkCapability } from '@vibe-agent-toolkit/utils/io';
import { CANNOT_DENY_READS, tempDirTracker } from '@vibe-agent-toolkit/utils/testing';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { lockFaultClass, pluginStateLockPath, withPluginStateLock } from '../../src/install/plugin-state-lock.js';

const { create, cleanupAll } = tempDirTracker('plugin-state-lock-');
afterAll(cleanupAll);

const stubTmpdir = (dir: string): void => {
  for (const name of ['TMPDIR', 'TEMP', 'TMP']) vi.stubEnv(name, dir);
};

let root: string;
let claudeDir: string;
beforeEach(() => {
  root = create();
  claudeDir = safePath.join(root, '.claude');
  mkdirSyncReal(claudeDir);
  mkdirSyncReal(safePath.join(root, 'tmp'));
  stubTmpdir(safePath.join(root, 'tmp'));
  return () => {
    vi.unstubAllEnvs();
  };
});

/** The refusal of a run at once, whose work must not have started: its side, class and path. */
async function refusalOf(folder: string): Promise<unknown> {
  const work = vi.fn(async () => 'ran');
  const refused: unknown = await withPluginStateLock(folder, work, { limitMs: 0 }).catch((error: unknown) => error);
  expect(work).not.toHaveBeenCalled();
  return isFsFaultError(refused) ? [refused.side, refused.faultClass, refused.path] : refused;
}

describe('withPluginStateLock', () => {
  it('runs work on one Claude folder one at a time, and a run that waits says so once', async () => {
    const events: string[] = [];
    const waits: string[] = [];
    let second: Promise<number> | undefined;
    await withPluginStateLock(claudeDir, async () => {
      events.push('first in');
      await new Promise<void>((waited) => {
        second = withPluginStateLock(claudeDir, async () => events.push('second in'), {
          onWait: (lock) => {
            waits.push(lock);
            waited();
          },
        });
      });
      events.push('first out');
    });
    await second;

    expect(events).toEqual(['first in', 'first out', 'second in']);
    expect(waits).toEqual([pluginStateLockPath(claudeDir)]);
  });

  it('does not hold up work on another Claude folder', async () => {
    const both = await withPluginStateLock(claudeDir, () => withPluginStateLock(`${claudeDir}-other`, async () => 'ran', { limitMs: 0 }));
    expect(both).toBe('ran');
  });

  it('lets go when the work fails, with the work\'s own error', async () => {
    const failed = new Error('the work failed');
    await expect(withPluginStateLock(claudeDir, () => Promise.reject(failed))).rejects.toBe(failed);
    expect(await withPluginStateLock(claudeDir, async () => 'ran', { limitMs: 0 })).toBe('ran');
  });

  it('gives up on a holder that stays, naming the lock', async () => {
    const refusal = await withPluginStateLock(claudeDir, () => refusalOf(claudeDir));
    expect(refusal).toEqual(['destination', 'busy', pluginStateLockPath(claudeDir)]);
  });

  it('is one lock for one folder, however its path is written, there or not yet', ({ skip }) => {
    const link = safePath.join(root, 'link');
    createSymlink(symlinkCapability() ?? skip(), root, link, 'dir');
    for (const name of ['.claude', 'not-there-yet']) {
      expect(pluginStateLockPath(safePath.join(link, name))).toBe(pluginStateLockPath(safePath.join(root, name)));
    }
  });
});

describe('a lock file that cannot be used, by what is wrong', () => {
  it('no temp directory: refused', async () => {
    stubTmpdir(safePath.join(root, 'absent'));
    expect(await refusalOf(claudeDir)).toEqual(['environment', 'refused', pluginStateLockPath(claudeDir)]);
  });

  it.skipIf(CANNOT_DENY_READS)('one this user may not write: refused', async () => {
    writeFileSync(pluginStateLockPath(claudeDir), '');
    chmodSync(pluginStateLockPath(claudeDir), 0o444);
    expect(await refusalOf(claudeDir)).toEqual(['environment', 'refused', pluginStateLockPath(claudeDir)]);
  });

  it('one that is another program\'s: the wrong type', async () => {
    writeFileSync(pluginStateLockPath(claudeDir), 'not a lock file, and longer than a header of one hundred bytes, so that SQLite reads it and says what it is\n');
    expect(await refusalOf(claudeDir)).toEqual(['environment', 'wrong-type', pluginStateLockPath(claudeDir)]);
  });

  it.each([
    ['SQLITE_READONLY', 8, 'refused'],
    ['SQLITE_CANTOPEN', 14, 'refused'],
    ['SQLITE_NOTADB', 26, 'wrong-type'],
    ['SQLITE_IOERR', 10, 'device'],
    ['SQLITE_FULL', 13, 'device'],
  ])('%s is %i: %s', (_name, code, faultClass) => {
    expect(lockFaultClass(code)).toBe(faultClass);
  });
});
