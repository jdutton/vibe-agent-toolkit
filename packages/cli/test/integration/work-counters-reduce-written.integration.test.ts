/**
 * The stored reduce's counters, each moved by a seed by an exact amount: the subjects recomputed because their rows would hold the root's own spelling.
 * The other reduce groups are seeded beside it, each in its own file, so no file runs past its budget.
 */

import { describe, expect, it } from 'vitest';

import { REDUCE_FILE_SEEDS, REDUCE_SEEDS, runSeed, seedCases, seedScope } from './work-counter-seeds.js';

describe('work counter seeds: stored reduce, written', () => {
  const scope = seedScope();
  it.each(seedCases(REDUCE_FILE_SEEDS.written))('%s', (counter, seed) => runSeed(scope, counter, seed));
});

describe('work counter seeds: stored reduce, every counter runs', () => {
  it('the files together seed exactly the reduce counters', () => {
    const run = Object.values(REDUCE_FILE_SEEDS).flatMap((group) => Object.keys(group));
    const byName = (left: string, right: string): number => left.localeCompare(right);
    expect(run.toSorted(byName)).toStrictEqual(Object.keys(REDUCE_SEEDS).toSorted(byName));
  });
});
