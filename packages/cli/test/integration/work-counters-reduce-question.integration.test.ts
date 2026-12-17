/**
 * The stored reduce's counters, each moved by a seed by an exact amount: the subjects recomputed because they depend on the root through a question they asked.
 * The other reduce families are seeded beside it, each in its own file, so no file runs past its budget.
 */

import { describe, it } from 'vitest';

import { REDUCE_QUESTION_SEEDS, runSeed, seedCases, seedScope } from './work-counter-seeds.js';

describe('work counter seeds: stored reduce, question', () => {
  const scope = seedScope();
  it.each(seedCases(REDUCE_QUESTION_SEEDS))('%s', (counter, seed) => runSeed(scope, counter, seed));
});
