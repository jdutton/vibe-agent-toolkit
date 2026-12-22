/**
 * What the io-counting tests share: the io counters an operation moved, measured with VAT's state
 * roots' own spellings made first, and the temp-tree suite hooks that start every test from zeroed
 * counters.
 */

import { afterAll, beforeAll, beforeEach } from 'vitest';

import { vatStateSpellings } from '../../src/io/place/primitives.js';
import type { setupAsyncTempDirSuite } from '../../src/testing/temp-dir.js';
import { __resetWorkCountersForTest } from '../../src/work-counter-dump.js';
import { IO_COUNTER_NAMES, type IoCounter, readWorkCounters } from '../../src/work-counters.js';

/** The io counters that moved, with how much. */
export type IoDelta = Partial<Record<IoCounter, number>>;

/** The io counters that moved since `before` (a {@link readWorkCounters} reading), each non-zero. */
export function ioDeltaSince(before: Readonly<Record<IoCounter, number>>): IoDelta {
  const after = readWorkCounters();
  const delta: IoDelta = {};
  for (const counter of IO_COUNTER_NAMES) {
    const moved = after[counter] - before[counter];
    if (moved !== 0) delta[counter] = moved;
  }
  return delta;
}

/** Every io counter at zero: the reading right after a reset. */
const ZERO_READING = Object.fromEntries(IO_COUNTER_NAMES.map((counter) => [counter, 0])) as Readonly<Record<IoCounter, number>>;

/** The io counters that moved since the work counters were last reset, each non-zero. */
export function ioDeltaSinceReset(): IoDelta {
  return ioDeltaSince(ZERO_READING);
}

/**
 * A reading to measure from: VAT's state roots' spellings are made first (counting's one realpath
 * of each, kept), so a delta from here holds only what the measured work moved. A root needs no
 * priming: counting classifies a given root by its spelling, with no I/O of its own.
 */
function primedReading(): Readonly<Record<IoCounter, number>> {
  vatStateSpellings();
  return readWorkCounters();
}

/** `run`'s answer and the io counters it moved ({@link primedReading}). Synchronous work only. */
export function measuredIo<T>(run: () => T): { readonly answer: T; readonly delta: IoDelta } {
  const before = primedReading();
  const answer = run();
  return { answer, delta: ioDeltaSince(before) };
}

/** The io counters `run` moved, its promise awaited ({@link primedReading}). */
export async function ioDeltaOf(run: () => unknown): Promise<IoDelta> {
  const before = primedReading();
  await run();
  return ioDeltaSince(before);
}

/**
 * Register `suite`'s hooks, each test starting in a fresh temp directory with every work counter
 * zeroed. Register it before the file's own `beforeEach`, which then runs after it.
 */
export function useCountedTempSuite(suite: ReturnType<typeof setupAsyncTempDirSuite>): void {
  beforeAll(suite.beforeAll);
  afterAll(suite.afterAll);
  beforeEach(async () => {
    await suite.beforeEach();
    __resetWorkCountersForTest();
  });
}
