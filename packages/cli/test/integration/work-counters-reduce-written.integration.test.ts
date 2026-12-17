/**
 * The stored reduce's counters, each moved by a seed by an exact amount: the subjects recomputed because their rows would hold the root's own spelling.
 * The other reduce groups are seeded beside it, each in its own file. The cost is per seed, not per file: each seed runs a real tree and store for about 0.5 s (a file's first for about 1.5 s), so the 20 seeds merged into one file measured 6.5 s of tests against the 5 s integration file budget (the three files together 8.2 s as split). Merging saves one file's first-seed premium, about 1.7 s, and no more.
 */

import { compareCodeUnits } from '@vibe-agent-toolkit/utils';
import { describe, expect, it } from 'vitest';

import { REDUCE_FILE_SEEDS, REDUCE_SEEDS, runSeed, seedCases, seedScope } from './work-counter-seeds.js';

describe('work counter seeds: stored reduce, written', () => {
  const scope = seedScope();
  it.each(seedCases(REDUCE_FILE_SEEDS.written))('%s', (counter, seed) => runSeed(scope, counter, seed));
});

describe('work counter seeds: stored reduce, every counter runs', () => {
  it('the files together seed exactly the reduce counters', () => {
    const run = Object.values(REDUCE_FILE_SEEDS).flatMap((group) => Object.keys(group));
    expect(run.toSorted(compareCodeUnits)).toStrictEqual(Object.keys(REDUCE_SEEDS).toSorted(compareCodeUnits));
  });
});
