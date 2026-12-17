/**
 * Stored against cold, resolve step, three package.json edits.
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
 * - The `packageText` answer is a projection of the manifest that omits the edited field (modelled as a
 *   constant for the `typesVersions` member). Observable: after the `typesVersions` case the served rows keep
 *   resolving to `types-a/` and differ from store-off. A correct build stays green because the answer is
 *   the manifest's whole content identity.
 */
import { describe, it } from 'vitest';

import { casesOf, usePrime } from '../helpers/stored-reduce-corpus.js';

describe('stored against cold: the tsResolve step', () => {
  const check = usePrime('tsResolve');
  it.each(casesOf('tsResolve', ['packageText']))('$title', async ({ edit }) => check(edit));
});
