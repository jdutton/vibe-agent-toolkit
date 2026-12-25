/**
 * Opening many files in a helper thread while this one does something else, for a caller about to
 * ask of each whether it can be opened now ({@link openOnceSync}).
 *
 * Only a success is believed. The helper says of a path that it opened, or nothing: a path it was
 * refused, one it did not reach, and every path after it died are the caller's to open, which meets
 * the real error itself. Each path is taken by one thread, so a tree of files that open costs the
 * opens it cost on one thread; a refused file costs one more, and so does a file the helper is still
 * opening when the caller gives up waiting ({@link LONGEST_OPEN_MS}). A path the caller never asks
 * about costs an open for nothing: give it only what will be asked.
 *
 * A success says the file opened when the helper reached it, not that it would open when it is asked about.
 */

import { fileURLToPath } from 'node:url';
import type { Worker } from 'node:worker_threads';

import { ioIsTimed, settleWorkerIo } from '../../worker-io.js';
import { currentRootSpellings } from '../place/root-store.js';
import { startWorker } from '../process/primitives.js';

/** Where one path stands, in the shared table. Whoever moves it off `waiting` opens it. */
export const OPEN_STATE = { waiting: 0, helperOpening: 1, opened: 2, callers: 3 } as const;

/** What the helper is handed. */
export interface OpenAheadData {
  readonly paths: readonly string[];
  /** One {@link OPEN_STATE} per path, then one cell that is not 0 once the helper must stop. */
  readonly states: Int32Array;
  /** The root its opens are classified against, as this thread classifies its own. */
  readonly rootSpellings: readonly string[] | null;
  readonly timed: boolean;
}

/** How long a caller waits for an open the helper is in the middle of: past it, the caller opens the file itself. */
export const LONGEST_OPEN_MS = 1000;

/** Files being opened in a helper thread. */
export interface OpensAhead {
  /**
   * Whether the helper opened `path`. False is no answer: the path is then the caller's to open.
   * Waits, at most a second, for an open the helper is in the middle of; not once the helper is known to be gone.
   */
  readonly opened: (path: string) => boolean;
  /** Stop the helper after the open it is in, however long that takes, and count what it did. Settles once the thread is gone; never rejects. */
  readonly stop: () => Promise<void>;
}

/** The helper is always the built JavaScript: a thread started from TypeScript source cannot load its imports. */
function helperEntry(): string {
  const built = import.meta.url.endsWith('.ts') ? '../../../dist/io/fs/open-ahead-worker.js' : './open-ahead-worker.js';
  return fileURLToPath(new URL(built, import.meta.url));
}

/**
 * Start opening `paths`, in order, in a helper thread.
 *
 * @param paths - Absolute paths, each once, spelled as {@link OpensAhead.opened} will be asked
 * @returns The opens: the caller stops them, whether or not it asked
 */
export function openAhead(paths: readonly string[]): OpensAhead {
  const states = new Int32Array(new SharedArrayBuffer((paths.length + 1) * Int32Array.BYTES_PER_ELEMENT));
  const places = new Map(paths.map((path, place) => [path, place]));
  const workerData: OpenAheadData = { paths, states, rootSpellings: currentRootSpellings(), timed: ioIsTimed() };
  let helper: Worker;
  try {
    helper = startWorker(helperEntry(), { workerData });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ERR_WORKER_INIT_FAILED') throw error;
    // The host has no thread to give: every path is the caller's.
    return { opened: () => false, stop: () => Promise.resolve() };
  }
  helper.on('message', settleWorkerIo);
  // A helper that failed opened nothing more: every path it did not answer is the caller's.
  helper.on('error', () => undefined);
  let exited = false;
  const gone = new Promise<void>((resolve) => {
    helper.once('exit', () => {
      exited = true;
      resolve();
    });
  });
  return {
    opened: (path) => {
      const place = places.get(path);
      if (place === undefined) return false;
      const { waiting, helperOpening, opened, callers } = OPEN_STATE;
      if (Atomics.compareExchange(states, place, waiting, callers) === helperOpening && !exited) Atomics.wait(states, place, helperOpening, LONGEST_OPEN_MS);
      return Atomics.load(states, place) === opened;
    },
    stop: async () => {
      Atomics.store(states, paths.length, 1);
      await gone;
    },
  };
}
