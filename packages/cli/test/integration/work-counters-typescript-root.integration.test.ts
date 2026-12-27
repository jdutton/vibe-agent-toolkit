/** The TypeScript steps' counters over subjects that depend on the root's place, and the tsconfig step's own. */

import { compareCodeUnits } from '@vibe-agent-toolkit/utils';
import { describe, expect, it } from 'vitest';

import { REDUCE_SEEDS, RESOLVE_SEEDS, runSeed, seedCases, seedScope, TYPESCRIPT_FILE_SEEDS } from './work-counter-seeds.js';

describe('work counter seeds: TypeScript steps, root', () => {
  const scope = seedScope();
  it.each(seedCases(TYPESCRIPT_FILE_SEEDS.root))('%s', (counter, seed) => runSeed(scope, counter, seed));
});

describe('work counter seeds: TypeScript steps, every counter runs', () => {
  it('the files together seed exactly the reduce and resolve counters', () => {
    const run = Object.values(TYPESCRIPT_FILE_SEEDS).flatMap((group) => Object.keys(group));
    expect(run.toSorted(compareCodeUnits)).toStrictEqual([...Object.keys(REDUCE_SEEDS), ...Object.keys(RESOLVE_SEEDS)].toSorted(compareCodeUnits));
  });
});
