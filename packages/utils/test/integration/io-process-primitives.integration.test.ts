/**
 * The process primitives count every child they start and every PATH search they make: a spawn
 * counts `io.process.spawns` and the place of the child's cwd (git's place by construction for a
 * git spawn), `whichSync` counts `io.resolve.calls` and the place of the executable it found, and
 * `kill` counts nothing (process control). Integration tier because the point is real children.
 */

import nodeChildProcess from 'node:child_process';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import which from 'which';

import { CHILD_RUNNING, ioTimer } from '../../src/io/place/io-timing.js';
import { resolvedRootSpellingsOf } from '../../src/io/place/primitives.js';
import { withPlaceRoot } from '../../src/io/place/root-store.js';
import { kill, spawn, spawnAt, spawnSync, whichSync } from '../../src/io/process/primitives.js';
import { spawnHardened, spawnHardenedAt } from '../../src/io/process/spawn-hardened.js';
import { safePath } from '../../src/path-core.js';
import { type HostileTree, hostileTreePerTest } from '../../src/testing/hostile-tree.js';
import { readIoIntent, readWorkCounters, resetWorkCounterState } from '../../src/work-counters.js';
import { closed, QUIT } from '../helpers/children.js';

/** Every counter that moved, with how far. */
function moved(): Record<string, number> {
  return Object.fromEntries(Object.entries(readWorkCounters()).filter(([, n]) => n !== 0));
}

/** The place counters that moved (the intent counters excluded). */
function placesMoved(): Record<string, number> {
  return Object.fromEntries(
    Object.entries(moved()).filter(([name]) => name.startsWith('io.place.') && name !== 'io.place.unintended' && name !== 'io.place.purposeMismatch'),
  );
}

/** Run `work` in a place-root bracket over `root`, its spellings made before the counters reset. */
function inRootOf<T>(root: string, work: () => T): T {
  const made = resolvedRootSpellingsOf(root);
  resetWorkCounterState();
  return withPlaceRoot(made, work);
}

describe('process primitives', () => {
  const hostile = hostileTreePerTest('io-process-primitives-');
  const tree = (): HostileTree => hostile.tree();

  const inRoot = <T>(work: () => T): T => inRootOf(tree().root, work);

  beforeEach(() => {
    hostile.plant();
    resetWorkCounterState();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    resetWorkCounterState();
    ioTimer.reset();
    hostile.clear();
  });

  it('spawnSync counts one spawn at the place of its cwd', () => {
    const result = inRoot(() => spawnSync(process.execPath, QUIT, { cwd: tree().member, stdio: 'ignore' }));
    expect(result.status).toBe(0);
    expect(moved()).toEqual({ 'io.process.spawns': 1, 'io.place.root': 1 });
  });

  it('spawnSync with no cwd is classified by the current directory', () => {
    inRootOf(process.cwd(), () => spawnSync(process.execPath, QUIT, { stdio: 'ignore' }));
    expect(moved()).toEqual({ 'io.process.spawns': 1, 'io.place.root': 1 });
  });

  it('spawnSync counts a spawn that fails to start', () => {
    const missing = safePath.join(tree().root, 'no-such-executable');
    const result = inRoot(() => spawnSync(missing, [], { cwd: tree().root, stdio: 'ignore' }));
    expect(result.error).toMatchObject({ code: 'ENOENT' });
    expect(moved()).toEqual({ 'io.process.spawns': 1, 'io.place.root': 1 });
  });

  it('spawnSync outside the root notes the spawn unintended', () => {
    inRoot(() => spawnSync(process.execPath, QUIT, { cwd: tree().outside, stdio: 'ignore' }));
    expect(readWorkCounters()['io.process.spawns']).toBe(1);
    expect(readWorkCounters()['io.place.root']).toBe(0);
    expect(readWorkCounters()['io.place.unintended']).toBe(1);
    expect(readIoIntent()['spawnSync']?.unintended.count).toBe(1);
  });

  it('spawn counts one spawn at the place of its cwd when it starts the child', async () => {
    const child = inRoot(() => spawn(process.execPath, QUIT, { cwd: tree().member, stdio: 'ignore' }));
    expect(moved()).toEqual({ 'io.process.spawns': 1, 'io.place.root': 1 });
    await closed(child);
    expect(child.exitCode).toBe(0);
  });

  it('spawnAt git counts one spawn at place git and classifies nothing', async () => {
    const child = inRoot(() => spawnAt('git', process.execPath, QUIT, { cwd: tree().outside, stdio: 'ignore' }));
    await closed(child);
    expect(moved()).toEqual({ 'io.process.spawns': 1, 'io.place.git': 1 });
  });

  describe('timed', () => {
    /** `work` in the root, timed from there: the root's own realpath is made before. */
    const timedInRoot = <T>(work: () => T): T =>
      inRoot(() => {
        ioTimer.start();
        return work();
      });

    /** The mode of each op timed, in dump order. */
    const modes = (): string[] => ioTimer.read().rows.map(({ op, mode, calls }) => `${op} ${mode} ${String(calls)}`);
    /** The ops with a call still open. */
    const running = (): string[] => ioTimer.read().inFlight.filter(({ open }) => open > 0).map(({ op }) => op);

    it("a child's running time is waited for, from its start to its exit; only starting it blocks", async () => {
      const child = timedInRoot(() => spawn(process.execPath, QUIT, { cwd: tree().member, stdio: 'ignore' }));
      expect(modes()).toEqual(['io.process.spawns sync 1']);
      expect(running()).toEqual(['all', CHILD_RUNNING]);
      await closed(child);
      expect(modes()).toEqual(['io.process.spawns sync 1', `${CHILD_RUNNING} async 1`]);
      expect(running()).toEqual([]);
    });

    it('a command that cannot start is never running, and raises the error it raised untimed', async () => {
      const child = timedInRoot(() => spawn(safePath.join(tree().root, 'no-such-executable'), [], { cwd: tree().root, stdio: 'ignore' }));
      // An error listener of the timer's own would swallow a failed start nobody listens for.
      expect(child.listenerCount('error')).toBe(0);
      const error = await new Promise((resolve) => child.once('error', resolve));
      expect(error).toMatchObject({ code: 'ENOENT', syscall: expect.stringContaining('spawn') as string });
      expect(modes()).toEqual(['io.process.spawns sync 1']);
      expect(running()).toEqual([]);
    });

    it("a child at place git is not timed running: its caller times each request", async () => {
      await closed(timedInRoot(() => spawnAt('git', process.execPath, QUIT, { cwd: tree().root, stdio: 'ignore' })));
      expect(modes()).toEqual(['io.process.spawns sync 1']);
    });
  });

  it('looks the node function up at call time, so a patch of the module object sees the call', () => {
    const spy = vi.spyOn(nodeChildProcess, 'spawnSync');
    inRoot(() => spawnSync(process.execPath, QUIT, { cwd: tree().root, stdio: 'ignore' }));
    expect(spy).toHaveBeenCalledOnce();
  });

  it('whichSync counts one resolve at the place of the executable it found', () => {
    const found = inRoot(() => whichSync('node'));
    expect(found).toBe(which.sync('node'));
    expect(readWorkCounters()['io.resolve.calls']).toBe(1);
    expect(Object.values(placesMoved())).toEqual([1]);
    // A PATH search reaches the operator's PATH: never a note against the intent counters.
    expect(readWorkCounters()['io.place.unintended']).toBe(0);
    expect(readWorkCounters()['io.place.purposeMismatch']).toBe(0);
  });

  it('whichSync of a command not on PATH throws and counts one resolve at host', () => {
    expect(() => inRoot(() => whichSync('vat-no-such-command-anywhere'))).toThrow(/not found/u);
    expect(moved()).toEqual({ 'io.resolve.calls': 1, 'io.place.host': 1 });
  });

  it('whichSync of a command not on PATH, with no root, counts the resolve unclassified', () => {
    expect(() => whichSync('vat-no-such-command-anywhere')).toThrow(/not found/u);
    expect(moved()).toEqual({ 'io.resolve.calls': 1, 'io.place.unclassified': 1 });
  });

  it('kill counts nothing', async () => {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    const exited = closed(child);
    const before = moved();
    const pid = child.pid;
    if (pid === undefined) throw new Error('the child did not start');
    kill(pid, 'SIGKILL');
    await exited;
    expect(moved()).toEqual(before);
  });
});

describe('the hardened spawn', () => {
  const hostile = hostileTreePerTest('io-process-hardened-');
  beforeEach(() => {
    hostile.plant();
    resetWorkCounterState();
  });
  afterEach(() => {
    resetWorkCounterState();
    hostile.clear();
  });

  it('spawnHardened classifies its cwd, as the spawn primitive does', async () => {
    const child = inRootOf(hostile.tree().root, () => spawnHardened(process.execPath, QUIT, { cwd: hostile.tree().root, stdio: 'ignore' }));
    await closed(child);
    expect(moved()).toEqual({ 'io.process.spawns': 1, 'io.place.root': 1 });
  });

  it('spawnHardenedAt git counts at place git, and a bare command its PATH search', async () => {
    const child = spawnHardenedAt('git', 'node', QUIT, { cwd: hostile.tree().outside, stdio: 'ignore' });
    await closed(child);
    expect(readWorkCounters()['io.process.spawns']).toBe(1);
    expect(readWorkCounters()['io.place.git']).toBe(1);
    expect(readWorkCounters()['io.resolve.calls']).toBe(1);
  });
});
