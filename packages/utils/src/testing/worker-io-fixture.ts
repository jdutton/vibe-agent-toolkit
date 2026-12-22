/**
 * The io a seeded worker entry posts with a reply, as source text: such an entry is a string no
 * type checks, so it takes the reply's shape from here and never spells it.
 */

import type { IoTally } from '../work-counters.js';
import type { WorkerIo } from '../worker-io.js';

/**
 * @param counts - What the seeded thread says it counted
 * @returns A JavaScript expression for an untimed worker's io
 */
export function workerIoText(counts: IoTally): string {
  const io: WorkerIo = { counts, time: null };
  return JSON.stringify(io);
}

/** {@link workerIoText} of a thread that did none. */
export const EMPTY_WORKER_IO = workerIoText({});
