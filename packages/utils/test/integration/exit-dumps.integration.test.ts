/**
 * The exit dumps' one install: the io timing dump it files, what it does with a directory it cannot
 * make, and that a test reset takes back every exit write, so the next test can install again
 * without leaving a second write behind to file the same figures at exit.
 */

import { readdirSync, readFileSync, writeFileSync } from 'node:fs';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { installExitDumps } from '../../src/exit-dumps.js';
import { GIT_SPAWNS_ENV, IO_TIMING_ENV, WORK_COUNTERS_ENV } from '../../src/io/env.js';
import { existsSync } from '../../src/io/fs/primitives.js';
import { ioTimer } from '../../src/io/place/io-timing.js';
import { safePath } from '../../src/path-core.js';
import { tempDirTracker } from '../../src/testing/temp-dir.js';
import { __resetWorkCountersForTest } from '../../src/testing.js';

const aNumber = expect.any(Number) as number;

const scratch = tempDirTracker('exit-dumps-');

beforeEach(() => {
  for (const name of [GIT_SPAWNS_ENV, IO_TIMING_ENV, WORK_COUNTERS_ENV]) vi.stubEnv(name, '');
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  __resetWorkCountersForTest();
  scratch.cleanupAll();
});

/** Install with the dump on, and what files it. */
function installed(directory: string): () => void {
  vi.stubEnv(IO_TIMING_ENV, directory);
  const before = process.listeners('exit');
  installExitDumps('cli');
  const [write, ...others] = process.listeners('exit').filter((listener) => !before.includes(listener));
  if (write === undefined || others.length > 0) throw new Error('expected one exit write');
  return () => write(0);
}

describe('the io timing dump', () => {
  it('files one body per process: its role, startup, idle, clock cost, own times and workers\'', () => {
    const directory = scratch.create();
    const write = installed(directory);
    existsSync(directory);
    write();
    const files = readdirSync(directory);
    expect(files).toEqual([`io-timing-${String(process.pid)}.json`]);
    const text = readFileSync(safePath.join(directory, files[0] ?? ''), 'utf8');
    const body = JSON.parse(text) as Record<string, unknown>;
    expect(body).toEqual({
      pid: process.pid,
      role: 'cli',
      process: { wallMs: aNumber, cpuUserMs: aNumber, cpuSystemMs: aNumber },
      startupMs: aNumber,
      idleMs: aNumber,
      clock: { pairs: aNumber, pairMs: aNumber },
      own: { rows: expect.any(Array) as unknown[], inFlight: [] },
      workers: [],
    });
    const rows = (body['own'] as { rows: { op: string; calls: number }[] }).rows;
    expect(rows.find(({ op }) => op === 'io.fs.access')?.calls).toBe(1);
    // Rows name an operation and a place, never what was touched.
    expect(text).not.toContain(directory);
    expect(text).not.toContain(process.cwd());
  });

  it('times nothing before the install, and nothing at all while its variable is unset', () => {
    installExitDumps('cli');
    expect(ioTimer.on).toBe(false);
    installed(scratch.create());
    expect(ioTimer.on).toBe(true);
    expect(ioTimer.read().rows).toEqual([]);
  });

  it('reports a directory it cannot make once, times nothing and registers no exit write', () => {
    const file = safePath.join(scratch.create(), 'a-file');
    writeFileSync(file, '');
    vi.stubEnv(IO_TIMING_ENV, safePath.join(file, 'dump'));
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const listeners = process.listenerCount('exit');
    installExitDumps('cli');
    expect(stderr).toHaveBeenCalledOnce();
    expect(String(stderr.mock.calls[0]?.[0])).toMatch(/^vat: io-timing dump failed for /);
    expect(process.listenerCount('exit')).toBe(listeners);
    expect(ioTimer.on).toBe(false);
  });
});

describe('resetting the exit dumps under test', () => {
  it('removes every exit write the install registered', () => {
    vi.stubEnv(WORK_COUNTERS_ENV, scratch.create());
    vi.stubEnv(IO_TIMING_ENV, scratch.create());
    const listeners = process.listenerCount('exit');

    installExitDumps('cli');
    expect(process.listenerCount('exit')).toBe(listeners + 2);

    __resetWorkCountersForTest();
    expect(process.listenerCount('exit')).toBe(listeners);
  });

  it('refuses a second install in one process: two exit writes would file the same counts twice', () => {
    vi.stubEnv(WORK_COUNTERS_ENV, scratch.create());
    installExitDumps('cli');
    expect(() => {
      installExitDumps('cli');
    }).toThrow(/called twice/);
  });
});
