/** What the helper thread of `open-ahead.ts` does, apart from the thread it does it in (`open-ahead-worker.ts`). */

import { fsFaultOf } from '../../errors/errno-table.js';

import { OPEN_STATE } from './open-ahead.js';
import { openOnceSync } from './primitives.js';

/** What became of one path the helper took. */
function outcomeOf(path: string): number {
  try {
    openOnceSync(path);
    return OPEN_STATE.opened;
  } catch (error) {
    // Anything but the file's own refusal is a defect: it ends the helper's thread, and every path left is the caller's.
    if (fsFaultOf(error) === undefined) throw error;
    return OPEN_STATE.callers;
  }
}

/**
 * Open, in order, each of `paths` nobody has taken yet, saying which opened, until told to stop. It
 * reports no refusal: a path it could not open is left to the thread that asked.
 *
 * @param paths - Absolute paths
 * @param states - One {@link OPEN_STATE} per path, then the cell that is not 0 once this must stop
 */
export function openUntaken(paths: readonly string[], states: Int32Array): void {
  for (const [place, path] of paths.entries()) {
    if (Atomics.load(states, paths.length) !== 0) return;
    if (Atomics.compareExchange(states, place, OPEN_STATE.waiting, OPEN_STATE.helperOpening) !== OPEN_STATE.waiting) continue;
    Atomics.store(states, place, outcomeOf(path));
    Atomics.notify(states, place);
  }
}
