/**
 * The helper thread of `open-ahead.ts`, which starts it by path and never imports it.
 *
 * It opens each path nobody has taken yet, says which opened, and hands its io to the thread that
 * started it as it ends. It reports no error: a path it could not open is left to that thread.
 */

import { parentPort, workerData } from 'node:worker_threads';

import { fsFaultOf } from '../../errors/errno-table.js';
import { deferWorkerIo, takeWorkerIo } from '../../worker-io.js';
import { withPlaceRoot } from '../place/root-store.js';

import { OPEN_STATE, type OpenAheadData } from './open-ahead.js';
import { openOnceSync } from './primitives.js';

const { paths, states, rootSpellings, timed } = workerData as OpenAheadData;

/** What became of one path this thread took. */
function outcomeOf(path: string): number {
  try {
    openOnceSync(path);
    return OPEN_STATE.opened;
  } catch (error) {
    // Anything but the file's own refusal is a defect: it ends this thread, and every path left is the caller's.
    if (fsFaultOf(error) === undefined) throw error;
    return OPEN_STATE.callers;
  }
}

function openEach(): void {
  for (const [place, path] of paths.entries()) {
    if (Atomics.load(states, paths.length) !== 0) return;
    if (Atomics.compareExchange(states, place, OPEN_STATE.waiting, OPEN_STATE.helperOpening) !== OPEN_STATE.waiting) continue;
    Atomics.store(states, place, outcomeOf(path));
    Atomics.notify(states, place);
  }
}

deferWorkerIo(timed);
if (rootSpellings === null) openEach();
else withPlaceRoot({ spellings: rootSpellings, failure: null }, openEach);
parentPort?.postMessage(takeWorkerIo());
