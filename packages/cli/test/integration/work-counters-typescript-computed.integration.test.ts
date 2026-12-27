/** The TypeScript steps' counters over subjects with no usable stored answer, and the walk that computes them. */

import { describe, it } from 'vitest';

import { runSeed, seedCases, seedScope, TYPESCRIPT_FILE_SEEDS } from './work-counter-seeds.js';

describe('work counter seeds: TypeScript steps, computed', () => {
  const scope = seedScope();
  it.each(seedCases(TYPESCRIPT_FILE_SEEDS.computed))('%s', (counter, seed) => runSeed(scope, counter, seed));
});
