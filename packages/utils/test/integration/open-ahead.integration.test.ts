/**
 * Files opened in a helper thread: only a success is believed, whatever became of the helper, and
 * every open is counted once, by the thread that made it.
 */

import { chmodSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { LONGEST_OPEN_MS, openAhead, type OpensAhead } from '../../src/io/fs/open-ahead.js';
import { openOnceSync } from '../../src/io/fs/primitives.js';
import { ioTimer } from '../../src/io/place/io-timing.js';
import { withGivenRoot } from '../../src/io/place/root-store.js';
import * as processPrimitives from '../../src/io/process/primitives.js';
import { safePath } from '../../src/path-core.js';
import { CANNOT_DENY_READS, createTempDir, removeTempDir } from '../../src/testing.js';
import { readWorkCounters } from '../../src/work-counters.js';

const FILES = 40;

let root: string;
let paths: string[];

beforeEach(() => {
  root = createTempDir('vat-open-ahead-');
  paths = Array.from({ length: FILES }, (_, n) => safePath.join(root, `f${n}.txt`));
  for (const path of paths) writeFileSync(path, 'x');
});

afterEach(() => {
  vi.restoreAllMocks();
  removeTempDir(root);
});

/** Start the opens and let the helper finish every one it will make. */
async function finished(asked: readonly string[]): Promise<OpensAhead> {
  const start = vi.spyOn(processPrimitives, 'startWorker');
  const opens = withGivenRoot(root, () => openAhead(asked));
  await new Promise((resolve) => {
    helperOf(start).once('exit', resolve);
  });
  return opens;
}

/** The counters `run` moved. */
async function counted(run: () => Promise<void>): Promise<Record<string, number>> {
  const before = readWorkCounters();
  await run();
  return Object.fromEntries(Object.entries(readWorkCounters()).map(([name, n]) => [name, n - before[name as keyof typeof before]]).filter(([, n]) => n !== 0));
}

/** Run the opens under a helper whose code is `source`. */
function underHelper(source: string): OpensAhead {
  const entry = safePath.join(root, 'dying.mjs');
  writeFileSync(entry, source);
  const start = processPrimitives.startWorker;
  vi.spyOn(processPrimitives, 'startWorker').mockImplementation((_entry, options) => start(entry, options));
  return openAhead(paths);
}

/** The real helper, held in one open until it is let go. */
interface Held {
  readonly opens: OpensAhead;
  /** Settles once the helper is in the open it is held in. */
  readonly arrived: () => Promise<void>;
  readonly letGo: () => void;
}

/** What a wait that must be woken is given in place of the module's own limit, which a busy machine can use up. */
const FAR_PAST_ANY_WAKE_MS = 20_000;

/** How long a helper let go still takes over its open: long enough for this thread to be waiting for it. */
const SLOW_OPEN_MS = 100;

/** Start opening `asked` under the real helper, held in its first open; let go, that open takes `slowMs`. */
function heldInItsFirstOpen(asked: readonly string[], slowMs = 0): Held {
  const gate = new Int32Array(new SharedArrayBuffer(3 * Int32Array.BYTES_PER_ELEMENT));
  const entry = safePath.join(root, 'held.mjs');
  writeFileSync(entry, [
    "import fs from 'node:fs';",
    "import { workerData } from 'node:worker_threads';",
    'const { gate, helper, held, slowMs } = workerData;',
    'const open = fs.openSync;',
    'fs.openSync = (path, ...rest) => {',
    '  if (path === held) {',
    '    Atomics.store(gate, 0, 1);',
    '    Atomics.wait(gate, 1, 0);',
    '    Atomics.wait(gate, 2, 0, slowMs);',
    '  }',
    '  return open(path, ...rest);',
    '};',
    // A path seen untaken is left a while before anything more is done with it: a claim made in two steps loses it meanwhile.
    'const load = Atomics.load;',
    'Atomics.load = (cells, at) => {',
    '  const seen = load(cells, at);',
    '  if (seen === 0 && at < workerData.paths.length) Atomics.wait(gate, 2, 0, 50);',
    '  return seen;',
    '};',
    'await import(helper);',
  ].join('\n'));
  const start = processPrimitives.startWorker;
  vi.spyOn(processPrimitives, 'startWorker').mockImplementation((helper, options) => start(entry, {
    ...options,
    workerData: { ...(options.workerData as object), gate, helper: pathToFileURL(helper).href, held: asked[0], slowMs },
  }));
  return {
    opens: withGivenRoot(root, () => openAhead(asked)),
    arrived: () => vi.waitFor(() => { expect(Atomics.load(gate, 0)).toBe(1); }, { timeout: 10_000, interval: 5 }),
    letGo: () => {
      Atomics.store(gate, 1, 1);
      Atomics.notify(gate, 1);
    },
  };
}

/** The thread {@link openAhead} started. */
function helperOf(start: typeof processPrimitives.startWorker): ReturnType<typeof processPrimitives.startWorker> {
  return vi.mocked(start).mock.results[0]?.value as ReturnType<typeof processPrimitives.startWorker>;
}

/** Open here every one of `asked` the helper did not, as the caller does. */
function openTheRest(opens: OpensAhead, asked: readonly string[]): void {
  withGivenRoot(root, () => {
    for (const path of asked) if (!opens.opened(path)) openOnceSync(path);
  });
}

describe('openAhead', () => {
  it('opens every file once, counted as this thread counts it, and says so', async () => {
    const here = await counted(() => Promise.resolve(withGivenRoot(root, () => { for (const path of paths) openOnceSync(path); })));
    const ahead = await counted(async () => {
      const opens = await finished(paths);
      expect(paths.filter((path) => opens.opened(path))).toEqual(paths);
      await opens.stop();
    });

    expect(here['io.fs.open']).toBe(FILES);
    expect(ahead).toEqual({ ...here, 'io.process.threads': 1 });
  });

  it('never says a file opened that did not, or that it was never given', async () => {
    const missing = safePath.join(root, 'missing.txt');
    const opens = await finished([paths[0] as string, missing, paths[1] as string]);

    expect([paths[0], missing, paths[1], paths[2]].map((path) => opens.opened(path as string))).toEqual([true, false, true, false]);
    await opens.stop();
  });

  it.skipIf(CANNOT_DENY_READS)('never says a file with no permission opened', async () => {
    chmodSync(paths[3] as string, 0o000);
    const opens = await finished(paths);

    expect(paths.filter((path) => !opens.opened(path))).toEqual([paths[3]]);
    await opens.stop();
  });

  it('leaves the caller every file the caller took first', async () => {
    const work = await counted(async () => {
      const { opens, arrived, letGo } = heldInItsFirstOpen(paths);
      await arrived();
      const taken = paths.slice(-10);
      const { load, wait } = Atomics;
      // The helper runs while a path this thread saw untaken waits to be claimed: see the helper's own load above.
      vi.spyOn(Atomics, 'load').mockImplementation(((cells: Int32Array, at: number) => {
        const seen = load(cells, at);
        if (seen === 0 && at < FILES) {
          letGo();
          wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
        }
        return seen;
      }) as typeof load);
      openTheRest(opens, taken);
      letGo();
      // Not told to stop: it goes on to the end, past the files taken from it.
      await new Promise((resolve) => { helperOf(processPrimitives.startWorker).once('exit', resolve); });

      expect(paths.filter((path) => !opens.opened(path))).toEqual(taken);
    });

    expect(work['io.fs.open']).toBe(FILES);
  });

  it('has the caller wait for the file it is opening, and opens each once with both threads side by side', async () => {
    const work = await counted(async () => {
      const { opens, arrived, letGo } = heldInItsFirstOpen(paths, SLOW_OPEN_MS);
      await arrived();
      const wait = Atomics.wait;
      const waited: string[] = [];
      vi.spyOn(Atomics, 'wait').mockImplementation(((cells: Int32Array, at: number, state: number) => {
        letGo();
        waited.push(wait(cells, at, state, FAR_PAST_ANY_WAKE_MS));
        return waited.at(-1);
      }) as typeof wait);
      openTheRest(opens, paths);
      letGo();
      await opens.stop();

      expect(waited.length).toBeGreaterThan(0);
      expect(waited).not.toContain('timed-out');
    });

    expect(work['io.fs.open']).toBe(FILES);
  });

  it('gives up on an open that outlasts the limit: the file is then the caller\'s', async () => {
    const { opens, arrived, letGo } = heldInItsFirstOpen(paths);
    await arrived();
    const wait = vi.spyOn(Atomics, 'wait').mockReturnValue('timed-out');

    expect(opens.opened(paths[0] as string)).toBe(false);
    expect(wait.mock.calls.map((asked) => asked[3])).toEqual([LONGEST_OPEN_MS]);

    letGo();
    await opens.stop();
  });

  it('has its opens timed, under workers, when this thread times its io', async () => {
    ioTimer.start();
    try {
      const opens = await finished(paths);
      await opens.stop();

      expect(ioTimer.readWorkers().filter(({ op }) => op === 'io.fs.open').map(({ calls }) => calls)).toEqual([FILES]);
    } finally {
      ioTimer.reset();
    }
  });

  it('stops after the open it is in, leaving the rest unopened and no thread', async () => {
    const work = await counted(async () => {
      const { opens, arrived, letGo } = heldInItsFirstOpen(paths);
      await arrived();
      const stopped = opens.stop();
      letGo();
      await stopped;

      // Node's thread id once the thread is gone.
      expect(helperOf(processPrimitives.startWorker).threadId).toBe(-1);
      expect(opens.opened(paths[0] as string)).toBe(true);
    });

    expect(work['io.fs.open']).toBe(1);
  });

  describe('a helper that dies', () => {
    it('before it opened anything: every file is the caller\'s, and nothing is thrown', async () => {
      const opens = underHelper("throw new Error('planted');\n");
      await opens.stop();

      expect(paths.some((path) => opens.opened(path))).toBe(false);
    });

    it('half way, in the middle of an open: only what it had opened is believed', async () => {
      const opens = underHelper([
        "import { workerData } from 'node:worker_threads';",
        'const { states } = workerData;',
        'Atomics.store(states, 0, 2);',
        'Atomics.store(states, 1, 2);',
        // Taken, never answered.
        'Atomics.store(states, 2, 1);',
        "throw new Error('planted');",
      ].join('\n'));
      await opens.stop();
      const wait = vi.spyOn(Atomics, 'wait');

      expect(paths.filter((path) => opens.opened(path))).toEqual(paths.slice(0, 2));
      expect(wait, 'a helper known to be gone is not waited for').not.toHaveBeenCalled();
    });

    it('because the host gives no thread', async () => {
      vi.spyOn(processPrimitives, 'startWorker').mockImplementation(() => {
        throw Object.assign(new Error('planted'), { code: 'ERR_WORKER_INIT_FAILED' });
      });
      const opens = openAhead(paths);

      expect(opens.opened(paths[0] as string)).toBe(false);
      await opens.stop();
    });
  });
});
