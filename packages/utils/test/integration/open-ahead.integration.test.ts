/**
 * Files opened in a helper thread: only a success is believed, whatever became of the helper, and
 * every open is counted once, by the thread that made it.
 */

import { chmodSync, writeFileSync } from 'node:fs';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { openAhead, type OpensAhead } from '../../src/io/fs/open-ahead.js';
import { openOnceSync } from '../../src/io/fs/primitives.js';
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
  const helper = start.mock.results[0]?.value as ReturnType<typeof processPrimitives.startWorker>;
  await new Promise((resolve) => {
    helper.once('exit', resolve);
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

  it('opens each file once when both threads are at them, whichever takes it', async () => {
    const work = await counted(async () => {
      const opens = withGivenRoot(root, () => openAhead(paths));
      const left = paths.filter((path) => !opens.opened(path));
      withGivenRoot(root, () => { for (const path of left) openOnceSync(path); });
      await opens.stop();
    });

    expect(work['io.fs.open']).toBe(FILES);
  });

  it('stops when told, leaving no thread, with work still to do', async () => {
    const start = vi.spyOn(processPrimitives, 'startWorker');
    const opens = openAhead(paths);
    await opens.stop();

    const helper = start.mock.results[0]?.value as ReturnType<typeof processPrimitives.startWorker>;
    // Node's thread id once the thread is gone.
    expect(helper.threadId).toBe(-1);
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

      expect(paths.filter((path) => opens.opened(path))).toEqual(paths.slice(0, 2));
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
