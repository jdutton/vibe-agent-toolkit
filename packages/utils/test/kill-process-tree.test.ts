/**
 * The ONE process-tree kill: which target each platform and option reaches, what is absorbed as
 * "already gone", and what stays loud. The kill is stubbed; `taskkill` is stubbed on Windows.
 */

import type * as ChildProcessModule from 'node:child_process';

import { afterEach, describe, expect, it, type Mock, vi } from 'vitest';

// The process primitives call spawnSync on the module's default object, so that is what is patched.
const spawnSync = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async (importOriginal) =>
  (await import('./helpers/children.js')).withDefaultMembers(await importOriginal<typeof ChildProcessModule & { default: typeof ChildProcessModule }>(), { spawnSync }),
);

const { killProcessTree, stopChild } = await import('../src/process.js');
const { observeWorkCounts, readWorkCounters, resetWorkCounterState } = await import('../src/work-counters.js');
const { windowsTaskkillPath } = await import('../src/io/process/kill-process-tree.js');

const onPosix = process.platform !== 'win32';
const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform') as PropertyDescriptor;

/** Where every Windows case below finds the system directory; any host can compute the path. */
const SYSTEM_ROOT = 'C:/Windows';
const TASKKILL = 'C:/Windows/System32/taskkill.exe';

/** Run the rest of the test as if on Windows; `afterEach` restores the real platform and env. */
function asWindows(): void {
  Object.defineProperty(process, 'platform', { value: 'win32' });
  vi.stubEnv('SystemRoot', SYSTEM_ROOT);
}

/** Put the real platform and environment back after a case that pretended to be Windows. */
function restoreHost(): void {
  Object.defineProperty(process, 'platform', realPlatform);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  spawnSync.mockReset();
}

/** A stand-in child whose own `kill` is recorded. */
function child(pid: number | undefined): { pid: number | undefined; kill: Mock<(signal: NodeJS.Signals) => boolean> } {
  return { pid, kill: vi.fn((_signal: NodeJS.Signals) => true) };
}

describe('stopChild', () => {
  it('signals nothing for a child that never started, and says so', () => {
    const stub = child(undefined);

    expect(stopChild(stub, 'SIGKILL')).toBe(false);
    expect(stub.kill).not.toHaveBeenCalled();
  });

  it('sends a started child the signal, SIGTERM unless told otherwise, and answers what its kill does', () => {
    const stub = child(4242);
    stub.kill.mockReturnValueOnce(false);

    expect(stopChild(stub)).toBe(false);
    expect(stopChild(stub, 'SIGKILL')).toBe(true);
    expect(stub.kill.mock.calls).toEqual([['SIGTERM'], ['SIGKILL']]);
  });
});

describe('killProcessTree', () => {
  afterEach(restoreHost);

  it('a child with no pid: no kill at all, its own included, which would signal pid 0', () => {
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    const stub = child(undefined);

    killProcessTree(stub, { groupLeader: true, throughChild: true });

    expect(kill).not.toHaveBeenCalled();
    expect(spawnSync).not.toHaveBeenCalled();
    expect(stub.kill).not.toHaveBeenCalled();
  });

  it.skipIf(!onPosix)('POSIX, a group leader: SIGKILLs the whole group through the negated pid', () => {
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    const stub = child(4242);

    killProcessTree(stub, { groupLeader: true, throughChild: false });

    expect(kill).toHaveBeenCalledExactlyOnceWith(-4242, 'SIGKILL');
    expect(stub.kill).not.toHaveBeenCalled();
  });

  it.skipIf(!onPosix)('POSIX, not a leader: SIGKILLs the pid alone — it has no group of its own', () => {
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);

    killProcessTree(child(4242), { groupLeader: false, throughChild: false });

    expect(kill).toHaveBeenCalledExactlyOnceWith(4242, 'SIGKILL');
  });

  it('Windows: taskkill /T /F takes the whole tree, the leader option notwithstanding', () => {
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    asWindows();

    killProcessTree(child(4242), { groupLeader: false, throughChild: false });

    expect(spawnSync).toHaveBeenCalledExactlyOnceWith(TASKKILL, ['/pid', '4242', '/T', '/F'], expect.anything());
    expect(kill).not.toHaveBeenCalled();
  });

  it('Windows: the taskkill sweep is one counted spawn; a POSIX group kill counts nothing', () => {
    vi.spyOn(process, 'kill').mockImplementation(() => true);
    resetWorkCounterState();
    observeWorkCounts();
    try {
      if (onPosix) {
        killProcessTree(child(4242), { groupLeader: true, throughChild: false });
        expect(readWorkCounters()['io.process.spawns']).toBe(0);
      }
      asWindows();
      killProcessTree(child(4242), { groupLeader: false, throughChild: false });
      expect(readWorkCounters()['io.process.spawns']).toBe(1);
    } finally {
      resetWorkCounterState();
    }
  });

  it('Windows, throughChild: the child\'s own kill comes BEFORE the taskkill sweep', () => {
    // libuv records the signal only when `child.kill`'s own TerminateProcess lands
    // (`uv_process_kill` sets `exit_signal`); a taskkill first leaves `exit` reading (1, null).
    const order: string[] = [];
    const stub = child(4242);
    stub.kill.mockImplementation(() => {
      order.push('child.kill');
      return true;
    });
    spawnSync.mockImplementation(() => {
      order.push('taskkill');
      return { status: 0 };
    });
    asWindows();

    killProcessTree(stub, { groupLeader: false, throughChild: true });

    expect(order).toStrictEqual(['child.kill', 'taskkill']);
    expect(stub.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL');
  });

  it('throughChild: the child\'s own kill too, so a refusal surfaces as its `error`', () => {
    vi.spyOn(process, 'kill').mockImplementation(() => true);
    const stub = child(4242);

    killProcessTree(stub, { groupLeader: true, throughChild: true });

    expect(stub.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL');
  });

  it.skipIf(!onPosix).each(['ESRCH', 'EPERM'])('reads %s as "already gone" and says nothing', (code) => {
    // ESRCH: no such group. EPERM: the group id has been recycled to a process this uid may not
    // signal — which, for a group WE created, also means every process of ours in it has exited.
    vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error(code), { code });
    });

    expect(() => {
      killProcessTree(child(9999), { groupLeader: true, throughChild: false });
    }).not.toThrow();
  });

  it.skipIf(!onPosix)('lets anything else thrown by the kill stay loud instead of reporting the tree reaped', () => {
    vi.spyOn(process, 'kill').mockImplementation(() => {
      throw new TypeError('kill is not a function');
    });

    expect(() => {
      killProcessTree(child(9999), { groupLeader: true, throughChild: false });
    }).toThrow(TypeError);
  });
});

describe('windowsTaskkillPath', () => {
  // A bare `taskkill` resolves through PATH, so a PATH entry ahead of System32 could stand in for
  // it. The path comes from SystemRoot alone; this only computes it, so it runs on every host.
  afterEach(restoreHost);

  it('names taskkill.exe in System32 under SystemRoot', () => {
    vi.stubEnv('SystemRoot', SYSTEM_ROOT);
    expect(windowsTaskkillPath()).toBe(TASKKILL);
  });

  it.each([
    ['missing', undefined],
    ['empty', ''],
  ])('refuses a %s SystemRoot by name instead of falling back to PATH', (_label, value) => {
    vi.stubEnv('SystemRoot', value);
    expect(() => windowsTaskkillPath()).toThrow(/SystemRoot/);
  });

  it('Windows with only SYSTEMROOT (the spelling Git Bash hands a child): finds taskkill under it', () => {
    asWindows();
    vi.stubEnv('SystemRoot', undefined);
    vi.stubEnv('SYSTEMROOT', SYSTEM_ROOT);

    killProcessTree(child(4242), { groupLeader: false, throughChild: false });

    expect(spawnSync).toHaveBeenCalledExactlyOnceWith(TASKKILL, ['/pid', '4242', '/T', '/F'], expect.anything());
  });

  it('Windows with no SystemRoot: the tree kill refuses loudly and spawns nothing', () => {
    asWindows();
    vi.stubEnv('SystemRoot', undefined);

    expect(() => {
      killProcessTree(child(4242), { groupLeader: false, throughChild: false });
    }).toThrow(/SystemRoot/);
    expect(spawnSync).not.toHaveBeenCalled();
  });
});
