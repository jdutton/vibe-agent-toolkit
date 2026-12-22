/**
 * The io.* family's counting contract: only the io module counts it (`countIo`), a deferring thread
 * keeps its io counts in a tally its parent settles, and the intent recorder keeps the counts and
 * first paths the dump lists.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  countIo,
  countWork,
  deferIoCounting,
  forbidWorkCounting,
  IO_COUNTER_NAMES,
  IO_INTENT_PATHS_KEPT,
  noteIntent,
  readIoIntent,
  readWorkCounters,
  resetWorkCounterState,
  settleIoTally,
  takeIoTally,
  withWorkPhase,
  WORK_COUNTER_NAMES,
  readWorkCountersByPhase,
  type WorkCounter,
} from '../src/work-counters.js';

/** Every counter at zero. */
function allZero(): Record<WorkCounter, number> {
  return Object.fromEntries(WORK_COUNTER_NAMES.map((name) => [name, 0])) as Record<WorkCounter, number>;
}

describe('io counters', () => {
  beforeEach(() => {
    resetWorkCounterState();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    resetWorkCounterState();
  });

  it('names each io counter once, under io., as the last work counters, after schema.files.read', () => {
    expect([...new Set(IO_COUNTER_NAMES)]).toEqual([...IO_COUNTER_NAMES]);
    expect(IO_COUNTER_NAMES.filter((name) => !name.startsWith('io.'))).toEqual([]);
    const first = WORK_COUNTER_NAMES.indexOf('schema.files.read') + 1;
    expect(WORK_COUNTER_NAMES.slice(first)).toEqual(IO_COUNTER_NAMES);
  });

  it('refuses an io counter through countWork, at compile time and at run time', () => {
    // @ts-expect-error -- countWork's counter type excludes every io counter; this proves the compiler refuses it
    expect(() => countWork('io.fs.stat', 1)).toThrow(/is counted by the io module/);
    expect(readWorkCounters()['io.fs.stat']).toBe(0);
  });

  it('counts an io counter through countIo, into the current phase too', async () => {
    countIo('io.fs.stat', 2);
    await withWorkPhase('p', async () => {
      countIo('io.fs.stat', 1);
      await Promise.resolve();
    });
    expect(readWorkCounters()).toStrictEqual({ ...allZero(), 'io.fs.stat': 3 });
    expect(readWorkCountersByPhase()['p']?.['io.fs.stat']).toBe(1);
  });

  it('refuses a non-io name and a non-count through countIo', () => {
    expect(() => countIo('content.read' as never, 1)).toThrow(RangeError);
    expect(() => countIo('io.fs.stat', -1)).toThrow(RangeError);
    expect(() => countIo('io.fs.stat', 1.5)).toThrow(RangeError);
    expect(readWorkCounters()).toStrictEqual(allZero());
  });

  it('a deferring thread keeps its io counts in its tally, and taking the tally drains it', () => {
    deferIoCounting();
    countIo('io.fs.stat', 2);
    countIo('io.fs.reads', 1);
    countIo('io.fs.stat', 1);
    expect(readWorkCounters()).toStrictEqual(allZero());
    expect(takeIoTally()).toStrictEqual({ 'io.fs.stat': 3, 'io.fs.reads': 1 });
    expect(takeIoTally()).toStrictEqual({});
  });

  it('a deferring thread still counts its other work as it always did', () => {
    deferIoCounting();
    countWork('content.read', 1);
    expect(readWorkCounters()['content.read']).toBe(1);
  });

  it('a forbidden thread that defers io counting neither reports nor throws on an io count', () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    forbidWorkCounting('throw');
    deferIoCounting();
    expect(() => countIo('io.fs.open', 1)).not.toThrow();
    expect(stderr).not.toHaveBeenCalled();
    expect(takeIoTally()).toStrictEqual({ 'io.fs.open': 1 });
  });

  it('settles a tally into the counters and the current phase', async () => {
    settleIoTally({ 'io.fs.stat': 2 });
    await withWorkPhase('p', async () => {
      settleIoTally({ 'io.fs.reads': 4, 'io.place.root': 1 });
      await Promise.resolve();
    });
    expect(readWorkCounters()).toStrictEqual({ ...allZero(), 'io.fs.stat': 2, 'io.fs.reads': 4, 'io.place.root': 1 });
    expect(readWorkCountersByPhase()['p']).toStrictEqual({ ...allZero(), 'io.fs.reads': 4, 'io.place.root': 1 });
  });

  it('settling an empty tally adds nothing', () => {
    settleIoTally({});
    expect(readWorkCounters()).toStrictEqual(allZero());
  });

  it.each([undefined, null, 3, 'io.fs.stat', [1]])('refuses to settle %s, which is not a tally object', (tally) => {
    expect(() => settleIoTally(tally)).toThrow(TypeError);
  });

  it.each<[Record<string, unknown>, string]>([
    [{ 'fs.stat': 1 }, 'a non-io name'],
    [{ 'content.read': 1 }, 'a work counter outside the io family'],
    [{ 'io.fs.stat': -1 }, 'a negative count'],
    [{ 'io.fs.stat': 1.5 }, 'a fraction'],
    [{ 'io.fs.stat': '1' }, 'a string'],
  ])('refuses to settle %o (%s), and adds none of it', (tally) => {
    expect(() => settleIoTally({ 'io.fs.reads': 1, ...tally })).toThrow(RangeError);
    expect(readWorkCounters()).toStrictEqual(allZero());
  });
});

describe('io intent', () => {
  beforeEach(() => {
    resetWorkCounterState();
  });
  afterEach(() => {
    resetWorkCounterState();
  });

  it('is empty when nothing was noted', () => {
    expect(readIoIntent()).toStrictEqual({});
  });

  it('counts each kind in its counter and lists it per entry point', () => {
    noteIntent('unintended', 'readFile', '/elsewhere/a');
    noteIntent('purposeMismatch', 'outside.readFile', '/elsewhere/b');
    noteIntent('unintended', 'readFile', '/elsewhere/c');
    expect(readWorkCounters()['io.place.unintended']).toBe(2);
    expect(readWorkCounters()['io.place.purposeMismatch']).toBe(1);
    expect(readIoIntent()).toStrictEqual({
      readFile: {
        unintended: { count: 2, paths: ['/elsewhere/a', '/elsewhere/c'] },
        purposeMismatch: { count: 0, paths: [] },
      },
      'outside.readFile': {
        unintended: { count: 0, paths: [] },
        purposeMismatch: { count: 1, paths: ['/elsewhere/b'] },
      },
    });
  });

  it('keeps the first IO_INTENT_PATHS_KEPT paths and counts every one', () => {
    const noted = IO_INTENT_PATHS_KEPT + 5;
    for (let index = 0; index < noted; index += 1) noteIntent('unintended', 'stat', `/x/${String(index)}`);
    const entry = readIoIntent()['stat'];
    expect(entry?.unintended.count).toBe(noted);
    expect(readWorkCounters()['io.place.unintended']).toBe(noted);
    expect(entry?.unintended.paths).toEqual(Array.from({ length: IO_INTENT_PATHS_KEPT }, (_, index) => `/x/${String(index)}`));
  });

  it('hands out a snapshot', () => {
    noteIntent('unintended', 'stat', '/x/a');
    const before = readIoIntent();
    noteIntent('unintended', 'stat', '/x/b');
    expect(before['stat']?.unintended).toStrictEqual({ count: 1, paths: ['/x/a'] });
  });

  it('a deferring thread tallies the counter and lists nothing, since no dump of its own is written', () => {
    deferIoCounting();
    noteIntent('unintended', 'stat', '/x/a');
    expect(takeIoTally()).toStrictEqual({ 'io.place.unintended': 1 });
    expect(readIoIntent()).toStrictEqual({});
  });
});

describe('io intent while nothing observes', () => {
  beforeEach(() => {
    vi.stubGlobal('__vatWorkCountsObserved', undefined);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it('counts the counter but keeps no list', async () => {
    vi.resetModules();
    const fresh = await import('../src/work-counters.js');
    fresh.noteIntent('unintended', 'stat', '/x/a');
    expect(fresh.readIoIntent()).toStrictEqual({});
    expect(fresh.readWorkCounters()['io.place.unintended']).toBe(1);
  });
});
