/**
 * The stored reduce's counters, each moved by a seed by an exact amount: the subjects computed because no stored answer exists for them: never demanded, or no store.
 * The other reduce families are seeded beside it, each in its own file, so no file runs past its budget.
 */

import { describe, it } from 'vitest';

import { REDUCE_COMPUTED_SEEDS, runSeed, seedCases, seedScope } from './work-counter-seeds.js';

describe('work counter seeds: stored reduce, computed', () => {
  const scope = seedScope();
  it.each(seedCases(REDUCE_COMPUTED_SEEDS))('%s', (counter, seed) => runSeed(scope, counter, seed));
});
