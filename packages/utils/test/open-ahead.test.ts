/**
 * Both ends of the opens made ahead, with no thread: what the caller believes and waits for over a
 * helper that is only a table and its events, and what the helper does with the table it is handed.
 * The two together, in two threads, are `integration/open-ahead.integration.test.ts`.
 */

import { EventEmitter } from 'node:events';
import type { Worker } from 'node:worker_threads';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { openUntaken } from '../src/io/fs/open-ahead-untaken.js';
import { LONGEST_OPEN_MS, OPEN_STATE, openAhead, type OpenAheadData, type OpensAhead } from '../src/io/fs/open-ahead.js';
import * as fsPrimitives from '../src/io/fs/primitives.js';
import { ioTimer } from '../src/io/place/io-timing.js';
import { withGivenRoot } from '../src/io/place/root-store.js';
import * as processPrimitives from '../src/io/process/primitives.js';
import { safePath, toForwardSlash } from '../src/path-core.js';
import { readWorkCounters } from '../src/work-counters.js';

const HERE = toForwardSlash(import.meta.dirname);
/** A file that opens, as often as it is asked for. */
const PRESENT = toForwardSlash(import.meta.filename);
const ABSENT = safePath.join(HERE, 'no-such-file.txt');
const [FIRST, SECOND, THIRD] = ['a.ts', 'b.ts', 'c.ts'].map((name) => safePath.join(HERE, name)) as [string, string, string];

/** The io a helper hands back: three opens, untimed. */
const HELPER_IO = { counts: { 'io.fs.open': 3 }, time: null };

/** The opens over a helper that does nothing by itself. */
interface Idle {
  readonly opens: OpensAhead;
  readonly helper: EventEmitter;
  readonly entry: string;
  readonly given: OpenAheadData;
}

function withIdleHelper(): Idle {
  const helper = new EventEmitter();
  const start = vi.spyOn(processPrimitives, 'startWorker').mockReturnValue(helper as Worker);
  const opens = withGivenRoot(HERE, () => openAhead([FIRST, SECOND, THIRD]));
  const [entry, options] = start.mock.calls[0] ?? [];
  return { opens, helper, entry: String(entry), given: options?.workerData as OpenAheadData };
}

/** Have the host refuse a thread with `error`. */
function refusingAThread(error: Error): void {
  vi.spyOn(processPrimitives, 'startWorker').mockImplementation(() => { throw error; });
}

const opensCounted = (): number => readWorkCounters()['io.fs.open'];

afterEach(() => {
  vi.restoreAllMocks();
  ioTimer.reset();
});

describe('openAhead', () => {
  it('hands the built helper the paths, a table with a cell to stop it by, the root, and whether io is timed', () => {
    const { entry, given } = withIdleHelper();
    vi.restoreAllMocks();
    ioTimer.start();

    expect(toForwardSlash(entry)).toMatch(/\/dist\/io\/fs\/open-ahead-worker\.js$/);
    expect(given).toEqual({ paths: [FIRST, SECOND, THIRD], states: new Int32Array(4), rootSpellings: expect.arrayContaining([HERE]), timed: false });
    expect(given.states.buffer).toBeInstanceOf(SharedArrayBuffer);
    expect(withIdleHelper().given.timed).toBe(true);
  });

  it('believes only an open that succeeded, and takes a path the helper has not reached', () => {
    const { opens, given } = withIdleHelper();
    given.states.set([OPEN_STATE.opened, OPEN_STATE.callers, OPEN_STATE.waiting]);

    expect([FIRST, SECOND, THIRD, ABSENT].map((path) => opens.opened(path))).toEqual([true, false, false, false]);
    expect([...given.states]).toEqual([OPEN_STATE.opened, OPEN_STATE.callers, OPEN_STATE.callers, 0]);
  });

  it('waits for the open the helper is in the middle of, and believes how it ended', () => {
    const { opens, given } = withIdleHelper();
    given.states.set([OPEN_STATE.helperOpening, OPEN_STATE.helperOpening]);
    vi.spyOn(Atomics, 'wait').mockImplementation(((_cells: Int32Array, place: number) => {
      given.states[place] = place === 0 ? OPEN_STATE.opened : OPEN_STATE.callers;
      return 'ok';
    }) as unknown as typeof Atomics.wait);

    expect([opens.opened(FIRST), opens.opened(SECOND)]).toEqual([true, false]);
  });

  it('gives up on an open that outlasts the limit: the file is then the caller\'s', () => {
    const { opens, given } = withIdleHelper();
    given.states[0] = OPEN_STATE.helperOpening;
    const wait = vi.spyOn(Atomics, 'wait').mockReturnValue('timed-out');

    expect(opens.opened(FIRST)).toBe(false);
    expect(wait.mock.calls.map((asked) => asked[3])).toEqual([LONGEST_OPEN_MS]);
  });

  it('does not wait for a helper known to be gone, one that failed in the middle of an open included', () => {
    const { opens, helper, given } = withIdleHelper();
    given.states[0] = OPEN_STATE.helperOpening;
    const wait = vi.spyOn(Atomics, 'wait').mockReturnValue('timed-out');
    // With no listener, an emitter throws its error here.
    helper.emit('error', new Error('planted'));
    helper.emit('exit', 1);

    expect(opens.opened(FIRST)).toBe(false);
    expect(wait).not.toHaveBeenCalled();
  });

  it('tells the helper to stop, settles once it is gone, and has counted what it did', async () => {
    const { opens, helper, given } = withIdleHelper();
    const before = opensCounted();
    let settled = false;
    const stopped = opens.stop().then(() => { settled = true; });
    await Promise.resolve();

    expect(given.states[3]).toBe(1);
    expect(settled).toBe(false);

    helper.emit('message', HELPER_IO);
    helper.emit('exit', 0);
    await stopped;
    expect(opensCounted() - before).toBe(3);
  });

  it('leaves every file to the caller when the host gives no thread', async () => {
    refusingAThread(Object.assign(new Error('planted'), { code: 'ERR_WORKER_INIT_FAILED' }));
    const opens = openAhead([FIRST]);

    expect(opens.opened(FIRST)).toBe(false);
    await opens.stop();
  });

  it('throws any other failure to start one', () => {
    const planted = new Error('planted');
    refusingAThread(planted);

    expect(() => openAhead([FIRST])).toThrow(planted);
  });
});

/** A table for `paths` paths whose cells hold `states`. */
function tableOf(paths: number, states: readonly number[] = []): Int32Array {
  const table = new Int32Array(new SharedArrayBuffer((paths + 1) * Int32Array.BYTES_PER_ELEMENT));
  table.set(states);
  return table;
}

describe('openUntaken', () => {
  it('opens what nobody took, leaves a refused file to the caller, and goes on past both', () => {
    const paths = [PRESENT, ABSENT, PRESENT, PRESENT];
    const states = tableOf(4, [OPEN_STATE.waiting, OPEN_STATE.waiting, OPEN_STATE.callers, OPEN_STATE.waiting]);
    const open = vi.spyOn(fsPrimitives, 'openOnceSync');
    withGivenRoot(HERE, () => { openUntaken(paths, states); });

    expect([...states]).toEqual([OPEN_STATE.opened, OPEN_STATE.callers, OPEN_STATE.callers, OPEN_STATE.opened, 0]);
    expect(open.mock.calls.map(([path]) => path)).toEqual([PRESENT, ABSENT, PRESENT]);
  });

  it('takes a path before it opens it, and wakes whoever waits once it has said what became of it', () => {
    const states = tableOf(1);
    const seen: number[] = [];
    vi.spyOn(fsPrimitives, 'openOnceSync').mockImplementation(() => { seen.push(states[0] ?? -1); });
    const notify = vi.spyOn(Atomics, 'notify').mockImplementation(() => { seen.push(states[0] ?? -1); return 0; });
    openUntaken([FIRST], states);

    expect(seen).toEqual([OPEN_STATE.helperOpening, OPEN_STATE.opened]);
    expect(notify).toHaveBeenCalledExactlyOnceWith(states, 0);
  });

  it('stops after the open it is in once told to', () => {
    const states = tableOf(3);
    vi.spyOn(fsPrimitives, 'openOnceSync').mockImplementation((path) => { if (path === SECOND) states[3] = 1; });
    openUntaken([FIRST, SECOND, THIRD], states);

    expect([...states]).toEqual([OPEN_STATE.opened, OPEN_STATE.opened, OPEN_STATE.waiting, 1]);
  });

  it('ends on anything but a file\'s own refusal, saying nothing of that path or of the rest', () => {
    const states = tableOf(2);
    const planted = new Error('planted');
    vi.spyOn(fsPrimitives, 'openOnceSync').mockImplementation(() => { throw planted; });

    expect(() => { openUntaken([FIRST, SECOND], states); }).toThrow(planted);
    expect([...states]).toEqual([OPEN_STATE.helperOpening, OPEN_STATE.waiting, 0]);
  });
});

/** Run the thread's entry in this one, as a thread handed `rootSpellings`, over one file that opens. */
async function ranAsThread(rootSpellings: readonly string[] | null, timed: boolean): Promise<{ states: number[]; sent: unknown[] }> {
  const states = tableOf(1);
  const sent: unknown[] = [];
  const workerData: OpenAheadData = { paths: [PRESENT], states, rootSpellings, timed };
  // Its own copies of the modules: counting is deferred for the life of the thread.
  vi.resetModules();
  vi.doMock('node:worker_threads', async (importOriginal) => ({
    ...(await importOriginal<object>()),
    workerData,
    parentPort: { postMessage: (message: unknown) => sent.push(message) },
  }));
  try {
    await import('../src/io/fs/open-ahead-worker.js');
  } finally {
    vi.doUnmock('node:worker_threads');
    vi.resetModules();
  }
  return { states: [...states], sent };
}

describe('the helper\'s thread', () => {
  it('opens what it is handed under the root it is handed, and sends its io once', async () => {
    const { states, sent } = await ranAsThread([HERE], true);

    expect(states).toEqual([OPEN_STATE.opened, 0]);
    expect(sent).toEqual([{
      counts: expect.objectContaining({ 'io.fs.open': 1, 'io.place.root': 1 }),
      time: [expect.objectContaining({ op: 'io.fs.open', place: 'root', calls: 1 })],
    }]);
  });

  it('opens under no root when it is handed none, untimed when the caller times nothing', async () => {
    const { states, sent } = await ranAsThread(null, false);

    expect(states).toEqual([OPEN_STATE.opened, 0]);
    expect(sent).toEqual([{ counts: { 'io.fs.open': 1, 'io.place.unclassified': 1 }, time: null }]);
  });
});
