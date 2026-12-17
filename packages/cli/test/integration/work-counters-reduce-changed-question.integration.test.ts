/**
 * The stored reduce's counters, each moved by a seed by an exact amount: the subjects recomputed because an edit changed what they recorded, and those that depend on the root through a question they asked.
 * The other reduce groups are seeded beside it, each in its own file. The cost is per seed, not per file: each seed runs a real tree and store for about 0.5 s (a file's first for about 1.5 s), so the 20 seeds merged into one file measured 6.5 s of tests against the 5 s integration file budget (the three files together 8.2 s as split). Merging saves one file's first-seed premium, about 1.7 s, and no more.
 */

import { describe, it } from 'vitest';

import { REDUCE_FILE_SEEDS, runSeed, seedCases, seedScope } from './work-counter-seeds.js';

describe('work counter seeds: stored reduce, changed and question', () => {
  const scope = seedScope();
  it.each(seedCases(REDUCE_FILE_SEEDS.changedAndQuestion))('%s', (counter, seed) => runSeed(scope, counter, seed));
});
