/**
 * A test reset of the work counters takes back the exit write an installed dump
 * registered, so the next test can install one again without leaving a second
 * write behind to file the same counts at exit.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

import { WORK_COUNTERS_ENV } from '../../src/io/env.js';
import { tempDirTracker } from '../../src/testing/temp-dir.js';
import { __resetWorkCountersForTest } from '../../src/testing.js';
import { installWorkCounterDump } from '../../src/work-counter-dump.js';

const scratch = tempDirTracker('work-counter-dump-reset-');

describe('resetting the work counters under test', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    __resetWorkCountersForTest();
    scratch.cleanupAll();
  });

  it('removes the exit write an installed dump registered', () => {
    vi.stubEnv(WORK_COUNTERS_ENV, scratch.create());
    const listeners = process.listenerCount('exit');

    installWorkCounterDump('cli');
    expect(process.listenerCount('exit')).toBe(listeners + 1);

    __resetWorkCountersForTest();
    expect(process.listenerCount('exit')).toBe(listeners);
  });

  it('refuses a second install in one process: two exit writes would file the same counts twice', () => {
    vi.stubEnv(WORK_COUNTERS_ENV, scratch.create());
    installWorkCounterDump('cli');
    expect(() => {
      installWorkCounterDump('cli');
    }).toThrow(/called twice/);
  });
});
