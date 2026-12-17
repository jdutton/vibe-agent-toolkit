/**
 * The stored reduce's counters, each moved by a seed by an exact amount: the subjects served from the store, and, over a config whose output leaves the root, computed.
 * The other reduce families are seeded beside it, each in its own file, so no file runs past its budget.
 */

import { describe, it } from 'vitest';

import { REDUCE_SERVED_SEEDS, runSeed, seedCases, seedScope } from './work-counter-seeds.js';

describe('work counter seeds: stored reduce, served', () => {
  const scope = seedScope();
  it.each(seedCases(REDUCE_SERVED_SEEDS))('%s', (counter, seed) => runSeed(scope, counter, seed));
});
