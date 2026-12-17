/**
 * The stored reduce's counters, each moved by a seed by an exact amount: the subjects recomputed because their rows would hold the root's own spelling.
 * The other reduce families are seeded beside it, each in its own file, so no file runs past its budget.
 */

import { describe, it } from 'vitest';

import { REDUCE_WRITTEN_SEEDS, runSeed, seedCases, seedScope } from './work-counter-seeds.js';

describe('work counter seeds: stored reduce, written', () => {
  const scope = seedScope();
  it.each(seedCases(REDUCE_WRITTEN_SEEDS))('%s', (counter, seed) => runSeed(scope, counter, seed));
});
