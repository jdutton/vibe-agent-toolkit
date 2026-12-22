/**
 * The io timing core, on a clock the test moves: self time, waiting time and time in flight, what
 * a throw leaves, what a worker hands over, and that a timer that is off never reads its clock.
 */

import { describe, expect, it, vi } from 'vitest';

import { CHILD_RUNNING, checkedIoTime, IoTimer, type IoTimeRow } from '../src/io/place/io-timing.js';
import { performSync } from '../src/io/place/primitives.js';

const LSTAT = 'io.fs.lstat';
const READS = 'io.fs.reads';

/** A started timer on a clock that moves only when `pass` is called. */
function timerAt(): { readonly timer: IoTimer; readonly pass: (ms: number) => void } {
  let now = 1000;
  const timer = new IoTimer(() => now);
  timer.start();
  return {
    timer,
    pass: (ms) => {
      now += ms;
    },
  };
}

/** One row, as the timer lists it. */
function row(op: IoTimeRow['op'], mode: IoTimeRow['mode'], calls: number, ms: number, longestMs: number): IoTimeRow {
  return { op, place: 'root', mode, calls, ms, longestMs };
}

/** A promise and the function that settles it. */
function pending(): { readonly promise: Promise<void>; readonly resolve: () => void } {
  return Promise.withResolvers<void>();
}

describe('a synchronous call', () => {
  it('records its calls, their time and the longest, apart by op and place', () => {
    const { timer, pass } = timerAt();
    for (const ms of [3, 5]) timer.sync(LSTAT, 'root', () => pass(ms));
    timer.sync(LSTAT, 'host', () => pass(1));
    expect(timer.read().rows).toEqual([
      row(LSTAT, 'sync', 2, 8, 5),
      { ...row(LSTAT, 'sync', 1, 1, 1), place: 'host' },
    ]);
  });

  it('is charged its own time only: a call made inside it is charged once', () => {
    const { timer, pass } = timerAt();
    timer.sync(READS, 'root', () => {
      pass(2);
      timer.sync(LSTAT, 'root', () => pass(10));
      pass(1);
    });
    timer.sync(READS, 'root', () => pass(4));
    expect(timer.read().rows).toEqual([row(LSTAT, 'sync', 1, 10, 10), row(READS, 'sync', 2, 7, 4)]);
  });

  it('is recorded when it throws, and the error is the call\'s own', () => {
    const { timer, pass } = timerAt();
    const refused = new Error('refused');
    expect(() =>
      timer.sync(LSTAT, 'root', () => {
        pass(6);
        throw refused;
      }),
    ).toThrow(refused);
    timer.sync(READS, 'root', () => pass(1));
    expect(timer.read().rows).toEqual([row(LSTAT, 'sync', 1, 6, 6), row(READS, 'sync', 1, 1, 1)]);
  });

  it('whose place is known only after it stops the clock before the place is asked', () => {
    const { timer, pass } = timerAt();
    const answer = timer.syncPlacedAfter(
      'io.resolve.calls',
      () => {
        pass(50);
        return 'host';
      },
      () => {
        pass(2);
        return 'found';
      },
    );
    expect(answer).toBe('found');
    expect(timer.read().rows).toEqual([{ ...row('io.resolve.calls', 'sync', 1, 2, 2), place: 'host' }]);
  });

  it('made in steps is one call, charged the steps and never the time between them', () => {
    const { timer, pass } = timerAt();
    const step = timer.steps('io.fs.readdir', 'root');
    step(() => pass(3));
    pass(1000);
    step(() => pass(4));
    expect(timer.read().rows).toEqual([row('io.fs.readdir', 'sync', 1, 7, 7)]);
  });
});

describe('an asynchronous call', () => {
  it('that coincides with another sums to both and is in flight once', async () => {
    const { timer, pass } = timerAt();
    const [first, second] = [pending(), pending()];
    const both = [timer.async(READS, 'root', () => first.promise), timer.async(LSTAT, 'root', () => second.promise)];
    expect(timer.read().inFlight).toEqual([
      { op: 'all', ms: 0, open: 2 },
      { op: LSTAT, ms: 0, open: 1 },
      { op: READS, ms: 0, open: 1 },
    ]);
    pass(10);
    first.resolve();
    second.resolve();
    await Promise.all(both);
    expect(timer.read()).toEqual({
      rows: [row(LSTAT, 'async', 1, 10, 10), row(READS, 'async', 1, 10, 10)],
      inFlight: [
        { op: 'all', ms: 10, open: 0 },
        { op: LSTAT, ms: 10, open: 0 },
        { op: READS, ms: 10, open: 0 },
      ],
    });
  });

  it('is in flight only while it is: a gap between two is not', async () => {
    const { timer, pass } = timerAt();
    const each = async (ms: number): Promise<void> => {
      const { promise, resolve } = pending();
      const call = timer.async(READS, 'root', () => promise);
      pass(ms);
      resolve();
      await call;
    };
    await each(5);
    pass(100);
    await each(7);
    expect(timer.read().inFlight).toEqual([{ op: 'all', ms: 12, open: 0 }, { op: READS, ms: 12, open: 0 }]);
  });

  it.each(['a rejection', 'a throw before its promise'])('ends on %s, leaving nothing in flight', async (how) => {
    const { timer, pass } = timerAt();
    const refused = new Error('refused');
    const call = async (): Promise<void> =>
      await timer.async(READS, 'root', () => {
        pass(4);
        if (how === 'a rejection') return Promise.reject(refused);
        throw refused;
      });
    await expect(call()).rejects.toBe(refused);
    expect(timer.read()).toEqual({
      rows: [row(READS, 'async', 1, 4, 4)],
      inFlight: [{ op: 'all', ms: 4, open: 0 }, { op: READS, ms: 4, open: 0 }],
    });
  });

  it('still open is in flight up to the reading, and no finished call', () => {
    const { timer, pass } = timerAt();
    timer.wait(CHILD_RUNNING, 'root');
    pass(9);
    expect(timer.read()).toEqual({ rows: [], inFlight: [{ op: 'all', ms: 9, open: 1 }, { op: CHILD_RUNNING, ms: 9, open: 1 }] });
  });
});

describe('a worker\'s time', () => {
  it('is drained by the take, and handed back lands in the next one', () => {
    const { timer, pass } = timerAt();
    timer.sync(READS, 'root', () => pass(3));
    const taken = timer.take();
    expect(taken).toEqual([row(READS, 'sync', 1, 3, 3)]);
    expect(timer.take()).toEqual([]);
    timer.giveBack(taken ?? []);
    timer.sync(READS, 'root', () => pass(5));
    expect(timer.take()).toEqual([row(READS, 'sync', 2, 8, 5)]);
  });

  it('settled in its parent lands under workers and never under the parent\'s own', () => {
    const { timer, pass } = timerAt();
    timer.sync(READS, 'root', () => pass(1));
    timer.settle(checkedIoTime([row(READS, 'sync', 2, 30, 20)]));
    timer.settle([row(READS, 'sync', 1, 25, 25)]);
    timer.settle(checkedIoTime(null));
    expect(timer.read().rows).toEqual([row(READS, 'sync', 1, 1, 1)]);
    expect(timer.readWorkers()).toEqual([row(READS, 'sync', 3, 55, 25)]);
  });

  it.each<[string, unknown]>([
    ['nothing', undefined],
    ['an object', {}],
    ['an unknown op', [{ ...row(READS, 'sync', 1, 1, 1), op: 'content.read' }]],
    ['an unknown place', [{ ...row(READS, 'sync', 1, 1, 1), place: 'elsewhere' }]],
    ['an unknown mode', [{ ...row(READS, 'sync', 1, 1, 1), mode: 'both' }]],
    ['a time that is no number', [{ ...row(READS, 'sync', 1, 1, 1), ms: '1' }]],
    ['a row that is no object', [null]],
  ])('is refused when it is %s', (_what, time) => {
    expect(() => checkedIoTime(Array.isArray(time) ? [row(READS, 'sync', 1, 1, 1), ...(time as unknown[])] : time)).toThrow(TypeError);
  });
});

describe('a timer that is off', () => {
  it('never reads its clock, and answers what each call answers', async () => {
    const clock = vi.fn(() => 0);
    const timer = new IoTimer(clock);
    expect(timer.on).toBe(false);
    expect(timer.sync(LSTAT, 'root', () => 1)).toBe(1);
    expect(timer.syncPlacedAfter(LSTAT, () => 'root', () => 2)).toBe(2);
    expect(timer.steps(LSTAT, 'root')(() => 3)).toBe(3);
    expect(await timer.async(LSTAT, 'root', () => Promise.resolve(4))).toBe(4);
    timer.wait(CHILD_RUNNING, 'root')();
    expect(timer.take()).toBeNull();
    expect(clock).not.toHaveBeenCalled();
  });

  it('still asks a lookup its place, which counts it', () => {
    const placed = vi.fn(() => 'host' as const);
    new IoTimer(() => 0).syncPlacedAfter(LSTAT, placed, () => 1);
    expect(placed).toHaveBeenCalledTimes(1);
  });
});

describe('what the clock costs', () => {
  it('counts a pair of reads for every step, call and wait, so a call made in steps is more than one', () => {
    const { timer } = timerAt();
    const step = timer.steps('io.fs.readdir', 'root');
    for (let each = 0; each < 3; each += 1) step(() => undefined);
    timer.sync(LSTAT, 'root', () => undefined);
    timer.wait(CHILD_RUNNING, 'root')();
    expect(timer.clockPairs).toBe(5);
    timer.reset();
    expect(timer.clockPairs).toBe(0);
  });

  it('is one pair of reads each', () => {
    let now = 0;
    const timer = new IoTimer(() => (now += 0.5));
    expect(timer.clockPairMs()).toBeCloseTo(1, 2);
  });
});

it('adds no frame of the timer to the stack of a blocking call it does not time', () => {
  const stackOf = (): string => {
    try {
      return performSync('lstatSync', LSTAT, process.cwd(), null, () => {
        throw new Error('refused');
      });
    } catch (error: unknown) {
      return (error as Error).stack ?? '';
    }
  };
  expect(stackOf()).toContain('performSync');
  expect(stackOf()).not.toContain('IoTimer');
});
