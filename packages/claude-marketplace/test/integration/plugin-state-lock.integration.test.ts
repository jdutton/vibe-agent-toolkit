/**
 * The lock an install or uninstall of plugins holds: one at a time over one Claude folder, a killed
 * holder in nobody's way, and a holder that stays reported instead of waited for without end.
 */

import { spawn } from 'node:child_process';
import { once } from 'node:events';

import { isFsFaultError, safePath } from '@vibe-agent-toolkit/utils';
import { mkdirSyncReal } from '@vibe-agent-toolkit/utils/io';
import { NODE_EXECUTABLE, tempDirTracker } from '@vibe-agent-toolkit/utils/testing';
import { afterAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { pluginStateLockPath, withPluginStateLock } from '../../src/install/plugin-state-lock.js';

const { create, cleanupAll } = tempDirTracker('plugin-state-lock-');
afterAll(cleanupAll);

let claudeDir: string;
beforeEach(() => {
  const root = create();
  claudeDir = safePath.join(root, '.claude');
  mkdirSyncReal(safePath.join(root, 'tmp'));
  for (const name of ['TMPDIR', 'TEMP', 'TMP']) vi.stubEnv(name, safePath.join(root, 'tmp'));
  return () => {
    vi.unstubAllEnvs();
  };
});

/** Another process that holds the lock on `claudeDir` until it is killed. */
async function holder(): Promise<{ kill: () => Promise<void> }> {
  const child = spawn(NODE_EXECUTABLE, [
    '--input-type=module', '-e',
    `import { holdSqliteLock } from '@vibe-agent-toolkit/utils/sqlite';
     globalThis.held = holdSqliteLock('vatState', process.argv[1], 'alone', 0);
     process.stdout.write('held');
     setInterval(() => {}, 1000);`,
    pluginStateLockPath(claudeDir),
  ], { cwd: import.meta.dirname, stdio: ['ignore', 'pipe', 'inherit'] });
  onTestFinished(() => { child.kill('SIGKILL'); });
  await Promise.race([once(child.stdout, 'data'), once(child, 'close')]);
  return {
    kill: async () => {
      const closed = once(child, 'close');
      child.kill('SIGKILL');
      await closed;
    },
  };
}

describe('withPluginStateLock', () => {
  it('runs work on one Claude folder one at a time, in one process too', async () => {
    const events: string[] = [];
    const work = (name: string) => withPluginStateLock(claudeDir, async () => {
      events.push(`${name} in`);
      await new Promise((resolve) => setTimeout(resolve, 20));
      events.push(`${name} out`);
      return name;
    });

    expect(await Promise.all([work('a'), work('b')])).toEqual(['a', 'b']);
    expect(events.map((event) => event.split(' ')[1])).toEqual(['in', 'out', 'in', 'out']);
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

  it('waits for another process, says so once, and runs when that one is killed', async () => {
    const other = await holder();
    const waits: string[] = [];
    let killed: Promise<void> | undefined;
    const ran = await withPluginStateLock(claudeDir, async () => 'ran', {
      onWait: (lock) => {
        waits.push(lock);
        killed = other.kill();
      },
    });
    await killed;
    expect(ran).toBe('ran');
    expect(waits).toEqual([pluginStateLockPath(claudeDir)]);
  });

  it('gives up on a process that stays, naming the lock, without running the work', async () => {
    await holder();
    const work = vi.fn(async () => 'ran');
    const refused: unknown = await withPluginStateLock(claudeDir, work, { limitMs: 100 }).catch((error: unknown) => error);

    expect(isFsFaultError(refused) && [refused.side, refused.faultClass, refused.path]).toEqual(['destination', 'busy', pluginStateLockPath(claudeDir)]);
    expect(work).not.toHaveBeenCalled();
  });

  it('says so when the lock cannot be made, without running the work', async () => {
    mkdirSyncReal(pluginStateLockPath(claudeDir));
    const work = vi.fn(async () => 'ran');
    const refused: unknown = await withPluginStateLock(claudeDir, work).catch((error: unknown) => error);

    expect(isFsFaultError(refused) && [refused.side, refused.path]).toEqual(['environment', pluginStateLockPath(claudeDir)]);
    expect(work).not.toHaveBeenCalled();
  });
});
