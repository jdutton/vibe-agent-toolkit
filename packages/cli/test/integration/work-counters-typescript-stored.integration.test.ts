/** The TypeScript steps' counters over one stored tree: its subjects served, and recomputed after an edit. */

import { describe, it } from 'vitest';

import { runSeed, seedCases, seedScope, TYPESCRIPT_FILE_SEEDS } from './work-counter-seeds.js';

describe('work counter seeds: TypeScript steps, stored', () => {
  const scope = seedScope();
  it.each(seedCases(TYPESCRIPT_FILE_SEEDS.stored))('%s', (counter, seed) => runSeed(scope, counter, seed));
});
