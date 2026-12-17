/**
 * The stored reduce's counters, each moved by a seed by an exact amount: the subjects recomputed because an edit between two runs changed what they recorded.
 * The other reduce families are seeded beside it, each in its own file, so no file runs past its budget.
 */

import { describe, it } from 'vitest';

import { REDUCE_CHANGED_SEEDS, runSeed, seedCases, seedScope } from './work-counter-seeds.js';

describe('work counter seeds: stored reduce, changed', () => {
  const scope = seedScope();
  it.each(seedCases(REDUCE_CHANGED_SEEDS))('%s', (counter, seed) => runSeed(scope, counter, seed));
});
