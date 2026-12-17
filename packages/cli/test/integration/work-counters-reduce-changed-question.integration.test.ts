/**
 * The stored reduce's counters, each moved by a seed by an exact amount: the subjects recomputed because an edit changed what they recorded, and those that depend on the root through a question they asked.
 * The other reduce groups are seeded beside it, each in its own file, so no file runs past its budget.
 */

import { describe, it } from 'vitest';

import { REDUCE_FILE_SEEDS, runSeed, seedCases, seedScope } from './work-counter-seeds.js';

describe('work counter seeds: stored reduce, changed and question', () => {
  const scope = seedScope();
  it.each(seedCases(REDUCE_FILE_SEEDS.changedAndQuestion))('%s', (counter, seed) => runSeed(scope, counter, seed));
});
