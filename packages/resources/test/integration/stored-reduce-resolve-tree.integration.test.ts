/**
 * Stored against cold, resolve step, the tree's calls.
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
 * - The resolve subject reads `RootFacts.listing` directly for `fileExists` instead of asking the recorder.
 *   Observable: after the `fileExists` case the served rows still resolve to `x.d.ts` and differ from store-off.
 *   A correct build stays green because the call is recorded, so `x.ts` appearing moves it.
 * - The replay answers `directoryExists` from the listing alone, not from the listing and the output map.
 *   Observable: after the case where another config's outDir moves onto a probed directory the served rows
 *   keep the stale `unresolved` and differ from store-off (other cases there also report `changed`, as collateral).
 *   A correct build stays green because replay and compute answer from the same function.
 */
import { describe, it } from 'vitest';

import { casesOf, usePrime } from '../helpers/stored-reduce-corpus.js';

describe('stored against cold: the tsResolve step', () => {
  const check = usePrime('tsResolve');
  it.each(casesOf('tsResolve', ['contentPath', 'fileExists', 'directoryExists']))('$title', async ({ edit }) => check(edit));
});
