/**
 * The stored reduce's counters, each moved by a seed by an exact amount: the subjects served, and the subjects computed for want of a stored answer.
 * The other reduce groups are seeded beside it, each in its own file, so no file runs past its budget.
 */

import { describe, it } from 'vitest';

import { REDUCE_FILE_SEEDS, runSeed, seedCases, seedScope } from './work-counter-seeds.js';

describe('work counter seeds: stored reduce, served and computed', () => {
  const scope = seedScope();
  it.each(seedCases(REDUCE_FILE_SEEDS.servedAndComputed))('%s', (counter, seed) => runSeed(scope, counter, seed));
});
