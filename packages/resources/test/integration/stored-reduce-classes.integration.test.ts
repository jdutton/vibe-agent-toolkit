/**
 * Stored against cold, every call kind of both steps.
 *
 * One edit per case over a primed copy of the same in-memory workspace. Each case holds: the rows
 * differ from the rows before the edit; the served rows equal the store-off rows; the recomputed
 * subjects are exactly the named ones, with the call kinds that moved; every moved kind blanked
 * together serves stale rows that differ from store-off (so the class could fail); and with several
 * kinds moved, each left standing alone still catches the edit.
 *
 * One file runs every kind of `CLASSES[step]` (the kinds are read from the record, never listed
 * here), so a new kind cannot go unrun. It is one file because each spec file pays the TypeScript
 * import again (about 1.8 s) for a few hundred milliseconds of tests.
 *
 * The in-process seams and the corpus are in ../helpers/stored-reduce-corpus.ts.
 *
 * Planted reds, each seen failing for the reason given, then reverted:
 * - The `output` answer lists the first emitter only. Observable: after the `output` case the served rows
 *   lack `TS_OUTPUT_REDIRECT_AMBIGUOUS` (asserted by `rowsContain`, since a cold run under the same defect
 *   lacks it too and equality cannot see it). A correct build stays green because the answer lists every
 *   emitter, so adding one moves it.
 * - The `packageText` answer is a projection of the manifest that omits the edited field (modelled as a
 *   constant for the `typesVersions` member). Observable: after the `typesVersions` case the served rows keep
 *   resolving to `types-a/` and differ from store-off. A correct build stays green because the answer is
 *   the manifest's whole content identity.
 * - The resolve subject reads `RootFacts.listing` directly for `fileExists` instead of asking the recorder.
 *   Observable: after the `fileExists` case the served rows still resolve to `x.d.ts` and differ from store-off.
 *   A correct build stays green because the call is recorded, so `x.ts` appearing moves it.
 * - The replay answers `directoryExists` from the listing alone, not from the listing and the output map.
 *   Observable: after the case where another config's outDir moves onto a probed directory the served rows
 *   keep the stale `unresolved` and differ from store-off (other cases there also report `changed`, as collateral).
 *   A correct build stays green because replay and compute answer from the same function.
 */
import { describe, it } from 'vitest';

import { CLASSES, casesOf, usePrime, type StepName } from '../helpers/stored-reduce-corpus.js';

describe.each(['tsconfig', 'tsResolve'] as const satisfies readonly StepName[])('stored against cold: the %s step', (step) => {
  const check = usePrime(step);
  it.each(casesOf(step, Object.keys(CLASSES[step])))('$title', async ({ edit }) => check(edit));
});
