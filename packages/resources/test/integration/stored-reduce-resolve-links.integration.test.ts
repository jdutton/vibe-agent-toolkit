/**
 * Stored against cold, resolve step, the links' calls.
 *
 * One edit per case over a primed copy of the same in-memory workspace. Each case holds: the rows
 * differ from the rows before the edit; the served rows equal the store-off rows; the recomputed
 * subjects are exactly the named ones, with the call kinds that moved; every moved kind blanked
 * together serves stale rows that differ from store-off (so the class could fail); and with several
 * kinds moved, each left standing alone still catches the edit.
 *
 * The in-process seams and the corpus are in ../helpers/stored-reduce-corpus.ts.
 */
import { describe, it } from 'vitest';

import { casesOf, usePrime } from '../helpers/stored-reduce-corpus.js';

describe('stored against cold: the tsResolve step', () => {
  const check = usePrime('tsResolve');
  it.each(casesOf('tsResolve', ['realpath', 'linkVisible', 'member', 'caseRule']))('$title', async ({ edit }) => check(edit));
});
