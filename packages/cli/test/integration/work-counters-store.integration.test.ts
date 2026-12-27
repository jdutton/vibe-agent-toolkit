/**
 * The store's lane and the registry's counters, each moved by a seed by an exact amount, and the
 * seed families together cover every work counter, both ways. The TypeScript
 * steps' counters are seeded in `work-counters-typescript-*.integration.test.ts`
 * and counted here with the rest. The io family is seeded by none of them:
 * the utils io primitives' counting table and `io-primitives-count.integration.test.ts` pin it.
 */

import { compareCodeUnits, IO_COUNTER_NAMES, WORK_COUNTER_NAMES } from '@vibe-agent-toolkit/utils';
import { describe, expect, it } from 'vitest';

import { PARSE_SEEDS, POPULATION_SEEDS, REDUCE_SEEDS, REGISTRY_SEEDS, RESOLVE_SEEDS, runSeed, seedCases, seedScope, STORE_SEEDS } from './work-counter-seeds.js';

describe('the work counter seed families', () => {
  it('with the io family, cover every counter once, and nothing that is not one', () => {
    const seeded = [...Object.keys(STORE_SEEDS), ...Object.keys(REDUCE_SEEDS), ...Object.keys(RESOLVE_SEEDS), ...Object.keys(PARSE_SEEDS), ...Object.keys(REGISTRY_SEEDS), ...Object.keys(POPULATION_SEEDS)];
    expect([...seeded, ...IO_COUNTER_NAMES].sort(compareCodeUnits)).toEqual([...WORK_COUNTER_NAMES].sort(compareCodeUnits));
  });
});

describe('work counter seeds: store lanes', () => {
  const scope = seedScope();
  it.each(seedCases(STORE_SEEDS))('%s', (counter, seed) => runSeed(scope, counter, seed));
});

describe('work counter seeds: registry', () => {
  const scope = seedScope();
  it.each(seedCases(REGISTRY_SEEDS))('%s', (counter, seed) => runSeed(scope, counter, seed));
});
