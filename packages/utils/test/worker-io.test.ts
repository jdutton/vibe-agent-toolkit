/**
 * What a worker thread hands its parent with every reply: the io it counted and, when the parent
 * times io, how long it took. One module plays both threads, reset between them.
 */

import { afterEach, describe, expect, it } from 'vitest';

import { __resetWorkCountersForTest } from '../src/exit-dumps.js';
import { ioTimer } from '../src/io/place/io-timing.js';
import { countIo, readWorkCounters } from '../src/work-counters.js';
import { deferWorkerIo, giveBackWorkerIo, ioIsTimed, settleWorkerIo, takeWorkerIo } from '../src/worker-io.js';

const READS = 'io.fs.reads';

/** One read, counted and timed as a primitive does. */
function read(): void {
  countIo(READS, 1);
  ioTimer.sync(READS, 'root', () => undefined);
}

/** The calls timed under workers, whatever they took: a worker's io says nothing of its times itself. */
const workerCalls = (): unknown => ioTimer.readWorkers().map((row) => [row.op, row.calls]);

/** Become the parent: everything this thread did as a worker is forgotten, and io is timed. */
function becomeParent(): void {
  __resetWorkCountersForTest();
  ioTimer.start();
}

describe('worker io', () => {
  afterEach(() => {
    __resetWorkCountersForTest();
  });

  it('carries the counts and no time while the parent times nothing', () => {
    deferWorkerIo(false);
    read();
    expect(takeWorkerIo()).toEqual({ counts: { [READS]: 1 }, time: null });
    expect(takeWorkerIo()).toEqual({ counts: {}, time: null });
  });

  it('carries both once told to time, and what was given back goes with the next', () => {
    deferWorkerIo(true);
    expect(ioIsTimed()).toBe(true);
    read();
    giveBackWorkerIo(takeWorkerIo());
    read();
    const io = takeWorkerIo();
    expect(io.counts).toEqual({ [READS]: 2 });
    expect(takeWorkerIo()).toEqual({ counts: {}, time: [] });
    becomeParent();
    settleWorkerIo(io);
    expect(workerCalls()).toEqual([[READS, 2]]);
  });

  it("settles into the parent's counters, and its time under workers, never the parent's own", () => {
    deferWorkerIo(true);
    read();
    const io = takeWorkerIo();
    becomeParent();
    settleWorkerIo(io);
    expect(readWorkCounters()[READS]).toBe(1);
    expect(ioTimer.read().rows).toEqual([]);
    expect(workerCalls()).toEqual([[READS, 1]]);
  });

  it('refuses to take on a thread that never deferred, and leaves its own times where they are', () => {
    ioTimer.start();
    read();
    expect(() => takeWorkerIo()).toThrow(/never deferred/);
    expect(ioTimer.read().rows.map(({ op }) => op)).toEqual([READS]);
  });

  it.each<[string, unknown]>([
    ['nothing', undefined],
    ['null', null],
    ['a bare tally', { [READS]: 1 }],
    ['counts without a time', { counts: { [READS]: 1 } }],
    ['a time without counts', { time: null }],
    ['good counts and a time that is none', { counts: { [READS]: 1 }, time: 'soon' }],
    ['good counts and a negative time', { counts: { [READS]: 1 }, time: [{ op: READS, place: 'root', mode: 'sync', calls: 1, ms: -50 }] }],
  ])('refuses %s, and adds none of it', (_what, io) => {
    expect(() => settleWorkerIo(io)).toThrow(TypeError);
    expect(readWorkCounters()[READS]).toBe(0);
  });
});
