/**
 * Stored against cold, resolve step, the output calls.
 *
 * One edit per case over a primed copy of the same in-memory workspace. Each case holds: the rows
 * differ from the rows before the edit; the served rows equal the store-off rows; the recomputed
 * subjects are exactly the named ones, with the call kinds that moved; every moved kind blanked
 * together serves stale rows that differ from store-off (so the class could fail); and with several
 * kinds moved, each left standing alone still catches the edit.
 *
 * The in-process seams and the corpus are in ../helpers/stored-reduce-corpus.ts.
 *
 * Planted reds, each seen failing for the reason given, then reverted:
 * - The `output` answer lists the first emitter only. Observable: after the `output` case the served rows
 *   lack `TS_OUTPUT_REDIRECT_AMBIGUOUS` (asserted by `rowsContain`, since a cold run under the same defect
 *   lacks it too and equality cannot see it). A correct build stays green because the answer lists every
 *   emitter, so adding one moves it.
 */
import { describe, it } from 'vitest';

import { casesOf, usePrime } from '../helpers/stored-reduce-corpus.js';

describe('stored against cold: the tsResolve step', () => {
  const check = usePrime('tsResolve');
  it.each(casesOf('tsResolve', ['output', 'underOutput', 'referencedSource']))('$title', async ({ edit }) => check(edit));
});
