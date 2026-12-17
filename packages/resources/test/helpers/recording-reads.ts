/**
 * A declared-reads handle that records every read it is asked, for the step tests that assert what
 * a step declared and read.
 */

import type { DeclaredPair, DeclaredReads } from '../../src/projection/declared-reads.js';

/**
 * @param handle - The handle the step would read through
 * @param reads - Where each read's pairs are pushed, in order
 * @returns The same handle, recording
 */
export function recordingReads(handle: DeclaredReads, reads: DeclaredPair[][]): DeclaredReads {
  return {
    read: (pairs, request) => {
      reads.push([...pairs]);
      return handle.read(pairs, request);
    },
    identify: (pairs) => handle.identify(pairs),
  };
}
